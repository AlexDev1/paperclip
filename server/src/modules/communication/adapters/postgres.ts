import { createHash } from "node:crypto";
import {
  activityLog, agents, companies, communicationPolicies, documents, heartbeatRuns,
  issueDocuments, issues, issueThreadInteractions, projects, workContractHeads, workContracts,
  type Db,
} from "@paperclipai/db";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { SaveContractRevision, CommunicationRevisionStore } from "../application/revisions.js";
import { assertRevision, CommunicationFailure, type PolicyScope } from "../domain/revisions.js";

import { issueSourceRevision } from "../application/planning-identities.js";
import { renderContractPlan } from "../domain/planning.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Audit = (tx: Transaction, input: {
  companyId: string;
  actorType: "user" | "agent";
  actorId: string;
  runId?: string | null;
  action: string;
  entityType: "communication_policy" | "work_contract" | "issue";
  entityId: string;
  issueId?: string;
  details: { revision: number; mode?: "off" | "observe" | "enforce" } | { preferences: Parameters<CommunicationRevisionStore["saveTaskPreferences"]>[0]["preferences"] };
}) => Promise<void>;

const policyScope = (companyId: string, scope: PolicyScope) => and(
  eq(communicationPolicies.companyId, companyId),
  eq(communicationPolicies.scopeType, scope.type),
  eq(communicationPolicies.scopeId, scope.id),
);

function policyRevision(row: typeof communicationPolicies.$inferSelect) {
  return {
    policy: { ...row.settings, mode: row.mode },
    revision: row.revision,
    dictionary: row.dictionary,
    instructionsHash: row.instructionsHash,
  };
}

async function lockCompany(tx: Transaction, companyId: string) {
  const [company] = await tx.select({ id: companies.id }).from(companies)
    .where(eq(companies.id, companyId)).for("no key update");
  if (!company) throw new CommunicationFailure("subject_not_found", "Communication subject is unavailable");
}

export function createPostgresCommunicationStore(
  db: Db,
  audit: Audit,
  writePlan: (tx: Transaction, input: SaveContractRevision, body: string) => Promise<string>,
): CommunicationRevisionStore {
  return {
    async readPolicy(companyId, scope, revision) {
      const [row] = await db.select().from(communicationPolicies)
        .where(and(policyScope(companyId, scope), revision === undefined ? undefined : eq(communicationPolicies.revision, revision)))
        .orderBy(desc(communicationPolicies.revision)).limit(1);
      return row ? policyRevision(row) : null;
    },

    async listPolicyHistory(companyId, scope, beforeRevision) {
      return db.select({
        revision: communicationPolicies.revision, mode: communicationPolicies.mode, createdAt: communicationPolicies.createdAt,
      }).from(communicationPolicies)
        .where(and(policyScope(companyId, scope), beforeRevision === undefined ? undefined : lt(communicationPolicies.revision, beforeRevision)))
        .orderBy(desc(communicationPolicies.revision)).limit(25);
    },

    async savePolicy(input) {
      const { companyId, scope, baseRevision, actor, instructionsHash, dictionary } = input;
      const { mode, ...settings } = input.policy;
      return db.transaction(async (tx) => {
        await lockCompany(tx, companyId);
        if (scope.type === "company" && scope.id !== companyId) {
          throw new CommunicationFailure("subject_not_found", "Communication subject is unavailable");
        }
        if (scope.type === "project") {
          const [project] = await tx.select({ id: projects.id }).from(projects)
            .where(and(eq(projects.companyId, companyId), eq(projects.id, scope.id))).for("key share");
          if (!project) throw new CommunicationFailure("subject_not_found", "Communication subject is unavailable");
        }
        const [previous] = await tx.select({ revision: communicationPolicies.revision }).from(communicationPolicies)
          .where(policyScope(companyId, scope)).orderBy(desc(communicationPolicies.revision)).limit(1);
        assertRevision(baseRevision, previous?.revision ?? 0);
        const revision = baseRevision + 1;
        const [row] = await tx.insert(communicationPolicies).values({
          companyId, scopeType: scope.type, scopeId: scope.id, mode, settings, revision, instructionsHash, dictionary,
          createdByAgentId: actor.type === "agent" ? actor.id : null,
          createdByUserId: actor.type === "user" ? actor.id : null,
        }).returning();
        await audit(tx, {
          companyId, actorType: actor.type, actorId: actor.id, action: "communication_policy.revised",
          entityType: "communication_policy", entityId: row!.id, details: { revision, mode },
        });
        return policyRevision(row!);
      });
    },

    async saveTaskPreferences({ companyId, issueId, userId, preferences }) {
      await db.transaction(async (tx) => {
        const [updated] = await tx.update(issues).set({ communicationPreferences: preferences }).where(and(
          eq(issues.companyId, companyId), eq(issues.id, issueId), isNull(issues.conversationAgentId),
        )).returning({ id: issues.id });
        if (!updated) throw new CommunicationFailure("subject_not_found", "Communication subject is unavailable");
        await audit(tx, {
          companyId, actorType: "user", actorId: userId, action: "communication.preferences_updated",
          entityType: "issue", entityId: issueId, issueId, details: { preferences },
        });
      });
    },

    async readCurrentPlanRevision(companyId, issueId) {
      const [plan] = await db.select({ revisionId: documents.latestRevisionId }).from(issueDocuments)
        .innerJoin(documents, and(eq(documents.companyId, issueDocuments.companyId), eq(documents.id, issueDocuments.documentId)))
        .where(and(eq(issueDocuments.companyId, companyId), eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, "plan")));
      return plan?.revisionId ?? null;
    },

    async readContract(companyId, issueId) {
      const [result] = await db.select({ contract: workContracts }).from(workContractHeads)
        .innerJoin(workContracts, and(
          eq(workContractHeads.companyId, workContracts.companyId),
          eq(workContractHeads.issueId, workContracts.issueId),
          eq(workContractHeads.revision, workContracts.revision),
        ))
        .where(and(eq(workContractHeads.companyId, companyId), eq(workContractHeads.issueId, issueId)));
      return result?.contract ?? null;
    },

    async saveContract(input) {
      const { companyId, issueId, sourceRevision, policyRevision, planRevisionId, handoffInteractionId,
        authorRunId, actor, idempotencyKey, body, decision, baseRevision, publishPlan } = input;
      const contentHash = createHash("sha256").update(JSON.stringify({
        sourceRevision, policyRevision, planRevisionId, handoffInteractionId, baseRevision, body, decision,
      })).digest("hex");
      return db.transaction(async (tx) => {
        await lockCompany(tx, companyId);
        const [issue] = await tx.select().from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("no key update");
        if (!issue) throw new CommunicationFailure("subject_not_found", "Communication subject is unavailable");

        const scope = and(eq(workContracts.companyId, companyId), eq(workContracts.issueId, issueId));
        const [duplicate] = await tx.select().from(workContracts)
          .where(and(scope, eq(workContracts.idempotencyKey, idempotencyKey))).limit(1);
        if (duplicate) {
          if (duplicate.contentHash !== contentHash) {
            throw new CommunicationFailure("key_reused", "The idempotency key belongs to a different contract");
          }
          return duplicate;
        }

        const [plan] = await tx.select({
          id: documents.id, revisionId: documents.latestRevisionId, body: documents.latestBody,
        }).from(issueDocuments)
          .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
          .where(and(
            eq(issueDocuments.companyId, companyId), eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, "plan"),
            eq(documents.companyId, companyId),
          )).for("no key update", { of: documents });
        if ((plan?.revisionId ?? null) !== planRevisionId || (!publishPlan && !plan)) {
          throw new CommunicationFailure("revision_conflict", "The plan revision is no longer current");
        }
        if (publishPlan && issueSourceRevision(issue) !== sourceRevision) {
          throw new CommunicationFailure("revision_conflict", "The task changed while the plan was being prepared");
        }

        if (handoffInteractionId) {
          const [handoff] = await tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
            .where(and(
              eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
              eq(issueThreadInteractions.id, handoffInteractionId), eq(issueThreadInteractions.kind, "request_confirmation"),
            )).for("key share");
          if (!handoff) throw new CommunicationFailure("subject_not_found", "Communication subject is unavailable");
        }
        if (authorRunId) {
          const [run] = await tx.select({
            id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status,
          }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, authorRunId),
            or(eq(heartbeatRuns.issueId, issueId), eq(heartbeatRuns.nativeIssueId, issueId)),
          )).for("key share");
          if (!run || (publishPlan && (
            actor.type !== "agent" || run.agentId !== actor.id || run.status !== "running"
            || issue.assigneeAgentId !== run.agentId || issue.checkoutRunId !== run.id || issue.executionRunId !== run.id
          ))) throw new CommunicationFailure("policy_denied", "An active checked-out run is required");
        }

        const headScope = and(eq(workContractHeads.companyId, companyId), eq(workContractHeads.issueId, issueId));
        const [head] = await tx.select({ revision: workContractHeads.revision }).from(workContractHeads).where(headScope);
        assertRevision(baseRevision, head?.revision ?? 0);
        let currentPlanRevisionId = planRevisionId;
        if (publishPlan) {
          const rendered = renderContractPlan(body, plan?.body ?? "", (value) => createHash("sha256").update(value).digest("hex"));
          if (rendered === null) throw new CommunicationFailure("revision_conflict", "The generated section has manual edits");
          if (!plan || rendered !== plan.body) currentPlanRevisionId = await writePlan(tx, input, rendered);
        }
        const revision = baseRevision + 1;
        const [row] = await tx.insert(workContracts).values({
          companyId, issueId, revision, sourceRevision, policyRevision, planRevisionId: currentPlanRevisionId, handoffInteractionId,
          authorRunId, idempotencyKey, body, decision, contentHash,
        }).returning();
        if (head) {
          const updated = await tx.update(workContractHeads).set({ revision })
            .where(and(headScope, eq(workContractHeads.revision, baseRevision))).returning();
          if (updated.length !== 1) throw new CommunicationFailure("revision_conflict", "The work contract revision changed");
        } else {
          await tx.insert(workContractHeads).values({ companyId, issueId, revision });
        }
        await audit(tx, {
          companyId, actorType: actor.type, actorId: actor.id, runId: authorRunId, action: "work_contract.revised",
          entityType: "work_contract", entityId: issueId, issueId, details: { revision },
        });
        return row!;
      });
    },
  };
}

export async function linkCommunicationHandoff(db: Db, input: {
  companyId: string; issueId: string; planRevisionId: string; sourceRunId: string; interactionId: string;
}) {
  const active = db.select({ revision: workContractHeads.revision }).from(workContractHeads).where(and(
    eq(workContractHeads.companyId, input.companyId), eq(workContractHeads.issueId, input.issueId),
  ));
  const [row] = await db.update(workContracts).set({ handoffInteractionId: input.interactionId }).where(and(
    eq(workContracts.companyId, input.companyId), eq(workContracts.issueId, input.issueId),
    eq(workContracts.revision, active), eq(workContracts.planRevisionId, input.planRevisionId),
    eq(workContracts.authorRunId, input.sourceRunId), isNull(workContracts.handoffInteractionId),
  )).returning({ revision: workContracts.revision });
  if (row) await db.insert(activityLog).values({
    companyId: input.companyId, actorType: "system", actorId: "communication", runId: input.sourceRunId,
    action: "work_contract.handoff_linked", entityType: "issue", entityId: input.issueId,
    details: { revision: row.revision, interactionId: input.interactionId },
  });
}

export async function findCommunicationExecutionBinding(db: Db, input: {
  companyId: string;
  issueId: string;
  agentId: string;
  runId: string;
  interactionId: string;
  planRevisionId: string;
  sourceRevision: string;
  policyRevision: number;
  effectivePolicyRevision: string;
}) {
  const [match] = await db.select({ issue: issues, role: agents.role }).from(workContractHeads)
    .innerJoin(workContracts, and(
      eq(workContractHeads.companyId, workContracts.companyId), eq(workContractHeads.issueId, workContracts.issueId),
      eq(workContractHeads.revision, workContracts.revision),
    ))
    .innerJoin(issues, and(eq(issues.companyId, workContracts.companyId), eq(issues.id, workContracts.issueId)))
    .innerJoin(issueDocuments, and(
      eq(issueDocuments.companyId, issues.companyId), eq(issueDocuments.issueId, issues.id), eq(issueDocuments.key, "plan"),
    ))
    .innerJoin(documents, and(
      eq(documents.companyId, issueDocuments.companyId), eq(documents.id, issueDocuments.documentId),
      eq(documents.latestRevisionId, workContracts.planRevisionId),
    ))
    .innerJoin(issueThreadInteractions, and(
      eq(issueThreadInteractions.companyId, issues.companyId), eq(issueThreadInteractions.issueId, issues.id),
      eq(issueThreadInteractions.id, workContracts.handoffInteractionId),
      eq(issueThreadInteractions.sourceRunId, workContracts.authorRunId),
    ))
    .innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.companyId, issues.companyId), eq(heartbeatRuns.id, input.runId),
      eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.status, "running"),
      or(eq(heartbeatRuns.issueId, issues.id), eq(heartbeatRuns.nativeIssueId, issues.id)),
    ))
    .innerJoin(agents, and(eq(agents.companyId, issues.companyId), eq(agents.id, heartbeatRuns.agentId)))
    .where(and(
      eq(issues.companyId, input.companyId), eq(issues.id, input.issueId), eq(issues.status, "in_progress"),
      eq(issues.assigneeAgentId, input.agentId), eq(issues.checkoutRunId, input.runId), eq(issues.executionRunId, input.runId),
      eq(workContracts.sourceRevision, input.sourceRevision), eq(workContracts.policyRevision, input.policyRevision),
      sql`${workContracts.decision}->>'effectivePolicyRevision' = ${input.effectivePolicyRevision}`,
      eq(workContracts.planRevisionId, input.planRevisionId), eq(workContracts.handoffInteractionId, input.interactionId),
      eq(issueThreadInteractions.kind, "request_confirmation"), eq(issueThreadInteractions.status, "accepted"),
      sql`${issueThreadInteractions.resolvedByUserId} is not null
        and ${issueThreadInteractions.payload}->'implementationHandoff'->>'assigneeAgentId' = ${input.agentId}
        and (${issueThreadInteractions.payload}->'implementationHandoff'->>'projectId') is not distinct from ${issues.projectId}::text
        and ${issueThreadInteractions.payload}->'target'->>'revisionId' = ${input.planRevisionId}
        and ${issueThreadInteractions.result}->>'outcome' = 'accepted'`,
    )).limit(1);
  return match && issueSourceRevision(match.issue) === input.sourceRevision ? match : null;
}

import { createHash } from "node:crypto";
import {
  companies, communicationPolicies, documentRevisions, documents, heartbeatRuns,
  issueDocuments, issues, issueThreadInteractions, projects, workContractHeads, workContracts,
  type Db,
} from "@paperclipai/db";
import { and, desc, eq, or } from "drizzle-orm";
import type { CommunicationRevisionStore } from "../application/revisions.js";
import { assertRevision, CommunicationFailure, type PolicyScope } from "../domain/revisions.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Audit = (tx: Transaction, input: {
  companyId: string;
  actorType: "user" | "agent";
  actorId: string;
  runId?: string | null;
  action: string;
  entityType: "communication_policy" | "work_contract";
  entityId: string;
  issueId?: string;
  details: { revision: number; mode?: "off" | "observe" | "enforce" };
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

export function createPostgresCommunicationStore(db: Db, audit: Audit): CommunicationRevisionStore {
  return {
    async readPolicy(companyId, scope) {
      const [row] = await db.select().from(communicationPolicies).where(policyScope(companyId, scope))
        .orderBy(desc(communicationPolicies.revision)).limit(1);
      return row ? policyRevision(row) : null;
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
        authorRunId, actor, idempotencyKey, body, decision, baseRevision } = input;
      const contentHash = createHash("sha256").update(JSON.stringify({
        sourceRevision, policyRevision, planRevisionId, handoffInteractionId, baseRevision, body, decision,
      })).digest("hex");
      return db.transaction(async (tx) => {
        await lockCompany(tx, companyId);
        const [issue] = await tx.select({ id: issues.id }).from(issues)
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

        const [plan] = await tx.select({ id: documents.id }).from(issueDocuments)
          .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
          .innerJoin(documentRevisions, eq(documents.latestRevisionId, documentRevisions.id))
          .where(and(
            eq(issueDocuments.companyId, companyId), eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, "plan"),
            eq(documents.companyId, companyId), eq(documentRevisions.companyId, companyId),
            eq(documents.id, documentRevisions.documentId), eq(documentRevisions.id, planRevisionId),
          )).for("no key update", { of: documents });
        if (!plan) throw new CommunicationFailure("revision_conflict", "The plan revision is no longer current");

        if (handoffInteractionId) {
          const [handoff] = await tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
            .where(and(
              eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, issueId),
              eq(issueThreadInteractions.id, handoffInteractionId), eq(issueThreadInteractions.kind, "request_confirmation"),
            )).for("key share");
          if (!handoff) throw new CommunicationFailure("subject_not_found", "Communication subject is unavailable");
        }
        if (authorRunId) {
          const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, authorRunId),
            or(eq(heartbeatRuns.issueId, issueId), eq(heartbeatRuns.nativeIssueId, issueId)),
          )).for("key share");
          if (!run) throw new CommunicationFailure("subject_not_found", "Communication subject is unavailable");
        }

        const headScope = and(eq(workContractHeads.companyId, companyId), eq(workContractHeads.issueId, issueId));
        const [head] = await tx.select({ revision: workContractHeads.revision }).from(workContractHeads).where(headScope);
        assertRevision(baseRevision, head?.revision ?? 0);
        const revision = baseRevision + 1;
        const [row] = await tx.insert(workContracts).values({
          companyId, issueId, revision, sourceRevision, policyRevision, planRevisionId, handoffInteractionId,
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

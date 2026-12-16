import {
  companies, communicationPolicies, issues, projects,
  type Db,
} from "@paperclipai/db";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { CommunicationRevisionStore } from "../application/revisions.js";
import { assertRevision, CommunicationFailure, type PolicyScope } from "../domain/revisions.js";


type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Audit = (tx: Transaction, input: {
  companyId: string;
  actorType: "user" | "agent";
  actorId: string;
  runId?: string | null;
  action: string;
  entityType: "communication_policy" | "issue";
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
      const { companyId, scope, baseRevision, actor, dictionary } = input;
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
          companyId, scopeType: scope.type, scopeId: scope.id, mode, settings, revision, dictionary,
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

  };
}

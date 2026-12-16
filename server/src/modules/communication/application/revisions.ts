import { type CommunicationPolicyV1, type CommunicationTaskPreferences } from "@paperclipai/shared";
import {
  CommunicationFailure, initialPolicy, normalizePolicy,
  type CommunicationActor, type PolicyScope, type PolicyValues,
} from "../domain/revisions.js";

import { restrictPolicy } from "../domain/planning.js";

export type SavePolicyRevision = PolicyValues & {
  companyId: string;
  scope: PolicyScope;
  baseRevision: number;
  actor: CommunicationActor;
};

type PolicyRevision = PolicyValues & { revision: number };
export interface CommunicationRevisionStore {
  readPolicy(companyId: string, scope: PolicyScope, revision?: number): Promise<PolicyRevision | null>;
  listPolicyHistory(companyId: string, scope: PolicyScope, beforeRevision?: number): Promise<Array<{ revision: number; mode: CommunicationPolicyV1["mode"]; createdAt: Date }>>;
  savePolicy(input: SavePolicyRevision): Promise<PolicyRevision>;
  saveTaskPreferences(input: { companyId: string; issueId: string; userId: string; preferences: CommunicationTaskPreferences | null }): Promise<void>;
}

export function createCommunicationRevisionCommands(store: CommunicationRevisionStore) {
  return {
    async readCompanyPolicy(companyId: string) {
      return await store.readPolicy(companyId, { type: "company", id: companyId }) ?? initialPolicy();
    },
    readPolicy: store.readPolicy,
    listPolicyHistory: store.listPolicyHistory,
    async resolvePolicy(companyId: string, scope: { projectId?: string | null; role?: string | null } = {}) {
      const company = await store.readPolicy(companyId, { type: "company", id: companyId }) ?? initialPolicy();
      const [project, role] = company.policy.mode === "off" ? [null, null] : await Promise.all([
        scope.projectId ? store.readPolicy(companyId, { type: "project", id: scope.projectId }) : null,
        scope.role ? store.readPolicy(companyId, { type: "role", id: scope.role }) : null,
      ]);
      const policy = [project, role].reduce((parent, entry) => entry ? restrictPolicy(parent, entry.policy) : parent, company.policy);
      return {
        policy,
        revision: company.revision,
        inheritance: { company: company.revision, project: project?.revision ?? null, role: role?.revision ?? null },
      };
    },
    async savePolicy(input: SavePolicyRevision) {
      return store.savePolicy({
        ...input,
        ...normalizePolicy(input),
      });
    },
    saveTaskPreferences: store.saveTaskPreferences,
  };
}

import { clarityRuProfile, decideCommunication, workContractV1Schema, type CommunicationFacts, type CommunicationPolicyV1, type CommunicationTaskPreferences, type WorkContractV1 } from "@paperclipai/shared";
import {
  CommunicationFailure, initialPolicy, normalizePolicy,
  type CommunicationActor, type PolicyScope, type PolicyValues,
} from "../domain/revisions.js";

import { communicationPolicyFingerprint, issueSourceRevision } from "./planning-identities.js";
import { issueCommunicationDecision, restrictPolicy } from "../domain/planning.js";

export type SavePolicyRevision = PolicyValues & {
  companyId: string;
  scope: PolicyScope;
  baseRevision: number;
  actor: CommunicationActor;
  instructionsHash: string;
};

export type SaveContractRevision = {
  companyId: string;
  issueId: string;
  sourceRevision: string;
  policyRevision: number;
  baseRevision: number;
  planRevisionId: string | null;
  publishPlan?: boolean;
  handoffInteractionId: string | null;
  authorRunId: string | null;
  actor: CommunicationActor;
  idempotencyKey: string;
  body: WorkContractV1;
  decision: ReturnType<typeof decideCommunication> & Partial<ReturnType<typeof issueCommunicationDecision>>
    & { effectivePolicyRevision?: string; assessedBy?: "user" | "agent" };
};

type PolicyRevision = PolicyValues & { revision: number; instructionsHash: string };
type ContractRevision = Omit<SaveContractRevision, "actor" | "baseRevision" | "idempotencyKey" | "planRevisionId" | "publishPlan"> & {
  revision: number;
  planRevisionId: string | null;
  contentHash: string;
  createdAt: Date;
};

export interface CommunicationRevisionStore {
  readPolicy(companyId: string, scope: PolicyScope, revision?: number): Promise<PolicyRevision | null>;
  listPolicyHistory(companyId: string, scope: PolicyScope, beforeRevision?: number): Promise<Array<{ revision: number; mode: CommunicationPolicyV1["mode"]; createdAt: Date }>>;
  savePolicy(input: SavePolicyRevision): Promise<PolicyRevision>;
  saveTaskPreferences(input: { companyId: string; issueId: string; userId: string; preferences: CommunicationTaskPreferences | null }): Promise<void>;
  readCurrentPlanRevision(companyId: string, issueId: string): Promise<string | null>;
  readContract(companyId: string, issueId: string): Promise<ContractRevision | null>;
  saveContract(input: SaveContractRevision): Promise<ContractRevision>;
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
        policyRevision: communicationPolicyFingerprint([company.revision, project ? scope.projectId ?? null : null, project?.revision ?? 0, role ? scope.role ?? null : null, role?.revision ?? 0]),
        instructionsHash: company.instructionsHash,
        inheritance: { company: company.revision, project: project?.revision ?? null, role: role?.revision ?? null },
      };
    },
    async savePolicy(input: Omit<SavePolicyRevision, "instructionsHash">) {
      return store.savePolicy({
        ...input,
        ...normalizePolicy(input),
        instructionsHash: clarityRuProfile.instructionsHash,
      });
    },
    readContract: store.readContract,
    saveTaskPreferences: store.saveTaskPreferences,
    async requiresApprovedPlan(
      issue: { companyId: string; id: string; title: string; description: string | null; priority: string; projectId: string | null },
      effective: { policy: CommunicationPolicyV1; revision: number; policyRevision: string },
    ) {
      if (effective.policy.mode !== "enforce") return false;
      const contract = await store.readContract(issue.companyId, issue.id);
      if (!contract || contract.decision.assessedBy !== "user" || !contract.planRevisionId ||
        contract.sourceRevision !== issueSourceRevision(issue) || contract.policyRevision !== effective.revision ||
        contract.decision.effectivePolicyRevision !== effective.policyRevision ||
        (contract.decision.level !== "simple" && contract.decision.level !== "medium")) return true;
      return contract.planRevisionId !== await store.readCurrentPlanRevision(issue.companyId, issue.id);
    },
    async saveContract(input: Omit<SaveContractRevision, "decision"> & { facts: CommunicationFacts; policy?: CommunicationPolicyV1; priority?: string; effectivePolicyRevision?: string }) {
      const parsed = workContractV1Schema.safeParse(input.body);
      if (!parsed.success) throw new CommunicationFailure("invalid_contract", "Invalid work contract");
      const { facts, policy, priority, effectivePolicyRevision, ...revision } = input;
      const decision = policy ? issueCommunicationDecision(priority ?? "medium", policy, facts) : decideCommunication(facts);
      return store.saveContract({
        ...revision, body: parsed.data, decision: effectivePolicyRevision ? { ...decision, effectivePolicyRevision, assessedBy: input.actor.type } : decision,
      });
    },
  };
}

import { clarityRuProfile, decideCommunication, workContractV1Schema, type CommunicationFacts, type WorkContractV1 } from "@paperclipai/shared";
import {
  CommunicationFailure, initialPolicy, normalizePolicy,
  type CommunicationActor, type PolicyScope, type PolicyValues,
} from "../domain/revisions.js";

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
  planRevisionId: string;
  handoffInteractionId: string | null;
  authorRunId: string | null;
  actor: CommunicationActor;
  idempotencyKey: string;
  body: WorkContractV1;
  decision: ReturnType<typeof decideCommunication>;
};

type PolicyRevision = PolicyValues & { revision: number; instructionsHash: string };
type ContractRevision = Omit<SaveContractRevision, "actor" | "baseRevision" | "idempotencyKey" | "planRevisionId"> & {
  revision: number;
  planRevisionId: string | null;
  contentHash: string;
  createdAt: Date;
};

export interface CommunicationRevisionStore {
  readPolicy(companyId: string, scope: PolicyScope): Promise<PolicyRevision | null>;
  savePolicy(input: SavePolicyRevision): Promise<PolicyRevision>;
  readContract(companyId: string, issueId: string): Promise<ContractRevision | null>;
  saveContract(input: SaveContractRevision): Promise<ContractRevision>;
}

export function createCommunicationRevisionCommands(store: CommunicationRevisionStore) {
  return {
    async readCompanyPolicy(companyId: string) {
      return await store.readPolicy(companyId, { type: "company", id: companyId }) ?? initialPolicy();
    },
    readPolicy: store.readPolicy,
    async savePolicy(input: Omit<SavePolicyRevision, "instructionsHash">) {
      return store.savePolicy({
        ...input,
        ...normalizePolicy(input),
        instructionsHash: clarityRuProfile.instructionsHash,
      });
    },
    readContract: store.readContract,
    async saveContract(input: Omit<SaveContractRevision, "decision"> & { facts: CommunicationFacts }) {
      const parsed = workContractV1Schema.safeParse(input.body);
      if (!parsed.success) throw new CommunicationFailure("invalid_contract", "Invalid work contract");
      const { facts, ...revision } = input;
      return store.saveContract({
        ...revision, body: parsed.data, decision: decideCommunication(facts),
      });
    },
  };
}

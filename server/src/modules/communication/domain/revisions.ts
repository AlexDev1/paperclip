import {
  AGENT_ROLES,
  clarityRuProfile,
  communicationDictionarySchema,
  communicationPolicyV1Schema,
  defaultCommunicationPolicy,
  type CommunicationDictionary,
  type CommunicationErrorCode,
  type CommunicationPolicyV1,
} from "@paperclipai/shared";

export type PolicyScope = { type: "company" | "project" | "role"; id: string };
export type CommunicationActor = { type: "user" | "agent"; id: string };
export type PolicyValues = { policy: CommunicationPolicyV1; dictionary: CommunicationDictionary };

export class CommunicationFailure extends Error {
  constructor(readonly code: CommunicationErrorCode, message: string) {
    super(message);
    this.name = "CommunicationFailure";
  }
}

export function normalizePolicy(values: PolicyValues & { scope: PolicyScope }): PolicyValues {
  if (values.scope.type === "role" && !AGENT_ROLES.some((role) => role === values.scope.id)) {
    throw new CommunicationFailure("invalid_contract", "Unknown communication role");
  }
  const policy = communicationPolicyV1Schema.safeParse(values.policy);
  const dictionary = communicationDictionarySchema.safeParse(values.dictionary);
  if (!policy.success || !dictionary.success) {
    throw new CommunicationFailure("invalid_contract", "Invalid communication policy");
  }
  return { policy: policy.data, dictionary: dictionary.data };
}

export function initialPolicy() {
  return {
    policy: defaultCommunicationPolicy,
    dictionary: [] as CommunicationDictionary,
    revision: 0,
    instructionsHash: clarityRuProfile.instructionsHash,
  };
}

export function assertRevision(expected: number, current: number) {
  if (expected !== current) {
    throw new CommunicationFailure("revision_conflict", "The communication revision changed");
  }
}

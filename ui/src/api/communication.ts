import type {
  CommunicationDictionary, CommunicationFacts, CommunicationPolicyV1, CommunicationTaskPreferences,
  WorkContractV1, communicationReportKinds, communicationReportStates, decideCommunication, measureClarity,
} from "@paperclipai/shared";
import { api } from "./client";

export type PolicyDraft = { policy: CommunicationPolicyV1; dictionary: CommunicationDictionary };
type PolicyScope = { type: "company" | "project"; id: string };
export type PolicySnapshot = { policy: CommunicationPolicyV1 | null; dictionary: CommunicationDictionary; revision: number };
export type EffectivePolicy = {
  policy: CommunicationPolicyV1;
  revision: number;
  policyRevision: string;
  inheritance: { company: number; project: number | null; role: number | null };
};
export type CommunicationReportRow = {
  id: string;
  revision: number;
  kind: (typeof communicationReportKinds)[number];
  state: (typeof communicationReportStates)[number];
  runId: string | null;
  author?: { type: string; id: string } | null;
  createdAt: string;
  htmlAvailable: boolean;
  summaryText: string;
};
type Decision = ReturnType<typeof decideCommunication> & {
  factors?: Array<"multiComponent" | "dependency" | "uncertainty" | "verification" | "transition">;
  risk?: CommunicationFacts["risk"];
  floor?: CommunicationFacts["floor"];
  phaseFloor?: CommunicationFacts["phaseFloor"];
  provisional?: boolean;
};
export type TaskCommunication = EffectivePolicy & {
  decision: Decision;
  preferences: CommunicationTaskPreferences | null;
  plan: { documentId: string; revisionId: string; revisionNumber: number } | null;
  contract: { revision: number; body: WorkContractV1 } | null;
  reports: CommunicationReportRow[];
};
const path = (companyId: string) => "/companies/" + companyId + "/communication-policy";
const subject = (taskId: string, conversation: boolean) => "/" + (conversation ? "conversations" : "issues") + "/" + taskId;
const report = (id: string, reportId: string, conversation: boolean) => subject(id, conversation) + "/reports/" + reportId;

function scopeQuery(scope: PolicyScope, additional?: Record<string, string>) {
  return new URLSearchParams({ scope: scope.type, scopeId: scope.id, ...additional });
}

export const communicationApi = {
  current: (companyId: string, scope: PolicyScope, revision?: number) =>
    api.get<PolicySnapshot>(path(companyId) + "?" + scopeQuery(scope, revision ? { revision: String(revision) } : undefined)),
  history: (companyId: string, scope: PolicyScope, before?: number) =>
    api.get<Array<{ revision: number; mode: CommunicationPolicyV1["mode"]; createdAt: string }>>(
      path(companyId) + "/history?" + scopeQuery(scope, before ? { before: String(before) } : undefined),
    ),
  save: (companyId: string, scope: PolicyScope, draft: PolicyDraft, revision: number) =>
    api.put<PolicySnapshot>(path(companyId), { ...draft, scope }, { headers: { "If-Match": JSON.stringify(String(revision)) } }),
  evaluate: (companyId: string, input: { facts: CommunicationFacts; projectId?: string; example: string; draft: PolicyDraft }) =>
    api.post<EffectivePolicy & { decision: Decision; clarity: ReturnType<typeof measureClarity> | null }>(path(companyId) + "/evaluate", input),
  agent: (id: string) =>
    api.get<EffectivePolicy & { basePolicy: CommunicationPolicyV1; role: string }>("/agents/" + id + "/communication-policy"),
  task: (id: string, conversation = false) => api.get<TaskCommunication>(subject(id, conversation) + "/communication"),
  preferences: (id: string, preferences: CommunicationTaskPreferences | null) =>
    api.put<{ preferences: CommunicationTaskPreferences | null }>(subject(id, false) + "/communication/preferences", { preferences }),
  status: (id: string, reportId: string, conversation: boolean) =>
    api.get<{ fallbackMarkdown?: string | null }>(report(id, reportId, conversation)),
  retry: (id: string, reportId: string, conversation: boolean) =>
    api.post(report(id, reportId, conversation) + "/retry", {}),
  asset: (id: string, reportId: string, conversation: boolean, operation: "preview" | "download") =>
    "/api" + report(id, reportId, conversation) + "/" + operation,
};

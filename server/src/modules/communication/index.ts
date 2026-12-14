import { createCommunicationChatPublication } from "./application/chat-publication.js";
import { agents, type Db, type issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { applyCommunicationTaskPreferences, communicationFactsSchema, workContractV1Schema, submitCommunicationReportSchema } from "@paperclipai/shared";
import { z } from "zod";
import { documentService } from "../../services/documents.js";
import { cleanupStorageFailure } from "../../storage/failure-cleanup.js";
import type { StorageService } from "../../storage/types.js";
import { createRunSecretRedactionRegistry } from "../../services/run-secret-redaction.js";
import { redactSensitiveText } from "../../redaction.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../services/delivery-work-notifications.js";
import { createPostgresReportStore, reportStatus } from "./adapters/report-postgres.js";
import { createCommunicationRenderWorker, reportAssetNamespace, reportSubject } from "./application/reports.js";
import { persistActivity } from "../../services/activity-log.js";
import { createPostgresCommunicationStore, findCommunicationExecutionBinding } from "./adapters/postgres.js";
import { createCommunicationRevisionCommands } from "./application/revisions.js";
import { issueCommunicationDecision } from "./domain/planning.js";
import { issueSourceRevision } from "./application/planning-identities.js";
import { CommunicationFailure } from "./domain/revisions.js";

export { CommunicationFailure, type CommunicationActor, type PolicyScope } from "./domain/revisions.js";

export { linkCommunicationHandoff } from "./adapters/postgres.js";
export { isPlanningRequestAllowed } from "./domain/planning-request.js";
export { issueSourceRevision } from "./application/planning-identities.js";
export { communicationInstructions, issueCommunicationDecision, restrictPolicy } from "./domain/planning.js";

export function createCommunication(db: Db) {
  return createCommunicationRevisionCommands(createPostgresCommunicationStore(db, async (tx, activity) => {
    await persistActivity(tx as unknown as Db, activity);
  }, async (tx, contract, body) => {
    const transactionDb = tx as unknown as Db;
    const author = contract.actor;
    const result = await documentService(transactionDb).upsertIssueDocument({
      issueId: contract.issueId, key: "plan", format: "markdown", body,
      baseRevisionId: contract.planRevisionId, changeSummary: "Communication contract",
      createdByAgentId: author.type === "agent" ? author.id : null,
      createdByUserId: author.type === "user" ? author.id : null,
      createdByRunId: contract.authorRunId,
      lockedDocumentStrategy: "conflict",
    });
    await persistActivity(transactionDb, {
      companyId: contract.companyId, actorType: author.type, actorId: author.id, runId: contract.authorRunId,
      action: result.created ? "issue.document_created" : "issue.document_updated",
      entityType: "issue", entityId: contract.issueId, issueId: contract.issueId,
      details: { key: "plan", documentId: result.document.id, revisionNumber: result.document.latestRevisionNumber },
    });
    return result.document.latestRevisionId;
  }));
}

export async function hasCommunicationExecutionAuthority(
  db: Db, input: Parameters<typeof findCommunicationExecutionBinding>[1],
) {
  const binding = await findCommunicationExecutionBinding(db, input);
  if (!binding) return false;
  const effective = await createCommunication(db).resolvePolicy(input.companyId, {
    projectId: binding.issue.projectId, role: binding.role,
  });
  return effective.policy.mode === "enforce" && effective.policyRevision === input.effectivePolicyRevision;
}

export { reportStatus } from "./adapters/report-postgres.js";
export { reportAssetNamespace, reportSubject } from "./application/reports.js";

export function createCommunicationReports(db: Db) {
  return createPostgresReportStore(db, async (tx, subject, actor, action, report) => {
    await persistActivity(tx as unknown as Db, {
      companyId: subject.companyId, actorType: actor.type, actorId: actor.id, runId: actor.runId,
      action, entityType: "communication_report", entityId: report.id, issueId: subject.subjectId,
      details: { kind: report.kind, revision: report.revision },
    });
  }, (tx, id) => notifyDeliveryWork(tx, DELIVERY_QUEUES.communicationReports, id), async (companyId, runId) => {
    if (!runId) return redactSensitiveText;
    const redactRunSecret = await createRunSecretRedactionRegistry(db).redactorForRun(companyId, runId);
    return (value) => redactSensitiveText(redactRunSecret(value));
  });
}

export function communicationChatPublication(db: Db) {
  const policy = createCommunication(db);
  const reports = createCommunicationReports(db);
  return createCommunicationChatPublication({
    async resolvePolicy(issue, agentId) {
      const [agent] = await db.select({ role: agents.role }).from(agents)
        .where(and(eq(agents.companyId, issue.companyId), eq(agents.id, agentId)));
      return (await policy.resolvePolicy(issue.companyId, { projectId: issue.projectId, role: agent?.role ?? null })).policy;
    },
    hasFinalReport: reports.hasFinalReport,
    submit: reports.submit,
  });
}

export function communicationReportWorker(db: Db, storage: StorageService) {
  return createCommunicationRenderWorker(createCommunicationReports(db), (input) => storage.putFile({
    ...input, namespace: reportAssetNamespace, contentType: "text/html", originalFilename: "report.html",
  }), (companyId, key) => cleanupStorageFailure((signal) => storage.deleteObject(companyId, key, { signal })));
}

const communicationKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u);
export const communicationPlanSubmissionSchema = z.strictObject({
  baseContractRevision: z.number().int().min(0).max(2147483646),
  basePlanRevisionId: z.string().guid().nullable(),
  contract: workContractV1Schema,
  facts: communicationFactsSchema,
});
export const runCommunicationPlanSchema = communicationPlanSubmissionSchema.extend({ idempotencyKey: communicationKeySchema });
export const runCommunicationReportSchema = submitCommunicationReportSchema.extend({ idempotencyKey: communicationKeySchema });
export const runCommunicationStatusSchema = z.strictObject({ reportId: z.string().guid() });

export function communicationOperations(db: Db) {
  const communication = createCommunication(db);
  const reports = createCommunicationReports(db);
  type Issue = Pick<typeof issues.$inferSelect, "id" | "companyId" | "title" | "priority" | "description" |
    "projectId" | "conversationAgentId" | "conversationUserId" | "communicationPreferences">;
  type Actor = { type: "agent" | "user"; id: string; runId: string | null };
  const policy = (issue: Issue, role: string | null) => communication.resolvePolicy(issue.companyId, { projectId: issue.projectId, role });
  const requireEnabled = (mode: string) => {
    if (mode === "off") throw new CommunicationFailure("policy_denied", "Communication is disabled");
  };
  function urls(issue: Issue, reportId: string) {
    const { subjectKind } = reportSubject(issue);
    return `/api/${subjectKind}s/${issue.id}/reports/${reportId}`;
  }
  return {
    async read(issue: Issue, role: string | null) {
      const subject = reportSubject(issue);
      const effective = await policy(issue, role);
      const contract = subject.subjectKind === "issue" ? await communication.readContract(issue.companyId, issue.id) : null;
      const plan = subject.subjectKind === "issue" ? await documentService(db).getIssueDocumentByKey(issue.id, "plan") : null;
      const current = contract?.sourceRevision === issueSourceRevision(issue) &&
        contract.policyRevision === effective.revision && contract.planRevisionId === plan?.latestRevisionId ? contract : null;
      return {
        subject: subject.subjectKind, ...effective,
        preferences: issue.communicationPreferences ?? null,
        decision: applyCommunicationTaskPreferences(
          current?.decision ?? issueCommunicationDecision(issue.priority, effective.policy), issue.communicationPreferences,
        ),
        plan: plan ? { documentId: plan.id, revisionId: plan.latestRevisionId, revisionNumber: plan.latestRevisionNumber } : null,
        contract: current ? { revision: current.revision, body: current.body, planRevisionId: current.planRevisionId,
          handoffInteractionId: current.handoffInteractionId } : null,
        reports: await reports.list(subject),
      };
    },
    async submitPlan(issue: Issue, role: string | null, actor: Actor, input: z.infer<typeof runCommunicationPlanSchema>) {
      if (issue.conversationAgentId) throw new CommunicationFailure("subject_not_found", "A work contract requires a task");
      const effective = await policy(issue, role);
      requireEnabled(effective.policy.mode);
      const result = await communication.saveContract({
        companyId: issue.companyId, issueId: issue.id, sourceRevision: issueSourceRevision(issue),
        policyRevision: effective.revision, baseRevision: input.baseContractRevision, planRevisionId: input.basePlanRevisionId,
        publishPlan: true, handoffInteractionId: null, authorRunId: actor.runId,
        actor: { type: actor.type, id: actor.id }, idempotencyKey: input.idempotencyKey, body: input.contract, facts: input.facts,
        policy: effective.policy, priority: issue.priority, effectivePolicyRevision: effective.policyRevision,
      });
      return { revision: result.revision, planRevisionId: result.planRevisionId,
        decision: applyCommunicationTaskPreferences(result.decision, issue.communicationPreferences), state: "published" };
    },
    async submitReport(issue: Issue, role: string | null, actor: Actor, { idempotencyKey, ...input }: z.infer<typeof runCommunicationReportSchema>) {
      const effective = await policy(issue, role);
      requireEnabled(effective.policy.mode);
      const contract = !issue.conversationAgentId && input.contractRevision !== null
        ? await communication.readContract(issue.companyId, issue.id) : null;
      const requirements = contract?.revision === input.contractRevision && effective.policy.mode === "enforce" ? contract.decision : null;
      const preferences = issue.communicationPreferences;
      if (preferences?.format !== "text") {
        const blocks = input.payload.chunks.flatMap((chunk) => chunk.blocks);
        if (((preferences?.askVisual || requirements?.visual) && !blocks.some((block) => block.type === "graph")) ||
          (requirements?.chart && !blocks.some((block) => block.type === "series"))) {
          throw new CommunicationFailure("missing_visual", "The report is missing a required diagram or chart");
        }
      }
      const { id: reportId, revision, state } = await reports.submit(reportSubject(issue), actor, idempotencyKey, input);
      return { reportId, revision, state, statusUrl: urls(issue, reportId) };
    },
    async status(issue: Issue, reportId: string) {
      const report = await reports.get(reportSubject(issue), reportId);
      if (!report) throw new CommunicationFailure("subject_not_found", "Report is unavailable");
      const status = reportStatus(report, report.state === "failed" || report.state === "superseded" || (report.state === "published" && !report.htmlAssetId));
      const url = urls(issue, report.id);
      return { reportId, ...status, statusUrl: url, previewUrl: status.htmlAvailable ? `${url}/preview` : null,
        downloadUrl: status.htmlAvailable ? `${url}/download` : null };
    },
  };
}

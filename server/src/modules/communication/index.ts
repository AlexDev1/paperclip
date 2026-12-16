import { createCommunicationChatPublication } from "./application/chat-publication.js";
import { agents, type Db, type issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { applyCommunicationTaskPreferences, submitCommunicationReportSchema } from "@paperclipai/shared";
import { z } from "zod";
import { cleanupStorageFailure } from "../../storage/failure-cleanup.js";
import type { StorageService } from "../../storage/types.js";
import { createRunSecretRedactionRegistry } from "../../services/run-secret-redaction.js";
import { redactSensitiveText } from "../../redaction.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../services/delivery-work-notifications.js";
import { createPostgresReportStore, reportStatus } from "./adapters/report-postgres.js";
import { createCommunicationRenderWorker, reportAssetNamespace, reportSubject } from "./application/reports.js";
import { persistActivity } from "../../services/activity-log.js";
import { createPostgresCommunicationStore } from "./adapters/postgres.js";
import { createCommunicationRevisionCommands } from "./application/revisions.js";
import { issueCommunicationDecision } from "./domain/planning.js";
import { CommunicationFailure } from "./domain/revisions.js";

export { CommunicationFailure, type CommunicationActor, type PolicyScope } from "./domain/revisions.js";

export { issueCommunicationDecision, restrictPolicy } from "./domain/planning.js";

export function createCommunication(db: Db) {
  return createCommunicationRevisionCommands(createPostgresCommunicationStore(db, async (tx, activity) => {
    await persistActivity(tx as unknown as Db, activity);
  }));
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
      return {
        subject: subject.subjectKind, ...effective,
        preferences: issue.communicationPreferences ?? null,
        decision: applyCommunicationTaskPreferences(
          issueCommunicationDecision(issue.priority, effective.policy), issue.communicationPreferences,
        ),
        reports: await reports.list(subject),
      };
    },
    async submitReport(issue: Issue, role: string | null, actor: Actor, { idempotencyKey, ...input }: z.infer<typeof runCommunicationReportSchema>) {
      const effective = await policy(issue, role);
      requireEnabled(effective.policy.mode);
      const preferences = issue.communicationPreferences;
      if (effective.policy.mode === "enforce" && preferences?.format === "automatic" && preferences.askVisual) {
        const blocks = input.payload.chunks.flatMap((chunk) => chunk.blocks);
        if (!blocks.some((block) => block.type === "graph")) {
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

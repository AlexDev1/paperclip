import {
  activityLog, assets, communicationDeliveryOutbox as outbox, communicationReports as reports,
  heartbeatRuns, issues, workContractHeads, type Db,
} from "@paperclipai/db";
import { and, asc, desc, eq, gt, inArray, lte, notInArray, or, sql } from "drizzle-orm";
import { reportContentHash, reportDigest, reportRenderChannel, reportSubject, type ReportSubject, type ReportSubmission } from "../application/reports.js";
import { boundRunIssueIdSql } from "../../../services/run-task-binding.js";
import { CommunicationFailure } from "../domain/revisions.js";
import { reportForAudience, reportMarkdown, reportTemplateVersion } from "../domain/renderer.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Query = Db | Transaction;
type Report = typeof reports.$inferSelect;
type Row = typeof outbox.$inferSelect;
type Lease = Pick<Row, "id" | "companyId" | "reportId" | "attempts"> & { leaseUntil: Date; previousObjectKey: string | null };
type Actor = { type: "user" | "agent" | "system"; id: string; runId: string | null };
type Activity = (tx: Transaction, subject: ReportSubject, actor: Actor, action: string, report: Report) => Promise<void>;

const identity = (subject: ReportSubject) => and(eq(reports.companyId, subject.companyId),
  eq(reports.subjectKind, subject.subjectKind), eq(reports.subjectId, subject.subjectId), eq(reports.audienceHash, subject.audienceHash));
const leaseIdentity = (lease: Lease) => and(eq(outbox.id, lease.id), eq(outbox.companyId, lease.companyId),
  eq(outbox.reportId, lease.reportId), eq(outbox.state, "leased"), eq(outbox.attempts, lease.attempts),
  eq(outbox.leaseUntil, lease.leaseUntil));
const eligible = (now: Date) => and(eq(outbox.channel, reportRenderChannel), or(
  and(eq(outbox.state, "pending"), lte(outbox.nextAttemptAt, now)),
  and(eq(outbox.state, "leased"), lte(outbox.leaseUntil, now)),
));

export function reportStatus(report: Report, includeFallback = true) {
  return {
    id: report.id, logicalResponseId: report.logicalResponseId, revision: report.revision, kind: report.kind,
    contractRevision: report.contractRevision, state: report.state, errorCode: report.errorCode,
    summaryText: report.summaryText, createdAt: report.createdAt, publishedAt: report.publishedAt,
    htmlAvailable: report.state === "published" && !!report.htmlAssetId,
    ...(includeFallback ? { fallbackMarkdown: report.fallbackMarkdown } : {}),
  };
}

async function loadReport(db: Query, companyId: string, reportId: string) {
  const [report] = await db.select().from(reports).where(and(eq(reports.companyId, companyId), eq(reports.id, reportId)));
  return report ?? null;
}

async function checkSubject(db: Query, subject: ReportSubject, lock = false) {
  const query = db.select().from(issues).where(and(eq(issues.companyId, subject.companyId), eq(issues.id, subject.subjectId)));
  const [issue] = lock ? await query.for("update") : await query;
  if (!issue) return null;
  const current = reportSubject(issue);
  return current.subjectKind === subject.subjectKind && current.audienceHash === subject.audienceHash ? issue : null;
}

export function createPostgresReportStore(
  db: Db,
  audit: Activity,
  signal: (tx: Transaction, id: string) => Promise<void>,
  createRedactor: (companyId: string, runId: string | null) => Promise<(value: string) => string>,
) {
  return {
    async submit(subject: ReportSubject, actor: Actor, key: string, input: ReportSubmission) {
      return db.transaction(async (tx) => {
        const issue = await checkSubject(tx, subject, true);
        if (!issue) throw new CommunicationFailure("subject_not_found", "Report subject is unavailable");
        if (actor.type === "agent") {
          const [run] = actor.runId ? await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
            eq(heartbeatRuns.id, actor.runId), eq(heartbeatRuns.companyId, subject.companyId), eq(heartbeatRuns.agentId, actor.id),
            eq(boundRunIssueIdSql(), issue.id),
          )) : [];
          if (!run) throw new CommunicationFailure("policy_denied", "A run on the report subject is required");
        }
        const idempotencyKey = `${key}|${reportDigest(JSON.stringify(input))}`;
        const [saved] = await tx.select().from(reports).where(and(identity(subject),
          eq(sql<string>`split_part(${reports.idempotencyKey}, '|', 1)`, key)));
        if (saved) {
          if (saved.idempotencyKey !== idempotencyKey) {
            throw new CommunicationFailure("key_reused", "Idempotency-Key already belongs to another report submission");
          }
          return reportStatus(saved);
        }
        const [previous] = await tx.select({ revision: reports.revision }).from(reports)
          .where(and(identity(subject), eq(reports.logicalResponseId, input.logicalResponseId)))
          .orderBy(desc(reports.revision)).limit(1);
        if ((previous?.revision ?? 0) !== input.baseRevision) {
          throw new CommunicationFailure("revision_conflict", "Report revision changed");
        }
        if (input.contractRevision !== null) {
          const [contract] = await tx.select({ revision: workContractHeads.revision }).from(workContractHeads)
            .where(and(eq(workContractHeads.companyId, subject.companyId), eq(workContractHeads.issueId, subject.subjectId)));
          if (contract?.revision !== input.contractRevision) throw new CommunicationFailure("revision_conflict", "Contract revision changed");
        }
        const redact = await createRedactor(subject.companyId, actor.runId);
        const safePayload = reportForAudience(input.payload, redact, subject.subjectKind === "issue" ? issue.id : null);
        const contentHash = reportContentHash(safePayload);
        const preference = issue.communicationPreferences;
        const textOnly = preference?.format === "text";
        const [report] = await tx.insert(reports).values({
          ...subject, logicalResponseId: input.logicalResponseId, revision: input.baseRevision + 1,
          kind: input.kind, runId: actor.runId, contractRevision: input.contractRevision, templateVersion: reportTemplateVersion,
          inputChunksJson: safePayload, contentHash, idempotencyKey, summaryText: safePayload.summary,
          fallbackMarkdown: reportMarkdown(safePayload, input.kind, textOnly ? redact(preference.reason) : undefined),
          state: textOnly ? "published" : "queued", publishedAt: textOnly ? new Date() : null,
        }).returning();
        if (!textOnly) {
          await tx.insert(outbox).values({
            companyId: subject.companyId, reportId: report.id, channel: reportRenderChannel,
            recipientScope: subject.audienceHash, dedupKey: `html:${report.id}`,
          });
          await signal(tx, report.id);
        }
        await audit(tx, subject, actor, "communication.report_submitted", report);
        return reportStatus(report);
      });
    },

    async hasFinalReport(subject: ReportSubject, runId: string) {
      const [row] = await db.select({ id: reports.id }).from(reports).where(and(
        identity(subject), eq(reports.runId, runId), eq(reports.kind, "final"),
        notInArray(reports.state, ["failed", "superseded"]),
      )).limit(1);
      return !!row;
    },

    async list(subject: ReportSubject) {
      const rows = await db.select({
        id: reports.id, logicalResponseId: reports.logicalResponseId, revision: reports.revision, kind: reports.kind,
        state: reports.state, errorCode: reports.errorCode, summaryText: reports.summaryText, createdAt: reports.createdAt,
        publishedAt: reports.publishedAt, contractRevision: reports.contractRevision, htmlAssetId: reports.htmlAssetId, runId: reports.runId,
      }).from(reports).where(identity(subject)).orderBy(desc(reports.createdAt), desc(reports.id)).limit(50);
      const ids = rows.map(({ id }) => id);
      const authors = ids.length ? await db.select({
        reportId: activityLog.entityId, id: activityLog.actorId, type: activityLog.actorType,
      }).from(activityLog).where(and(
        eq(activityLog.companyId, subject.companyId), eq(activityLog.entityType, "communication_report"),
        eq(activityLog.action, "communication.report_submitted"), inArray(activityLog.entityId, ids),
      )) : [];
      const authorsByReport = new Map(authors.map(({ reportId, ...author }) => [reportId, author]));
      return rows.map((row) => {
        const { htmlAssetId, ...status } = row;
        return { ...status, author: authorsByReport.get(row.id) ?? null, htmlAvailable: row.state === "published" && !!htmlAssetId };
      });
    },

    async get(subject: ReportSubject, id: string) {
      const [report] = await db.select().from(reports).where(and(identity(subject), eq(reports.id, id)));
      return report ?? null;
    },

    async getAsset(subject: ReportSubject, report: Report) {
      if (report.state !== "published" || !report.htmlAssetId) return null;
      const [asset] = await db.select().from(assets).where(and(eq(assets.companyId, subject.companyId), eq(assets.id, report.htmlAssetId)));
      return asset ?? null;
    },

    async retry(subject: ReportSubject, actor: Actor, id: string) {
      return db.transaction(async (tx) => {
        if (!await checkSubject(tx, subject, true)) throw new CommunicationFailure("subject_not_found", "Report subject is unavailable");
        const [delivery] = await tx.select().from(outbox).where(and(eq(outbox.companyId, subject.companyId),
          eq(outbox.reportId, id), eq(outbox.channel, reportRenderChannel))).for("update");
        const [report] = await tx.select().from(reports).where(and(identity(subject), eq(reports.id, id)));
        if (!report) throw new CommunicationFailure("subject_not_found", "Report is unavailable");
        if (report.state !== "failed" || delivery?.state !== "failed") return reportStatus(report);
        await tx.update(outbox).set({ attempts: 0, nextAttemptAt: new Date(), leaseUntil: null, state: "pending" })
          .where(and(eq(outbox.id, delivery.id), eq(outbox.companyId, subject.companyId)));
        const [updated] = await tx.update(reports).set({ state: "queued", errorCode: null })
          .where(and(identity(subject), eq(reports.id, id))).returning();
        await audit(tx, subject, actor, "communication.report_retry_requested", updated);
        await signal(tx, id);
        return reportStatus(updated);
      });
    },

    async claim(now: Date): Promise<Lease | null> {
      return db.transaction(async (tx) => {
        const due = sql`case when ${outbox.state} = 'leased' then ${outbox.leaseUntil} else ${outbox.nextAttemptAt} end`;
        const [row] = await tx.select().from(outbox).where(eligible(now)).orderBy(asc(due), asc(outbox.id))
          .limit(1).for("update", { skipLocked: true });
        if (!row) return null;
        const leaseUntil = new Date(now.getTime() + 60_000);
        const attempts = row.attempts + 1;
        await tx.update(outbox).set({ leaseUntil, attempts, state: "leased" })
          .where(and(eq(outbox.id, row.id), eq(outbox.companyId, row.companyId)));
        await tx.update(reports).set({ state: "rendering" }).where(and(eq(reports.companyId, row.companyId), eq(reports.id, row.reportId)));
        return {
          id: row.id, companyId: row.companyId, reportId: row.reportId, attempts, leaseUntil,
          previousObjectKey: row.externalReceipt,
        };
      });
    },

    async reserveArtifact(lease: Lease, objectKey: string) {
      const updated = await db.update(outbox).set({ externalReceipt: objectKey })
        .where(and(leaseIdentity(lease), gt(outbox.leaseUntil, new Date()))).returning({ id: outbox.id });
      return updated.length > 0;
    },

    async load(lease: Lease) {
      const report = await loadReport(db, lease.companyId, lease.reportId);
      return report && await checkSubject(db, report) ? report : null;
    },

    async finish(lease: Lease, result: { artifact: Omit<typeof assets.$inferInsert, "companyId"> } | { retryAt: Date | null } | { abandoned: true }) {
      return db.transaction(async (tx) => {
        const report = await loadReport(tx, lease.companyId, lease.reportId);
        if (!report) return false;
        const subject = await checkSubject(tx, report, true);
        const [delivery] = await tx.select().from(outbox).where(leaseIdentity(lease)).for("update");
        if (!delivery) return false;
        const [newer] = await tx.select({ id: reports.id }).from(reports).where(and(identity(report),
          eq(reports.logicalResponseId, report.logicalResponseId), gt(reports.revision, report.revision))).limit(1);
        const [contract] = report.contractRevision === null ? [] : await tx.select({ revision: workContractHeads.revision })
          .from(workContractHeads).where(and(eq(workContractHeads.companyId, report.companyId), eq(workContractHeads.issueId, report.subjectId)));
        const obsolete = newer || (report.contractRevision !== null && report.contractRevision !== contract?.revision);
        const actor = { type: "system", id: "communication", runId: null } as const;
        if (!subject || obsolete || "abandoned" in result) {
          await tx.update(outbox).set({ state: "failed", leaseUntil: null }).where(leaseIdentity(lease));
          await tx.update(reports).set({ state: "superseded" }).where(and(eq(reports.companyId, report.companyId), eq(reports.id, report.id)));
          if (subject) await audit(tx, report, actor, "communication.report_superseded", report);
          return false;
        }
        if (subject.communicationPreferences?.format === "text") {
          const redact = await createRedactor(report.companyId, null);
          const fallbackMarkdown = reportMarkdown(report.inputChunksJson, report.kind, redact(subject.communicationPreferences.reason));
          await tx.update(outbox).set({ state: "delivered", leaseUntil: null, externalReceipt: null }).where(leaseIdentity(lease));
          await tx.update(reports).set({ state: "published", fallbackMarkdown, errorCode: null, publishedAt: new Date() })
            .where(and(eq(reports.companyId, report.companyId), eq(reports.id, report.id)));
          await audit(tx, report, actor, "communication.report_published", report);
          return false;
        }
        if ("artifact" in result) {
          const [asset] = await tx.insert(assets).values({ ...result.artifact, companyId: report.companyId })
            .onConflictDoNothing({ target: [assets.companyId, assets.objectKey] }).returning();
          const existing = asset ?? (await tx.select().from(assets).where(and(eq(assets.companyId, report.companyId),
            eq(assets.objectKey, result.artifact.objectKey))))[0];
          await tx.update(reports).set({ htmlAssetId: existing.id, state: "published", errorCode: null, publishedAt: new Date() })
            .where(and(eq(reports.companyId, report.companyId), eq(reports.id, report.id)));
          await tx.update(outbox).set({ state: "delivered", leaseUntil: null, externalReceipt: existing.id }).where(leaseIdentity(lease));
          await audit(tx, report, actor, "communication.report_published", report);
          return true;
        }
        const retry = result.retryAt;
        await tx.update(outbox).set({ state: retry ? "pending" : "failed", leaseUntil: null,
          ...(retry ? { nextAttemptAt: retry } : {}) }).where(leaseIdentity(lease));
        await tx.update(reports).set({ state: retry ? "retry_wait" : "failed", errorCode: "renderer_unavailable" })
          .where(and(eq(reports.companyId, report.companyId), eq(reports.id, report.id)));
        await audit(tx, report, actor, retry ? "communication.report_retry_scheduled" : "communication.report_render_failed", report);
        if (retry) await signal(tx, report.id);
        return false;
      });
    },

    async nextDue() {
      const [{ next }] = await db.select({
        next: sql<unknown>`min(case when ${outbox.state} = 'leased' then ${outbox.leaseUntil} else ${outbox.nextAttemptAt} end)`,
      }).from(outbox).where(and(eq(outbox.channel, reportRenderChannel), or(eq(outbox.state, "pending"), eq(outbox.state, "leased"))));
      return next ? new Date(next as string | Date) : null;
    },
  };
}

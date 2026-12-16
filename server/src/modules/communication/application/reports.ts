import { createHash, randomUUID } from "node:crypto";
import { communicationReportV1Schema, type CommunicationReportV1, type submitCommunicationReportSchema } from "@paperclipai/shared";
import type { z } from "zod";
import { renderCommunicationReport, reportTemplateVersion } from "../domain/renderer.js";

export const reportAssetNamespace = "communication-reports";
export const reportRenderChannel = "html";
export type ReportSubmission = z.infer<typeof submitCommunicationReportSchema>;
export type ReportSubject = {
  companyId: string;
  subjectKind: "issue" | "conversation";
  subjectId: string;
  audienceHash: string;
};

export const reportDigest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export function reportContentHash(report: CommunicationReportV1) {
  return reportDigest(JSON.stringify({
    ...report, templateVersion: reportTemplateVersion,
    chunks: report.chunks.map((chunk) => reportDigest(JSON.stringify(chunk))),
  }));
}

export function renderStoredCommunicationReport(
  report: CommunicationReportV1, kind: ReportSubmission["kind"], hash: string,
  revision?: { number: number; createdAt: Date },
) {
  const checked = communicationReportV1Schema.parse(report);
  if (reportContentHash(checked) !== hash) throw new Error("Report content hash mismatch");
  return renderCommunicationReport(checked, kind, revision);
}

export function reportSubject(issue: {
  id: string; companyId: string; conversationAgentId: string | null; conversationUserId: string | null;
}): ReportSubject {
  return {
    companyId: issue.companyId,
    subjectKind: issue.conversationAgentId ? "conversation" : "issue",
    subjectId: issue.id,
    audienceHash: reportDigest(JSON.stringify([issue.companyId, issue.id, issue.conversationAgentId, issue.conversationUserId])),
  };
}

type Lease = {
  id: string; companyId: string; reportId: string; attempts: number; leaseUntil: Date; previousObjectKey: string | null;
};
type Artifact = {
  provider: string; objectKey: string; contentType: string; byteSize: number; sha256: string; originalFilename: string | null;
};

type RenderQueue = {
  claim(now: Date): Promise<Lease | null>;
  reserveArtifact(lease: Lease, objectKey: string): Promise<boolean>;
  load(lease: Lease): Promise<{ inputChunksJson: CommunicationReportV1; kind: ReportSubmission["kind"]; contentHash: string; revision: number; createdAt: Date } | null>;
  finish(lease: Lease, result: { artifact: Artifact } | { retryAt: Date | null } | { abandoned: true }): Promise<boolean>;
  nextDue(): Promise<Date | null>;
};

const retryDelays = [10_000, 60_000, 300_000];

export function communicationRetryAt(attempt: number, now: Date, error: unknown, random = Math.random) {
  const delay = retryDelays[attempt - 1];
  if (!delay) return null;
  const detail = error && typeof error === "object" ? error as { response?: unknown; $response?: unknown } : null;
  const response = detail?.response ?? detail?.$response;
  const headers = response && typeof response === "object" && "headers" in response ? response.headers : null;
  const raw = headers && typeof headers === "object"
    ? (headers instanceof Headers ? headers.get("retry-after") : (headers as Record<string, unknown>)["retry-after"])
    : null;
  const retryAfterMs = typeof raw === "string"
    ? (/^\d+$/u.test(raw) ? Number(raw) * 1_000 : Date.parse(raw) - now.getTime()) : 0;
  const requested = Math.max(delay * (1 + 0.2 * random()), Number.isFinite(retryAfterMs) ? retryAfterMs : 0);
  return new Date(Math.min(8.64e15, now.getTime() + requested));
}

export function createCommunicationRenderWorker(
  queue: RenderQueue,
  writeArtifact: (input: { companyId: string; objectKey: string; body: Buffer; signal: AbortSignal }) => Promise<Artifact>,
  removeArtifact: (companyId: string, objectKey: string) => Promise<void>,
) {
  let next: number | null = null;
  return {
    async run(signal: AbortSignal) {
      if (signal.aborted) return;
      const lease = await queue.claim(new Date());
      if (!lease) return;
      const prefix = `${lease.companyId}/${reportAssetNamespace}/${lease.reportId}/`;
      if (lease.previousObjectKey?.startsWith(prefix)) {
        await removeArtifact(lease.companyId, lease.previousObjectKey);
      }
      const report = await queue.load(lease);
      if (!report) {
        await queue.finish(lease, { abandoned: true });
        return;
      }
      if (lease.attempts > 4) {
        await queue.finish(lease, { retryAt: null });
        return;
      }
      const retry = async (error: unknown) => {
        // A replacement worker can reclaim an interrupted lease.
        if (!signal.aborted) {
          await queue.finish(lease, { retryAt: communicationRetryAt(lease.attempts, new Date(), error) });
        }
      };
      let body: Buffer;
      try {
        body = Buffer.from(renderStoredCommunicationReport(report.inputChunksJson, report.kind, report.contentHash, {
          number: report.revision, createdAt: report.createdAt,
        }));
      } catch (error) {
        await retry(error);
        return;
      }
      const sha256 = reportDigest(body);
      const objectKey = `${prefix}${randomUUID()}-${sha256}.html`;
      if (!await queue.reserveArtifact(lease, objectKey)) return;
      let artifact: Artifact;
      try {
        artifact = await writeArtifact({
          companyId: lease.companyId, objectKey, body,
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
        if (artifact.objectKey !== objectKey || artifact.sha256 !== sha256 || artifact.byteSize !== body.length) {
          throw new Error("Artifact integrity mismatch");
        }
      } catch (error) {
        await removeArtifact(lease.companyId, objectKey);
        await retry(error);
        return;
      }
      const published = await queue.finish(lease, { artifact });
      if (!published) await removeArtifact(lease.companyId, artifact.objectKey);
    },
    async hasPending() {
      next = (await queue.nextDue())?.getTime() ?? null;
      return next !== null && next <= Date.now();
    },
    nextRunAt: () => next,
  };
}

import { z } from "zod";

export const MAX_COMMUNICATION_REPORT_CHUNK_BYTES = 256 * 1024;
export const MAX_COMMUNICATION_REPORT_CHUNKS = 100;

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u);
const text = z.string().min(1).regex(/\S/u);
const label = text.max(500);

const sourceRef = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("internal"), resource: z.enum(["issue", "document", "asset", "report", "run"]), id }),
  z.strictObject({
    kind: z.literal("https"),
    url: z.string().max(2048).refine((value) => {
      try {
        const url = new URL(value);
        return value.startsWith("https://") && url.protocol === "https:" && !url.username && !url.password;
      } catch {
        return false;
      }
    }, "Expected an HTTPS URL without credentials"),
  }),
]);

const blockId = { blockId: id };

export const communicationReportBlockSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...blockId, type: z.literal("paragraph"), text }),
  z.strictObject({ ...blockId, type: z.literal("steps"), items: z.array(text).min(1).max(100) }),
  z.strictObject({ ...blockId, type: z.literal("code"), text, language: id.optional() }),
  z.strictObject({ ...blockId, type: z.literal("source"), label, sourceRef }),
  z.strictObject({ ...blockId, type: z.literal("decision"), text, alternatives: z.array(text).max(20).optional() }),
  z.strictObject({ ...blockId, type: z.literal("risk"), text, rollback: text.optional() }),
  z.strictObject({
    ...blockId,
    type: z.literal("evidence"),
    text,
    status: z.enum(["verified", "unverified"]),
    sourceRef: sourceRef.optional(),
  }),
  z.strictObject({
    ...blockId,
    type: z.literal("graph"),
    caption: label,
    alt: text,
    nodes: z.array(z.strictObject({ id, label, owner: label, state: label })).min(2).max(7),
    edges: z.array(z.strictObject({ from: id, to: id, condition: label.optional() })).min(1).max(49),
  }),
  z.strictObject({
    ...blockId,
    type: z.literal("series"),
    metric: label,
    unit: label,
    period: label,
    kind: z.enum(["fact", "estimate"]),
    presentation: z.enum(["line", "bar"]),
    sourceRef,
    method: text,
    points: z.array(z.strictObject({ label, value: z.number().nullable() })).min(2).max(100),
    conclusion: text,
  }),
  z.strictObject({ ...blockId, type: z.literal("attachment"), label, assetId: id }),
]).superRefine((block, context) => {
  if (block.type === "graph") {
    const ids = new Set<string>();
    block.nodes.forEach(({ id }, index) => {
      if (ids.has(id)) context.addIssue({ code: "custom", path: ["nodes", index, "id"], message: "Duplicate node ID" });
      ids.add(id);
    });
    block.edges.forEach((edge, index) => {
      for (const endpoint of ["from", "to"] as const) {
        if (!ids.has(edge[endpoint])) {
          context.addIssue({ code: "custom", path: ["edges", index, endpoint], message: "Unknown node" });
        }
      }
    });
  }
  if (block.type === "evidence" && block.status === "verified" && !block.sourceRef) {
    context.addIssue({ code: "custom", path: ["sourceRef"], message: "Verified evidence requires a source" });
  }
  if (block.type === "series" && block.points.filter(({ value }) => value !== null).length < 2) {
    context.addIssue({ code: "custom", path: ["points"], message: "Two measured or estimated values are required" });
  }
});

export const communicationReportChunkSchema = z.strictObject({
  heading: label.optional(),
  blocks: z.array(communicationReportBlockSchema).min(1).max(256),
}).refine((chunk) => new TextEncoder().encode(JSON.stringify(chunk)).byteLength <= MAX_COMMUNICATION_REPORT_CHUNK_BYTES, {
  message: "Report chunk exceeds 256 KiB",
});

export const communicationReportV1Schema = z.strictObject({
  version: z.literal(1),
  title: label,
  status: label,
  summary: text.max(4000),
  chunks: z.array(communicationReportChunkSchema).min(1).max(MAX_COMMUNICATION_REPORT_CHUNKS),
}).superRefine((report, context) => {
  const blockIds = new Set<string>();
  report.chunks.forEach((chunk, chunkIndex) => chunk.blocks.forEach(({ blockId }, blockIndex) => {
    if (blockIds.has(blockId)) {
      context.addIssue({
        code: "custom", path: ["chunks", chunkIndex, "blocks", blockIndex, "blockId"], message: "Duplicate block ID",
      });
    }
    blockIds.add(blockId);
  }));
});

export const communicationReportKinds = ["plan", "progress", "final"] as const;
export const communicationReportStates = [
  "queued", "rendering", "ready", "published", "retry_wait", "failed", "superseded",
] as const;

export const submitCommunicationReportSchema = z.strictObject({
  logicalResponseId: id,
  baseRevision: z.number().int().nonnegative(),
  contractRevision: z.number().int().positive().nullable(),
  kind: z.enum(communicationReportKinds),
  payload: communicationReportV1Schema,
});

export type CommunicationReportV1 = z.infer<typeof communicationReportV1Schema>;
export type CommunicationReportBlock = z.infer<typeof communicationReportBlockSchema>;

import type {
  CommunicationDictionary,
  CommunicationErrorCode,
  CommunicationPolicyV1,
  CommunicationReportV1,
  WorkContractV1,
  communicationReportKinds,
  communicationReportStates,
  decideCommunication,
} from "@paperclipai/shared";
import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { assets } from "./assets.js";
import { companies } from "./companies.js";
import { documentRevisions } from "./document_revisions.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issueThreadInteractions } from "./issue_thread_interactions.js";
import { issues } from "./issues.js";

export const communicationPolicies = pgTable("communication_policies", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id),
  scopeType: text("scope_type").$type<"company" | "project" | "role">().notNull(),
  scopeId: text("scope_id").notNull(),
  revision: integer("revision").notNull(),
  mode: text("mode").$type<CommunicationPolicyV1["mode"]>().notNull(),
  settings: jsonb("settings").$type<Omit<CommunicationPolicyV1, "mode">>().notNull(),
  dictionary: jsonb("dictionary").$type<CommunicationDictionary>().notNull(),
  instructionsHash: text("instructions_hash").notNull(),
  createdByAgentId: uuid("created_by_agent_id"),
  createdByUserId: text("created_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  unique("communication_policy_scope_revision_uq").on(table.companyId, table.scopeType, table.scopeId, table.revision),
  check("communication_policy_scope_type_check", sql`${table.scopeType} in ('company', 'project', 'role')`),
  check("communication_policy_scope_id_check", sql`length(${table.scopeId}) > 0 and (${table.scopeType} <> 'company' or ${table.scopeId} = ${table.companyId}::text)`),
  check("communication_policy_revision_check", sql`${table.revision} > 0`),
  check("communication_policy_mode_check", sql`${table.mode} in ('off', 'observe', 'enforce')`),
]);

export const workContracts = pgTable("work_contracts", {
  companyId: uuid("company_id").notNull(),
  issueId: uuid("issue_id").notNull(),
  revision: integer("revision").notNull(),
  sourceRevision: text("source_revision").notNull(),
  policyRevision: integer("policy_revision").notNull(),
  planRevisionId: uuid("plan_revision_id").references(() => documentRevisions.id, { onDelete: "set null" }),
  handoffInteractionId: uuid("handoff_interaction_id").references(() => issueThreadInteractions.id, { onDelete: "set null" }),
  body: jsonb("body").$type<WorkContractV1>().notNull(),
  decision: jsonb("decision").$type<ReturnType<typeof decideCommunication> & { effectivePolicyRevision?: string; assessedBy?: "user" | "agent" }>().notNull(),
  contentHash: text("content_hash").notNull(),
  idempotencyKey: text("idempotency_key"),
  authorRunId: uuid("author_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.companyId, table.issueId, table.revision] }),
  foreignKey({
    name: "work_contract_issue_fk",
    columns: [table.companyId, table.issueId],
    foreignColumns: [issues.companyId, issues.id],
  }).onDelete("cascade"),
  uniqueIndex("work_contract_issue_idempotency_uq").on(table.companyId, table.issueId, table.idempotencyKey),
  check("work_contract_revision_check", sql`${table.revision} > 0 and ${table.policyRevision} >= 0`),
]);

export const workContractHeads = pgTable("work_contract_heads", {
  companyId: uuid("company_id").notNull(),
  issueId: uuid("issue_id").notNull(),
  revision: integer("revision").notNull(),
}, (table) => [
  primaryKey({ columns: [table.companyId, table.issueId] }),
  foreignKey({
    name: "work_contract_head_revision_fk",
    columns: [table.companyId, table.issueId, table.revision],
    foreignColumns: [workContracts.companyId, workContracts.issueId, workContracts.revision],
  }).onDelete("cascade"),
]);

export const communicationReports = pgTable("communication_reports", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id),
  subjectKind: text("subject_kind").$type<"issue" | "conversation">().notNull(),
  subjectId: uuid("subject_id").notNull(),
  audienceHash: text("audience_hash").notNull(),
  logicalResponseId: text("logical_response_id").notNull(),
  revision: integer("revision").notNull(),
  kind: text("kind").$type<(typeof communicationReportKinds)[number]>().notNull(),
  runId: uuid("run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
  contractRevision: integer("contract_revision"),
  templateVersion: integer("template_version").notNull(),
  inputChunksJson: jsonb("input_chunks_json").$type<CommunicationReportV1>().notNull(),
  contentHash: text("content_hash").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  htmlAssetId: uuid("html_asset_id").references(() => assets.id, { onDelete: "set null" }),
  fallbackMarkdown: text("fallback_markdown"),
  summaryText: text("summary_text").notNull(),
  state: text("state").$type<(typeof communicationReportStates)[number]>().default("queued").notNull(),
  errorCode: text("error_code").$type<CommunicationErrorCode>(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
}, (table) => [
  unique("communication_report_company_id_uq").on(table.companyId, table.id),
  unique("communication_report_response_revision_uq").on(table.companyId, table.subjectKind, table.subjectId, table.logicalResponseId, table.revision),
  unique("communication_report_idempotency_uq").on(table.companyId, table.subjectKind, table.subjectId, table.idempotencyKey),
  index("communication_report_subject_created_idx").on(table.companyId, table.subjectKind, table.subjectId, table.createdAt),
  check("communication_report_subject_kind_check", sql`${table.subjectKind} in ('issue', 'conversation')`),
  check("communication_report_kind_check", sql`${table.kind} in ('plan', 'progress', 'final')`),
  check("communication_report_state_check", sql`${table.state} in ('queued', 'rendering', 'ready', 'published', 'retry_wait', 'failed', 'superseded')`),
  check("communication_report_revision_check", sql`${table.revision} > 0 and ${table.templateVersion} > 0`),
]);

export const communicationDeliveryOutbox = pgTable("communication_delivery_outbox", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull(),
  reportId: uuid("report_id").notNull(),
  channel: text("channel").notNull(),
  recipientScope: text("recipient_scope").notNull(),
  dedupKey: text("dedup_key").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  state: text("state").$type<"pending" | "leased" | "delivered" | "failed">().default("pending").notNull(),
  externalReceipt: text("external_receipt"),
}, (table) => [
  foreignKey({
    name: "communication_delivery_report_fk",
    columns: [table.companyId, table.reportId],
    foreignColumns: [communicationReports.companyId, communicationReports.id],
  }).onDelete("cascade"),
  unique("communication_delivery_dedup_uq").on(table.companyId, table.dedupKey),
  index("communication_delivery_due_idx").on(table.state, table.nextAttemptAt),
  index("communication_delivery_report_idx").on(table.companyId, table.reportId),
  check("communication_delivery_state_check", sql`${table.state} in ('pending', 'leased', 'delivered', 'failed')`),
  check("communication_delivery_attempts_check", sql`${table.attempts} >= 0`),
]);

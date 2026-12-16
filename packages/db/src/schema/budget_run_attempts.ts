import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { projects } from "./projects.js";

export const budgetRunAttempts = pgTable("budget_run_attempts", {
  runId: uuid("run_id").primaryKey().references(() => heartbeatRuns.id, { onDelete: "cascade" }),
  companyId: uuid("company_id").notNull().references(() => companies.id),
  agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
  deniedReason: text("denied_reason"),
}, table => [
  index("budget_attempt_company_window_idx").on(table.companyId, table.attemptedAt),
  index("budget_attempt_agent_window_idx").on(table.companyId, table.agentId, table.attemptedAt),
  index("budget_attempt_project_window_idx").on(table.companyId, table.projectId, table.attemptedAt),
]);

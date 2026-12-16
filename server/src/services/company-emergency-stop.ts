import { agentWakeupRequests, budgetPolicies, companies, heartbeatRuns, type Db } from "@paperclipai/db";
import type { CompanyEmergencyStopStatus } from "@paperclipai/shared";
import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { conflict, notFound } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { fenceActiveCompanyAgentStopsInTransaction } from "./agent-lifecycle.js";
import { withAccountingTransaction } from "./accounting-transaction.js";
import { persistActivity, type LogActivityInput } from "./activity-log.js";
import { policyBlocks } from "./budgets.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { pendingRunCleanupRunIds } from "./execution-blocker.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";

export const COMPANY_STOP_ERROR_CODE = "company_emergency_stop";
const openRunStatuses = ["queued", "running", "scheduled_retry"] as const;
type Actor = Pick<LogActivityInput, "actorType" | "actorId">;

async function companyStopState(db: Db, companyId: string) {
  const [company] = await db.select({
    status: companies.status, pausedAt: companies.pausedAt, pauseReason: companies.pauseReason,
    stoppedAt: companies.stoppedAt, stopReason: companies.stopReason, restoresActive: companies.stopRestoresActive,
  }).from(companies).where(eq(companies.id, companyId));
  if (!company) throw notFound("Company not found");
  return company;
}

async function stopProgress(db: Db, companyId: string, stoppedAt: Date | null) {
  if (!stoppedAt) return { activeRunCount: 0, cleanupPendingCount: 0 };
  const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    or(inArray(heartbeatRuns.status, [...openRunStatuses]), gte(heartbeatRuns.finishedAt, stoppedAt)),
  ));
  const active = runs.filter(run => openRunStatuses.some(status => status === run.status));
  const terminal = runs.filter(run => !openRunStatuses.some(status => status === run.status));
  let cleanupPendingCount = 0;
  for (let index = 0; index < terminal.length; index += 100) {
    const pending = await pendingRunCleanupRunIds(db, companyId, terminal.slice(index, index + 100).map(run => run.id));
    cleanupPendingCount += pending.size;
  }
  return { activeRunCount: active.length, cleanupPendingCount };
}

export async function getCompanyEmergencyStop(db: Db, companyId: string): Promise<CompanyEmergencyStopStatus> {
  const { stoppedAt, stopReason, status } = await companyStopState(db, companyId);
  const progress = await stopProgress(db, companyId, stoppedAt);
  return {
    stoppedAt, stopReason, ...progress,
    canResume: Boolean(stoppedAt && status !== "archived" && !progress.activeRunCount && !progress.cleanupPendingCount),
  };
}

export async function stopCompanyExecution(
  db: Db, companyId: string, reason: string, actor: Actor,
  cancelRun: (runId: string, reason: string) => Promise<unknown>,
) {
  const operation = await withAccountingTransaction(db, companyId, async (tx, publications) => {
    const company = await companyStopState(tx, companyId);
    if (company.status === "archived") throw conflict("Archived companies cannot be stopped");
    const stoppedAt = company.stoppedAt ?? new Date();
    if (!company.stoppedAt) {
      await tx.update(companies).set({
        status: "paused", stoppedAt, stopReason: reason,
        pausedAt: company.pausedAt ?? stoppedAt,
        stopRestoresActive: company.status === "active", updatedAt: stoppedAt,
      }).where(eq(companies.id, companyId));

      const { publication } = await persistActivity(tx, {
        ...actor, companyId, action: "company.emergency_stopped", entityType: "company", entityId: companyId,
        details: { reason },
      });
      if (publication) publications.push(publication);
      await fenceActiveCompanyAgentStopsInTransaction(tx, companyId, "paused");
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle, companyId);
    }
    await tx.update(agentWakeupRequests).set({ status: "cancelled", finishedAt: new Date(), error: COMPANY_STOP_ERROR_CODE })
      .where(and(eq(agentWakeupRequests.companyId, companyId), inArray(agentWakeupRequests.status, ["queued", "deferred"]),
        isNull(agentWakeupRequests.runId)));
    const runs = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, [...openRunStatuses]),
    ));
    return { runs, reason: company.stopReason ?? reason };
  });
  for (const { id } of operation.runs) {
    try {
      await cancelRun(id, operation.reason);
    } catch (err) {
      // The company remains fenced. The lifecycle outbox and repeat Stop can retry delivery.
      logger.warn({ err, companyId, runId: id }, "Company Stop cancellation delivery remains pending");
    }
  }
  return getCompanyEmergencyStop(db, companyId);
}

export async function resumeCompanyExecution(db: Db, companyId: string, actor: Actor) {
  await withAccountingTransaction(db, companyId, async (tx, publications) => {
    const company = await companyStopState(tx, companyId);
    if (company.status === "archived") throw conflict("Archived companies cannot be resumed");
    if (!company.stoppedAt) return;
    const progress = await stopProgress(tx, companyId, company.stoppedAt);
    if (progress.activeRunCount || progress.cleanupPendingCount) {
      throw conflict("Company Stop is waiting for Runner and environment cleanup", progress);
    }
    const moneyPolicies = company.restoresActive ? await tx.select().from(budgetPolicies).where(and(
      eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, "company"), eq(budgetPolicies.scopeId, companyId),
      eq(budgetPolicies.metric, "billed_cents"), eq(budgetPolicies.isActive, true), eq(budgetPolicies.hardStopEnabled, true),
    )) : [];
    let hardBudgetHold = false;
    for (const policy of moneyPolicies) {
      if (await policyBlocks(tx, policy)) { hardBudgetHold = true; break; }
    }
    const activate = company.restoresActive && !hardBudgetHold && !company.pauseReason;
    await tx.update(companies).set({
      status: activate ? "active" : company.status,
      pausedAt: activate ? null : company.pausedAt,
      pauseReason: hardBudgetHold && !company.pauseReason ? "budget" : company.pauseReason,
      stoppedAt: null, stopReason: null, stopRestoresActive: false, updatedAt: new Date(),
    }).where(eq(companies.id, companyId));
    if (activate) {
      await notifyRunDispatch(tx, { companyId, everyTask: true });
      await notifyDeferredExecutionEligibility(tx, { companyId });
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentLifecycle, companyId);
      await promoteDeferredWorkIntents(tx, { companyId, trigger: "pause_lifted" });
    }
    const { publication } = await persistActivity(tx, {
      ...actor, companyId, action: "company.emergency_resumed", entityType: "company", entityId: companyId,
      details: { status: activate ? "active" : company.status },
    });
    if (publication) publications.push(publication);
  });
  return getCompanyEmergencyStop(db, companyId);
}

import { budgetPolicies, budgetRunAttempts, heartbeatRuns, projects, type Db } from "@paperclipai/db";
import { and, asc, count, eq, gte, isNull, lt, or, sql } from "drizzle-orm";

const rollingHours = { rolling_24h: 24, rolling_72h: 72, rolling_7d: 168 } as const;
type RollingWindow = keyof typeof rollingHours;
type AttemptScope = Pick<typeof budgetPolicies.$inferSelect, "companyId" | "scopeType" | "scopeId">;
export const isAttemptWindow = (kind: string): kind is RollingWindow => Object.hasOwn(rollingHours, kind);

export function attemptWindow(kind: RollingWindow, now: Date) {
  return { start: new Date(now.getTime() - rollingHours[kind] * 60 * 60 * 1000), end: now };
}

export async function countAdmittedRunAttempts(db: Db, scope: AttemptScope, start: Date, end: Date) {
  const [result] = await db.select({ value: count() }).from(budgetRunAttempts).where(and(
    eq(budgetRunAttempts.companyId, scope.companyId),
    scope.scopeType === "agent" ? eq(budgetRunAttempts.agentId, scope.scopeId) : undefined,
    scope.scopeType === "project" ? eq(budgetRunAttempts.projectId, scope.scopeId) : undefined,
    isNull(budgetRunAttempts.deniedReason),
    gte(budgetRunAttempts.attemptedAt, start),
    lt(budgetRunAttempts.attemptedAt, end),
  ));
  return result.value;
}

export async function lockAttemptBudget(tx: Db, companyId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'paperclip:attempt-budget:' + companyId}, 0))`);
}

type Run = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId">;

export async function admitRunAttemptInTransaction(tx: Db, run: Run, projectId: string | null) {
  const decision = () => tx.select({ deniedReason: budgetRunAttempts.deniedReason }).from(budgetRunAttempts)
    .where(and(eq(budgetRunAttempts.companyId, run.companyId), eq(budgetRunAttempts.runId, run.id)))
    .then(rows => rows[0]);
  const policies = () => tx.select().from(budgetPolicies).where(and(
    eq(budgetPolicies.companyId, run.companyId),
    eq(budgetPolicies.metric, "attempted_runs"),
    eq(budgetPolicies.isActive, true),
    or(and(eq(budgetPolicies.scopeType, "company"), eq(budgetPolicies.scopeId, run.companyId)),
      and(eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, run.agentId)),
      projectId ? and(eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, projectId)) : undefined),
  )).orderBy(asc(budgetPolicies.id));
  const previous = await decision();
  if (previous) return previous.deniedReason;
  // Disabled policies keep the existing path and leave no attempt rows.
  if (!(await policies()).length) return null;
  await lockAttemptBudget(tx, run.companyId);
  const concurrent = await decision();
  if (concurrent) return concurrent.deniedReason;
  const enabled = await policies();
  if (!enabled.length) return null;

  const now = new Date();
  let deniedReason: string | null = null;
  for (const policy of enabled) {
    if (!policy.hardStopEnabled || policy.amount <= 0 || !isAttemptWindow(policy.windowKind)) continue;
    const { start, end } = attemptWindow(policy.windowKind, now);
    // Include attempts written in this same clock millisecond by the prior
    // transaction. The next decision is serialized before it reads the ledger.
    const total = await countAdmittedRunAttempts(tx, policy, start, new Date(end.getTime() + 1));
    if (total >= policy.amount) {
      deniedReason = `Attempted-run limit reached for ${policy.scopeType} (${policy.windowKind}).`;
      break;
    }
  }
  const [project] = projectId ? await tx.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.companyId, run.companyId), eq(projects.id, projectId))) : [];
  await tx.insert(budgetRunAttempts).values({
    runId: run.id, companyId: run.companyId, agentId: run.agentId,
    projectId: project?.id ?? null, attemptedAt: now, deniedReason,
  });
  return deniedReason;
}

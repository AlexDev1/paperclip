import { randomUUID } from "node:crypto";
import { agentWakeupRequests, agents, companies, costEvents, createDb, environmentLeases, heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { companyRoutes } from "../routes/companies.js";
import { lockCompanyStopAdmission } from "../services/budget-admission-controls.js";
import { COMPANY_STOP_ERROR_CODE, resumeCompanyExecution, stopCompanyExecution } from "../services/company-emergency-stop.js";
import { budgetService } from "../services/budgets.js";
import { heartbeatService } from "../services/heartbeat.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embedded = await getEmbeddedPostgresTestSupport();
const actor = { actorType: "user", actorId: "board" } as const;

describe.skipIf(!embedded.supported)("company emergency stop", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-company-stop-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  async function fixture(status = "active", pauseReason: string | null = null) {
    const [company] = await db.insert(companies).values({
      name: "Stop fixture", issuePrefix: `STOP${randomUUID().slice(0, 6).toUpperCase()}`,
      status, pauseReason, pausedAt: status === "paused" ? new Date() : null,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id, name: "Stop agent", role: "engineer", adapterType: "process",
    }).returning();
    return { company, agent };
  }

  it("fences a racing claim, cancels queued and scheduled runs, and waits for cleanup", async () => {
    const { company, agent } = await fixture();
    const other = await fixture();
    const [orphan] = await db.insert(agentWakeupRequests).values({
      companyId: company.id, agentId: agent.id, source: "on_demand", triggerDetail: "manual", status: "queued",
    }).returning();
    const runs = await db.insert(heartbeatRuns).values(["queued", "scheduled_retry", "running"].map(status => ({
      companyId: company.id, agentId: agent.id, invocationSource: "on_demand", triggerDetail: "manual", status,
    }))).returning();
    const service = heartbeatService(db);
    const [lease] = await db.insert(environmentLeases).values({
      companyId: company.id, heartbeatRunId: runs[2].id, provider: "ssh",
      status: "pending_cleanup", cleanupStatus: "failed",
    }).returning();
    const stop = await stopCompanyExecution(db, company.id, "Operator stop", actor, async (runId, reason) => {
      expect(await db.transaction(tx => lockCompanyStopAdmission(tx as unknown as typeof db, company.id))).toBe(false);
      if (runId === runs[2].id) return;
      await service.cancelRun(runId, reason, { errorCode: COMPANY_STOP_ERROR_CODE, suppressImmediateRecovery: true });
    });
    expect(stop).toMatchObject({ activeRunCount: 1, canResume: false });
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, orphan.id)))[0].status).toBe("cancelled");
    await expect(resumeCompanyExecution(db, company.id, actor)).rejects.toMatchObject({ status: 409 });

    const repeated = await stopCompanyExecution(db, company.id, "Different reason", actor, async (runId) => {
      expect(runId).toBe(runs[2].id);
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    });
    expect(repeated).toMatchObject({
      stoppedAt: stop.stoppedAt, stopReason: "Operator stop", activeRunCount: 0, cleanupPendingCount: 1, canResume: false,
    });
    await expect(resumeCompanyExecution(db, company.id, actor)).rejects.toMatchObject({ status: 409 });
    await db.update(environmentLeases).set({ status: "released", cleanupStatus: "success", releasedAt: new Date() })
      .where(eq(environmentLeases.id, lease.id));
    expect(await resumeCompanyExecution(db, company.id, actor)).toMatchObject({ stoppedAt: null });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, company.id))).map(run => run.status))
      .toEqual(["cancelled", "cancelled", "cancelled"]);
    expect((await db.select().from(companies).where(eq(companies.id, company.id)))[0].status).toBe("active");
    expect((await db.select().from(companies).where(eq(companies.id, other.company.id)))[0].status).toBe("active");
  }, 30_000);

  it("preserves manual and monetary pauses and refuses archived companies", async () => {
    const manual = await fixture("paused");
    const budget = await fixture();
    const archived = await fixture("archived");
    for (const { company } of [manual, budget]) {
      await stopCompanyExecution(db, company.id, "Operator stop", actor, async () => {});
    }
    await budgetService(db).upsertPolicy(budget.company.id, {
      scopeType: "company", scopeId: budget.company.id, amount: 1, metric: "billed_cents", windowKind: "calendar_month_utc",
    }, null);
    await db.insert(costEvents).values({
      companyId: budget.company.id, agentId: budget.agent.id, provider: "fixture", biller: "fixture",
      billingType: "metered_api", model: "test-model", inputTokens: 10, outputTokens: 1,
      costCents: 1, occurredAt: new Date(),
    });
    await resumeCompanyExecution(db, manual.company.id, actor);
    await resumeCompanyExecution(db, budget.company.id, actor);
    expect((await db.select().from(companies).where(eq(companies.id, manual.company.id)))[0])
      .toMatchObject({ status: "paused", pauseReason: null });
    expect((await db.select().from(companies).where(eq(companies.id, budget.company.id)))[0])
      .toMatchObject({ status: "paused", pauseReason: "budget" });
    await expect(stopCompanyExecution(db, archived.company.id, "Operator stop", actor, async () => {}))
      .rejects.toMatchObject({ status: 409 });
  });

  it("restricts HTTP Stop and Resume to an authorized company Board actor", async () => {
    const { company, agent } = await fixture();
    const other = await fixture();
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      const kind = req.header("x-test-actor");
      req.actor = kind === "agent"
        ? { type: "agent", source: "agent_key", agentId: agent.id, companyId: company.id }
        : kind === "viewer"
          ? { type: "board", source: "session", userId: "viewer", companyIds: [company.id], isInstanceAdmin: false,
            memberships: [{ companyId: company.id, membershipRole: "viewer", status: "active" }] }
          : kind === "other"
            ? { type: "board", source: "session", userId: "other", companyIds: [other.company.id], isInstanceAdmin: false }
            : { type: "board", source: "local_implicit", userId: actor.actorId, companyIds: [], isInstanceAdmin: true };
      next();
    });
    app.use("/companies", companyRoutes(db));
    app.use(errorHandler);
    const url = `/companies/${company.id}`;
    for (const kind of ["agent", "viewer", "other"]) {
      await request(app).post(`${url}/emergency-stop`).set("x-test-actor", kind).send({ reason: "Test" }).expect(403);
      await request(app).post(`${url}/emergency-resume`).set("x-test-actor", kind).expect(403);
    }
    await request(app).post(`${url}/emergency-stop`).send({ reason: "" }).expect(400);
    await request(app).post(`${url}/emergency-stop`).send({ reason: "Test" }).expect(200);
    await request(app).get(`${url}/emergency-stop`).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ stopReason: "Test", canResume: true }));
    await request(app).post(`${url}/emergency-resume`).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ stoppedAt: null, canResume: false }));
  });
});

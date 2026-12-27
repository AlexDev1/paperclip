import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRelations,
  issues,
  projects,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres wake diagnostic route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

type Db = ReturnType<typeof createDb>;
type CompanyRow = typeof companies.$inferSelect;
type AgentRow = typeof agents.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type IssueRow = typeof issues.$inferSelect;

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as any));
  app.use(errorHandler);
  return app;
}

function boardActor(company: CompanyRow): Express.Request["actor"] {
  return {
    type: "board",
    userId: "board-user",
    companyIds: [company.id],
    memberships: [{ companyId: company.id, membershipRole: "operator", status: "active" }],
    isInstanceAdmin: true,
    source: "local_implicit",
  };
}

function agentActor(company: CompanyRow, agent: AgentRow, runId: string): Express.Request["actor"] {
  return {
    type: "agent",
    agentId: agent.id,
    companyId: company.id,
    runId,
    source: "agent_jwt",
  };
}

async function seedCompany(db: Db, label = "Wake Diagnostics") {
  const nonce = randomUUID().slice(0, 8);
  const [company] = await db.insert(companies).values({
    name: `${label} ${nonce}`,
    issuePrefix: uniqueIssuePrefix("WD"),
    defaultResponsibleUserId: "board-user",
  }).returning();
  return company!;
}

async function seedAgent(db: Db, companyId: string, permissions: Record<string, unknown> = {}) {
  const [agent] = await db.insert(agents).values({
    companyId,
    name: `Agent ${randomUUID().slice(0, 6)}`,
    role: "engineer",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    permissions,
  }).returning();
  return agent!;
}

async function seedProject(db: Db, companyId: string, name: string) {
  const [project] = await db.insert(projects).values({
    companyId,
    name,
    status: "in_progress",
  }).returning();
  return project!;
}

async function seedIssue(
  db: Db,
  input: {
    companyId: string;
    projectId?: string | null;
    title: string;
    status?: string;
    assigneeAgentId?: string | null;
    parentId?: string | null;
  },
) {
  const [issue] = await db.insert(issues).values({
    companyId: input.companyId,
    projectId: input.projectId ?? null,
    parentId: input.parentId ?? null,
    title: input.title,
    status: input.status ?? "todo",
    priority: "medium",
    assigneeAgentId: input.assigneeAgentId ?? null,
    responsibleUserId: "board-user",
  }).returning();
  return issue!;
}

async function blockIssue(db: Db, companyId: string, blockerIssueId: string, blockedIssueId: string) {
  await db.insert(issueRelations).values({
    companyId,
    issueId: blockerIssueId,
    relatedIssueId: blockedIssueId,
    type: "blocks",
  });
}

async function attachLowTrustRun(db: Db, fixture: {
  company: CompanyRow;
  agent: AgentRow;
  allowedProject: ProjectRow;
  root: IssueRow;
  visibleBlocker: IssueRow;
}) {
  const executionPolicy = {
    authorizationPolicy: {
      trustBoundary: {
        mode: LOW_TRUST_REVIEW_PRESET,
        companyId: fixture.company.id,
        projectIds: [fixture.allowedProject.id],
        rootIssueId: fixture.root.id,
        issueIds: [fixture.root.id, fixture.visibleBlocker.id],
        allowedAgentIds: [],
      },
    },
  };
  await db.update(agents).set({
    permissions: {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: executionPolicy.authorizationPolicy,
    },
  }).where(eq(agents.id, fixture.agent.id));
  fixture.agent.permissions = {
    trustPreset: LOW_TRUST_REVIEW_PRESET,
    authorizationPolicy: executionPolicy.authorizationPolicy,
  };

  const [run] = await db.insert(heartbeatRuns).values({
    companyId: fixture.company.id,
    agentId: fixture.agent.id,
    status: "running",
    contextSnapshot: {
      issueId: fixture.root.id,
      executionPolicy,
    },
  }).returning();
  await db.update(issues).set({
    assigneeAgentId: fixture.agent.id,
    checkoutRunId: run!.id,
    executionRunId: run!.id,
    executionPolicy,
  }).where(eq(issues.id, fixture.root.id));
  return run!;
}

describeEmbeddedPostgres("issue wake diagnostics route", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-wake-diagnostics-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(agentWakeupRequests);
    await db.delete(issueRelations);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("refuses a diagnostic wake from an agent or a different company", async () => {
    const company = await seedCompany(db);
    const other = await seedCompany(db, "Other company");
    const agent = await seedAgent(db, company.id);
    const issue = await seedIssue(db, { companyId: company.id, title: "Private task", assigneeAgentId: agent.id });
    const runId = randomUUID();
    expect((await request(createApp(db, agentActor(company, agent, runId)))
      .post(`/api/issues/${issue.id}/diagnostics/wake`).send({})).status).toBe(403);
    expect((await request(createApp(db, { ...boardActor(other), source: "session", isInstanceAdmin: false, userId: "other-user" }))
      .post(`/api/issues/${issue.id}/diagnostics/wake`).send({})).status).toBe(404);
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests)).toHaveLength(0);
  });

  it("returns formal blocker paths and marks cycles incomplete", async () => {
    const company = await seedCompany(db);
    const root = await seedIssue(db, { companyId: company.id, title: "Target", status: "blocked" });
    const first = await seedIssue(db, { companyId: company.id, title: "First", status: "blocked" });
    const leaf = await seedIssue(db, { companyId: company.id, title: "Leaf" });
    const closed = await seedIssue(db, { companyId: company.id, title: "Closed", status: "cancelled" });
    await blockIssue(db, company.id, first.id, root.id);
    await blockIssue(db, company.id, leaf.id, first.id);
    await blockIssue(db, company.id, closed.id, root.id);
    const app = createApp(db, boardActor(company));
    const response = await request(app).get(`/api/issues/${root.id}/diagnostics/blocker-paths`);
    expect(response.status).toBe(200);
    expect(response.body.paths.map((path: any) => ({ ids: path.nodes.map((node: any) => node.id), complete: path.complete })))
      .toEqual([{ ids: [root.id, first.id, leaf.id], complete: true }]);
    const [core, detail, bootstrap] = await Promise.all([
      request(app).get(`/api/issues/${root.id}?view=core`),
      request(app).get(`/api/issues/${root.id}`),
      request(app).get(`/api/issues/${root.id}/chat-bootstrap`),
    ]);
    for (const response of [core, detail, bootstrap]) expect(response.status).toBe(200);
    for (const issue of [core.body, detail.body, bootstrap.body.issue]) {
      expect(issue.visibleBlockerSummary).toMatchObject({ complete: true, roots: [{ direct: { id: first.id }, root: { id: leaf.id } }] });
      expect(JSON.stringify(issue.visibleBlockerSummary)).not.toContain(root.id);
    }
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, root.id));
    const inProgress = await request(app).get(`/api/issues/${root.id}?view=core`);
    expect(inProgress.body.visibleBlockerSummary.roots[0].root.id).toBe(leaf.id);
    await blockIssue(db, company.id, first.id, leaf.id);
    const cyclic = await request(app).get(`/api/issues/${root.id}/diagnostics/blocker-paths`);
    expect(cyclic.status).toBe(200);
    expect(cyclic.body.paths[0].complete).toBe(false);
    const cyclicCore = await request(app).get(`/api/issues/${root.id}?view=core`);
    expect(cyclicCore.body.visibleBlockerSummary).toEqual({ roots: [], complete: false });
  });

  it("deduplicates a shared root and stops at the depth limit", async () => {
    const company = await seedCompany(db);
    const target = await seedIssue(db, { companyId: company.id, title: "Target", status: "blocked" });
    const left = await seedIssue(db, { companyId: company.id, title: "Left", status: "blocked" });
    const right = await seedIssue(db, { companyId: company.id, title: "Right", status: "blocked" });
    const shared = await seedIssue(db, { companyId: company.id, title: "Shared" });
    await blockIssue(db, company.id, left.id, target.id);
    await blockIssue(db, company.id, right.id, target.id);
    await blockIssue(db, company.id, shared.id, left.id);
    await blockIssue(db, company.id, shared.id, right.id);
    const app = createApp(db, boardActor(company));
    const joined = await request(app).get(`/api/issues/${target.id}/diagnostics/blocker-paths`);
    expect(joined.status).toBe(200);
    expect(joined.body.paths).toHaveLength(1);
    expect(joined.body.paths[0].nodes.at(-1).id).toBe(shared.id);
    expect(joined.body.paths[0].complete).toBe(true);

    let previous = shared;
    for (let index = 0; index < 9; index++) {
      const next = await seedIssue(db, { companyId: company.id, title: `Deep ${index}` });
      await blockIssue(db, company.id, next.id, previous.id);
      previous = next;
    }
    const deep = await request(app).get(`/api/issues/${target.id}/diagnostics/blocker-paths`);
    expect(deep.status).toBe(200);
    expect(deep.body.paths.length).toBeGreaterThan(0);
    expect(deep.body.paths.every((path: { complete: boolean }) => !path.complete)).toBe(true);
    expect(JSON.stringify(deep.body)).not.toContain(previous.id);
  });

  it("projects a bounded current wake snapshot consistently for card and bootstrap", async () => {
    const company = await seedCompany(db);
    const otherCompany = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const otherAgent = await seedAgent(db, otherCompany.id);
    const issue = await seedIssue(db, { companyId: company.id, title: "Wake snapshot", assigneeAgentId: agent.id });
    const app = createApp(db, boardActor(company));
    await db.insert(agentWakeupRequests).values([
      { companyId: company.id, agentId: agent.id, source: "automation", status: "completed", payload: { issueId: issue.id } },
      { companyId: otherCompany.id, agentId: otherAgent.id, source: "automation", status: "queued", payload: { issueId: issue.id } },
    ]);
    const empty = await request(app).get(`/api/issues/${issue.id}?view=core`);
    expect(empty.status).toBe(200);
    expect(empty.body.wakeRequestSnapshot).toMatchObject({ pending: false, observedAt: expect.any(String) });
    const [pending] = await db.insert(agentWakeupRequests).values({
      companyId: company.id, agentId: agent.id, source: "automation", status: "claimed",
      payload: { _paperclipWakeContext: { taskId: issue.id }, privateMarker: "MUST_NOT_LEAK" },
    }).returning();
    const [core, detail, bootstrap] = await Promise.all([
      request(app).get(`/api/issues/${issue.id}?view=core`),
      request(app).get(`/api/issues/${issue.id}`),
      request(app).get(`/api/issues/${issue.id}/chat-bootstrap`),
    ]);
    for (const response of [core, detail, bootstrap]) expect(response.status).toBe(200);
    for (const row of [core.body, detail.body, bootstrap.body.issue]) {
      expect(row.wakeRequestSnapshot).toMatchObject({ pending: true, observedAt: expect.any(String) });
      expect(JSON.stringify(row.wakeRequestSnapshot)).not.toContain("MUST_NOT_LEAK");
    }
    await db.update(agentWakeupRequests).set({ status: "failed" }).where(eq(agentWakeupRequests.id, pending!.id));
    expect((await request(app).get(`/api/issues/${issue.id}?view=core`)).body.wakeRequestSnapshot.pending).toBe(false);
  });

  it("returns recent wake rows newest-first with a deterministic diagnosis", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Wake target",
      status: "todo",
      assigneeAgentId: agent.id,
    });
    const wakeRunId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      companyId: company.id,
      agentId: agent.id,
      source: "automation",
      reason: "issue_blockers_resolved",
      status: "completed",
      coalescedCount: 2,
      payload: { issueId: issue.id, rawMarker: "SHOULD_NOT_LEAK" },
      runId: wakeRunId,
      requestedAt: new Date(Date.now() - 10_000),
      claimedAt: new Date(Date.now() - 9_000),
      finishedAt: new Date(Date.now() - 1_000),
    });

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/diagnostics/wakes`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      diagnosis: expect.stringContaining("completed for issue_blockers_resolved"),
      likelyReason: expect.stringContaining("completed for issue_blockers_resolved"),
      wakeRequestCount: 1,
      activityRecordCount: 0,
      truncated: false,
      caps: { maxWakeRequests: 50, maxActivityRecords: 50, lookbackDays: 14 },
    });
    expect(res.body.events).toHaveLength(1);
    expect(res.body.events[0]).toMatchObject({
      kind: "wake_request",
      agentId: agent.id,
      runId: wakeRunId,
      source: "automation",
      reason: "issue_blockers_resolved",
      status: "completed",
      coalescedCount: 2,
      failureClass: null,
    });
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("SHOULD_NOT_LEAK");
    expect(serialized).not.toContain("\"payload\"");
    expect(serialized).not.toContain("\"details\"");
    expect(serialized).not.toContain("\"triggerDetail\"");
    expect(serialized).not.toContain("\"error\"");
  });

  it.each([
    "chat_task_completed",
    "issue_execution_deferred",
    "execution_reconciliation_required",
  ])("preserves the known %s reason without exposing completion payloads", async reason => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const issue = await seedIssue(db, { companyId: company.id, title: "Completion target", assigneeAgentId: agent.id });
    await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: agent.id,
      source: "automation", reason, status: "deferred_issue_execution",
      payload: { issueId: issue.id, chatCompletionDeliveryIds: ["PRIVATE_DELIVERY_ID"] } });
    const res = await request(createApp(db, boardActor(company))).get(`/api/issues/${issue.id}/diagnostics/wakes`);
    expect(res.status).toBe(200);
    expect(res.body.events).toMatchObject([{ reason, status: "deferred_issue_execution", source: "automation" }]);
    expect(JSON.stringify(res.body)).not.toContain("PRIVATE_DELIVERY_ID");
  });

  it("returns null diagnosis for an unblocked issue with no wake history", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Quiet issue",
      status: "todo",
    });

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/diagnostics/wakes`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.diagnosis).toBeNull();
    expect(res.body.likelyReason).toBeNull();
    expect(res.body.events).toEqual([]);
    expect(res.body.wakeRequestCount).toBe(0);
    expect(res.body.activityRecordCount).toBe(0);
  });

  it("infers Case-B never-enqueued blockers-resolved wake from visible blocker state", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Blocked root",
      status: "blocked",
      assigneeAgentId: agent.id,
    });
    const blocker = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Unfinished blocker",
      status: "in_progress",
    });
    await blockIssue(db, company.id, blocker.id, root.id);

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${root.id}/diagnostics/wakes`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.events).toEqual([]);
    expect(res.body.diagnosis).toContain("No wake row exists");
    expect(res.body.diagnosis).toContain("Unfinished blocker");
    expect(res.body.diagnosis).toContain("in_progress");
    expect(res.body.diagnosis).toContain("issue_blockers_resolved has not fired");
  });

  it("omits hidden blocker state from Case-B diagnosis for boundary-scoped agents", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const allowedProject = await seedProject(db, company.id, "Allowed");
    const hiddenProject = await seedProject(db, company.id, "Hidden");
    const hiddenMarker = `HIDDEN-WAKE-BLOCKER-${randomUUID()}`;
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: allowedProject.id,
      title: "Scoped root",
      status: "blocked",
    });
    const visibleBlocker = await seedIssue(db, {
      companyId: company.id,
      projectId: allowedProject.id,
      title: "Visible blocker",
      status: "in_progress",
    });
    const hiddenBlocker = await seedIssue(db, {
      companyId: company.id,
      projectId: hiddenProject.id,
      title: hiddenMarker,
      status: "cancelled",
    });
    await blockIssue(db, company.id, visibleBlocker.id, root.id);
    await blockIssue(db, company.id, hiddenBlocker.id, root.id);
    const run = await attachLowTrustRun(db, { company, agent, allowedProject, root, visibleBlocker });

    // A hidden open intermediate must not reveal its identity or a descendant.
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, hiddenBlocker.id));
    const behindHidden = await seedIssue(db, { companyId: company.id, projectId: allowedProject.id, title: "Behind hidden" });
    await blockIssue(db, company.id, behindHidden.id, hiddenBlocker.id);
    const pathResponse = await request(createApp(db, agentActor(company, agent, run.id)))
      .get(`/api/issues/${root.id}/diagnostics/blocker-paths`);
    expect(pathResponse.status).toBe(200);
    expect(JSON.stringify(pathResponse.body)).not.toContain(hiddenBlocker.id);
    expect(JSON.stringify(pathResponse.body)).not.toContain(hiddenMarker);
    expect(JSON.stringify(pathResponse.body)).not.toContain(behindHidden.id);
    expect(pathResponse.body.paths.some((path: { complete: boolean }) => !path.complete)).toBe(true);
    const scopedCore = await request(createApp(db, agentActor(company, agent, run.id)))
      .get(`/api/issues/${root.id}?view=core`);
    expect(scopedCore.status).toBe(200);
    expect(scopedCore.body.visibleBlockerSummary.complete).toBe(false);
    expect(JSON.stringify(scopedCore.body.visibleBlockerSummary)).not.toContain(hiddenBlocker.id);
    expect(JSON.stringify(scopedCore.body.visibleBlockerSummary)).not.toContain(behindHidden.id);
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, hiddenBlocker.id));

    const res = await request(createApp(db, agentActor(company, agent, run.id)))
      .get(`/api/issues/${root.id}/diagnostics/wakes`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.diagnosis).toContain("authorization boundary");
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(hiddenBlocker.id);
    expect(serialized).not.toContain(hiddenMarker);
    expect(serialized).not.toContain("cancelled");

    const hiddenAgent = await seedAgent(db, company.id);
    const wakeRunId = randomUUID();
    const [activityRun] = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: hiddenAgent.id,
      status: "succeeded",
    }).returning();
    const activityRunId = activityRun!.id;
    const holdId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      companyId: company.id,
      agentId: hiddenAgent.id,
      source: "automation",
      reason: "issue_blockers_resolved",
      status: "completed",
      coalescedCount: 0,
      payload: { issueId: root.id },
      runId: wakeRunId,
      requestedAt: new Date(Date.now() - 5_000),
      claimedAt: new Date(Date.now() - 4_000),
      finishedAt: new Date(Date.now() - 3_000),
    });
    await db.insert(activityLog).values({
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "issue.tree_hold_wakeup_deferred",
      entityType: "issue",
      entityId: root.id,
      agentId: hiddenAgent.id,
      runId: activityRunId,
      details: {
        rootIssueId: root.id,
        agentId: hiddenAgent.id,
        holdId,
        source: "automation",
        requestedReason: "issue_blockers_resolved",
      },
      createdAt: new Date(Date.now() - 1_000),
    });

    const resWithEvents = await request(createApp(db, agentActor(company, agent, run.id)))
      .get(`/api/issues/${root.id}/diagnostics/wakes`);

    expect(resWithEvents.status, JSON.stringify(resWithEvents.body)).toBe(200);
    expect(resWithEvents.body.events).toHaveLength(2);
    const activityEvent = resWithEvents.body.events.find((event: { kind: string }) => event.kind === "activity");
    const wakeEvent = resWithEvents.body.events.find((event: { kind: string }) => event.kind === "wake_request");
    expect(activityEvent).toMatchObject({
      kind: "activity",
      agentId: null,
      runId: null,
      holdId: null,
    });
    expect(wakeEvent).toMatchObject({
      kind: "wake_request",
      agentId: null,
      runId: null,
    });
    const serializedWithEvents = JSON.stringify(resWithEvents.body);
    expect(serializedWithEvents).not.toContain(hiddenBlocker.id);
    expect(serializedWithEvents).not.toContain(hiddenMarker);
    expect(serializedWithEvents).not.toContain(hiddenAgent.id);
    expect(serializedWithEvents).not.toContain(wakeRunId);
    expect(serializedWithEvents).not.toContain(activityRunId);
    expect(serializedWithEvents).not.toContain(holdId);
  });

  it("denies cross-company issue reads", async () => {
    const companyA = await seedCompany(db, "Company A");
    const companyB = await seedCompany(db, "Company B");
    const agentB = await seedAgent(db, companyB.id);
    const projectA = await seedProject(db, companyA.id, "A");
    const issueA = await seedIssue(db, {
      companyId: companyA.id,
      projectId: projectA.id,
      title: "Company A issue",
      status: "blocked",
    });
    const [runB] = await db.insert(heartbeatRuns).values({
      companyId: companyB.id,
      agentId: agentB.id,
      status: "running",
      contextSnapshot: { issueId: issueA.id },
    }).returning();

    const res = await request(createApp(db, agentActor(companyB, agentB, runB!.id)))
      .get(`/api/issues/${issueA.id}/diagnostics/wakes`);

    // Uniform 404 so cross-tenant ids are indistinguishable from missing ones.
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Issue not found");
  });

  it("projects activity records and wake failures without raw blobs", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Held issue",
      status: "todo",
      assigneeAgentId: agent.id,
    });
    const rawMarker = `RAW-DETAIL-${randomUUID()}`;
    const [activityRun] = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: agent.id,
      status: "succeeded",
    }).returning();
    const activityRunId = activityRun!.id;

    await db.insert(agentWakeupRequests).values({
      companyId: company.id,
      agentId: agent.id,
      source: "automation",
      reason: "unknown-private-reason",
      status: "failed",
      payload: { issueId: issue.id, privateValue: rawMarker },
      error: `secret stack ${rawMarker}`,
      requestedAt: new Date(Date.now() - 60_000),
    });
    await db.insert(activityLog).values({
      companyId: company.id,
      actorType: "system",
      actorId: "system",
      action: "issue.tree_hold_wakeup_deferred",
      entityType: "issue",
      entityId: issue.id,
      agentId: agent.id,
      runId: activityRunId,
      details: {
        rootIssueId: issue.id,
        holdId: "hold-safe",
        source: "automation",
        requestedReason: "issue_commented",
        triggerDetail: rawMarker,
        secret: rawMarker,
      },
      createdAt: new Date(Date.now() - 1_000),
    });

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/diagnostics/wakes`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.diagnosis).toContain("deferred by an active issue-tree hold");
    expect(res.body.events).toHaveLength(2);
    expect(res.body.events[0]).toMatchObject({
      kind: "activity",
      action: "issue.tree_hold_wakeup_deferred",
      source: "automation",
      requestedReason: "issue_commented",
      agentId: agent.id,
      runId: activityRunId,
      holdId: "hold-safe",
      summary: "Wake was deferred because an active issue-tree hold was present.",
    });
    expect(res.body.events[1]).toMatchObject({
      kind: "wake_request",
      reason: "other",
      status: "failed",
      failureClass: "failed",
    });
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(rawMarker);
    expect(serialized).not.toContain("\"payload\"");
    expect(serialized).not.toContain("\"details\"");
    expect(serialized).not.toContain("\"triggerDetail\"");
    expect(serialized).not.toContain("\"error\"");
  });

  it("caps wake output and reports truncation", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Noisy issue",
      status: "todo",
      assigneeAgentId: agent.id,
    });
    const wakeRows = [];
    for (let index = 0; index < 51; index += 1) {
      wakeRows.push({
        companyId: company.id,
        agentId: agent.id,
        source: "automation",
        reason: "issue_commented",
        status: "completed",
        payload: { issueId: issue.id },
        requestedAt: new Date(Date.now() - index * 1_000),
      });
    }
    await db.insert(agentWakeupRequests).values(wakeRows);

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/diagnostics/wakes`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.events).toHaveLength(50);
    expect(res.body.wakeRequestCount).toBe(50);
    expect(res.body.truncated).toBe(true);
    expect(res.body.truncatedSections).toEqual({ wakeRequests: true, activityRecords: false });
    expect(res.body.diagnosis).toContain("truncated to 50 wake requests");
    expect(res.body.caps).toEqual({ maxWakeRequests: 50, maxActivityRecords: 50, lookbackDays: 14 });
  });
});

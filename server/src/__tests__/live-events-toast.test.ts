import { createServer } from "node:http";
import { once } from "node:events";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { authSessions } from "@paperclipai/db";
import { activityToastIdentity } from "../realtime/activity-toast-identity.js";
import { logger } from "../middleware/logger.js";
import { WebSocket } from "ws";
import { describe, expect, it, vi } from "vitest";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { publishLiveEvent } from "../services/live-events.js";
import { taskToastEligible } from "../realtime/task-toast-eligibility.js";
import { idleWorkSnapshot } from "../services/task-admission.js";

vi.mock("../realtime/task-toast-eligibility.js", () => ({ taskToastEligible: vi.fn(async () => false) }));

vi.mock("../services/authorization.js", () => ({
  authorizationService: () => ({ decide: async ({ resource }: { resource: { issueId: string } }) => ({ allowed: resource.issueId !== "hidden" }) }),
}));
vi.mock("../services/heartbeat-run-privacy.js", () => ({
  getHeartbeatRunReadDecisions: async (_db: unknown, _access: unknown, _actor: unknown, runs: { issueId?: string }[]) =>
    runs.map(run => run.issueId !== "hidden"),
}));
vi.mock("../services/case-access.js", () => ({
  canActorReadCase: async (_db: unknown, _actor: unknown, record: { id: string }) => record.id !== "hidden-case",
}));
function database(
  onPredicate: (kind: "where" | "join", condition: SQL) => void = () => {},
  conversationAgentId: string | null = null,
  session?: { id: string; userId: string; expiresAt: Date; active: boolean },
  onSessionQuery?: () => Promise<void>,
  onMembershipQuery?: () => Promise<void>,
) {
  return { select: (fields: Record<string, unknown> = {}) => {
    let table = "";
    const query = {
      from: (value: Parameters<typeof getTableName>[0]) => { table = getTableName(value); return query; },
      innerJoin: (_table: unknown, condition: SQL) => { onPredicate("join", condition); return query; },
      where: (condition: SQL) => { onPredicate("where", condition); return query; },
      orderBy: () => query,
      then: (resolve: (rows: unknown[]) => unknown) => {
        const rows = table === "instance_settings"
          ? [{ id: "settings", general: { censorUsernameInLogs: false }, experimental: {} }]
          : table === "company_memberships" && session ? [{ companyId: "company" }]
          : table === getTableName(authSessions) && session?.active && session.expiresAt.getTime() > Date.now() ? [{ id: session.id, expiresAt: session.expiresAt }] : [];
        const beforeResolve = table === getTableName(authSessions) ? onSessionQuery
          : table === "company_memberships" ? onMembershipQuery
          : undefined;
        const result = beforeResolve ? beforeResolve().then(() => rows) : Promise.resolve(rows);
        return result.then(resolve);
      },
      limit: async () => {
        if (table === getTableName(authSessions)) return session?.active && session.expiresAt.getTime() > Date.now() ? [{ id: session.id }] : [];
        if (table === "issues") return [{ id: "task", identifier: "PAP-1234", title: "Fix task notifications", conversationAgentId }];
        if (table === "company_memberships") return fields.name ? [{ name: "Alex Example", image: "/alex.png" }] : [{ id: "membership" }];
        if (table === "issue_comments") return fields.id ? [{ id: "verified-comment" }] : [{ body: "Ready for review" }];
        if (table === "agents") return [{ name: "Coder", appearance: { schemaVersion: 1, characterVersion: "cap-v1", paletteId: "bubblegum-sky" } }];
        return [];
      },
    };
    return query;
  } };
}
describe("authenticated activity notifications", () => {
  it("does not serialize activity lookup error messages or fields", async () => {
    const secret = "activity-identity-secret-fixture";
    const warning = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      await activityToastIdentity(database(() => {
        throw Object.assign(new Error(secret), { name: secret, code: secret });
      }) as never, "company", { action: "issue.updated", entityType: "issue", entityId: "task" });

      const serialized = JSON.stringify(warning.mock.calls);
      expect(serialized).not.toContain(secret);
      expect(serialized).toContain("task toast identifier lookup failed");
    } finally {
      warning.mockRestore();
    }
  });

  it.each(["revoked", "expired"] as const)("closes an open session socket and rejects a new upgrade when the session is %s", async outcome => {
    const session = { id: "session-1", userId: "viewer", expiresAt: new Date(Date.now() + 60_000), active: true };
    const server = createServer();
    const wss = setupLiveEventsWebSocketServer(server, database(undefined, null, session) as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => ({ session: { id: session.id, userId: session.userId }, user: { id: session.userId } }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`;
    const socket = new WebSocket(url);
    try {
      await once(socket, "open");
      const delivered = once(socket, "message");
      publishLiveEvent({ companyId: "company", type: "agent.status", payload: { agentId: "agent", status: "running" } });
      expect(JSON.parse((await delivered)[0].toString()).payload).toEqual({ agentId: "agent", status: "running" });

      if (outcome === "revoked") session.active = false;
      else session.expiresAt = new Date(Date.now() - 1);
      await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.CLOSED), { timeout: 3_000, interval: 10 });
      expect(wss.clients.size).toBe(0);

      const rejected = new WebSocket(url);
      const response = once(rejected, "unexpected-response");
      const [, httpResponse] = await response as [WebSocket, import("node:http").IncomingMessage];
      expect(httpResponse.statusCode).toBe(403);
      httpResponse.destroy();
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each(["revoked", "expired"] as const)("rejects a browser upgrade when its session is %s during the async permission lookup", async outcome => {
    const session = { id: "session-1", userId: "viewer", expiresAt: new Date(Date.now() + 60_000), active: true };
    let release!: () => void, entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database(() => {}, null, session, undefined, async () => {
      entered();
      await pending;
    }) as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => ({ session: { id: session.id, userId: session.userId }, user: { id: session.userId } }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    const upgrade = Promise.race([
      once(socket, "unexpected-response").then(([, httpResponse]) => ({ statusCode: httpResponse.statusCode, httpResponse })),
      once(socket, "open").then(() => ({ accepted: true as const })),
    ]);
    try {
      await started;
      if (outcome === "revoked") session.active = false;
      else session.expiresAt = new Date(Date.now() - 1);
      release();
      const result = await upgrade;
      expect(result).toMatchObject({ statusCode: 403 });
      if ("httpResponse" in result) result.httpResponse.destroy();
    } finally {
      release();
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("rejects a revoked browser session before reading event visibility", async () => {
    vi.useFakeTimers();
    const session = { id: "session-1", userId: "viewer", expiresAt: new Date(Date.now() + 60_000), active: true };
    const db = database(undefined, null, session);
    const select = db.select;
    let membershipReads = 0;
    db.select = (fields = {}) => {
      const query = select(fields);
      const from = query.from;
      query.from = table => {
        if (getTableName(table) === "company_memberships") membershipReads += 1;
        return from(table);
      };
      return query;
    };
    const server = createServer();
    setupLiveEventsWebSocketServer(server, db as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => ({ session: { id: session.id, userId: session.userId }, user: { id: session.userId } }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    const messages: string[] = [];
    socket.on("message", data => messages.push(data.toString()));
    try {
      await once(socket, "open");
      const membershipReadsAtOpen = membershipReads;
      const closed = once(socket, "close");
      session.active = false;
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.updated", entityType: "issue", entityId: "visible", actorType: "system",
      } });
      const [code] = await closed;
      expect(code).toBe(1008);
      expect(membershipReads).toBe(membershipReadsAtOpen);
      expect(messages).toEqual([]);
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      vi.useRealTimers();
    }
  });

  it("closes once when concurrent event and resync session checks fail", async () => {
    let sessionReads = 0, invalidate!: () => void;
    const session = { id: "session-1", userId: "viewer", expiresAt: new Date(Date.now() + 60_000), active: true };
    const onSessionQuery = async () => {
      sessionReads += 1;
    };
    const server = createServer();
    const wss = setupLiveEventsWebSocketServer(server, database(() => {}, null, session, onSessionQuery) as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => ({ session: { id: session.id, userId: session.userId }, user: { id: session.userId } }),
      subscribeInvalidation: (_companyId, callback) => { invalidate = callback; return () => {}; },
    });
    let peer: WebSocket | undefined;
    wss.on("connection", socket => { peer = socket as unknown as WebSocket; });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    const messages: string[] = [];
    socket.on("message", data => messages.push(data.toString()));
    try {
      await once(socket, "open");
      expect(peer).toBeDefined();
      server.emit("close");
      expect(sessionReads).toBe(2);
      const normalDelivery = once(socket, "message");
      publishLiveEvent({ companyId: "company", type: "agent.status", payload: { agentId: "agent", status: "running" } });
      expect(JSON.parse((await normalDelivery)[0].toString()).type).toBe("agent.status");
      expect(sessionReads).toBe(4);
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "live.interests", revision: 1, version: 1, runIds: [] }));
      expect(JSON.parse((await subscribed)[0].toString()).type).toBe("live.subscribed");
      expect(sessionReads).toBe(5);
      messages.length = 0;
      const close = vi.spyOn(peer!, "close");
      const closed = once(socket, "close");
      session.active = false;
      publishLiveEvent({ companyId: "company", type: "agent.status", payload: { agentId: "agent", status: "running" } });
      invalidate();
      const [code, reason] = await closed;
      expect(code).toBe(1008);
      expect(reason.toString()).toBe("session expired or revoked");
      const applicationCloseCalls = close.mock.calls.filter(([, closeReason]) => typeof closeReason === "string");
      expect(applicationCloseCalls).toEqual([[1008, "session expired or revoked"]]);
      expect(messages).toEqual([]);
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("does not send an event when the browser session expires during final send validation", async () => {
    vi.useFakeTimers();
    const session = { id: "session-1", userId: "viewer", expiresAt: new Date(Date.now() + 60_000), active: true };
    let countEventValidation = false, eventValidationCalls = 0, release!: () => void, entered!: () => void;
    const order: string[] = [];
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const onSessionQuery = async () => {
      if (!countEventValidation) return;
      eventValidationCalls += 1;
      order.push(eventValidationCalls === 1 ? "early-session-check" : "final-session-check");
      if (eventValidationCalls === 2) {
        entered();
        await pending;
      }
    };
    const db = database(() => {}, null, session, onSessionQuery);
    const select = db.select;
    db.select = (fields = {}) => {
      const query = select(fields);
      const from = query.from;
      query.from = table => {
        if (countEventValidation && getTableName(table) !== getTableName(authSessions) && !order.includes("visibility")) {
          order.push("visibility");
        }
        return from(table);
      };
      return query;
    };
    const server = createServer();
    const wss = setupLiveEventsWebSocketServer(server, db as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => ({ session: { id: session.id, userId: session.userId }, user: { id: session.userId } }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    const messages: string[] = [];
    socket.on("message", data => messages.push(data.toString()));
    const closed = once(socket, "close");
    const toastMock = vi.mocked(taskToastEligible);
    const previousToastImplementation = toastMock.getMockImplementation();
    try {
      await once(socket, "open");
      toastMock.mockImplementationOnce(async () => { order.push("decorate"); return false; });
      countEventValidation = true;
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.updated", entityType: "issue", entityId: "visible", actorType: "system",
      } });
      await started;
      expect(eventValidationCalls).toBe(2);
      expect(order).toEqual(["early-session-check", "visibility", "decorate", "final-session-check"]);
      vi.setSystemTime(session.expiresAt.getTime() + 1);
      release();
      const [code] = await closed;
      expect(code).toBe(1008);
      expect(eventValidationCalls).toBe(2);
      expect(messages).toEqual([]);
    } finally {
      release();
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      toastMock.mockReset();
      toastMock.mockImplementation(previousToastImplementation ?? (async () => false));
      vi.useRealTimers();
    }
  });

  it("does not overlap session revalidation queries while the database is slow", async () => {
    vi.useFakeTimers();
    const session = { id: "session-1", userId: "viewer", expiresAt: new Date(Date.now() + 60_000), active: true };
    let release!: () => void, entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let calls = 0, active = 0, maxActive = 0;
    const onSessionQuery = async () => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (calls === 3) { entered(); await pending; }
      } finally { active -= 1; }
    };
    const server = createServer();
    const wss = setupLiveEventsWebSocketServer(server, database(() => {}, null, session, onSessionQuery) as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async () => ({ session: { id: session.id, userId: session.userId }, user: { id: session.userId } }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      await vi.advanceTimersByTimeAsync(1_000);
      await started;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toBe(3);
      expect(maxActive).toBe(1);
      expect(active).toBe(1);
    } finally {
      release();
      socket.terminate();
      wss.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      vi.useRealTimers();
    }
  });

  it("retains live delivery idle work until the identifier read settles after the last socket closes", async () => {
    const baseline = idleWorkSnapshot().active;
    let release!: () => void, entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const db = database(), select = db.select;
    db.select = (fields = {}) => {
      const query = select(fields);
      if (fields.identifier) {
        const limit = query.limit;
        query.limit = async () => { entered(); await pending; return limit(); };
      }
      return query;
    };
    const server = createServer();
    const wss = setupLiveEventsWebSocketServer(server, db as never, { deploymentMode: "local_trusted" });
    const closed = new Promise<void>(resolve => wss.on("connection", socket => socket.on("close", resolve)));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(baseline));
      // System activity has no actor lookup: this gate is the new identifier SQL.
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.updated", entityType: "issue", entityId: "visible", actorType: "system",
      } });
      await started;
      socket.terminate();
      await closed;
      expect(wss.clients.size).toBe(0);
      expect(idleWorkSnapshot().active).toBe(baseline + 1);
      release();
      await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(baseline));
    } finally {
      release();
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(baseline));
    }
  });

  it.each(["local_trusted", "authenticated"] as const)("keeps authorized notifications when optional identifier reads fail (%s)", async deploymentMode => {
    const db = database();
    const select = db.select;
    const identifierRead = vi.fn();
    db.select = (fields = {}) => {
      if (fields.identifier) {
        identifierRead();
        if (identifierRead.mock.calls.length <= 3) throw new Error("Identifier lookup unavailable");
      }
      return select(fields);
    };
    const server = createServer();
    setupLiveEventsWebSocketServer(server, db as never, { deploymentMode,
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const messages: Array<{ payload: Record<string, unknown> }> = [];
      const delivered = new Promise<void>(resolve => socket.on("message", data => {
        const event = JSON.parse(data.toString());
        messages.push(event);
        if (event.payload.entityId === "after-failure") resolve();
      }));
      const activity = (entityId: string, actorType: string) => publishLiveEvent({
        companyId: "company", type: "activity.logged", payload: {
          action: "issue.updated", entityType: "issue", entityId, actorType,
          actorId: actorType === "user" ? "viewer" : actorType === "agent" ? "agent" : null,
          issueIdentifier: "SPOOF-1", details: { secret: "private task details" },
        },
      });
      if (deploymentMode === "authenticated") activity("hidden", "system");
      for (const actorType of ["system", "agent", "user"]) {
        activity("visible", actorType);
      }
      activity("after-failure", "system");
      await delivered;
      expect(messages).toHaveLength(4);
      expect(identifierRead).toHaveBeenCalledTimes(4);
      for (const [index, actorType] of ["system", "agent", "user"].entries()) {
        const event = messages[index];
        expect(event.payload).toMatchObject({ entityId: "visible", actorType, issueIdentifier: null });
        if (actorType === "agent") expect(event.payload.actorName).toBe("Coder");
        if (actorType === "user") expect(event.payload.actorName).toBe("Alex Example");
        if (deploymentMode === "authenticated") expect(event.payload).not.toHaveProperty("details");
        // Routine updates are not task identity changes.
        expect(event.payload.taskIdentityChanged).toBe(false);
      }
      expect(messages[3].payload.issueIdentifier).toBe("PAP-1234");
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each(["authenticated", "local_trusted"] as const)("delivers useful task content through the real socket (%s)", async deploymentMode => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode,
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const messages: Array<{ payload: Record<string, unknown> }> = [];
      socket.on("message", data => messages.push(JSON.parse(data.toString())));
      const activity = (entityId: string, action: string, details: Record<string, unknown>) => publishLiveEvent({
        companyId: "company", type: "activity.logged", payload: {
          action, entityType: "issue", entityId, actorType: "system", issueTitle: "Spoofed title", details,
          notificationDetails: { bodySnippet: "Spoofed preview" },
        },
      });
      const changes = { status: { from: "in_progress", to: "done" }, description: { from: "private old", to: "private new" } };
      if (deploymentMode === "authenticated") activity("hidden", "issue.comment_added", { bodySnippet: "Hidden comment" });
      let delivery = once(socket, "message");
      activity("visible", "issue.updated", { source: "comment", changes, secret: "private token" });
      await delivery;
      delivery = once(socket, "message");
      activity("visible", "issue.comment_added", { commentId: "comment-1", bodySnippet: "Ready for review", changes, secret: "private token" });
      await delivery;
      expect(messages).toHaveLength(2);
      expect(messages[0].payload).toMatchObject({ issueTitle: "Fix task notifications", notificationDetails: {
        source: "comment", status: "done", statusFrom: "in_progress", descriptionChanged: true,
      } });
      expect(messages[1].payload).toMatchObject({ issueTitle: "Fix task notifications", notificationDetails: {
        commentId: "comment-1", bodySnippet: "Ready for review", status: "done", statusFrom: "in_progress", descriptionChanged: true,
      } });
      if (deploymentMode === "authenticated") {
        expect(messages[1].payload).not.toHaveProperty("details");
        expect(JSON.stringify(messages)).not.toMatch(/private token|private old|private new|Spoofed|Hidden comment/);
      }
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("preserves only an authorized handoff task identity for empty case-panel refresh", async () => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode: "authenticated",
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const messages: Array<{ payload: Record<string, unknown> }> = [];
      socket.on("message", data => messages.push(JSON.parse(data.toString())));
      const activity = (entityId: string, issueId: string, action = "case.handoff_applied") => publishLiveEvent({
        companyId: "company", type: "activity.logged", payload: {
          action, entityType: "case", entityId, issueId,
          details: { instructions: "private handoff instructions", phase: "verification" },
        },
      });
      activity("hidden-case", "visible");
      activity("visible-case", "hidden");
      const first = once(socket, "message");
      activity("visible-case", "visible");
      await first;
      expect(messages).toHaveLength(1);
      expect(messages[0].payload).toEqual({ action: "case.handoff_applied", entityType: "case", entityId: "visible-case", issueId: "visible", actorType: null, actorId: null });
      const second = once(socket, "message");
      activity("visible-case", "visible", "case.updated");
      await second;
      expect(messages[1].payload).toEqual({ action: "case.updated", entityType: "case", entityId: "visible-case", actorType: null, actorId: null });
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("delivers an agent setup progress update to the page with only the checklist id", async () => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode: "authenticated",
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const message = once(socket, "message");
      publishLiveEvent({ companyId: "company", type: "agent_setup_progress.updated", payload: { progressId: "progress-1", token: "never-sent" } });
      const [data] = await message;
      const event = JSON.parse(data.toString());
      expect(event).toMatchObject({ type: "agent_setup_progress.updated", payload: { progressId: "progress-1" } });
      expect(event.payload).toEqual({ progressId: "progress-1" });
    } finally {
      socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("delivers personal Recents receipts only to the owner's connections, without details", async () => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, {
      deploymentMode: "authenticated",
      resolveCloudActor: async (req) => ({ userId: String(req.headers["x-test-viewer"]), companyIds: ["company"] }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`;
    const alice = new WebSocket(url, { headers: { "x-test-viewer": "alice" } });
    const bob = new WebSocket(url, { headers: { "x-test-viewer": "bob" } });
    try {
      await Promise.all([once(alice, "open"), once(bob, "open")]);
      const bobMessages: unknown[] = [];
      bob.on("message", (data) => bobMessages.push(JSON.parse(data.toString())));
      const aliceMessage = once(alice, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "recent_tasks.recorded", entityType: "company", entityId: "company",
        actorType: "user", actorId: "alice", details: { userId: "alice" },
      } });
      const [data] = await aliceMessage;
      expect(JSON.parse(data.toString()).payload).toEqual({ action: "recent_tasks.recorded", entityType: "company", entityId: "company" });
      // A later event for Bob proves the earlier one was withheld, not just slow.
      const bobMessage = once(bob, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "recent_tasks.removed", entityType: "company", entityId: "company",
        actorType: "user", actorId: "bob", details: { userId: "bob" },
      } });
      await bobMessage;
      expect(bobMessages).toHaveLength(1);
      expect(bobMessages[0]).toMatchObject({ payload: { action: "recent_tasks.removed" } });
    } finally {
      alice.terminate(); bob.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses the persisted local-board user identity for local task eligibility", async () => {
    vi.mocked(taskToastEligible).mockImplementation(async (_db, _event, userId) => userId === "local-board");
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode: "local_trusted" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const delivery = once(socket, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.updated", entityType: "issue", entityId: "visible", actorType: "agent", actorId: "agent",
      } });
      const [data] = await delivery;
      expect(JSON.parse(data.toString()).toastEligible).toBe(true);
      expect(JSON.parse(data.toString()).payload.issueIdentifier).toBe("PAP-1234");
      expect(taskToastEligible).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), "local-board");
    } finally {
      socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.mocked(taskToastEligible).mockReset().mockResolvedValue(false);
    }
  });

  it("projects eligibility per viewer and keeps authorized updates on lookup failure", async () => {
    vi.mocked(taskToastEligible).mockImplementation(async (_db, event, userId) => {
      if (event.payload.entityId === "lookup-failure") throw new Error("Relevance unavailable");
      return userId === "alice";
    });
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, {
      deploymentMode: "authenticated",
      resolveCloudActor: async (req) => ({ userId: String(req.headers["x-test-viewer"]), companyIds: ["company"] }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`;
    const alice = new WebSocket(url, { headers: { "x-test-viewer": "alice" } });
    const bob = new WebSocket(url, { headers: { "x-test-viewer": "bob" } });
    try {
      await Promise.all([once(alice, "open"), once(bob, "open")]);
      for (const entityId of ["visible", "lookup-failure"]) {
        const deliveries = Promise.all([once(alice, "message"), once(bob, "message")]);
        const original = publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
          action: "issue.comment_added", entityType: "issue", entityId, actorType: "agent", actorId: "agent",
        } });
        const [a, b] = (await deliveries).map(([data]) => JSON.parse(data.toString()));
        expect(a.toastEligible).toBe(entityId === "visible");
        expect(b.toastEligible).toBe(false);
        expect(a.payload.entityId).toBe(entityId);
        expect(b.payload.entityId).toBe(entityId);
        expect(a.payload.issueIdentifier).toBe("PAP-1234");
        expect(b.payload.issueIdentifier).toBe("PAP-1234");
        expect(original).not.toHaveProperty("toastEligible");
      }
    } finally {
      alice.terminate(); bob.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      vi.mocked(taskToastEligible).mockReset().mockResolvedValue(false);
    }
  });

  it.each(["authenticated", "local_trusted"] as const)("keeps task and actor identity for %s without exposing hidden tasks or copying private details", async (deploymentMode) => {
    const server = createServer();
    setupLiveEventsWebSocketServer(server, database() as never, { deploymentMode,
      resolveCloudActor: async () => ({ userId: "viewer", companyIds: ["company"] }) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/companies/company/events/ws`);
    try {
      await once(socket, "open");
      const messages: Array<{ payload: Record<string, unknown> }> = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const activity = (entityId: string, actorType = "user") => publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.created", entityType: "issue", entityId, actorType, actorId: actorType === "user" ? "viewer" : "agent",
        issueIdentifier: "SPOOF-1", issueTitle: "Untrusted title",
        details: { bodySnippet: "private comment", secret: "not for the socket" },
      } });
      if (deploymentMode === "authenticated") activity("hidden");
      const first = once(socket, "message");
      activity("visible");
      await first;
      expect(messages).toHaveLength(1);
      expect(messages[0].payload).toMatchObject({ action: "issue.created", entityType: "issue", entityId: "visible", issueIdentifier: "PAP-1234", issueTitle: "Fix task notifications", notificationDetails: {}, actorType: "user", actorId: "viewer", actorName: "Alex Example", actorImage: "/alex.png" });
      if (deploymentMode === "authenticated") expect(messages[0].payload).not.toHaveProperty("details");
      const second = once(socket, "message");
      activity("visible", "agent");
      await second;
      expect(messages[1].payload).toMatchObject({ issueIdentifier: "PAP-1234", actorName: "Coder", actorType: "agent", actorId: "agent", actorAppearance: { paletteId: "bubblegum-sky" } });
      if (deploymentMode === "authenticated") expect(messages[1].payload).not.toHaveProperty("details");
      expect(messages[0].payload.taskIdentityChanged).toBe(true);
      const third = once(socket, "message");
      publishLiveEvent({ companyId: "company", type: "activity.logged", payload: {
        action: "issue.updated", entityType: "issue", entityId: "visible", actorType: "user", actorId: "viewer",
        details: { title: "Secret new title", hiddenAt: null },
      } });
      await third;
      expect(messages[2].payload.taskIdentityChanged).toBe(true);
      expect(messages[2].payload.notificationDetails).toEqual({});
      if (deploymentMode === "authenticated") expect(JSON.stringify(messages[2].payload)).not.toContain("Secret new title");
    } finally {
      socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});


describe("activity profile query boundaries", () => {
  it.each([
    ["chat agent", "system", "conversation", { status: "in_review", conversationState: "waiting", conversationSessionGeneration: 2 }, true],
    ["chat agent", "user", "viewer", { status: "todo", source: "comment", reopened: true, reopenedFrom: "done" }, true],
    [null, "user", "viewer", { status: "done" }, false],
    ["chat agent", "user", "viewer", { status: "todo", projectId: "another project" }, false],
    ["chat agent", "user", "viewer", { status: "todo", _previous: { hiddenAt: null } }, false],
  ] as const)("classifies display updates only for a chat with a known edit (%j, %s, %s, %j)", async (agent, actorType, actorId, details, expected) => {
    const result = await activityToastIdentity(database(undefined, agent) as never, "company-A", {
      entityType: "issue", entityId: "task-A", action: "issue.updated", actorType, actorId, details,
    });
    expect("chatTaskPanelsUnchanged" in result && result.chatTaskPanelsUnchanged === true).toBe(expected);
  });

  it("passes only the native committer's top-level panel hint without a database read", async () => {
    const db = { select: vi.fn() };
    const event = { action: "issue.status_decision_recorded", entityType: "issue", entityId: "chat-1",
      actorType: "system", actorId: "native-status-committer", details: { runId: "private", chatTaskPanelsUnchanged: true } };
    const actor = { actorType: event.actorType, actorId: event.actorId };
    expect(await activityToastIdentity(db as never, "company", event)).toEqual(actor);
    expect(await activityToastIdentity(db as never, "company", { ...event, chatTaskPanelsUnchanged: true }))
      .toEqual({ ...actor, chatTaskPanelsUnchanged: true });
    expect(await activityToastIdentity(db as never, "company", { ...event, actorType: "user", chatTaskPanelsUnchanged: true }))
      .toEqual({ ...actor, actorType: "user" });
    expect(db.select).not.toHaveBeenCalled();
  });

  it("only sends the steered comment ID from the authorized issue and company", async () => {
    const where = vi.fn();
    const db = database((_kind, condition) => where(new PgDialect().sqlToQuery(condition)));
    const commentId = "55b2f474-2895-4638-ad18-f838cc63a1e6";
    const result = await activityToastIdentity(db as never, "company-A", {
      action: "issue.queued_comment_steered", entityType: "issue", entityId: "task-A",
      details: { commentId, targetRunId: "private", bodySnippet: "private" },
    });
    expect(result).toEqual({ actorType: null, actorId: null, commentInputId: "verified-comment" });
    expect(where).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ params: ["company-A", "task-A", commentId] }));
  });

  it("reads the task identifier within its company even when there is no actor", async () => {
    const predicates: { sql: string; params: unknown[] }[] = [];
    const db = database((_kind, condition) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition);
      predicates.push({ sql, params });
    });
    expect(await activityToastIdentity(db as never, "company-A", {
      action: "issue.updated", entityType: "issue", entityId: "task-A", actorType: "system",
    })).toMatchObject({ issueIdentifier: "PAP-1234" });
    expect(predicates[0]).toEqual({ sql: '("issues"."company_id" = $1 and "issues"."id" = $2)', params: ["company-A", "task-A"] });
    // Titles are secret-checked on write, so a title-only toast reads no run history.
    expect(predicates).toHaveLength(2);
    expect(predicates[1]).toEqual({ sql: '"instance_settings"."singleton_key" = $1', params: ["default"] });
  });

  it("requires the exact company, human actor, and active membership before reading a person profile", async () => {
    const predicates: { kind: string; sql: string; params: unknown[] }[] = [];
    const db = database((kind, condition) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition);
      predicates.push({ kind, sql, params });
    });
    await activityToastIdentity(db as never, "company-A", {
      action: "issue.created", actorType: "user", actorId: "person-A",
    });
    expect(predicates).toEqual([
      { kind: "join", sql: '"user"."id" = "company_memberships"."principal_id"', params: [] },
      { kind: "where", sql: '("company_memberships"."company_id" = $1 and "company_memberships"."principal_type" = $2 and "company_memberships"."principal_id" = $3 and "company_memberships"."status" = $4)',
        params: ["company-A", "user", "person-A", "active"] },
    ]);
  });

  it("requires both the exact company and agent ID before reading an agent profile", async () => {
    const predicates: { kind: string; sql: string; params: unknown[] }[] = [];
    const db = database((kind, condition) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition);
      predicates.push({ kind, sql, params });
    });
    await activityToastIdentity(db as never, "company-A", {
      action: "issue.created", actorType: "agent", actorId: "agent-A",
    });
    expect(predicates).toEqual([
      { kind: "where", sql: '("agents"."company_id" = $1 and "agents"."id" = $2)',
        params: ["company-A", "agent-A"] },
    ]);
  });
});

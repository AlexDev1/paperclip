import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  chatConversations,
  chatEndpoints,
  chatExternalPrincipals,
  chatPublications,
  fastResponseRequests,
  heartbeatRuns,
  issueComments,
  issueThreadInteractions,
  issueTreeHolds,
  issues,
  issueWatchdogs,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";
import {
  deliverConversationComments,
  conversationReplay,
  prepareConversationTurn,
  settleConversationTurn,
  undeliveredConversationComments,
} from "../services/agent-conversations.js";
import { issueService } from "../services/issues.js";
import { passiveIdleConversation } from "../services/conversation-idle-proof.js";
import {
  describeEmbeddedPostgres,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("browser issue comment persistence", () => {
  const ctx = useEmbeddedPostgres("paperclip-browser-issue-comments-");

  function app(actor: Express.Request["actor"], options: Parameters<typeof issueRoutes>[2] = {}) {
    const result = express();
    result.use(express.json());
    result.use((req, _res, next) => { req.actor = actor; next(); });
    result.use("/api", issueRoutes(ctx.db, {} as never, options));
    result.use(errorHandler);
    return result;
  }

  async function seed(options: { ownerChat?: boolean; externalWaiting?: boolean; privateIssue?: boolean; stopped?: boolean; paused?: boolean; generation?: number }) {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Browser comment");
    const [agent] = await ctx.db.insert(agents).values({
      companyId: company.companyId,
      name: `Agent ${randomUUID()}`,
      role: "assistant",
      adapterType: "process",
      status: options.paused ? "paused" : "idle",
    }).returning();
    const issueId = randomUUID();
    const [prefix] = await ctx.db.execute<{ issue_prefix: string }>(
      sql`select issue_prefix from companies where id = ${company.companyId}`,
    );
    await ctx.db.insert(issues).values({
      id: issueId,
      companyId: company.companyId,
      identifier: `${prefix!.issue_prefix}-1`,
      issueNumber: 1,
      title: "Browser save target",
      status: options.stopped ? "done" : "in_review",
      assigneeAgentId: options.privateIssue ? null : agent!.id,
      ...(options.privateIssue ? { visibility: "private", responsibleUserId: company.userId } : {}),
      ...(options.ownerChat ? {
        conversationAgentId: agent!.id,
        conversationUserId: company.userId,
        conversationState: "waiting",
        ...(options.generation !== undefined ? { conversationSessionGeneration: options.generation } : {}),
      } : {}),
    });
    let externalConversationId: string | null = null;
    if (options.externalWaiting) {
      const applicationId = randomUUID();
      const connectionId = randomUUID();
      const endpointId = randomUUID();
      externalConversationId = randomUUID();
      await ctx.db.insert(toolApplications).values({
        id: applicationId,
        companyId: company.companyId,
        name: `Chat ${applicationId}`,
        type: "chat",
      });
      await ctx.db.insert(toolConnections).values({
        id: connectionId,
        companyId: company.companyId,
        applicationId,
        name: "Chat without provider credentials",
        uid: connectionId,
        transport: "chat_sdk",
        connectionPurpose: "channel",
        enabled: true,
        status: "active",
      });
      await ctx.db.insert(chatEndpoints).values({
        id: endpointId,
        companyId: company.companyId,
        connectionId,
        provider: "slack",
        publicId: `endpoint-${endpointId}`,
        assignedAgentId: agent!.id,
        status: "active",
      });
      await ctx.db.insert(chatConversations).values({
        id: externalConversationId,
        companyId: company.companyId,
        endpointId,
        issueId,
        externalConversationId: `external-${externalConversationId}`,
        externalLabel: "Waiting conversation",
        state: "waiting",
      });
    }
    return { ...company, issueId, agentId: agent!.id, externalConversationId };
  }

  async function configureWatchdog(companyId: string, issueId: string, watchdogAgentId: string) {
    const [watchdog] = await ctx.db.insert(issueWatchdogs).values({
      companyId,
      issueId,
      watchdogAgentId,
      instructions: "Review the stopped task.",
      status: "active",
    }).returning();
    return watchdog!;
  }

  async function counts(companyId: string, issueId: string) {
    const [wakes, publications, fastResponses, activity] = await Promise.all([
      ctx.db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.companyId, companyId), sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`)),
      ctx.db.select({ id: chatPublications.id }).from(chatPublications)
        .where(and(eq(chatPublications.companyId, companyId), eq(chatPublications.issueId, issueId))),
      ctx.db.select({ id: fastResponseRequests.id }).from(fastResponseRequests)
        .where(and(eq(fastResponseRequests.companyId, companyId), eq(fastResponseRequests.issueId, issueId))),
      ctx.db.select({ id: activityLog.id }).from(activityLog)
        .where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, issueId))),
    ]);
    return { wakes: wakes.length, publications: publications.length, fastResponses: fastResponses.length, activity: activity.length };
  }

  it("saves a browser POST on the owner chat without resuming it or admitting work", async () => {
    const f = await seed({ ownerChat: true });
    const [interaction] = await ctx.db.insert(issueThreadInteractions).values({
      companyId: f.companyId,
      issueId: f.issueId,
      kind: "request_confirmation",
      payload: { version: 1, prompt: "Keep this request pending?", supersedeOnUserComment: true },
    }).returning();
    const before = await counts(f.companyId, f.issueId);
    const response = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "Saved browser note", clientRequestId: randomUUID() });
    expect(response.status, JSON.stringify(response.body)).toBe(201);

    const [saved] = await ctx.db.select().from(issueComments).where(eq(issueComments.id, response.body.id));
    const [issue] = await ctx.db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(saved).toMatchObject({ body: "Saved browser note", authorType: "user", authorUserId: f.userId });
    expect(issue).toMatchObject({ status: "in_review", conversationState: "waiting" });
    const [pendingInteraction] = await ctx.db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interaction!.id));
    expect(pendingInteraction?.status).toBe("pending");
    expect(await counts(f.companyId, f.issueId)).toEqual({ ...before, activity: before.activity + 1 });
  });

  it("rejects a client supplied service delivery label", async () => {
    const f = await seed({ ownerChat: true });
    const response = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "Forged browser label", kvLabels: { "paperclip.conversation_delivery": "save_only" } });

    expect(response.status).toBe(400);
    expect(await ctx.db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(0);
  });

  it("does not release pause or advance generation for browser /new or recovery", async () => {
    const f = await seed({ ownerChat: true, generation: 4 });
    const [hold] = await ctx.db.insert(issueTreeHolds).values({
      companyId: f.companyId,
      rootIssueId: f.issueId,
      mode: "pause",
      status: "active",
      createdByActorType: "user",
      createdByUserId: f.userId,
    }).returning();
    const response = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "/new", clientRequestId: randomUUID() });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const [afterPost] = await ctx.db.select().from(issues).where(eq(issues.id, f.issueId));
    const [holdAfterPost] = await ctx.db.select().from(issueTreeHolds).where(eq(issueTreeHolds.id, hold!.id));
    expect(afterPost).toMatchObject({ conversationSessionGeneration: 4, conversationState: "waiting", status: "in_review" });
    expect(holdAfterPost?.status).toBe("active");

    const { recoveryService } = await import("../services/recovery/service.js");
    const wake = vi.fn(async () => null);
    const recovery = recoveryService(ctx.db, { enqueueWakeup: wake });
    await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
    await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
    expect(wake).not.toHaveBeenCalled();
    expect(await counts(f.companyId, f.issueId)).toMatchObject({ wakes: 0, fastResponses: 0 });
    const [afterRecovery] = await ctx.db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(afterRecovery).toMatchObject({ conversationSessionGeneration: 4, conversationState: "waiting", status: "in_review" });
    const [afterRecoveryHold] = await ctx.db.select().from(issueTreeHolds).where(eq(issueTreeHolds.id, hold!.id));
    expect(afterRecoveryHold?.status).toBe("active");
  });

  it("replays a browser POST once and rejects a changed body for the same key", async () => {
    const f = await seed({ ownerChat: true });
    const clientRequestId = randomUUID();
    const route = () => request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "Retry this browser note", clientRequestId });
    const first = await route();
    const repeat = await route();
    const changed = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "Different text", clientRequestId });

    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(repeat.status, JSON.stringify(repeat.body)).toBe(201);
    expect(repeat.body.id).toBe(first.body.id);
    expect(changed.status).toBe(409);
    expect(await ctx.db.select().from(activityLog).where(and(
      eq(activityLog.companyId, f.companyId),
      eq(activityLog.entityId, f.issueId),
      eq(activityLog.action, "issue.comment_added"),
    ))).toHaveLength(1);
  });

  it.each(["browser-first", "private-first"] as const)("preserves the first-insert delivery mode for %s cross-route retries", async (order) => {
    const f = await seed({ ownerChat: true, paused: true });
    const clientRequestId = randomUUID();
    const browser = () => request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "Cross-route retry", clientRequestId });
    const privateRoute = () => request(app(f.actor as Express.Request["actor"]))
      .post(`/api/issues/${f.issueId}/comments`)
      .send({ body: "Cross-route retry", clientRequestId });
    const first = order === "browser-first" ? await browser() : await privateRoute();
    const repeat = order === "browser-first" ? await privateRoute() : await browser();
    const [saved] = await ctx.db.select().from(issueComments).where(eq(issueComments.id, first.body.id));

    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(repeat.status, JSON.stringify(repeat.body)).toBe(201);
    expect(repeat.body.id).toBe(first.body.id);
    expect(saved?.kvLabels["paperclip.conversation_delivery"])
      .toBe(order === "browser-first" ? "save_only" : undefined);
    expect(await ctx.db.select().from(activityLog).where(and(
      eq(activityLog.companyId, f.companyId), eq(activityLog.entityId, f.issueId),
      eq(activityLog.action, "issue.comment_added"),
    ))).toHaveLength(1);
  });

  it("keeps browser owner-chat comments out of the durable delivery outbox", async () => {
    const f = await seed({ ownerChat: true });
    const response = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "Save without delivering", clientRequestId: randomUUID() });
    expect(response.status, JSON.stringify(response.body)).toBe(201);

    const [saved] = await ctx.db.select().from(issueComments).where(eq(issueComments.id, response.body.id));
    expect(await undeliveredConversationComments(ctx.db, f.companyId, f.issueId)).toEqual([]);
    expect(saved?.kvLabels).toMatchObject({ "paperclip.conversation_delivery": "save_only" });
  });

  it("does not count browser owner-chat comments as passive idle debt", async () => {
    const f = await seed({ ownerChat: true, paused: true });
    const idle = async () => {
      const [row] = await ctx.db.execute<{ idle: boolean }>(sql`
        select (${sql.raw(passiveIdleConversation("i"))}) as idle
        from issues i where i.id = ${f.issueId}::uuid
      `);
      return row?.idle;
    };
    expect(await idle()).toBe(true);

    const browser = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "Saved but not delivered", clientRequestId: randomUUID() });
    expect(browser.status, JSON.stringify(browser.body)).toBe(201);
    expect(await idle()).toBe(true);
    expect(await ctx.db.select().from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.issueId, f.issueId), eq(issueThreadInteractions.status, "pending"),
    ))).toHaveLength(0);
    expect(await counts(f.companyId, f.issueId)).toMatchObject({ wakes: 0 });

    const privateResponse = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/issues/${f.issueId}/comments`)
      .send({ body: "Private route delivery debt", clientRequestId: randomUUID() });
    expect(privateResponse.status, JSON.stringify(privateResponse.body)).toBe(201);
    const [privateComment] = await ctx.db.select().from(issueComments).where(eq(issueComments.id, privateResponse.body.id));
    expect(privateComment).toMatchObject({
      authorType: "user", authorUserId: f.userId, origin: "comment",
      kvLabels: expect.not.objectContaining({ "paperclip.conversation_delivery": "save_only" }),
    });
    expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issueId)))[0])
      .toMatchObject({ status: "in_review", conversationState: "active" });
    expect(await ctx.db.select().from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.issueId, f.issueId), eq(issueThreadInteractions.status, "pending"),
    ))).toHaveLength(0);
    expect(await counts(f.companyId, f.issueId)).toMatchObject({ wakes: 0 });
    expect(await idle()).toBe(false);
    await ctx.db.update(issues).set({ conversationState: "waiting" }).where(eq(issues.id, f.issueId));
    expect((await ctx.db.select().from(issues).where(eq(issues.id, f.issueId)))[0])
      .toMatchObject({ status: "in_review", conversationState: "waiting" });
    expect(await idle()).toBe(false);
  });

  it("delivers only the private comment after browser save through recovery and outbox", async () => {
    const { recoveryService } = await import("../services/recovery/service.js");
    const f = await seed({ ownerChat: true, generation: 3 });
    const db = ctx.db;
    const issue = { id: f.issueId, companyId: f.companyId, conversationAgentId: f.agentId };
    await instanceSettingsService(db).updateExperimental({ enableAgentChat: true, enableFastResponses: true });
    const enqueue = vi.fn<Parameters<typeof recoveryService>[1]["enqueueWakeup"]>(async (agentId, options) => {
      if (!options?.idempotencyKey || !options.payload
        || typeof options.payload.commentId !== "string" || typeof options.payload.issueId !== "string") return null;
      await db.insert(agentWakeupRequests).values({
        companyId: f.companyId, agentId, source: options.source ?? "on_demand", triggerDetail: options.triggerDetail,
        reason: options.reason, idempotencyKey: options.idempotencyKey,
        requestedByActorType: options.requestedByActorType, requestedByActorId: options.requestedByActorId,
        payload: options.payload, status: "queued",
      });
      return null;
    });
    const recovery = recoveryService(db, { enqueueWakeup: enqueue });
    const recover = () => recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
    const pending = () => undeliveredConversationComments(db, f.companyId, f.issueId);
    const state = async () => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0];
    const clientRequestId = randomUUID();
    const path = `/api/browser/issues/${f.issueId}/comments`;
    const browser = await request(app(f.actor as Express.Request["actor"]))
      .post(path).send({ body: "Visible browser note", clientRequestId }).expect(201);
    await request(app(f.actor as Express.Request["actor"]))
      .post(path).send({ body: "Visible browser note", clientRequestId }).expect(201);

    const [browserComment] = await db.select().from(issueComments).where(eq(issueComments.id, browser.body.id));
    expect(browserComment).toMatchObject({
      authorType: "user", authorUserId: f.userId, origin: "comment", clientRequestId,
      kvLabels: { "paperclip.conversation_delivery": "save_only" },
    });
    expect(await pending()).toEqual([]);
    await deliverConversationComments(db, issue, enqueue);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await recover()).skipped).toBe(1);
      expect(await state()).toMatchObject({ status: "in_review", conversationState: "waiting", conversationSessionGeneration: 3 });
      expect(await counts(f.companyId, f.issueId)).toMatchObject({ wakes: 0, fastResponses: 0 });
      expect(enqueue).not.toHaveBeenCalled();
    }

    const [privateComment] = await db.insert(issueComments).values({
      companyId: f.companyId, issueId: f.issueId, authorType: "user", authorUserId: f.userId,
      body: "Private delivery debt", clientRequestId: randomUUID(),
      kvLabels: { "example.foreign": "preserve" },
    }).returning();
    expect((await pending()).map(comment => comment.id)).toEqual([privateComment!.id]);
    const firstPrivateRecovery = await recover();
    expect(firstPrivateRecovery.skipped).toBe(1);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(f.agentId, expect.objectContaining({
      idempotencyKey: `conversation-comment:${privateComment!.id}`,
      payload: expect.objectContaining({ commentId: privateComment!.id, issueId: f.issueId }),
    }));
    const [firstReceipt] = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${privateComment!.id}`));
    expect(await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${privateComment!.id}`))).toHaveLength(1);
    expect(firstReceipt).toMatchObject({
      idempotencyKey: `conversation-comment:${privateComment!.id}`,
      status: "queued",
      payload: expect.objectContaining({ commentId: privateComment!.id, issueId: f.issueId }),
    });
    expect(await pending()).toEqual([]);
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain(browserComment!.id);
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain(clientRequestId);
    expect(await db.select().from(fastResponseRequests).where(eq(fastResponseRequests.issueId, f.issueId)))
      .toEqual([]);

    await deliverConversationComments(db, issue, enqueue);
    await deliverConversationComments(db, issue, enqueue);
    await recover();

    expect(enqueue).toHaveBeenCalledExactlyOnceWith(f.agentId, expect.objectContaining({
      idempotencyKey: `conversation-comment:${privateComment!.id}`,
      payload: expect.objectContaining({ commentId: privateComment!.id, issueId: f.issueId }),
    }));
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain(browserComment!.id);
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain(clientRequestId);
    expect(await pending()).toEqual([]);
    expect(await counts(f.companyId, f.issueId)).toMatchObject({ wakes: 1, fastResponses: 0 });
    const [wake] = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${privateComment!.id}`));
    expect(wake).toMatchObject({ payload: expect.objectContaining({ commentId: privateComment!.id, issueId: f.issueId }) });
    expect(JSON.stringify(wake)).not.toContain(browserComment!.id);
    expect(JSON.stringify(wake)).not.toContain(clientRequestId);
    const fastResponses = await db.select().from(fastResponseRequests).where(eq(fastResponseRequests.issueId, f.issueId));
    expect(fastResponses).toEqual([]);
    expect(JSON.stringify(fastResponses)).not.toContain(browserComment!.id);
  });

  it("keeps a browser save outside answered-question progress and parks the successful turn", async () => {
    const f = await seed({ ownerChat: true });
    const original = await issueService(ctx.db).addComment(f.issueId, "Which color?", { userId: f.userId });
    const [question] = await ctx.db.insert(issueThreadInteractions).values({
      companyId: f.companyId,
      issueId: f.issueId,
      kind: "ask_user_questions",
      status: "answered",
      sourceRunId: null,
      createdByAgentId: f.agentId,
      resolvedByUserId: f.userId,
      payload: { version: 1, questions: [] },
      result: { version: 1, answers: [] },
    }).returning();
    const [run] = await ctx.db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.agentId,
      status: "running",
      contextSnapshot: {
        issueId: f.issueId,
        taskKey: f.issueId,
        wakeCommentId: original.id,
        interactionId: question!.id,
        interactionKind: "ask_user_questions",
        interactionStatus: "answered",
      },
    }).returning();
    const browser = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/browser/issues/${f.issueId}/comments`)
      .send({ body: "Saved while the historical answer is pending", clientRequestId: randomUUID() });
    expect(browser.status, JSON.stringify(browser.body)).toBe(201);

    const prepared = await prepareConversationTurn(ctx.db, run!);
    const preparedContext: Record<string, unknown> = prepared.context;
    expect(preparedContext.conversationReplyBoundaryCommentId).toBe(original.id);
    await issueService(ctx.db).addComment(f.issueId, "Blue.", { agentId: f.agentId, runId: run!.id });
    expect(await settleConversationTurn(ctx.db, {
      id: run!.id,
      companyId: f.companyId,
      status: "succeeded",
      contextSnapshot: prepared.context,
    })).toBe(true);

    const [parked] = await ctx.db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(parked).toMatchObject({ conversationState: "waiting", status: "in_review" });
    const replayThroughCommentId = preparedContext.conversationReplayThroughCommentId;
    if (typeof replayThroughCommentId !== "string") {
      throw new Error("Expected conversation replay boundary to be a comment ID");
    }
    const replay = await conversationReplay(
      ctx.db,
      f.companyId,
      f.issueId,
      original.id,
      replayThroughCommentId,
    );
    expect(replay).toContain("Which color?");
    expect(replay).toContain("Saved while the historical answer is pending");
  });

  it("delivers an otherwise-labeled private message beyond 100 saved browser comments once", async () => {
    const f = await seed({ ownerChat: true });
    await ctx.db.insert(issueComments).values(Array.from({ length: 101 }, (_, index) => ({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      authorType: "user" as const,
      clientRequestId: `browser-${index}`,
      body: `Saved browser comment ${index}`,
      kvLabels: { "paperclip.conversation_delivery": "save_only" },
    })));
    const [privateMessage] = await ctx.db.insert(issueComments).values({
      companyId: f.companyId,
      issueId: f.issueId,
      authorUserId: f.userId,
      authorType: "user",
      clientRequestId: "private-message-after-browser-comments",
      body: "Deliver this private message",
      kvLabels: { "example.foreign": "preserve" },
    }).returning();
    const enqueue = vi.fn(async (_agentId: string, options: { source: "on_demand"; triggerDetail: "manual"; reason: string; idempotencyKey: string; requestedByActorType: "user"; requestedByActorId: string | null; payload: Record<string, unknown>; contextSnapshot: Record<string, unknown> }) => {
      await ctx.db.insert(agentWakeupRequests).values({
        companyId: f.companyId,
        agentId: f.agentId,
        source: options.source,
        triggerDetail: options.triggerDetail,
        reason: options.reason,
        idempotencyKey: options.idempotencyKey,
        requestedByActorType: options.requestedByActorType,
        requestedByActorId: options.requestedByActorId,
        payload: options.payload,
        status: "queued",
      });
    });
    const issue = { id: f.issueId, companyId: f.companyId, conversationAgentId: f.agentId };

    expect(await undeliveredConversationComments(ctx.db, f.companyId, f.issueId)).toMatchObject([
      { id: privateMessage!.id, kvLabels: { "example.foreign": "preserve" } },
    ]);
    await deliverConversationComments(ctx.db, issue, enqueue);
    await deliverConversationComments(ctx.db, issue, enqueue);

    expect(enqueue).toHaveBeenCalledExactlyOnceWith(f.agentId, expect.objectContaining({
      idempotencyKey: `conversation-comment:${privateMessage!.id}`,
      payload: expect.objectContaining({ commentId: privateMessage!.id, issueId: f.issueId }),
    }));
    expect(await ctx.db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, `conversation-comment:${privateMessage!.id}`))).toHaveLength(1);
  });

  it.each(["POST", "PATCH"] as const)("saves browser %s comments without evaluating a configured watchdog", async (method) => {
    const f = await seed({ stopped: true });
    const watchdog = await configureWatchdog(f.companyId, f.issueId, f.agentId);
    const response = method === "POST"
      ? await request(app(f.actor as Express.Request["actor"]))
        .post(`/api/browser/issues/${f.issueId}/comments`).send({ body: "Browser save" })
      : await request(app(f.actor as Express.Request["actor"]))
        .patch(`/api/browser/issues/${f.issueId}`).send({ comment: "Browser save" });
    expect(response.status, JSON.stringify(response.body)).toBe(method === "POST" ? 201 : 200);

    const [saved] = await ctx.db.select().from(issueComments)
      .where(and(eq(issueComments.issueId, f.issueId), eq(issueComments.body, "Browser save")));
    const [afterWatchdog] = await ctx.db.select().from(issueWatchdogs).where(eq(issueWatchdogs.id, watchdog.id));
    expect(saved).toMatchObject({ body: "Browser save", authorType: "user", authorUserId: f.userId });
    expect(afterWatchdog?.triggerCount).toBe(0);
    expect(await ctx.db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, f.agentId))).toHaveLength(0);
    expect(await ctx.db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.entityId, f.issueId))).then(rows => rows.length)).toBeGreaterThan(0);
  });

  it("keeps watchdog evaluation on the private comment route", async () => {
    const f = await seed({ privateIssue: true, stopped: true });
    const watchdog = await configureWatchdog(f.companyId, f.issueId, f.agentId);
    const taskWatchdogEnqueueWakeup = vi.fn(async () => null);
    const response = await request(app(f.actor as Express.Request["actor"], { taskWatchdogEnqueueWakeup }))
      .post(`/api/issues/${f.issueId}/comments`).send({ body: "Private control comment" });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const [afterWatchdog] = await ctx.db.select().from(issueWatchdogs).where(eq(issueWatchdogs.id, watchdog.id));
    expect(afterWatchdog?.triggerCount).toBe(1);
    expect(taskWatchdogEnqueueWakeup).toHaveBeenCalledExactlyOnceWith(
      f.agentId,
      expect.objectContaining({ reason: "task_watchdog_stopped_subtree" }),
    );
    expect(await ctx.db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, f.agentId))).toHaveLength(0);
  });

  it("expires a supersedable confirmation on a private issue comment", async () => {
    const f = await seed({ privateIssue: true });
    const [interaction] = await ctx.db.insert(issueThreadInteractions).values({
      companyId: f.companyId,
      issueId: f.issueId,
      kind: "request_confirmation",
      payload: { version: 1, prompt: "Expire this request on a private comment?", supersedeOnUserComment: true },
    }).returning();
    const response = await request(app(f.actor as Express.Request["actor"]))
      .post(`/api/issues/${f.issueId}/comments`)
      .send({ body: "Private comment supersedes the request" });
    expect(response.status, JSON.stringify(response.body)).toBe(201);

    const [saved] = await ctx.db.select().from(issueComments).where(eq(issueComments.id, response.body.id));
    const [expiredInteraction] = await ctx.db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interaction!.id));
    expect(saved).toMatchObject({ body: "Private comment supersedes the request", authorType: "user", authorUserId: f.userId });
    expect(expiredInteraction).toMatchObject({ status: "expired", result: { outcome: "superseded_by_comment" } });
  });

  it("saves a browser PATCH comment while an external conversation is waiting", async () => {
    const f = await seed({ externalWaiting: true });
    await instanceSettingsService(ctx.db).updateExperimental({ enableChatConnectors: true, enableFastResponses: true });
    const before = await counts(f.companyId, f.issueId);
    const response = await request(app(f.actor as Express.Request["actor"]))
      .patch(`/api/browser/issues/${f.issueId}`)
      .send({ comment: "Saved browser patch note" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const [saved] = await ctx.db.select().from(issueComments)
      .where(and(eq(issueComments.issueId, f.issueId), eq(issueComments.body, "Saved browser patch note")));
    const [issue] = await ctx.db.select().from(issues).where(eq(issues.id, f.issueId));
    const [conversation] = await ctx.db.select().from(chatConversations)
      .where(eq(chatConversations.id, f.externalConversationId!));
    expect(saved).toMatchObject({ body: "Saved browser patch note", authorType: "user", authorUserId: f.userId });
    expect(issue).toMatchObject({ status: "in_review" });
    expect(conversation).toMatchObject({ state: "waiting" });
    expect(await ctx.db.select({ id: chatExternalPrincipals.id }).from(chatExternalPrincipals)
      .where(eq(chatExternalPrincipals.companyId, f.companyId))).toHaveLength(0);
    const after = await counts(f.companyId, f.issueId);
    expect(after).toMatchObject({ wakes: 0, publications: 0, fastResponses: 0 });
    expect(after.activity).toBe(before.activity + 2);
  });

});

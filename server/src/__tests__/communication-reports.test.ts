import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, communicationDeliveryOutbox as outbox, heartbeatRuns, issues } from "@paperclipai/db";
import { communicationReportV1Schema, defaultCommunicationPolicy } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { communicationChatPublication, communicationReportWorker, createCommunication, createCommunicationReports, reportSubject } from "../modules/communication/index.js";
import { communicationRetryAt, renderStoredCommunicationReport, reportContentHash } from "../modules/communication/application/reports.js";
import { reportForAudience, reportMarkdown } from "../modules/communication/domain/renderer.js";
import { projectSafeChatPublicationText } from "../services/chat-publication-projection.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import { assetRoutes } from "../routes/assets.js";
import { issueRoutes } from "../routes/issues.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import type { StorageService } from "../storage/types.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, type BoardActor, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

const payload = communicationReportV1Schema.parse({
  version: 1, title: 'Проверка <script>alert("secret")</script>', status: "Готово", summary: "Краткая сводка",
  chunks: [
    { heading: "Проверки", blocks: [
      { type: "graph", blockId: "branch", caption: "Проверка", alt: "Ветка ошибки прекращает доставку",
        nodes: [{ id: "begin", label: "Запуск", owner: "Сервер", state: "Готов" },
          { id: "pass", label: "Выдать", owner: "Сервер", state: "Готов" },
          { id: "fail", label: "Остановить", owner: "Оператор", state: "Ошибка" }],
        edges: [{ from: "begin", to: "pass", condition: "Успех" }, { from: "begin", to: "fail", condition: "Ошибка" }] },
      { type: "series", blockId: "metric", metric: "Разница", unit: "мс", period: "Неделя", presentation: "line",
        kind: "estimate", sourceRef: { kind: "https", url: "https://example.org/measure?q=token#secret" },
        method: "Медиана", points: [{ label: "1", value: -5 }, { label: "2", value: null }, { label: "3", value: 10 }],
        conclusion: "Разница выросла" },
    ] },
    { heading: "Доказательства", blocks: [
      { type: "code", blockId: "code", language: "ts", text: "<img src=x onerror=alert(1)>\n~~~~" },
      { type: "attachment", blockId: "attachment", label: "Логи", assetId: "other-company-asset" },
    ] },
  ],
});
const submission = { logicalResponseId: "reply", baseRevision: 0, contractRevision: null, kind: "final" as const, payload };

describe("communication report rendering", () => {
  it("renders typed branches, estimates with gaps, escaped code, and every block exactly once", () => {
    const safe = reportForAudience(payload, (text) => text, null);
    const html = renderStoredCommunicationReport(safe, "final", reportContentHash(safe));
    expect(html.match(/data-block-id=/g)).toHaveLength(4);
    expect(html).toContain("Итоговый отчёт");
    expect(html).toContain("Остановить");
    expect(html).toContain("Оценка");
    expect(html).toContain("нет данных");
    expect(html).toContain('class="zero"');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain("q=token");
    expect(html).not.toContain("other-company-asset");
    expect(html).toContain('href="#section-2"');
    expect(() => renderStoredCommunicationReport(safe, "final", "invalid")).toThrow("hash mismatch");
    expect(reportMarkdown(safe, "final")).toContain("~~~~~ts");
    expect(reportMarkdown(safe, "final")).toContain("Разница выросла");
  });

  it("includes offline CSP and a complete printable copy of long, collapsible sections", () => {
    const text = "Содержимое ".repeat(250);
    const report = communicationReportV1Schema.parse({ ...payload, chunks: [{
      heading: "Длинный раздел", blocks: [{ type: "paragraph", blockId: "long", text }],
    }] });
    const html = renderStoredCommunicationReport(report, "final", reportContentHash(report));
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">`);
    expect(html).not.toContain("frame-ancestors");
    expect(html).toMatch(/<details open>[\s\S]*?<\/details>\s*<div class="print-section">/u);
    expect(html.split(text)).toHaveLength(3);
    expect(html).toContain("@media print{body{max-width:none;padding:0}nav,details{display:none}.print-section{display:block}");
  });

  it("honors Retry-After and stops after the third retry", () => {
    const time = new Date("2026-12-14T00:00:00Z");
    expect(communicationRetryAt(1, time, null, () => 0)?.getTime()).toBe(+time + 10_000);
    expect(communicationRetryAt(2, time, { response: { headers: new Headers({ "retry-after": "90" }) } }, () => 0)?.getTime())
      .toBe(+time + 90_000);
    expect(communicationRetryAt(3, time, null, () => 0.5)?.getTime()).toBe(+time + 330_000);
    expect(communicationRetryAt(4, time, null)).toBeNull();
  });
});

describeEmbeddedPostgres("communication report delivery and access", () => {
  const ctx = useEmbeddedPostgres("paperclip-report-delivery-");
  let path: string;
  let storage: StorageService;

  beforeAll(async () => {
    path = await mkdtemp(join(tmpdir(), "paperclip-report-storage-"));
    storage = createStorageService(createLocalDiskStorageProvider(path));
  });
  afterAll(async () => {
    if (path) await rm(path, { recursive: true, force: true });
  });

  function api(actor: BoardActor) {
    const app = express();
    app.use((req, _res, next) => { req.actor = actor as Express.Request["actor"]; next(); });
    app.use("/api", assetRoutes(ctx.db, storage), issueRoutes(ctx.db, storage));
    app.use(errorHandler);
    return request(app);
  }

  async function enable(companyId: string, userId: string) {
    await createCommunication(ctx.db).savePolicy({
      companyId, scope: { type: "company", id: companyId }, baseRevision: 0,
      policy: { ...defaultCommunicationPolicy, mode: "observe" }, dictionary: [], actor: { type: "user", id: userId },
    });
  }

  async function fixture() {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Reports");
    const [issue] = await ctx.db.insert(issues).values({
      companyId: company.companyId, title: "Report subject", createdByUserId: company.userId,
    }).returning();
    return { ...company, issue, client: api(company.actor), url: `/api/issues/${issue.id}/reports` };
  }

  it("publishes once, protects HTML delivery, and revokes access on subject deletion", async () => {
    const f = await fixture();
    await f.client.post(f.url).set("Idempotency-Key", "key").send(submission).expect(403);
    await enable(f.companyId, f.userId);
    const submitted = await f.client.post(f.url).set("Idempotency-Key", "key").send(submission).expect(202);
    const { reportId, statusUrl } = submitted.body;
    const repeated = await f.client.post(f.url).set("Idempotency-Key", "key").send(submission).expect(202);
    expect(repeated.body.reportId).toBe(reportId);
    await f.client.post(f.url).set("Idempotency-Key", "key").send({ ...submission, kind: "plan" }).expect(409);
    await f.client.get(`${statusUrl}/preview`).expect(404);
    const before = await ctx.db.select().from(outbox).where(eq(outbox.reportId, reportId));
    expect(before).toHaveLength(1);

    const worker = communicationReportWorker(ctx.db, storage);
    const contender = communicationReportWorker(ctx.db, storage);
    const abort = new AbortController();
    await Promise.all([worker.run(abort.signal), contender.run(abort.signal)]);
    expect(await worker.hasPending()).toBe(false);
    expect(worker.nextRunAt()).toBeNull();
    const status = await f.client.get(statusUrl).expect(200).expect("Cache-Control", "private, no-store");
    expect(status.body).toMatchObject({ state: "published", htmlAvailable: true });
    const sameHtml = await f.client.get(status.body.previewUrl).expect(200)
      .expect("Content-Type", /text\/html/)
      .expect("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
      .expect("X-Content-Type-Options", "nosniff").expect("Referrer-Policy", "no-referrer").expect("Cache-Control", "private, no-store");
    expect(sameHtml.text).toContain("&lt;script&gt;");
    await f.client.get(status.body.downloadUrl).expect(200).expect("Content-Disposition", 'attachment; filename="report.html"');
    const other = await seedCompanyWithBoardAccess(ctx.db, "Other");
    await api(other.actor).get(status.body.previewUrl).expect(404);
    const report = await createCommunicationReports(ctx.db).get(reportSubject(f.issue), reportId);
    await f.client.get(`/api/assets/${report!.htmlAssetId}/content`).expect(404);
    const audit = await ctx.db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.entityId, reportId)));
    expect(audit.map(({ action }) => action).sort()).toEqual(["communication.report_published", "communication.report_submitted"]);
    await ctx.db.delete(issues).where(eq(issues.id, f.issue.id));
    await f.client.get(status.body.downloadUrl).expect(404);
  });

  it("wakes from the committed producer and goes idle with delivered history", async () => {
    const f = await fixture();
    await enable(f.companyId, f.userId);
    const failures = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner: ctx.db, canRun: () => true, onError: failures });
    const worker = communicationReportWorker(ctx.db, storage);
    const run = vi.fn(worker.run);
    const handle = coordinator.register(DELIVERY_QUEUES.communicationReports, { ...worker, run, retryMs: 5_000 });
    try {
      await handle.ready;
      expect(run).toHaveBeenCalledTimes(1);
      expect(coordinator.nextWakeAt()).toBeNull();
      const { body } = await f.client.post(f.url).set("Idempotency-Key", "wake").send(submission).expect(202);
      await vi.waitFor(async () => {
        expect((await f.client.get(body.statusUrl).expect(200)).body.state).toBe("published");
        expect(coordinator.nextWakeAt()).toBeNull();
      }, { timeout: 5_000 });
      expect(run).toHaveBeenCalledTimes(2);
      expect(failures).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });

  it("reclaims an expired lease, retains Markdown after failures, and retries from saved input", async () => {
    const f = await fixture();
    await enable(f.companyId, f.userId);
    const { body: { statusUrl, reportId } } = await f.client.post(f.url).set("Idempotency-Key", "retry").send(submission).expect(202);
    const failing = communicationReportWorker(ctx.db, {
      ...storage, putFile: vi.fn(async () => { throw new Error("Fixture storage outage"); }),
    });
    const signal = new AbortController().signal;
    await ctx.db.update(outbox).set({ state: "leased", attempts: 1, leaseUntil: new Date(0) }).where(eq(outbox.reportId, reportId));
    await failing.run(signal);
    expect(await failing.hasPending()).toBe(false);
    expect(failing.nextRunAt()).toBeGreaterThan(Date.now());
    expect((await f.client.get(statusUrl).expect(200)).body.state).toBe("retry_wait");
    await ctx.db.update(outbox).set({ nextAttemptAt: new Date(0), attempts: 3 }).where(eq(outbox.reportId, reportId));
    await failing.run(signal);
    const failed = await f.client.get(statusUrl).expect(200);
    expect(failed.body).toMatchObject({ state: "failed", errorCode: "renderer_unavailable", previewUrl: null });
    expect(failed.body.fallbackMarkdown).toContain("Разница выросла");
    await f.client.post(`${statusUrl}/retry`).expect(202);
    await communicationReportWorker(ctx.db, storage).run(signal);
    expect((await f.client.get(statusUrl).expect(200)).body.state).toBe("published");
  });

  it("discards a superseded lease's file without deleting the replacement worker's artifact", async () => {
    const f = await fixture();
    await enable(f.companyId, f.userId);
    const { body: { statusUrl, reportId } } = await f.client.post(f.url).set("Idempotency-Key", "lease-race").send(submission).expect(202);
    const uploaded = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const signal = new AbortController().signal;
    const stale = communicationReportWorker(ctx.db, {
      ...storage,
      async putFile(input) {
        const result = await storage.putFile(input);
        uploaded.resolve(result.objectKey);
        await release.promise;
        return result;
      },
    }).run(signal);
    try {
      const staleKey = await uploaded.promise;
      await ctx.db.update(outbox).set({ leaseUntil: new Date(0) }).where(eq(outbox.reportId, reportId));
      await communicationReportWorker(ctx.db, storage).run(signal);
      release.resolve();
      await stale;
      expect((await storage.headObject(f.companyId, staleKey)).exists).toBe(false);
      await f.client.get(`${statusUrl}/preview`).expect(200);
    } finally {
      release.resolve();
      await stale;
    }
  });

  it("honors a text exception and keeps conversation reports on the owner-only route", async () => {
    const f = await fixture();
    await enable(f.companyId, f.userId);
    await createCommunication(ctx.db).saveTaskPreferences({
      companyId: f.companyId, issueId: f.issue.id, userId: f.userId,
      preferences: { askHtml: true, askVisual: true, format: "text", reason: "Текст для письма" },
    });
    const text = await f.client.post(f.url).set("Idempotency-Key", "text").send(submission).expect(202);
    const published = await f.client.get(text.body.statusUrl).expect(200);
    expect(published.body).toMatchObject({ htmlAvailable: false, state: "published" });
    expect(published.body.fallbackMarkdown).toContain("Текст для письма");
    expect(await ctx.db.select().from(outbox).where(eq(outbox.reportId, text.body.reportId))).toHaveLength(0);
    const [agent] = await ctx.db.insert(agents).values({ companyId: f.companyId, name: "Chat", role: "general", adapterType: "process" }).returning();
    const [conversation] = await ctx.db.insert(issues).values({ companyId: f.companyId, title: "Chat",
      assigneeAgentId: agent.id, conversationAgentId: agent.id, conversationUserId: f.userId, conversationState: "active",
    }).returning();
    const chatUrl = `/api/conversations/${conversation.id}/reports`;
    const chat = await f.client.post(chatUrl).set("Idempotency-Key", "chat").send(submission).expect(202);
    await f.client.get(chat.body.statusUrl).expect(200);
    await f.client.get(chat.body.statusUrl.replace("/conversations/", "/issues/")).expect(404);
    await api({ ...f.actor, userId: "other-same-company", isInstanceAdmin: true }).get(chat.body.statusUrl).expect(404);
  });

  it("selects the external format, queues one report per run, and honors the text exception", async () => {
    const f = await fixture();
    const [agent] = await ctx.db.insert(agents).values({
      companyId: f.companyId, name: "Publisher", role: "engineer", adapterType: "codex_local",
    }).returning();
    const [run] = await ctx.db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: agent.id, issueId: f.issue.id, status: "succeeded",
      contextSnapshot: { paperclipWake: { checkedOutByHarness: true } },
    }).returning();
    const project = communicationChatPublication(ctx.db);
    const actor = { id: agent.id, runId: run.id };
    const draft = "Проверки завершены.\n\nРиск: нет допуска к релизу.\n\n" +
      "[внутренний отчёт](/api/reports/private) https://host.example/p?token=secret\n\n" + "Подробности. ".repeat(360);
    expect(await project(f.issue, actor, { responseId: "reply", text: draft }, projectSafeChatPublicationText)).toBe(draft);
    await createCommunication(ctx.db).savePolicy({
      companyId: f.companyId, scope: { type: "company", id: f.companyId }, baseRevision: 0,
      policy: { ...defaultCommunicationPolicy, mode: "enforce" }, dictionary: [], actor: { type: "user", id: f.userId },
    });
    expect(await project(f.issue, actor, { responseId: "short", text: "Короткий итог." }, projectSafeChatPublicationText)).toBe("Короткий итог.");
    const summary = await project(f.issue, actor, { responseId: "reply", text: draft }, projectSafeChatPublicationText);
    expect(summary).toContain("Проверки завершены. Риск: нет допуска к релизу.");
    expect(summary).toContain("для просмотра HTML-отчёта нужны права на задачу в Paperclip");
    expect(summary).not.toMatch(/https:|\/api\/|secret|Подробности/u);
    expect(Array.from(summary).length).toBeLessThanOrEqual(700);
    expect(await project(f.issue, actor, { responseId: "reply", text: draft }, projectSafeChatPublicationText)).toBe(summary);
    const reports = createCommunicationReports(ctx.db);
    const [report] = await reports.list(reportSubject(f.issue));
    expect(await reports.list(reportSubject(f.issue))).toHaveLength(1);
    expect(report.logicalResponseId).toBe("chat-response-reply");
    expect((await reports.get(reportSubject(f.issue), report.id))?.fallbackMarkdown).toContain("Подробности.");
    expect(await ctx.db.select().from(outbox).where(eq(outbox.reportId, report.id))).toHaveLength(1);
    const textOnly = { ...f.issue, communicationPreferences: { format: "text" as const, reason: "Запрос владельца", askVisual: false, askHtml: false } };
    const external = await project(textOnly, actor, { responseId: "reply", text: draft }, projectSafeChatPublicationText);
    expect(external).toContain("Подробности.");
    expect(external).not.toMatch(/https:|\/api\/|secret/u);
    const [unchanged] = await ctx.db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(unchanged.checkoutRunId).toBe(f.issue.checkoutRunId);
  });

  it("binds native report operations to the active run without an API key", async () => {
    const f = await fixture();
    await enable(f.companyId, f.userId);
    const [agent] = await ctx.db.insert(agents).values({
      companyId: f.companyId, name: "Runner", role: "engineer", adapterType: "codex_local",
    }).returning();
    const [run] = await ctx.db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: agent.id, nativeIssueId: f.issue.id, runtimeMode: "native", status: "running",
      contextSnapshot: { issueId: f.issue.id },
    }).returning();
    await ctx.db.update(issues).set({
      assigneeAgentId: agent.id, executionRunId: run.id, checkoutRunId: run.id, status: "in_progress",
    }).where(eq(issues.id, f.issue.id));
    const binding = { companyId: f.companyId, agentId: agent.id, issueId: f.issue.id, runId: run.id,
      apiUrl: "http://unused.invalid", apiToolsEnabled: false };
    const authority = new PaperclipRunnerToolAuthority(ctx.db, binding);
    const call = (tool: string, args: unknown, bound = authority) => bound.execute({ tool, callId: tool, arguments: args });
    expect(await call("communication_read", {})).toMatchObject({ policy: { mode: "observe" } });
    expect(authority.definitions().map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "communication_read", "communication_submit_plan", "communication_submit_report", "communication_report_status",
    ]));
    const plan = await call("communication_submit_plan", {
      idempotencyKey: "native-plan", baseContractRevision: 0, basePlanRevisionId: null,
      contract: { version: 1, objective: "Verify the task", constraints: [], terms: [], rollback: "No change",
        steps: [{ id: "S1", owner: "Agent", action: "VERIFY", target: "Task", dependsOn: [],
          expected: "Checks pass", onFailure: "STOP" }],
        criteria: [{ id: "C1", step: "S1", check: "Run tests", proof: "Test results" }],
      },
      facts: { multiComponent: false, dependency: false, uncertainty: false, verification: false, transition: false,
        risk: "normal", floor: "simple", comparison: "none", chars: 100, sections: 1, askVisual: false, askHtml: false },
    });
    expect(plan).toMatchObject({ state: "published", revision: 1, planRevisionId: expect.any(String) });
    expect(await call("communication_read", {})).toMatchObject({ contract: { revision: 1, handoffInteractionId: null } });
    const input = { ...submission, idempotencyKey: "native-report" };
    const result = await call("communication_submit_report", input) as { reportId: string };
    expect(result).toMatchObject({ state: "queued" });
    expect(await call("communication_submit_report", input)).toMatchObject(result);
    expect(await authority.recover({ tool: "communication_submit_report", callId: "communication_submit_report", arguments: input }))
      .toMatchObject({ result });
    expect(await call("communication_report_status", { reportId: result.reportId })).toMatchObject({ state: "queued" });
    const wrong = await fixture();
    const foreign = new PaperclipRunnerToolAuthority(ctx.db, { ...binding, issueId: wrong.issue.id });
    await expect(call("communication_read", {}, foreign)).rejects.toThrow();
  });
});

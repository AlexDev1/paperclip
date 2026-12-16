import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  defaultCommunicationPolicy, type CommunicationFacts, type CommunicationReportV1,
} from "../../packages/shared/src/index.js";
import { closeRegisteredClients, createDb } from "../../packages/db/src/client.js";
import { chatConversations, chatEndpoints, chatMessageLinks, heartbeatRuns, toolApplications, toolConnections } from "../../packages/db/src/schema/index.js";
import { CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON } from "../../server/src/services/heartbeat-run-summary.js";
import { issueService } from "../../server/src/services/issues.js";
import { json } from "./agent-chat.shared";

test.setTimeout(90_000);

async function inTestDatabase<T>(operation: (db: ReturnType<typeof createDb>) => Promise<T>): Promise<T> {
  const config = process.env.PAPERCLIP_E2E_SERVER_CONFIG;
  if (!config?.startsWith(join(tmpdir(), "paperclip-e2e-home-"))) throw new Error("Disposable E2E database is required");
  const { database: { connectionString } } = JSON.parse(await readFile(config, "utf8"));
  if (new URL(connectionString).hostname !== "127.0.0.1") throw new Error("E2E database must be local");
  try {
    return await operation(createDb(connectionString));
  } finally {
    await closeRegisteredClients(connectionString);
  }
}

async function createAgent(request: APIRequestContext, companyId: string) {
  return request.post("/api/companies/" + companyId + "/agents", {
    data: { name: "Оператор", adapterType: "process", runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } } },
  }).then(json);
}

async function expectNoHorizontalScroll(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
}

const facts: CommunicationFacts = {
  multiComponent: false, dependency: false, uncertainty: false, verification: false, transition: false,
  risk: "normal", floor: "simple", comparison: "none", chars: 0, sections: 1, askVisual: false, askHtml: false,
};
const policy = { ...defaultCommunicationPolicy, mode: "enforce" } as const;
const assess = (request: APIRequestContext, companyId: string, overrides: Partial<CommunicationFacts>) => request.post(
  "/api/companies/" + companyId + "/communication-policy/evaluate", { data: { facts: { ...facts, ...overrides } } },
).then(json);

async function task(request: APIRequestContext, title: string) {
  const company = await request.post("/api/companies", { data: { name: "Communication " + title } }).then(json);
  const policyUrl = "/api/companies/" + company.id + "/communication-policy";
  await request.put(policyUrl, { data: { policy }, headers: { "If-Match": '"0"' } }).then(json);
  const issue = await request.post("/api/companies/" + company.id + "/issues", { data: { title, status: "todo" } }).then(json);
  const url = "/api/issues/" + issue.id;
  return { company, issue, policyUrl, url, route: "/" + company.issuePrefix + "/issues/" + issue.identifier };
}

const graph: CommunicationReportV1["chunks"][number]["blocks"][number] = {
  blockId: "path", type: "graph", caption: "Путь изменения", alt: "Текущие права, новые права и возврат",
  nodes: [
    { id: "old", label: "Текущие права", owner: "Оператор", state: "Исходное состояние" },
    { id: "new", label: "Новые права", owner: "Оператор", state: "Подтверждено" },
    { id: "fallback", label: "Возврат", owner: "Оператор", state: "При сбое" },
  ],
  edges: [{ from: "old", to: "new", condition: "Допуск" }, { from: "old", to: "fallback", condition: "Ошибка" }],
};
const source = { kind: "https", url: "https://example.org/metrics" } as const;
const series: CommunicationReportV1["chunks"][number]["blocks"][number] = {
  blockId: "chart", type: "series", metric: "Время ответа", unit: "мс", period: "1–3 мая", kind: "fact",
  presentation: "bar", sourceRef: source, method: "Контрольный замер",
  points: [{ label: "До", value: 32 }, { label: "После", value: 24 }], conclusion: "Время ответа сократилось.",
};
const paragraph = (text: string) => ({ blockId: "body", type: "paragraph" as const, text });
const textOfLength = (length: number) => "Сопоставление результатов. ".repeat(length).slice(0, length);

async function submitReport(request: APIRequestContext, url: string, title: string, chunks: CommunicationReportV1["chunks"],
  options: { kind?: "plan" | "progress" | "final" } = {},
) {
  const kind = options.kind ?? "final";
  const result = await request.post(url + "/reports", {
    headers: { "Idempotency-Key": "report-" + kind },
    data: {
      logicalResponseId: "report-" + kind, baseRevision: 0,
      kind, payload: { version: 1, title, status: "Готово", summary: "Результат и ограничения описаны в отчёте.", chunks },
    },
  }).then(json);
  await expect.poll(async () => (await request.get(result.statusUrl).then(json)).state, { timeout: 30_000 }).toBe("published");
  return result as { statusUrl: string; reportId: string };
}

async function openReports(page: Page) {
  const section = page.getByRole("region", { name: "Отчёты" });
  const properties = page.getByRole("button", { name: "Show properties", exact: true });
  const mobileActions = page.getByRole("button", { name: "More actions", exact: true });
  const artifacts = page.getByRole("option", { name: "Artifacts", exact: true });
  await expect(section.or(properties).or(mobileActions).or(artifacts).first()).toBeVisible();
  if (!(await section.isVisible())) {
    if (await properties.isVisible()) {
      await properties.click();
    } else if (!(await artifacts.isVisible()) && await mobileActions.isVisible()) {
      await mobileActions.click();
      await page.getByRole("button", { name: "Properties", exact: true }).click();
    }
    await artifacts.first().click();
  }
  await expect(section).toBeVisible({ timeout: 20_000 });
  return section;
}

async function openPreview(page: Page) {
  const reports = await openReports(page);
  await reports.getByRole("button", { name: "Предпросмотр" }).first().click();
  const iframe = page.locator('iframe[title="Предпросмотр HTML-отчёта"]');
  await expect(iframe).toHaveAttribute("sandbox", "");
  await expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(iframe).toHaveAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'");
  return iframe.contentFrame();
}

test("Короткий вопрос остаётся ответом в чате без схемы и отчёта", async ({ page, request }) => {
  const f = await task(request, "Где изменить заголовок?");
  const answer = "Заголовок можно изменить в карточке задачи.";
  const evaluation = await assess(request, f.company.id, { chars: answer.length });
  expect(evaluation.decision).toMatchObject({ level: "simple", visual: false, html: false });
  await request.post(f.url + "/comments", { data: { body: answer } }).then(json);
  await page.goto(f.route);
  await expect(page.getByText(answer, { exact: true })).toBeVisible();
  expect(await request.get(f.url + "/communication").then(json)).toMatchObject({ reports: [] });
  await expect(page.getByRole("region", { name: "Отчёты" })).toHaveCount(0);
  expect(await request.get(f.url + "/runs").then(json)).toEqual([]);
});

test("Сравнение на 4200 символов выдаёт HTML без несопоставимого графика", async ({ page, request, browser }, info) => {
  const f = await task(request, "Сравнение очередей");
  const longText = textOfLength(4200);
  const comparisonFacts = { multiComponent: true, chars: 4200, comparison: "none" as const };
  const evaluation = await assess(request, f.company.id, comparisonFacts);
  expect(evaluation.decision).toMatchObject({ level: "medium", visual: false, chart: false, html: true });
  await submitReport(request, f.url, "Сравнение двух очередей", [{
    heading: "Вывод", blocks: [paragraph(longText), { blockId: "limits", type: "decision", text: "Сопоставимых показателей для графика нет." }],
  }]);
  await page.goto(f.route);
  const frame = await openPreview(page);
  await expect(frame.getByRole("heading", { name: "Сравнение двух очередей" })).toBeVisible();
  await expect(frame.locator("details").getByText("Сопоставимых показателей для графика нет.")).toBeVisible();
  await expect(frame.locator("svg")).toHaveCount(0);
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  const downloadLink = (await openReports(page)).getByRole("link", { name: "Скачать HTML" });
  const [download] = await Promise.all([page.waitForEvent("download"), downloadLink.click()]);
  const target = info.outputPath("comparison.html");
  await download.saveAs(target);
  const html = await readFile(target, "utf8");
  expect(html).toContain('http-equiv="Content-Security-Policy"');
  expect(html).not.toMatch(/<(?:script|link|iframe)\b/iu);
  const offline = await browser.newContext({ offline: true });
  try {
    const file = await offline.newPage();
    const network: string[] = [];
    file.on("request", (event) => { if (/^https?:/u.test(event.url())) network.push(event.url()); });
    await file.goto(pathToFileURL(target).href);
    await expect(file.getByRole("heading", { name: "Сравнение двух очередей" })).toBeVisible();
    for (const width of [360, 768, 1440]) {
      await file.setViewportSize({ width, height: 900 });
      await expectNoHorizontalScroll(file);
    }
    await file.locator("details summary").click();
    await expect(file.locator("details")).not.toHaveAttribute("open", "");
    await file.emulateMedia({ media: "print" });
    await expect(file.locator(".print-section")).toContainText(longText);
    await expect(file.locator(".print-section")).toBeVisible();
    await file.pdf({ path: info.outputPath("comparison-a4.pdf"), format: "A4" });
    expect(network).toEqual([]);
  } finally {
    await offline.close();
  }
});

test("Изменение прав на 900 символах показывает план, схему и возврат до записи", async ({ page, request }) => {
  const f = await task(request, "Изменение доступа к документам");
  const accessFacts = { risk: "high" as const, chars: 900 };
  const evaluation = await assess(request, f.company.id, accessFacts);
  expect(evaluation.decision).toMatchObject({ level: "high", visual: true, html: false });
  const plan = await request.put(f.url + "/documents/plan", {
    data: { format: "markdown", body: "## План возврата\n\nВернуть исходное состояние" },
  }).then(json);
  await submitReport(request, f.url, "Схема доступа", [{ blocks: [
    graph, { blockId: "rollback", type: "risk", text: "При сбое передать решение оператору.", rollback: "Вернуть исходное состояние" },
  ] }], { kind: "plan" });
  expect((await request.get(f.url).then(json)).visibility).toBe("open");
  await page.goto(f.route);
  await page.getByRole("button", { name: "Формат ответа", exact: true }).click();
  await page.getByLabel("Предпочтение").selectOption("automatic");
  await page.getByRole("checkbox", { name: "Попросить схему" }).check();
  await page.getByRole("checkbox", { name: "Попросить HTML" }).check();
  await page.getByRole("button", { name: "Сохранить формат" }).click();
  await expect.poll(async () => (await request.get(f.url + "/communication").then(json)).preferences)
    .toMatchObject({ format: "automatic", askVisual: true, askHtml: true });
  const preview = await openPreview(page);
  await expect(preview.getByRole("img", { name: "Текущие права, новые права и возврат" })).toBeVisible();
  await request.patch(f.url, { data: { visibility: "private" } }).then(json);
  expect((await request.get(f.url).then(json)).visibility).toBe("private");
  expect((await request.get(f.url + "/documents/plan").then(json)).latestRevisionId).toBe(plan.latestRevisionId);
});

test("Поэтапное обновление на 6000 символов сохраняет план перед изменениями и график с ограничениями", async ({ page, request }) => {
  const f = await task(request, "Поэтапное обновление");
  const updateFacts = { transition: true, dependency: true, verification: true, chars: 6000, comparison: "numeric" as const };
  const decision = await assess(request, f.company.id, updateFacts);
  expect(decision.decision).toMatchObject({ level: "high", visual: true, chart: true, html: true });
  const plan = await request.put(f.url + "/documents/plan", {
    data: { format: "markdown", body: "Проверка, обновление, сверка результата" },
  }).then(json);
  expect((await request.get(f.url + "/documents/plan").then(json)).latestRevisionId).toBe(plan.latestRevisionId);
  await request.patch(f.url, { data: { status: "in_progress", assigneeUserId: "local-board" } }).then(json);
  const chunks: CommunicationReportV1["chunks"] = [{ heading: "Результат", blocks: [
    paragraph(textOfLength(6000)), graph, series,
    { blockId: "pull", type: "source", label: "Pull request", sourceRef: { kind: "https", url: "https://github.com/octocat/Hello-World/pull/1" } },
    { blockId: "coverage", type: "evidence", text: "Не проверен боевой трафик.", status: "unverified" },
  ] }];
  const invalidChart = await request.post(f.url + "/reports", {
    headers: { "Idempotency-Key": "validation-invalid-chart" },
    data: { logicalResponseId: "guard", baseRevision: 0, kind: "final",
      payload: { version: 1, title: "Проверка графика", status: "Готово", summary: "Ряд без источника.", chunks: [{ blocks: [{ ...series, sourceRef: null }] }] } },
  });
  expect(invalidChart.status()).toBe(422);
  await submitReport(request, f.url, "Итог обновления", chunks);
  await page.goto(f.route);
  const preview = await openPreview(page);
  await expect(preview.getByRole("img", { name: /Время ответа/ })).toBeVisible();
  await expect(preview.getByRole("link", { name: "https://github.com/octocat/Hello-World/pull/1" }))
    .toHaveAttribute("href", "https://github.com/octocat/Hello-World/pull/1");
  await expect(preview.locator("details").getByText("Не проверен боевой трафик.", { exact: false })).toBeVisible();
});

test("Конфликт редактора с возобновлённым планом сохраняет обе версии", async ({ page, request }) => {
  const f = await task(request, "Совместное редактирование плана");
  const original = "## Начальная версия\n\nПроверить отдельный доступ.";
  const initial = await request.put(f.url + "/documents/plan", {
    data: { format: "markdown", body: original },
  }).then(json);
  const humanText = "Уточнение редактора: проверить доступ отдельно.";
  const editedBody = original + "\n\n" + humanText;
  const edited = await request.put(f.url + "/documents/plan", {
    data: { format: "markdown", body: editedBody, baseRevisionId: initial.latestRevisionId },
  }).then(json);
  const conflict = await request.put(f.url + "/documents/plan", {
    data: { format: "markdown", body: "Просроченное изменение", baseRevisionId: initial.latestRevisionId },
  });
  expect(conflict.status()).toBe(409);
  await request.get(f.url + "/communication").then(json);
  await submitReport(request, f.url, "Итог сверки плана", [{ blocks: [paragraph(humanText)] }]);
  expect(await request.get(f.url + "/documents/plan").then(json)).toMatchObject({
    latestRevisionId: edited.latestRevisionId, body: editedBody,
  });
  expect(await request.get(f.url + "/runs").then(json)).toEqual([]);
  await page.goto(f.route);
  await expect((await openPreview(page)).getByText(humanText, { exact: false }).first()).toBeVisible();
});

test("Внешняя доставка получает безопасную сводку без ссылки на закрытый отчёт", async ({ page, request }) => {
  const f = await task(request, "Внешняя доставка");
  const companyId = f.company.id;
  const issueId = f.issue.id;
  const agent = await createAgent(request, companyId);
  const inbound = await request.post(f.url + "/comments", { data: { body: "Подготовьте результат для внешнего канала." } }).then(json);
  const draft = "Результат проверки опубликован для оператора. Риск: нужна сверка данных. " + textOfLength(4400)
    + " https://private.example/api/issues/hidden/reports/final/preview?token=sensitive-value";
  const publicText = await inTestDatabase(async (db) => {
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Telegram", type: "chat" }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId, applicationId: application.id, name: "Telegram", uid: "test-channel", transport: "chat_sdk", connectionPurpose: "channel",
    }).returning();
    // A draft endpoint records the real publication without contacting Telegram.
    const [endpoint] = await db.insert(chatEndpoints).values({
      companyId, connectionId: connection.id, provider: "telegram", publicId: randomUUID(), assignedAgentId: agent.id,
    }).returning();
    const [conversation] = await db.insert(chatConversations).values({
      companyId, endpointId: endpoint.id, issueId, externalConversationId: "123", externalLabel: "Изолированный канал",
    }).returning();
    await db.insert(chatMessageLinks).values({
      companyId, endpointId: endpoint.id, conversationId: conversation.id,
      commentId: inbound.id, providerMessageId: "1", direction: "inbound",
    });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, issueId, status: "succeeded",
      contextSnapshot: { source: "chat:telegram", issueId, endpointId: endpoint.id, wakeCommentIds: [inbound.id],
        paperclipWake: { checkedOutByHarness: true } },
    }).returning();
    await issueService(db).addComment(issueId, draft, { agentId: agent.id, runId: run.id },
      { authorizationReason: CHAT_RUN_PRESENTATION_AUTHORIZATION_REASON });
    const publication = await db.query.chatPublications.findFirst({
      where: (row, { and, eq }) => and(eq(row.companyId, companyId), eq(row.issueId, issueId), eq(row.endpointId, endpoint.id)),
    });
    expect(publication?.providerMessageId).toBeNull();
    return publication?.payload.text;
  });
  expect(publicText).toBeDefined();
  expect(publicText!.length).toBeLessThanOrEqual(700);
  expect(publicText).toMatch(/риск|ограничени/iu);
  expect(publicText).not.toMatch(/private\.example|\/api\/|sensitive-value|\btoken\b/iu);
  const internal = await request.get(f.url + "/communication").then(json);
  expect(internal.reports).toHaveLength(1);
  expect(internal.reports[0]).toMatchObject({ kind: "final", runId: expect.any(String) });
  await page.goto(f.route);
  await expect((await openReports(page)).getByText(/Итог · Версия 1/)).toBeVisible();
});

test("Политика, словарь и восстановление версии доступны с клавиатуры и без прокрутки по горизонтали", async ({ page, request }) => {
  const f = await task(request, "Настройки и доступность");
  const project = await request.post("/api/companies/" + f.company.id + "/projects", { data: { name: "Словарь проекта" } }).then(json);
  await page.goto("/" + f.company.issuePrefix + "/company/settings");
  const summary = page.getByText("Политика общения", { exact: true });
  await summary.focus();
  await page.keyboard.press("Enter");
  const scope = page.getByLabel("Область политики");
  await expect(scope).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(scope).toBeFocused();
  expect(await scope.evaluate((node) => node.matches(":focus-visible") &&
    (getComputedStyle(node).boxShadow !== "none" || parseFloat(getComputedStyle(node).outlineWidth) > 0))).toBe(true);

  await scope.selectOption(project.id);
  await page.locator("summary").filter({ hasText: /^Словарь проекта/ }).click();
  await page.getByRole("button", { name: "Добавить термин" }).click();
  await page.getByLabel("Основное название").fill("развёртывание");
  await page.getByLabel("Определение").fill("Доставка версии в целевое окружение.");
  await page.getByLabel("Запрещённые замены, по одной на строку").fill("деплой");
  await page.getByLabel("Пример ответа для проверки").fill("Деплой завершён.");
  await page.getByRole("button", { name: "Оценить без запуска агента" }).click();
  await expect(page.getByText(/деплой → развёртывание/iu)).toBeVisible();
  await page.getByRole("button", { name: "Сохранить политику" }).click();
  await expect(page.getByRole("button", { name: "Сохранить политику" })).toBeDisabled();

  await scope.selectOption("");
  await page.getByLabel("Режим", { exact: true }).selectOption("observe");
  await page.getByRole("button", { name: "Сохранить политику" }).click();
  await expect.poll(async () => (await request.get(f.policyUrl).then(json)).revision).toBe(2);
  await page.getByText("История версий", { exact: true }).click();
  await page.getByRole("button", { name: "Выбрать версию 1" }).click();
  await expect(page.getByLabel("Режим", { exact: true })).toHaveValue("enforce");
  await page.getByRole("button", { name: "Сохранить политику" }).click();
  await expect.poll(async () => (await request.get(f.policyUrl).then(json)).revision).toBe(3);

  for (const width of [360, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoHorizontalScroll(page);
  }
  await page.evaluate(() => { document.body.style.zoom = "2"; });
  await expectNoHorizontalScroll(page);
  await expect(page.getByLabel("Режим", { exact: true })).toBeVisible();
  expect(await request.get(f.url + "/runs").then(json)).toEqual([]);

  const agent = await createAgent(request, f.company.id);
  await request.put(f.policyUrl, {
    headers: { "If-Match": '"0"' },
    data: { scope: { type: "role", id: agent.role }, policy: { ...policy, htmlChars: 3000 } },
  }).then(json);
  await page.goto("/" + f.company.issuePrefix + "/agents/" + agent.id + "/overview");
  const profile = page.getByRole("region", { name: "Профиль общения" });
  await expect(profile.getByText(/Режим отчётов/u)).toBeVisible();
  await expect(profile.getByText(/версия 3.*роль/u)).toBeVisible();
  await expect(profile.getByText("3000", { exact: true })).toBeVisible();
});

test("Оформление отчёта не блокирует штатный запуск назначенного агента", async ({ request }) => {
  const f = await task(request, "Запуск без дополнительного согласования");
  const agent = await request.post(`/api/companies/${f.company.id}/agents`, {
    data: {
      name: "Lead",
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", "console.log('report-only-policy')"] },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
    },
  }).then(json);
  await request.patch(f.url, { data: { assigneeAgentId: agent.id } }).then(json);
  await expect.poll(async () => {
    const runs = await request.get(`/api/companies/${f.company.id}/heartbeat-runs`).then(json);
    return runs.filter((run: { agentId: string }) => run.agentId === agent.id).map((run: { status: string; error?: string }) => ({
      status: run.status,
      error: run.error ?? null,
    }));
  }, { timeout: 15_000 }).toContainEqual({ status: "succeeded", error: null });
});

test("PM, Architect, Lead, Dev, Reviewer и QA выполняют маршрут с возвратом", async ({ request }) => {
  test.setTimeout(150_000);
  const f = await task(request, "Автопилот с возвратом QA");
  const roles = ["PM", "Architect", "Lead", "Dev", "Reviewer", "QA"] as const;
  const agents = Object.fromEntries(await Promise.all(roles.map(async (name) => {
    const { id } = await request.post(`/api/companies/${f.company.id}/agents`, {
      data: { name, role: name === "PM" ? "pm" : name === "QA" ? "qa" : "engineer", adapterType: "process",
        adapterConfig: { command: process.execPath, args: ["-e", ""] },
        runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } } },
    }).then(json);
    await request.patch(`/api/agents/${id}/permissions`, { data: { canAssignTasks: true, canCreateAgents: false } }).then(json);
    return [name, id];
  })));
  const fixturePath = new URL("./fixtures/communication-autopilot.mjs", import.meta.url);
  await Promise.all(roles.map((role) => request.patch(`/api/agents/${agents[role]}`, {
    data: { adapterConfig: { command: process.execPath, args: [fileURLToPath(fixturePath), role, JSON.stringify(agents), f.issue.id] } },
  }).then(json)));
  await request.patch(f.url, { data: { assigneeAgentId: agents.PM } }).then(json);
  let child: { id: string; status: string } | undefined;
  await expect.poll(async () => {
    const issues = await request.get(`/api/companies/${f.company.id}/issues`).then(json);
    child = issues.find((item: { parentId?: string }) => item.parentId === f.issue.id);
    return child?.status;
  }, { timeout: 85_000 }).toBe("done");
  const childComments = await request.get(`/api/issues/${child!.id}/comments`).then(json);
  expect(childComments).toEqual(expect.arrayContaining([
    expect.objectContaining({ body: "QA requested a correction.", authorAgentId: agents.QA }),
    expect.objectContaining({ body: "Dev corrected the defect.", authorAgentId: agents.Dev }),
    expect.objectContaining({ body: "QA verified the correction.", authorAgentId: agents.QA }),
    expect.objectContaining({ body: "Lead accepted the verified child.", authorAgentId: agents.Lead }),
  ]));
  const resume = await request.patch(f.url, {
    data: { status: "in_progress", comment: "QA child completed. Continue." },
  }).then(json);
  expect(resume.assigneeAgentId).toBe(agents.Lead);
  await request.post(`/api/agents/${agents.Lead}/wakeup`, {
    data: { source: "on_demand", reason: "qa_return", payload: { issueId: f.issue.id } },
  }).then(json);
  await expect.poll(async () => (await request.get(f.url).then(json)).status, { timeout: 30_000 }).toBe("done");
  const plan = await request.get(f.url + "/documents/plan").then(json);
  const rootComments = await request.get(f.url + "/comments").then(json);
  expect(plan.body).toContain("maxRounds: 10\nstages: [Dev, Reviewer, QA]\nreturnTo: Lead");
  expect(rootComments).toEqual(expect.arrayContaining([
    expect.objectContaining({ body: "Architect requested a QA acceptance criterion.", authorAgentId: agents.Architect }),
    expect.objectContaining({ body: `Approved revision ${plan.latestRevisionId}`, authorAgentId: agents.Architect }),
    expect.objectContaining({ body: "PM handed off the approved revision.", authorAgentId: agents.PM }),
    expect.objectContaining({ body: "PM delivered the result.", authorAgentId: agents.PM }),
  ]));
  expect(await request.get(f.url + "/interactions").then(json)).toEqual([
    expect.objectContaining({ kind: "ask_user_questions", status: "answered", effectiveResolverPolicy: "not_creator",
      addresseeAgentId: agents.PM }),
  ]);
  expect(await request.get(`/api/issues/${child!.id}/interactions`).then(json)).toEqual([
    expect.objectContaining({ kind: "ask_user_questions", status: "answered", effectiveResolverPolicy: "not_creator",
      addresseeAgentId: agents.Lead }),
  ]);
  await expect.poll(async () => (await request.get(f.url + "/communication").then(json)).reports[0]?.state,
    { timeout: 15_000 }).toBe("published");
});

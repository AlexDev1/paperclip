import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIResponse } from "@playwright/test";
import { closeRegisteredClients, createDb } from "../../packages/db/src/client.js";
import { agents, heartbeatRuns, issues, issueThreadInteractions } from "../../packages/db/src/schema/index.js";

const { eq } = createRequire(new URL("../../packages/db/package.json", import.meta.url))("drizzle-orm");

async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()} ${await response.text()}`).toBe(true);
  return response.json();
}

async function inTestDatabase<T>(operation: (db: ReturnType<typeof createDb>) => Promise<T>): Promise<T> {
  const config = process.env.PAPERCLIP_E2E_SERVER_CONFIG;
  if (!config?.startsWith(join(tmpdir(), "paperclip-e2e-home-"))) throw new Error("Disposable E2E database is required");
  const { database: { connectionString } } = JSON.parse(await readFile(config, "utf8"));
  if (new URL(connectionString).hostname !== "127.0.0.1") throw new Error("E2E database must be local");
  try { return await operation(createDb(connectionString)); }
  finally { await closeRegisteredClients(connectionString); }
}

test("diagnostic Wake shows the server refusal", async ({ page, request }) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Wake diagnostics ${randomUUID()}` } }));
  const agent = await json(await request.post(`/api/companies/${company.id}/agents`, { data: {
    name: "Wake agent", role: "engineer", adapterType: "process",
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
  } }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Wake task", status: "todo" } }));
  await inTestDatabase(async db => {
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agent.id));
    await db.update(issues).set({ assigneeAgentId: agent.id }).where(eq(issues.id, issue.id));
  });
  await page.route("**/api/workspace-preferences/me", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
  });
  await page.route("**/api/issues/*/diagnostics/wake", route => route.fulfill({
    status: 409, json: { error: "The task is no longer eligible for a diagnostic wake." },
  }));
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  await page.getByRole("button", { name: "Wake", exact: true }).click();
  await expect(page.getByText("Wake was not queued")).toBeVisible();
  await expect(page.getByText("The task is no longer eligible for a diagnostic wake.")).toBeVisible();
  await page.unroute("**/api/issues/*/diagnostics/wake");
  const response = page.waitForResponse(result => result.url().endsWith("/diagnostics/wake") && result.request().method() === "POST");
  await page.getByRole("button", { name: "Wake", exact: true }).click();
  const admitted = await response;
  expect(admitted.status(), await admitted.text()).toBe(202);
  await expect(page.getByText("Wake requested")).toBeVisible();
});

test("blocker summary stays current across direct, list, keyboard, themes and mobile", async ({ browser, page, request }, info) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Diagnostics ${randomUUID()}` } }));
  const create = async (title: string) => json(await request.post(`/api/companies/${company.id}/issues`, { data: { title, status: "todo" } }));
  const short = await create("Short diagnostic task");
  const long = await create("Long diagnostic task");
  const direct = await create("Direct dependency");
  const intermediate = await create("Intermediate dependency");
  const leaf = await create("Root dependency");
  const other = await create("Second task to inspect");
  await json(await request.patch(`/api/issues/${short.id}`, { data: { blockedByIssueIds: [leaf.id] } }));
  await json(await request.patch(`/api/issues/${long.id}`, { data: { blockedByIssueIds: [direct.id] } }));
  await json(await request.patch(`/api/issues/${direct.id}`, { data: { blockedByIssueIds: [intermediate.id] } }));
  await json(await request.patch(`/api/issues/${intermediate.id}`, { data: { blockedByIssueIds: [leaf.id] } }));
  await page.route("**/api/workspace-preferences/me", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
  });
  const path = (issue: { identifier: string }) => `/${company.issuePrefix}/issues/${issue.identifier}`;
  const counts: number[] = [];
  const issuePaths: string[][] = [];
  const apiPaths: string[][] = [];
  let pathRequests = 0;
  page.on("request", outgoing => {
    const url = new URL(outgoing.url());
    if (url.pathname.endsWith("/diagnostics/blocker-paths")) pathRequests++;
  });
  const baseURL = new URL((await request.get("/api/health")).url()).origin;
  for (const issue of [short, long, long, short]) {
    const context = await browser.newContext({ baseURL });
    const coldPage = await context.newPage();
    let openingRequests = 0;
    let coldPathRequests = 0;
    const issueRequests: string[] = [];
    const allApiRequests: string[] = [];
    const blockerRefs = [direct, intermediate, leaf].flatMap(item => [item.id, item.identifier]);
    coldPage.on("request", outgoing => {
      const url = new URL(outgoing.url());
      if (url.pathname.startsWith("/api/") && outgoing.method() === "GET") {
        openingRequests++;
        allApiRequests.push(url.pathname.replace(issue.identifier, ":issue").replace(issue.id, ":issue"));
      }
      if (url.pathname.endsWith("/diagnostics/blocker-paths")) coldPathRequests++;
      if (outgoing.method() === "GET" && url.pathname.startsWith(`/api/issues/${issue.identifier}`)) {
        issueRequests.push(url.pathname.slice(`/api/issues/${issue.identifier}`.length));
      }
      if (outgoing.method() === "GET" && blockerRefs.some(ref => url.pathname === `/api/issues/${ref}` || url.pathname.startsWith(`/api/issues/${ref}/`))) {
        issueRequests.push(`unexpected-blocker-read:${url.pathname}`);
      }
    });
    await context.route("**/api/workspace-preferences/me", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
    });
    await coldPage.goto(path(issue));
    await expect(coldPage.getByText(`Root blocker ${leaf.identifier}`, { exact: false })).toBeVisible();
    await expect(coldPage.getByTestId("issue-detail-header")).toBeVisible();
    await coldPage.waitForLoadState("networkidle");
    counts.push(openingRequests);
    issuePaths.push([...new Set(issueRequests)].sort());
    apiPaths.push(allApiRequests.sort());
    expect(issueRequests.filter(item => item.startsWith("unexpected-blocker-read:"))).toEqual([]);
    console.log(`Cold ${issue === short ? "short" : "long"} task GET paths: ${JSON.stringify(issueRequests.sort())}`);
    expect(coldPathRequests).toBe(0);
    await context.close();
  }
  console.log(`Cold opening GET requests: short=${counts[0]}, long=${counts[1]}`);
  console.log(`Cold opening GET routes: ${JSON.stringify({ short: apiPaths[0], long: apiPaths[1], repeatLong: apiPaths[2], repeatShort: apiPaths[3] })}`);
  expect(issuePaths[1]).toEqual(issuePaths[0]);
  await json(await request.post(`/api/issues/${long.id}/comments`, { data: { body: "Ждём CMP-2829" } }));
  await json(await request.post(`/api/issues/${other.id}/comments`, { data: { body: "Ждём CMP-2829" } }));
  await page.goto(path(long));
  await expect(page.getByText(`Root blocker ${leaf.identifier}`, { exact: false })).toBeVisible();
  await expect(page.getByText("According to a comment, waiting for CMP-2829")).toHaveCount(0);
  await expect(page.getByText("0 loaded visible subtasks (partial count)", { exact: false })).toBeVisible();
  const summary = page.getByText("Show blocker paths", { exact: true });
  expect(pathRequests).toBe(0);
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(new RegExp(`${direct.identifier}.*${intermediate.identifier}.*${leaf.identifier}`))).toBeVisible();
  expect(pathRequests).toBeGreaterThanOrEqual(1);
  await json(await request.patch(`/api/issues/${leaf.id}`, { data: { status: "done" } }));
  await expect(page.getByText(`Root blocker ${intermediate.identifier}`, { exact: false })).toBeVisible();
  await page.goto(path(other));
  await expect(page.getByRole("heading", { name: other.title, exact: true })).toBeVisible();
  await expect(page.getByText("According to a comment, waiting for CMP-2829")).toBeVisible();
  await page.goto(`/${company.issuePrefix}/issues/all`);
  await page.getByText(long.title, { exact: true }).first().click();
  await expect(page.getByText(`Root blocker ${intermediate.identifier}`, { exact: false })).toBeVisible();
  for (const theme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: theme });
    await page.reload();
    await expect(page.locator("html")).toHaveClass(theme === "dark" ? /dark/ : /^(?!.*\bdark\b).*$/);
    await expect(page.getByText(`Root blocker ${intermediate.identifier}`, { exact: false })).toBeVisible();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByText(`Root blocker ${intermediate.identifier}`, { exact: false })).toBeVisible();
  await expect(page.getByText("Show blocker paths", { exact: true })).toBeVisible();
  await info.attach("opening-request-counts", { body: JSON.stringify({ short: counts[0], long: counts[1] }), contentType: "application/json" });
});

test("a paused task does not present its last failure as the main state", async ({ page, request }) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Paused diagnostics ${randomUUID()}` } }));
  const agent = await json(await request.post(`/api/companies/${company.id}/agents`, { data: {
    name: "Diagnostic agent", role: "engineer", adapterType: "process",
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
  } }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Paused failure", status: "todo" } }));
  await inTestDatabase(async db => { await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id,
    status: "failed", errorCode: "adapter_failed", error: "Local diagnostic failure", finishedAt: new Date() }); });
  await page.route("**/api/workspace-preferences/me", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
  });
  const path = `/${company.issuePrefix}/issues/${issue.identifier}`;
  await page.goto(path);
  await expect(page.getByText("Diagnostic agent · run failed", { exact: false })).toBeVisible();
  await json(await request.post(`/api/issues/${issue.id}/tree-holds`, { data: { mode: "pause" } }));
  await page.reload();
  await expect(page.getByTestId("paused-composer-takeover")).toBeVisible();
  await expect(page.getByText("Diagnostic agent · run failed", { exact: false })).toHaveCount(0);
});

test("a tree pause suppresses the monitor's automatic resume message", async ({ page, request }) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Paused monitor ${randomUUID()}` } }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Paused monitor", status: "todo" } }));
  const nextCheckAt = new Date(Date.now() + 60 * 60_000).toISOString();
  await inTestDatabase(async db => {
    await db.update(issues).set({
      status: "in_progress",
      monitorNextCheckAt: new Date(nextCheckAt),
      executionState: { monitor: { status: "scheduled", nextCheckAt, attemptCount: 1, serviceName: "github_pr_checks" } },
    }).where(eq(issues.id, issue.id));
  });
  await page.route("**/api/workspace-preferences/me", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
  });
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  await expect(page.getByText("Waiting on monitor", { exact: false }).first()).toBeVisible();
  await json(await request.post(`/api/issues/${issue.id}/tree-holds`, { data: { mode: "pause" } }));
  await page.waitForLoadState("networkidle");
  await page.reload();
  await expect(page.getByTestId("paused-composer-takeover")).toBeVisible();
  await expect(page.getByText("Automatic checks paused").first()).toBeVisible();
  await expect(page.getByText("Waiting on monitor", { exact: false })).toHaveCount(0);
});

test("a damaged question can be cancelled before manually closing the task", async ({ page, request }) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Question recovery ${randomUUID()}` } }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Damaged question", status: "todo" } }));
  await inTestDatabase(async db => {
    await db.insert(issueThreadInteractions).values({
      companyId: company.id, issueId: issue.id, kind: "ask_user_questions", status: "pending", continuationPolicy: "none",
      createdByUserId: "local-board",
      payload: { version: 1, questions: [
        { id: "broken", prompt: "Choose?", selectionMode: "single", options: [] },
        { id: "intact", prompt: "Intact question?", selectionMode: "single", options: [{ id: "yes", label: "Yes" }] },
      ] },
    });
    await db.insert(issueThreadInteractions).values({
      companyId: company.id, issueId: issue.id, kind: "ask_user_questions", status: "pending", continuationPolicy: "none",
      createdByUserId: "local-board",
      payload: { version: 1, questions: [{ id: "other", prompt: "Another question?", selectionMode: "single", options: [{ id: "yes", label: "Yes" }] }] },
    });
  });
  expect((await request.patch(`/api/issues/${issue.id}`, { data: { status: "done" } })).status()).toBe(400);
  await page.route("**/api/workspace-preferences/me", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
  });
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  const card = page.getByTestId("broken-question-card").first();
  await expect(card).toContainText("Question needs recovery");
  await expect(card).toContainText("Intact question?");
  await expect(page.getByText("2 question forms awaiting response")).toBeVisible();
  await card.getByRole("button", { name: "Cancel question" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText("close the task manually");
  await confirmation.getByRole("button", { name: "Cancel question" }).click();
  await expect(card).toContainText("Damaged question closed");
  await expect(page.getByText("1 question form awaiting response")).toBeVisible();
  const allInteractions = await json(await request.get(`/api/issues/${issue.id}/interactions`));
  const pending = allInteractions.filter((item: { status: string }) => item.status === "pending");
  expect(pending).toHaveLength(1);
  await json(await request.post(`/api/issues/${issue.id}/interactions/${pending[0].id}/cancel`, { data: {} }));
  await page.reload();
  await expect(page.getByTestId("broken-question-card").first()).toContainText("Damaged question closed");
  expect((await request.patch(`/api/issues/${issue.id}`, { data: { status: "done" } })).status()).toBe(200);
});

test("opening and expanding multiple blocker branches does not fetch individual blocker issues", async ({ browser, request }) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Branch diagnostics ${randomUUID()}` } }));
  const create = async (title: string) => json(await request.post(`/api/companies/${company.id}/issues`, { data: { title, status: "todo" } }));
  const one = await create("One blocker branch");
  const many = await create("Many blocker branches");
  const blockers = [];
  for (let i = 0; i < 8; i++) blockers.push(await create(`Branch ${i + 1}`));
  await json(await request.patch(`/api/issues/${one.id}`, { data: { blockedByIssueIds: [blockers[0].id] } }));
  await json(await request.patch(`/api/issues/${many.id}`, { data: { blockedByIssueIds: blockers.map(item => item.id) } }));
  const baseURL = new URL((await request.get("/api/health")).url()).origin;
  for (const [issue, expectedRoots] of [[one, 1], [many, 8]] as const) {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    let pathRequests = 0;
    let openingGets = 0;
    const individualReads: string[] = [];
    page.on("request", outgoing => {
      const url = new URL(outgoing.url());
      if (outgoing.method() !== "GET") return;
      if (url.pathname.startsWith("/api/")) openingGets++;
      if (url.pathname.endsWith("/diagnostics/blocker-paths")) pathRequests++;
      if (blockers.some(item => [item.id, item.identifier].some(ref => url.pathname === `/api/issues/${ref}` || url.pathname.startsWith(`/api/issues/${ref}/`)))) individualReads.push(url.pathname);
    });
    await context.route("**/api/workspace-preferences/me", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
    });
    await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
    await expect(page.getByText("Root blocker", { exact: false }).first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    console.log(`Opening ${expectedRoots} branches: ${openingGets} API GETs`);
    expect(pathRequests).toBe(0);
    await page.getByText("Show blocker paths", { exact: true }).click();
    await expect(page.locator("details[open] li").filter({ hasText: "Root blocker" })).toHaveCount(expectedRoots);
    expect(pathRequests).toBeGreaterThanOrEqual(1);
    expect(individualReads).toEqual([]);
    await context.close();
  }
});

test("resource HOLD stays visible when release is negated and disappears on release", async ({ page, request }) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Hold diagnostics ${randomUUID()}` } }));
  const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Resource hold", status: "todo" } }));
  const comment = async (body: string) => json(await request.post(`/api/issues/${issue.id}/comments`, { data: { body } }));
  await comment("Ресурсный HOLD: мало места");
  await page.route("**/api/workspace-preferences/me", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
  });
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  const hold = page.getByText("Last visible resource HOLD message published", { exact: false });
  await expect(hold).toBeVisible();
  await comment("Ресурсный HOLD: не снят");
  await expect(page.getByText("Ресурсный HOLD: не снят", { exact: false })).toBeVisible();
  await expect(hold).toBeVisible();
  await comment("Ресурсный HOLD снят");
  await expect(page.getByText("Ресурсный HOLD снят", { exact: false })).toBeVisible();
  await expect(hold).toHaveCount(0);
});

test("a queued run is primary and its blockers remain available in details", async ({ page, request }) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Run diagnostics ${randomUUID()}` } }));
  const agent = await json(await request.post(`/api/companies/${company.id}/agents`, { data: {
    name: "Queued agent", role: "engineer", adapterType: "process", runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
  } }));
  const create = async (title: string) => json(await request.post(`/api/companies/${company.id}/issues`, { data: { title, status: "todo" } }));
  const issue = await create("Queued task");
  const blocker = await create("Blocking task");
  await json(await request.patch(`/api/issues/${issue.id}`, { data: { blockedByIssueIds: [blocker.id] } }));
  await inTestDatabase(async db => { await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id, status: "queued" }); });
  await page.route("**/api/workspace-preferences/me", async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), coordinatorWorkspaceEnabled: true } });
  });
  await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
  await expect(page.getByTestId("issue-run-summary")).toContainText("Queued agent · Queued");
  const root = page.getByText(`Root blocker ${blocker.identifier}`, { exact: false });
  await expect(root).toBeHidden();
  await page.getByText("Show blocker details", { exact: true }).click();
  await expect(root).toBeVisible();
  await page.getByText("Show blocker paths", { exact: true }).click();
  await expect(page.getByText(new RegExp(`${issue.identifier}.*${blocker.identifier}`))).toBeVisible();
});

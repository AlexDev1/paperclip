import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRegisteredClients, createDb } from "../../packages/db/src/client.js";
import { issuePlanDecompositions } from "../../packages/db/src/schema/index.js";
import { expect, test, type APIResponse } from "@playwright/test";

async function json(response: APIResponse) {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

test("project roadmap groups work, previews subtree actions and keeps revision history separate", async ({ page, request }) => {
  const company = await json(await request.post("/api/companies", { data: { name: "Roadmap" } }));
  const path = "/api/companies/" + company.id;
  const project = await json(await request.post(path + "/projects", { data: { name: "Profile delivery" } }));
  const create = (title: string, parentId?: string) => request.post(path + "/issues", {
    data: { title, projectId: project.id, status: "todo", parentId },
  }).then(json);
  const plan = await create("Profile rollout");
  const api = await create("Profile endpoint", plan.id);
  const check = await create("Check saved profile", plan.id);
  await json(await request.patch("/api/issues/" + check.id, { data: { blockedByIssueIds: [api.id] } }));
  const extra = await create("Outside dependency group", api.id);
  const finished = await create("Earlier work");
  await json(await request.patch("/api/issues/" + finished.id, { data: { status: "done" } }));
  let baseRevisionId: string | undefined;
  for (const body of ["First scope", "Include validation", "New draft"]) {
    const doc = await json(await request.put("/api/issues/" + plan.id + "/documents/plan", {
      data: { title: "Profile plan", format: "markdown", body, baseRevisionId },
    }));
    baseRevisionId = doc.latestRevisionId;
    if (body === "Include validation") {
      // Seed a saved decomposition without dispatching an agent.
      const config = process.env.PAPERCLIP_E2E_SERVER_CONFIG;
      if (!config?.startsWith(join(tmpdir(), "paperclip-e2e-home-"))) throw new Error("Disposable E2E database required");
      const { database: { connectionString } } = JSON.parse(await readFile(config, "utf8"));
      if (new URL(connectionString).hostname !== "127.0.0.1") throw new Error("Local E2E database required");
      try {
        await createDb(connectionString).insert(issuePlanDecompositions).values({
          companyId: company.id, sourceIssueId: plan.id, acceptedPlanRevisionId: doc.latestRevisionId,
          status: "completed", requestedChildCount: 1, requestFingerprint: "profile", childIssueIds: [api.id],
        });
      } finally {
        await closeRegisteredClients(connectionString);
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/" + company.issuePrefix + "/projects/" + project.id + "/roadmap");
  const main = page.getByRole("main");
  const planButton = main.getByRole("button", { name: "Profile rollout", exact: true });
  await expect(planButton).toContainText("Profile plan");
  await expect(main.getByRole("button", { name: "Overview", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(main.getByText("Direct open dependents")).toBeVisible();
  await expect(main.getByRole("button", { name: /Earlier work/ })).toHaveCount(0);
  await main.getByRole("button", { name: "Completed and cancelled · 1" }).click();
  await expect(main.getByRole("button", { name: /Earlier work/ })).toBeVisible();
  const groupBy = main.getByRole("combobox", { name: "Group by" });
  for (const name of ["Agents", "Workspaces", "Parent tasks", "Plans", "Dependencies"]) {
    await groupBy.click();
    await page.getByRole("option", { name, exact: true }).click();
    await expect(groupBy).toHaveText(name);
    if (name === "Plans") await expect(main.getByRole("button", { name: "Plan · r3" })).toBeVisible();
  }
  await main.getByRole("button", { name: /Open group .*Profile endpoint/ }).click();
  await expect(main.getByRole("button", { name: /Outside dependency group/ })).toHaveCount(0);
  const manage = main.getByRole("button", { name: /Manage group/ });
  await manage.click();
  const dialog = page.getByRole("dialog");
  const paused = (id: string) => request.get("/api/issues/" + id + "/tree-control/state").then(json).then(r => !!r.activePauseHold);
  for (const resume of [false, true]) {
    if (resume) {
      await manage.click();
      await dialog.getByRole("combobox", { name: "Action" }).click();
      await page.getByRole("option", { name: "Resume work" }).click();
    }
    await dialog.getByRole("button", { name: "Review changes" }).click();
    await expect(dialog.getByText(/1 outside this group/)).toBeVisible();
    await expect(dialog.getByText(/Outside dependency group/)).toBeVisible();
    const confirm = dialog.getByRole("button", { name: resume ? "Confirm resume work" : "Confirm pause work" });
    await expect(confirm).toBeDisabled();
    expect(await paused(extra.id)).toBe(resume);
    await dialog.getByRole("checkbox", { name: /Include the additional/ }).click();
    await confirm.click();
    await dialog.getByRole("button", { name: "Close results" }).click();
    for (const item of [api, check, extra]) expect(await paused(item.id)).toBe(!resume);
    expect(await paused(plan.id)).toBe(false);
  }
  // Selecting a single leaf from the group must leave its sibling and the sibling's subtree alone.
  for (const resume of [false, true]) {
    await manage.click();
    await dialog.getByRole("checkbox", { name: /Profile endpoint/ }).click();
    if (resume) {
      await dialog.getByRole("combobox", { name: "Action" }).click();
      await page.getByRole("option", { name: "Resume work" }).click();
    }
    await dialog.getByRole("button", { name: "Review changes" }).click();
    await expect(dialog.getByText(/Tasks in trees · 1/)).toBeVisible();
    await dialog.getByRole("button", { name: resume ? "Confirm resume work" : "Confirm pause work" }).click();
    await dialog.getByRole("button", { name: "Close results" }).click();
    expect(await paused(check.id)).toBe(!resume);
    expect(await paused(api.id)).toBe(false);
    expect(await paused(extra.id)).toBe(false);
  }
  await main.getByRole("button", { name: "Back to overview" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(groupBy).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await main.getByRole("button", { name: /Outside dependency group/ }).click();
  await dialog.getByRole("button", { name: "Manage task" }).click();
  const controls = page.getByRole("dialog", { name: "Manage tasks" });
  await controls.getByRole("combobox", { name: "Action" }).click();
  await page.getByRole("option", { name: "Set status · backlog" }).click();
  await controls.getByRole("button", { name: "Review changes" }).click();
  await page.getByRole("button", { name: "Confirm set status · backlog" }).click();
  await page.getByRole("button", { name: "Close results" }).click();
  expect((await json(await request.get("/api/issues/" + extra.id))).status).toBe("backlog");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  await planButton.click();
  await expect(main.getByText("0 of 2 done", { exact: false })).toBeVisible();
  await main.getByRole("button", { name: /Check saved profile/ }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByText("Unfinished prerequisites")).toBeVisible();
  await drawer.getByRole("button", { name: /Profile endpoint/ }).click();
  await expect(drawer.getByRole("heading", { name: /Profile endpoint/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await main.getByRole("button", { name: /Revisions/ }).click();
  await expect(main.getByText("New draft", { exact: true })).toBeVisible();
  await expect(main.getByText(/Latest text · r3 · Accepted revisions with tasks: r2/)).toBeVisible();
  await main.getByRole("button", { name: "View r3 tasks" }).click();
  await expect(main.getByText("No recorded task membership for this revision.")).toBeVisible();
  await main.getByRole("combobox", { name: "Plan revision", exact: true }).click();
  await page.getByRole("option", { name: "r2 · Accepted" }).click();
  await expect(main.getByText("0 of 1 done", { exact: false })).toBeVisible();
  await expect(main.getByRole("button", { name: /Check saved profile/ })).toHaveCount(0);
  await page.reload();
  await expect(main.getByText("r2 · Current task states")).toBeVisible();
  await main.getByRole("button", { name: /Revisions/ }).click();
  await main.getByRole("button", { name: "All plan tasks" }).click();
  await expect(main.getByText("New draft", { exact: true })).toBeVisible();
  await main.getByRole("combobox", { name: "Compare revisions" }).click();
  await page.getByRole("option", { name: "r2" }).click();
  await expect(main.getByText("− Include validation")).toBeVisible();
  await main.getByRole("combobox", { name: "Plan revision", exact: true }).click();
  await page.getByRole("option", { name: "r1" }).click();
  await expect(main.getByText("No recorded task membership for this revision.")).toBeVisible();
  await main.getByRole("button", { name: "All plan tasks" }).click();
  await main.getByRole("button", { name: "Gantt", exact: true }).click();
  await expect(main.getByRole("table")).toContainText("Actual duration");
  await main.getByRole("button", { name: "Table", exact: true }).click();
  await main.getByRole("textbox", { name: /Search tasks/ }).fill("No match");
  await expect(main.getByText("No matching tasks.")).toBeVisible();
  await main.getByRole("button", { name: "Clear filters" }).click();
  await expect(main.getByRole("table")).toContainText(api.identifier);
  await page.setViewportSize({ width: 390, height: 844 });
  await main.getByRole("button", { name: "Graph", exact: true }).click();
  await expect(main.getByText("Depends on " + api.identifier)).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

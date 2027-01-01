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

test("project roadmap keeps task links, revision text and current status separate", async ({ page, request }) => {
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

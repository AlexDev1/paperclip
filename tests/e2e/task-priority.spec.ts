import { expect, test, type APIResponse, type Page } from "@playwright/test";

test.use({ actionTimeout: 12_000 });

async function json(response: APIResponse) {
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

function newTask(page: Page) {
  return page.getByRole("button", { name: /^New [Tt]ask$/, exact: true }).first();
}

test("creates, changes, groups, and filters the four task priorities", async ({ page, request }) => {
  test.setTimeout(120_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Priority testing ${Date.now()}` } }));
  const listing = `/${company.issuePrefix}/issues`;
  const collection = `/api/companies/${company.id}/issues`;
  const medium = "P2 · Medium";
  const critical = "P0 · Critical";
  const high = "P1 · High";
  const low = "P3 · Low";

  await page.goto(listing);
  const dialog = page.getByRole("dialog", { name: "New task", exact: true });
  const create = async (title: string) => {
    const response = page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === collection && res.ok());
    await dialog.getByRole("button", { name: "Create task", exact: true }).click();
    const task = await json(await response);
    expect(task.title).toBe(title);
    await expect(dialog).toHaveCount(0);
    return task;
  };

  await newTask(page).click();
  const priority = dialog.getByRole("button", { name: `Change priority (current: ${medium})`, exact: true });
  await priority.press("Enter");
  const options = [critical, high, medium, low].map((name) => page.getByRole("button", { name, exact: true }));
  for (const option of options) await expect(option).toBeVisible();
  await options[0]!.press("Enter");
  await dialog.getByRole("textbox", { name: "editable markdown" }).fill("Priority critical task");
  expect((await create("Priority critical task")).priority).toBe("critical");

  await newTask(page).click();
  await expect(priority).toBeVisible();
  await dialog.getByRole("textbox", { name: "editable markdown" }).fill("Priority default task");
  const defaultTask = await create("Priority default task");
  expect(defaultTask.priority).toBe("medium");

  const detail = `/${company.issuePrefix}/issues/${defaultTask.identifier}`;
  const resource = `/api/issues/${defaultTask.id}`;
  await page.goto(detail);
  await page.getByRole("button", { name: `Change priority (current: ${medium})`, exact: true }).first().click();
  await page.getByRole("button", { name: high, exact: true }).click();
  await expect.poll(async () => (await json(await request.get(resource))).priority).toBe("high");
  await page.reload();
  await expect(page.getByRole("button", { name: `Change priority (current: ${high})`, exact: true }).first()).toBeVisible();

  for (const [title, priority] of [["Priority medium task", "medium"], ["Priority low task", "low"]]) {
    await json(await request.post(collection, { data: { title, priority } }));
  }
  await page.goto(listing);
  await page.getByRole("button", { name: "List view", exact: true }).click();
  const display = page.getByRole("button", { name: "Priority view", exact: true });
  await display.click();
  await page.getByRole("menuitemcheckbox", { name: "Sort by priority", exact: true }).click();
  await expect(page.locator('[data-slot="task-row-title"]').filter({ hasText: /^Priority / })).toHaveText([
    "Priority critical task", "Priority default task", "Priority medium task", "Priority low task",
  ]);
  await expect(page.getByRole("img", { name: high, exact: true })).toBeVisible();

  await display.click();
  await page.getByRole("menuitemcheckbox", { name: "Group by priority", exact: true }).click();
  const lowGroupCreate = page.getByRole("button", { name: `New task in ${low}`, exact: true });
  await lowGroupCreate.click();
  await expect(dialog.getByRole("button", { name: `Change priority (current: ${low})`, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.getByTitle("Filter", { exact: true }).click();
  const filter = page.getByRole("dialog", { name: "Filters", exact: true });
  await filter.getByRole("checkbox", { name: high, exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-slot="task-row-title"]').filter({ hasText: /^Priority / })).toHaveText(["Priority default task"]);
  await page.getByRole("button", { name: "Board view", exact: true }).click();
  const board = page.getByRole("region", { name: "Task board columns", exact: true });
  await expect(board.getByRole("link", { name: /Priority default task/ })).toBeVisible();
  await expect(board.getByRole("img", { name: high, exact: true })).toBeVisible();
  await expect(board.getByRole("link", { name: /Priority critical task/ })).toHaveCount(0);

  await page.goto(`/${company.issuePrefix}/search?q=Priority`);
  const issueResults = page.locator('[data-result-type="issue"]');
  const criticalResult = issueResults.filter({ hasText: "Priority critical task" });
  await expect(criticalResult).toBeVisible();
  await page.getByRole("button", { name: "Filter by Priority", exact: true }).click();
  for (const label of [critical, high, medium, low]) {
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }
  await page.getByText(high, { exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(issueResults.filter({ hasText: "Priority default task" })).toBeVisible();
  await expect(criticalResult).toHaveCount(0);

  await page.goto(`/${company.issuePrefix}/dashboard`);
  await expect(page.getByText("Tasks by Priority", { exact: true })).toBeVisible();
  for (const label of [critical, high, medium, low]) {
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }
});

test("restores an explicitly selected priority in a narrow task composer", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  const company = await json(await request.post("/api/companies", { data: { name: `Narrow priority ${Date.now()}` } }));
  await page.goto(`/${company.issuePrefix}/issues`);
  await newTask(page).click();
  const dialog = page.getByRole("dialog", { name: "New task", exact: true });
  await dialog.getByRole("textbox", { name: "editable markdown" }).fill("Preserve my priority draft");
  await dialog.getByRole("button", { name: "Change priority (current: P2 · Medium)", exact: true }).click();
  const low = page.getByRole("button", { name: "P3 · Low", exact: true });
  await expect(low).toBeInViewport();
  await low.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await newTask(page).click();
  await expect(dialog.getByRole("textbox", { name: "editable markdown" })).toHaveText("Preserve my priority draft");
  await expect(dialog.getByRole("button", { name: "Change priority (current: P3 · Low)", exact: true })).toBeInViewport();
});

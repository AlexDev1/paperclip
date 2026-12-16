import { expect, test } from "@playwright/test";

test("sets a rolling attempt cap and stops and resumes company execution", async ({ page, request }) => {
  const response = await request.post("/api/companies", { data: { name: `Stop testing ${Date.now()}` } });
  expect(response.ok(), await response.text()).toBe(true);
  const company = await response.json();
  const companyApi = `/api/companies/${company.id}`;
  const status = async () => {
    const current = await request.get(companyApi);
    expect(current.ok(), await current.text()).toBe(true);
    return (await current.json()).status;
  };

  await page.goto(`/${company.issuePrefix}/activity/budgets`);
  const createLimit = page.locator("form").filter({ has: page.getByRole("button", { name: "Set attempt limit" }) });
  await createLimit.getByRole("spinbutton", { name: "Attempt limit" }).fill("3");
  await createLimit.getByRole("combobox", { name: "Window" }).selectOption("rolling_72h");
  await createLimit.getByRole("button", { name: "Set attempt limit" }).click();
  await expect(page.getByText("Last 72 hours", { exact: false })).toBeVisible();

  await page.goto(`/${company.issuePrefix}/company/settings`);
  const stop = page.getByRole("button", { name: "Stop execution", exact: true });
  const dialog = page.getByRole("alertdialog");
  await stop.click();
  await expect(dialog.getByRole("button", { name: "Stop execution" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(status).toBe("active");

  await stop.click();
  await dialog.getByRole("textbox", { name: "Reason" }).fill("Operator test");
  await dialog.getByRole("button", { name: "Stop execution" }).click();
  await expect(page.getByText("Execution stopped. Operator test")).toBeVisible();
  await expect.poll(status).toBe("paused");

  await page.reload();
  await page.getByRole("button", { name: "Resume execution" }).click();
  await expect(stop).toBeEnabled();
  await expect.poll(status).toBe("active");
});

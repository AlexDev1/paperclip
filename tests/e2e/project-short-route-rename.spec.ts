import { expect, test } from "@playwright/test";

const PROJECT_ROUTE_SOURCE_HEADER = "x-e2e-project-route-source";

async function navigateWithinSpa(page: import("@playwright/test").Page, path: string) {
  await page.evaluate((nextPath) => {
    window.history.pushState({}, "", nextPath);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
  const expected = new URL(path, "http://localhost");
  await expect(page).toHaveURL((url) => url.pathname === expected.pathname && url.search === expected.search);
}

function observeProjectDetailReads(page: import("@playwright/test").Page) {
  const reads: Array<{ projectId: string; companyId: string | null }> = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const url = new URL(request.url());
    const match = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (!match) return;
    reads.push({ projectId: decodeURIComponent(match[1]), companyId: url.searchParams.get("companyId") });
  });
  return reads;
}

async function tagProjectRouteDirectoryRequests(page: import("@playwright/test").Page) {
  await page.addInitScript((headerName) => {
    const fetchWithSource = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const parsed = new URL(url, window.location.href);
      if (!parsed.pathname.match(/\/api\/companies\/[^/]+\/projects$/) || parsed.searchParams.get("includeArchived") !== "true") {
        return fetchWithSource(input, init);
      }
      const stack = new Error().stack ?? "";
      const headers = new Headers(init?.headers);
      headers.set(headerName, /ProjectDetail-[^/]+\.js:\d+:\d+/.test(stack) ? "route" : "shared");
      return fetchWithSource(input, { ...init, headers });
    };
  }, PROJECT_ROUTE_SOURCE_HEADER);
}

async function inspectProjectDetailCache(page: import("@playwright/test").Page, projectId: string, companyId: string) {
  return page.getByPlaceholder("Project name").evaluate((inputElement, [id, company]) => {
    const input = inputElement as HTMLInputElement & Record<string, unknown>;
    const reactKey = Object.keys(input).find((key) => key.startsWith("__reactFiber"));
    let fiber = reactKey ? input[reactKey] as { memoizedProps?: Record<string, unknown>; return?: unknown } | null : null;
    while (fiber) {
      const props = fiber.memoizedProps;
      const client = (props?.client ?? props?.value) as {
        getQueryData?: (key: unknown[]) => unknown;
        getQueryCache?: () => {
          subscribe: (listener: (event: { type: string; query: { queryKey: unknown[]; state: { data?: { name?: string } } } }) => void) => () => void;
          findAll: (filters: { queryKey: unknown[] }) => Array<{ queryKey: unknown[]; state: { status: string } }>;
        };
      } | undefined;
      if (typeof client?.getQueryData === "function" && typeof client.getQueryCache === "function") {
        const detailKey = ["projects", "detail", id, company];
        const cacheWindow = window as Window & { __projectRouteCacheEvents?: string[]; __projectRouteCacheSubscription?: () => void };
        cacheWindow.__projectRouteCacheEvents ??= [];
        if (!cacheWindow.__projectRouteCacheSubscription) {
          cacheWindow.__projectRouteCacheSubscription = client.getQueryCache().subscribe((event) => {
            if (JSON.stringify(event.query.queryKey) === JSON.stringify(detailKey) && event.type === "removed") {
              cacheWindow.__projectRouteCacheEvents?.push(`removed:${event.query.state.data?.name ?? "<empty>"}`);
            }
          });
        }
        const cached = client.getQueryData(detailKey) as { name?: string } | undefined;
        const routeLookups = client.getQueryCache().findAll({ queryKey: ["project-route-resolution", company] })
          .map((query) => ({ routeKey: query.queryKey[2], status: query.state.status }));
        return { detailName: cached?.name ?? null, events: cacheWindow.__projectRouteCacheEvents, routeLookups };
      }
      fiber = fiber.return as typeof fiber;
    }
    throw new Error("React Query client was not found on the project detail tree");
  }, [projectId, companyId]);
}

test("a late response from an unmounted route cannot evict the renamed project's fresh detail", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route late cache eviction" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Original route name" } });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  const detailReads = observeProjectDetailReads(page);
  await tagProjectRouteDirectoryRequests(page);
  const projectsPath = `/${company.issuePrefix}/projects`;
  const oldRoutePath = `${projectsPath}/${project.urlKey}/configuration?view=board`;
  await page.goto(projectsPath);
  await expect(page.getByText("Original route name", { exact: true }).first()).toBeVisible();

  let releaseOldResponses!: () => void;
  let notifyOldResponses!: () => void;
  const oldResponsesGate = new Promise<void>((resolve) => { releaseOldResponses = resolve; });
  const oldResponsesHeld = new Promise<void>((resolve) => { notifyOldResponses = resolve; });
  let heldCount = 0;
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  await page.route(projectListRoute, async (route) => {
    if (route.request().headers()[PROJECT_ROUTE_SOURCE_HEADER] !== "route" || heldCount >= 2) return route.continue();
    const oldResponse = await route.fetch();
    heldCount++;
    if (heldCount === 2) notifyOldResponses();
    await oldResponsesGate;
    await route.fulfill({ response: oldResponse });
  });
  try {
    await navigateWithinSpa(page, oldRoutePath);
    await oldResponsesHeld;
    await page.getByRole("link", { name: "Projects", exact: true }).first().click();
    await expect(page).toHaveURL((url) => url.pathname === projectsPath);
    await expect(page.getByText("Original route name", { exact: true }).first()).toBeVisible();
    const renameResponse = await page.request.patch(`/api/projects/${project.id}?companyId=${company.id}`, { data: { name: "Renamed route name" } });
    expect(renameResponse.ok()).toBe(true);
    const renamed = await renameResponse.json();
    expect(renamed.id).toBe(project.id);
    const newRoutePath = `${projectsPath}/${renamed.urlKey}/configuration?view=board`;
    await navigateWithinSpa(page, newRoutePath);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Renamed route name");
    await expect(page.getByRole("tab", { name: "Configuration" })).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL((url) => url.pathname + url.search === newRoutePath);
    const beforeRelease = await inspectProjectDetailCache(page, project.id, company.id);
    expect(beforeRelease.detailName).toBe("Renamed route name");
    expect(beforeRelease.routeLookups.some((lookup) => lookup.routeKey === project.urlKey && lookup.status === "pending")).toBe(true);
    releaseOldResponses();
    await expect.poll(async () => {
      const snapshot = await inspectProjectDetailCache(page, project.id, company.id);
      return snapshot.routeLookups.filter((lookup) => lookup.routeKey === project.urlKey).every((lookup) => lookup.status === "success");
    }).toBe(true);
    const afterRelease = await inspectProjectDetailCache(page, project.id, company.id);
    expect(afterRelease.events.filter((event) => event.startsWith("removed:"))).toEqual([]);
    expect(afterRelease.detailName).toBe("Renamed route name");
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Renamed route name");
    await expect(page).toHaveURL((url) => url.pathname + url.search === newRoutePath);
    expect(detailReads.length).toBeGreaterThan(0);
    expect(detailReads.every((read) => read.projectId === project.id && read.companyId === company.id)).toBe(true);
  } finally {
    releaseOldResponses();
    await page.unroute(projectListRoute);
  }
});

test("a cancelled short-route directory refresh cannot confirm a stale warm key", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route cancelled lookup" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const savingResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Saving project" } });
  const routeResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Route before refresh" } });
  expect(savingResponse.ok()).toBe(true);
  expect(routeResponse.ok()).toBe(true);
  const savingProject = await savingResponse.json();
  const routeProject = await routeResponse.json();

  await page.goto(`/${company.issuePrefix}/projects/${savingProject.urlKey}/configuration`);
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Saving project");

  let releaseSave!: () => void;
  let notifySave!: () => void;
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const saveRequested = new Promise<void>((resolve) => { notifySave = resolve; });
  await page.route(`**/api/projects/${savingProject.id}?companyId=${company.id}`, async (route) => {
    notifySave();
    await saveGate;
    await route.continue().catch(() => undefined);
  });
  await page.getByPlaceholder("Project name").fill("Saving project renamed");
  await saveRequested;

  // The old short key remains in the warmed client cache, but no longer resolves on the server.
  const renamedRouteResponse = await page.request.patch(`/api/projects/${routeProject.id}?companyId=${company.id}`, {
    data: { name: "Route after refresh" },
  });
  expect(renamedRouteResponse.ok()).toBe(true);
  let releaseDirectory!: () => void;
  let notifyDirectory!: () => void;
  const directoryGate = new Promise<void>((resolve) => { releaseDirectory = resolve; });
  const directoryRequested = new Promise<void>((resolve) => { notifyDirectory = resolve; });
  await page.route(`**/api/companies/${company.id}/projects?includeArchived=true`, async (route) => {
    notifyDirectory();
    await directoryGate;
    await route.continue().catch(() => undefined);
  });
  await page.evaluate((path) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, `/${company.issuePrefix}/projects/${routeProject.urlKey}`);
  await directoryRequested;

  releaseSave();
  releaseDirectory();
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Route after refresh" })).toHaveCount(0);
});

test("a delayed save response cannot redirect a different active project", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route delayed save" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const firstResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Save source" } });
  const secondResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Active destination" } });
  expect(firstResponse.ok()).toBe(true);
  expect(secondResponse.ok()).toBe(true);
  const first = await firstResponse.json();
  const second = await secondResponse.json();

  await page.goto(`/${company.issuePrefix}/projects/${first.urlKey}/configuration`);
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Save source");

  let releaseSave!: () => void;
  let notifySave!: () => void;
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const saveRequested = new Promise<void>((resolve) => { notifySave = resolve; });
  await page.route(`**/api/projects/${first.id}?companyId=${company.id}`, async (route) => {
    notifySave();
    await saveGate;
    await route.continue().catch(() => undefined);
  });
  await page.getByPlaceholder("Project name").fill("Save source renamed");
  await saveRequested;

  await page.evaluate((path) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, `/${company.issuePrefix}/projects/${second.urlKey}/configuration`);
  await expect(page.getByRole("heading", { name: "Active destination" })).toBeVisible();

  releaseSave();
  await expect(page.getByRole("heading", { name: "Active destination" })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${second.urlKey}/configuration`);
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Active destination");
});

test("uppercase UUID routes load the project and canonicalize while preserving the tab and query", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route uppercase UUID" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Uppercase UUID target" },
  });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  const uppercasePath = `/${company.issuePrefix}/projects/${project.id.toUpperCase()}/configuration?view=board`;
  const canonicalDetailResponse = page.waitForResponse((response) =>
    response.request().method() === "GET" && new URL(response.url()).pathname === `/api/projects/${project.id.toLowerCase()}`);

  await page.goto(uppercasePath);

  expect((await canonicalDetailResponse).ok()).toBe(true);
  await expect(page.getByRole("heading", { name: "Uppercase UUID target" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Configuration" })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL((url) =>
    url.pathname === `/${company.issuePrefix}/projects/${project.urlKey}/configuration` && url.search === "?view=board");
});

test("a missing project keeps its not-found result when the plugin tab is unavailable", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Missing project plugin tab" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const missingUrl = `/${company.issuePrefix}/projects/no-such-project/issues?tab=plugin:missing.plugin:slot`;

  await page.goto(missingUrl);

  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname + url.search === missingUrl);
});

test("plain and percent-encoded short project routes preserve the explicit tab and query after rename", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route encoded key" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  for (const [variant, encoded] of [["plain", false], ["encoded", true]] as const) {
    const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
      data: { name: `${variant} route project` },
    });
    expect(projectResponse.ok()).toBe(true);
    const project = await projectResponse.json();
    const routeKey = encoded ? project.urlKey.replaceAll("-", "%2D") : project.urlKey;
    const initialPath = `/${company.issuePrefix}/projects/${routeKey}/configuration`;
    const nameInput = page.getByPlaceholder("Project name");

    await page.goto(`${initialPath}?view=board`);
    await expect(nameInput).toHaveValue(`${variant} route project`);
    await expect(page.getByRole("tab", { name: "Configuration" })).toHaveAttribute("aria-selected", "true");

    const patchResponsePromise = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url().includes(`/api/projects/${project.id}?companyId=${company.id}`));
    await nameInput.fill(`${variant} route project renamed`);
    const patchResponse = await patchResponsePromise;
    expect(patchResponse.ok()).toBe(true);
    const updatedProject = await patchResponse.json();
    const renamedPath = `/${company.issuePrefix}/projects/${updatedProject.urlKey}/configuration`;

    await expect(page).toHaveURL((url) => url.pathname === renamedPath && url.search === "?view=board");
    await expect(nameInput).toHaveValue(`${variant} route project renamed`);
    await expect(page.getByRole("tab", { name: "Configuration" })).toHaveAttribute("aria-selected", "true");
  }
});

for (const saveOutcome of ["success", "error"] as const) {
  test(`a delayed ${saveOutcome} from another project does not change the active form or save indicator`, async ({ page }) => {
    const companyResponse = await page.request.post("/api/companies", { data: { name: `Project route late save ${saveOutcome}` } });
    expect(companyResponse.ok()).toBe(true);
    const company = await companyResponse.json();
    const sourceResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Late save source" } });
    const destinationResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Late save destination" } });
    expect(sourceResponse.ok()).toBe(true);
    expect(destinationResponse.ok()).toBe(true);
    const source = await sourceResponse.json();
    const destination = await destinationResponse.json();

    await page.goto(`/${company.issuePrefix}/projects/${source.urlKey}/configuration`);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Late save source");

    let releaseSave!: () => void;
    let notifySave!: () => void;
    let releaseDestinationSave!: () => void;
    let notifyDestinationSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    const saveRequested = new Promise<void>((resolve) => { notifySave = resolve; });
    const destinationSaveGate = new Promise<void>((resolve) => { releaseDestinationSave = resolve; });
    const destinationSaveRequested = new Promise<void>((resolve) => { notifyDestinationSave = resolve; });
    await page.route(`**/api/projects/${source.id}?companyId=${company.id}`, async (route) => {
      if (route.request().method() !== "PATCH") {
        await route.continue();
        return;
      }
      notifySave();
      await saveGate;
      if (saveOutcome === "error") {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Save failed" }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...source,
          name: "Late save source edited",
          urlKey: "late-save-source-edited",
          configurationWarnings: [{
            code: "runner_option_ignored",
            field: "chrome",
            message: "Source project warning must not reach the active project",
          }],
        }),
      });
    });
    await page.route(`**/api/projects/${destination.id}?companyId=${company.id}`, async (route) => {
      if (route.request().method() !== "PATCH") {
        await route.continue();
        return;
      }
      notifyDestinationSave();
      await destinationSaveGate;
      await route.continue();
    });
    await page.getByPlaceholder("Project name").fill("Late save source edited");
    await saveRequested;

    await page.evaluate((path) => {
      window.history.pushState({}, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, "/dashboard");
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

    await page.evaluate((path) => {
      window.history.pushState({}, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, `/${company.issuePrefix}/projects/${destination.urlKey}/configuration`);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Late save destination");
    await expect(page.getByText("Saving", { exact: true })).toHaveCount(0);

    const destinationPatchResponsePromise = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url().includes(`/api/projects/${destination.id}?companyId=${company.id}`));
    await page.getByPlaceholder("Project name").fill("Late save destination edited");
    await destinationSaveRequested;
    await expect(page.getByText("Saving", { exact: true })).toBeVisible();

    const sourcePatchResponsePromise = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url().includes(`/api/projects/${source.id}?companyId=${company.id}`));
    releaseSave();
    const sourcePatchResponse = await sourcePatchResponsePromise;
    expect(sourcePatchResponse.status()).toBe(saveOutcome === "error" ? 500 : 200);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Late save destination edited");
    await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${destination.urlKey}/configuration`);
    await expect(page.getByText("Saving", { exact: true })).toBeVisible();
    await expect(page.getByText("Saved", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Failed", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Project saved", { exact: true })).toHaveCount(0);

    releaseDestinationSave();
    const destinationPatchResponse = await destinationPatchResponsePromise;
    expect(destinationPatchResponse.ok()).toBe(true);
    const updatedDestination = await destinationPatchResponse.json();
    await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${updatedDestination.urlKey}/configuration`);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Late save destination edited");
  });
}

test("project rename keeps its configuration tab and form visible while the directory refresh is delayed", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route recovery" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Route before rename" },
  });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();

  await page.goto(`/${company.issuePrefix}/projects/${project.urlKey}/configuration`);
  const nameInput = page.getByPlaceholder("Project name");
  await expect(nameInput).toHaveValue("Route before rename");
  await expect(page.getByRole("tab", { name: "Configuration" })).toBeVisible();

  let releaseDirectoryResponse!: () => void;
  let notifyDirectoryRequest!: () => void;
  const directoryGate = new Promise<void>((resolve) => { releaseDirectoryResponse = resolve; });
  const directoryRequested = new Promise<void>((resolve) => { notifyDirectoryRequest = resolve; });
  await page.route(`**/api/companies/${company.id}/projects?includeArchived=true`, async (route) => {
    notifyDirectoryRequest();
    await directoryGate;
    await route.continue().catch(() => undefined);
  });

  await nameInput.fill("Route after rename");
  await directoryRequested;
  const updatedProject = await page.request.get(`/api/projects/${project.id}?companyId=${company.id}`).then((response) => response.json());
  await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${updatedProject.urlKey}/configuration`);
  await expect(page.getByRole("tab", { name: "Configuration" })).toBeVisible();
  await expect(page.getByPlaceholder("Project name")).toBeVisible();
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Route after rename");

  releaseDirectoryResponse();
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Route after rename");
  await page.unroute(`**/api/companies/${company.id}/projects?includeArchived=true`);
});

test("a cold short project link waits offline, resolves after reconnect, and remains not-found when the directory confirms no access", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route reconnect" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Reconnect target" },
  });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  let releaseDirectoryResponse!: () => void;
  let notifyDirectoryRequest!: () => void;
  const directoryGate = new Promise<void>((resolve) => { releaseDirectoryResponse = resolve; });
  const directoryRequested = new Promise<void>((resolve) => { notifyDirectoryRequest = resolve; });
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;

  await page.route(projectListRoute, async (route) => {
    notifyDirectoryRequest();
    await directoryGate;
    await route.continue().catch(() => undefined);
  });
  await page.goto(`/${company.issuePrefix}/projects/${project.urlKey}`);
  await directoryRequested;
  await page.context().setOffline(true);
  await expect(page.getByRole("heading", { name: "Page not found" })).toHaveCount(0);
  await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toBeVisible();

  await page.context().setOffline(false);
  releaseDirectoryResponse();
  await expect(page.getByRole("heading", { name: "Reconnect target" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Configuration" })).toBeVisible();
  await page.unroute(projectListRoute);

  const deniedPage = await page.context().newPage();
  // Seed the shared list cache with the exact short key before the route lookup.
  // The route's fresh check below deliberately says the caller cannot resolve it.
  await deniedPage.goto(`/${company.issuePrefix}/projects`);
  await expect(deniedPage.getByText("Reconnect target")).toBeVisible();
  let directoryRequestCount = 0;
  await deniedPage.route(projectListRoute, async (route) => {
    directoryRequestCount++;
    await route.fulfill({ json: [] });
  });
  await deniedPage.evaluate((path) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, `/${company.issuePrefix}/projects/${project.urlKey}`);
  await expect(deniedPage.getByRole("heading", { name: "Page not found" })).toBeVisible();
  const initialDirectoryRequestCount = directoryRequestCount;
  expect(initialDirectoryRequestCount).toBeGreaterThan(0);

  await deniedPage.context().setOffline(true);
  await deniedPage.context().setOffline(false);
  await expect.poll(() => directoryRequestCount).toBeGreaterThan(initialDirectoryRequestCount);
  await expect(deniedPage.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(deniedPage.getByRole("heading", { name: "Reconnect target" })).toHaveCount(0);
  await expect(deniedPage).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${project.urlKey}`);
  await deniedPage.close();
});

test("a short key miss in the warm company cache refreshes the directory and accepts uppercase links", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route warm cache" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const existingResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Existing route" },
  });
  expect(existingResponse.ok()).toBe(true);
  const existing = await existingResponse.json();

  await page.goto(`/${company.issuePrefix}/projects`);
  await expect(page.getByText("Existing route")).toBeVisible();

  const targetResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Newly available route" },
  });
  expect(targetResponse.ok()).toBe(true);
  const target = await targetResponse.json();

  let refreshedDirectoryRequest!: () => void;
  const directoryRefreshed = new Promise<void>((resolve) => { refreshedDirectoryRequest = resolve; });
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  await page.route(projectListRoute, async (route) => {
    refreshedDirectoryRequest();
    await route.fulfill({ json: [existing, target] });
  });
  await page.evaluate((path) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, `/${company.issuePrefix}/projects/${target.urlKey.toUpperCase()}/configuration`);

  await directoryRefreshed;
  await expect(page.getByRole("heading", { name: "Newly available route" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Configuration" })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname.endsWith(`/projects/${target.urlKey}/configuration`));
});

test("a confirmed missing route stays not-found after the shared catalog gains the key on the same visit", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route confirmed missing refresh" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Future route key" } });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  const detailReads = observeProjectDetailReads(page);
  await tagProjectRouteDirectoryRequests(page);
  await page.goto(`/${company.issuePrefix}/projects`);
  await expect(page.getByText("Future route key")).toBeVisible();
  const expectedPath = `/${company.issuePrefix}/projects/${project.urlKey}/configuration`;
  let routeRequests = 0;
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  await page.route(projectListRoute, async (route) => {
    if (route.request().headers()[PROJECT_ROUTE_SOURCE_HEADER] === "route") {
      routeRequests++;
      await route.fulfill({ json: [] });
      return;
    }
    await route.continue();
  });
  try {
    const routeMiss = page.waitForResponse((response) => response.request().headers()[PROJECT_ROUTE_SOURCE_HEADER] === "route");
    await navigateWithinSpa(page, expectedPath);
    await routeMiss;
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    const confirmedMissingAttempts = routeRequests;
    expect(confirmedMissingAttempts).toBeGreaterThan(0);
    expect(detailReads).toEqual([]);
    await page.context().setOffline(true);
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toBeVisible();
    const recovered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/health" && response.ok());
    const sharedCatalog = page.waitForResponse((response) =>
      response.request().headers()[PROJECT_ROUTE_SOURCE_HEADER] === "shared" &&
      new URL(response.url()).pathname === `/api/companies/${company.id}/projects` && response.ok());
    await page.context().setOffline(false);
    await recovered;
    const visibleProjects = await (await sharedCatalog).json();
    expect(visibleProjects.some((entry: { id: string }) => entry.id === project.id)).toBe(true);
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    expect(routeRequests).toBe(confirmedMissingAttempts);
    expect(detailReads).toEqual([]);
    await expect(page).toHaveURL((url) => url.pathname === expectedPath);
  } finally {
    await page.context().setOffline(false);
    await page.unroute(projectListRoute);
  }
});

test("a reused short key opens its current project instead of a stale cached project", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route reused key" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const firstResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Shared route key", description: "Old project cache marker" },
  });
  expect(firstResponse.ok()).toBe(true);
  const first = await firstResponse.json();

  await page.goto(`/${company.issuePrefix}/projects`);
  await expect(page.getByText("Shared route key")).toBeVisible();
  await page.evaluate((path) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, `/${company.issuePrefix}/projects/${first.id}/configuration`);
  await expect(page.getByRole("heading", { name: "Shared route key" })).toBeVisible();

  let releaseDirectoryResponse!: () => void;
  let notifyDirectoryRequest!: () => void;
  const directoryGate = new Promise<void>((resolve) => { releaseDirectoryResponse = resolve; });
  const directoryRequested = new Promise<void>((resolve) => { notifyDirectoryRequest = resolve; });
  let releaseReplacementDetail!: () => void;
  let notifyReplacementDetail!: () => void;
  const replacementDetailGate = new Promise<void>((resolve) => { releaseReplacementDetail = resolve; });
  const replacementDetailRequested = new Promise<void>((resolve) => { notifyReplacementDetail = resolve; });
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  let replacement: any;
  let staleDetailRequestCount = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === `/api/projects/${first.id}` && url.searchParams.get("companyId") === company.id) {
      staleDetailRequestCount++;
    }
  });
  await page.route(projectListRoute, async (route) => {
    notifyDirectoryRequest();
    await directoryGate;
    await route.continue().catch(() => undefined);
  });

  const renameResponse = await page.request.patch(`/api/projects/${first.id}?companyId=${company.id}`, {
    data: { name: "Moved route key" },
  });
  expect(renameResponse.ok()).toBe(true);
  const replacementResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Shared route key", description: "Current project cache marker" },
  });
  expect(replacementResponse.ok()).toBe(true);
  replacement = await replacementResponse.json();
  const replacementDetailRoute = `**/api/projects/${replacement.id}?companyId=${company.id}`;
  await page.route(replacementDetailRoute, async (route) => {
    notifyReplacementDetail();
    await replacementDetailGate;
    await route.continue().catch(() => undefined);
  });
  // Ignore any background refresh that started while the old route was still
  // active; this assertion is specifically about resolution of the reused key.
  staleDetailRequestCount = 0;
  await page.evaluate((path) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, `/${company.issuePrefix}/projects/${replacement.urlKey}/configuration`);

  await directoryRequested;
  await expect(page.getByRole("heading", { name: "Moved route key" })).toHaveCount(0);
  await expect(page.getByText("Old project cache marker")).toHaveCount(0);
  await expect(page.getByPlaceholder("Project name")).toHaveCount(0);
  await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${replacement.urlKey}/configuration`);
  expect(staleDetailRequestCount).toBe(0);
  releaseDirectoryResponse();

  await replacementDetailRequested;
  await expect(page.getByText("Old project cache marker")).toHaveCount(0);
  await expect(page.getByPlaceholder("Project name")).toHaveCount(0);
  await expect(page.getByText("Current project cache marker")).toHaveCount(0);
  await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${replacement.urlKey}/configuration`);
  releaseReplacementDetail();
  await expect(page.getByRole("heading", { name: "Shared route key" })).toBeVisible();
  await expect(page.getByText("Current project cache marker")).toBeVisible();
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Shared route key");
  await expect(page.getByRole("tab", { name: "Configuration" })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${replacement.urlKey}/configuration`);
  await page.unroute(projectListRoute);
  await page.unroute(replacementDetailRoute);
});

test("a cold short Workspaces link keeps its tab while the project directory and detail load", async ({ page }) => {
  await page.route("**/api/instance/settings/experimental", (route) => route.fulfill({ json: { enableIsolatedWorkspaces: true } }));
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route workspaces tab" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const targetResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Workspace target" },
  });
  expect(targetResponse.ok()).toBe(true);
  const targetProject = await targetResponse.json();
  const workspaceResponse = await page.request.post(`/api/projects/${targetProject.id}/workspaces`, {
    data: { name: "Target workspace", repoUrl: "https://git.example/org/workspace-target", isPrimary: true },
  });
  expect(workspaceResponse.ok()).toBe(true);

  let releaseDirectoryResponse!: () => void;
  let notifyDirectoryRequest!: () => void;
  const directoryGate = new Promise<void>((resolve) => { releaseDirectoryResponse = resolve; });
  const directoryRequested = new Promise<void>((resolve) => { notifyDirectoryRequest = resolve; });
  let releaseTargetDetail!: () => void;
  let notifyTargetDetail!: () => void;
  const targetDetailGate = new Promise<void>((resolve) => { releaseTargetDetail = resolve; });
  const targetDetailRequested = new Promise<void>((resolve) => { notifyTargetDetail = resolve; });
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  const targetDetailRoute = `**/api/projects/${targetProject.id}?companyId=${company.id}`;
  await page.route(projectListRoute, async (route) => {
    notifyDirectoryRequest();
    await directoryGate;
    await route.continue().catch(() => undefined);
  });
  await page.route(targetDetailRoute, async (route) => {
    notifyTargetDetail();
    await targetDetailGate;
    await route.continue().catch(() => undefined);
  });
  const targetPath = `/${company.issuePrefix}/projects/${targetProject.urlKey}/workspaces`;
  await page.goto(targetPath);

  await directoryRequested;
  await expect(page).toHaveURL((url) => url.pathname === targetPath);
  releaseDirectoryResponse();
  await targetDetailRequested;
  await expect(page).toHaveURL((url) => url.pathname === targetPath);
  releaseTargetDetail();

  await expect(page.getByRole("heading", { name: "Workspace target" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Workspaces" })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === targetPath);
  await page.unroute(projectListRoute);
  await page.unroute(targetDetailRoute);
});

test("a short Workspaces link stays selected with warm settings while the directory loads", async ({ page }) => {
  await page.route("**/api/instance/settings/experimental", (route) => route.fulfill({ json: { enableIsolatedWorkspaces: true } }));
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route warm workspaces tab" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const currentResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Current workspace project" },
  });
  expect(currentResponse.ok()).toBe(true);
  const currentProject = await currentResponse.json();
  const targetResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Warm workspace target" },
  });
  expect(targetResponse.ok()).toBe(true);
  const targetProject = await targetResponse.json();
  const workspaceResponse = await page.request.post(`/api/projects/${targetProject.id}/workspaces`, {
    data: { name: "Warm target workspace", repoUrl: "https://git.example/org/warm-workspace", isPrimary: true },
  });
  expect(workspaceResponse.ok()).toBe(true);

  await page.goto(`/${company.issuePrefix}/projects/${currentProject.id}/configuration`);
  await expect(page.getByRole("heading", { name: "Current workspace project" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Configuration" })).toBeVisible();

  let releaseDirectoryResponse!: () => void;
  let notifyDirectoryRequest!: () => void;
  const directoryGate = new Promise<void>((resolve) => { releaseDirectoryResponse = resolve; });
  const directoryRequested = new Promise<void>((resolve) => { notifyDirectoryRequest = resolve; });
  let releaseTargetDetail!: () => void;
  let notifyTargetDetail!: () => void;
  const targetDetailGate = new Promise<void>((resolve) => { releaseTargetDetail = resolve; });
  const targetDetailRequested = new Promise<void>((resolve) => { notifyTargetDetail = resolve; });
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  const targetDetailRoute = `**/api/projects/${targetProject.id}?companyId=${company.id}`;
  await page.route(projectListRoute, async (route) => {
    notifyDirectoryRequest();
    await directoryGate;
    await route.continue().catch(() => undefined);
  });
  await page.route(targetDetailRoute, async (route) => {
    notifyTargetDetail();
    await targetDetailGate;
    await route.continue().catch(() => undefined);
  });
  const targetPath = `/${company.issuePrefix}/projects/${targetProject.urlKey}/workspaces`;
  await page.evaluate((path) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, targetPath);

  await directoryRequested;
  await expect(page).toHaveURL((url) => url.pathname === targetPath);
  await expect(page.getByRole("heading", { name: "Current workspace project" })).toHaveCount(0);
  releaseDirectoryResponse();
  await targetDetailRequested;
  await expect(page).toHaveURL((url) => url.pathname === targetPath);
  await expect(page.getByRole("heading", { name: "Current workspace project" })).toHaveCount(0);
  releaseTargetDetail();

  await expect(page.getByRole("heading", { name: "Warm workspace target" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Workspaces" })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === targetPath);
  await page.unroute(projectListRoute);
  await page.unroute(targetDetailRoute);
});

test("a bare short project link restores cached Workspaces after directory and detail resolution", async ({ page }) => {
  await page.route("**/api/instance/settings/experimental", (route) => route.fulfill({ json: { enableIsolatedWorkspaces: true } }));
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route cached workspace tab" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const sourceResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Cached tab source" } });
  expect(sourceResponse.ok()).toBe(true);
  const source = await sourceResponse.json();
  const targetResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Cached tab target" } });
  expect(targetResponse.ok()).toBe(true);
  const target = await targetResponse.json();
  const workspaceResponse = await page.request.post(`/api/projects/${target.id}/workspaces`, {
    data: { name: "Restored workspace", repoUrl: "https://git.example/org/restored-workspace", isPrimary: true },
  });
  expect(workspaceResponse.ok()).toBe(true);

  await page.goto(`/${company.issuePrefix}/projects/${source.id}/configuration`);
  await expect(page.getByRole("heading", { name: "Cached tab source" })).toBeVisible();

  let releaseDirectoryResponse!: () => void;
  let notifyDirectoryRequest!: () => void;
  const directoryGate = new Promise<void>((resolve) => { releaseDirectoryResponse = resolve; });
  const directoryRequested = new Promise<void>((resolve) => { notifyDirectoryRequest = resolve; });
  let releaseTargetDetail!: () => void;
  let notifyTargetDetail!: () => void;
  const targetDetailGate = new Promise<void>((resolve) => { releaseTargetDetail = resolve; });
  const targetDetailRequested = new Promise<void>((resolve) => { notifyTargetDetail = resolve; });
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  const targetDetailRoute = `**/api/projects/${target.id}?companyId=${company.id}`;
  await page.route(projectListRoute, async (route) => {
    notifyDirectoryRequest();
    await directoryGate;
    await route.continue().catch(() => undefined);
  });
  await page.route(targetDetailRoute, async (route) => {
    notifyTargetDetail();
    await targetDetailGate;
    await route.continue().catch(() => undefined);
  });
  const bareTargetPath = `/${company.issuePrefix}/projects/${target.urlKey}`;
  await page.evaluate(({ path, id }) => {
    localStorage.setItem(`paperclip:project-tab:${id}`, "workspaces");
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, { path: bareTargetPath, id: target.id });

  await directoryRequested;
  await expect(page).toHaveURL((url) => url.pathname === bareTargetPath);
  await expect(page.getByRole("heading", { name: "Cached tab source" })).toHaveCount(0);
  releaseDirectoryResponse();
  await targetDetailRequested;
  await expect(page).toHaveURL((url) => url.pathname === bareTargetPath);
  await expect(page.getByRole("heading", { name: "Cached tab source" })).toHaveCount(0);
  releaseTargetDetail();

  await expect(page.getByRole("heading", { name: "Cached tab target" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Workspaces" })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === `${bareTargetPath}/workspaces`);
  await page.unroute(projectListRoute);
  await page.unroute(targetDetailRoute);
});

test("a warm short route shows Retry after a failed refresh, then opens an underscore alias in its company", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route retry" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const existingResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Existing retry route" },
  });
  expect(existingResponse.ok()).toBe(true);
  const existing = await existingResponse.json();

  await page.goto(`/${company.issuePrefix}/projects`);
  await expect(page.getByText("Existing retry route")).toBeVisible();

  const targetResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Retry-target project" },
  });
  expect(targetResponse.ok()).toBe(true);
  const target = await targetResponse.json();
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  let allowRetry = false;
  let routeMissRequested = false;
  let failedRefreshCount = 0;
  let retryRefreshCount = 0;
  await page.route(projectListRoute, async (route) => {
    if (!routeMissRequested) {
      await route.continue();
      return;
    }
    if (!allowRetry) {
      failedRefreshCount++;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "temporary failure" }) });
      return;
    }
    retryRefreshCount++;
    await route.fulfill({ json: [existing, target] });
  });

  routeMissRequested = true;
  await page.evaluate((path) => {
    window.history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, `/${company.issuePrefix}/projects/${target.urlKey.replaceAll("-", "_").toUpperCase()}/configuration`);

  await expect.poll(() => failedRefreshCount).toBeGreaterThan(0);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Page not found" })).toHaveCount(0);

  allowRetry = true;
  const detailRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === `/api/projects/${target.id}` && url.searchParams.get("companyId") === company.id;
  });
  // The button changes its accessible name to "Retrying…" as soon as the
  // click starts the refetch; keep the locator attached through that state.
  await page.getByRole("alert").getByRole("button", { name: /Retry/ }).dispatchEvent("click");
  await expect.poll(() => retryRefreshCount).toBe(1);
  await detailRequest;
  await expect(page.getByRole("heading", { name: "Retry-target project" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Configuration" })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname.endsWith(`/projects/${target.urlKey}/configuration`));
  await page.unroute(projectListRoute);
});

test("a stale short-key lookup from a previous page mount cannot win after reentry", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route remount lookup" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const sourceResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Stale lookup project" } });
  const currentResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Current lookup project" } });
  expect(sourceResponse.ok()).toBe(true);
  expect(currentResponse.ok()).toBe(true);
  const source = await sourceResponse.json();
  const current = await currentResponse.json();
  // Reuse the current project's real route key in the stale response so the
  // UUID from the first request would render the wrong project if it won.
  const reusedKey = current.urlKey;
  const path = `/${company.issuePrefix}/projects/${reusedKey}/configuration`;
  let directoryCalls = 0;
  let releaseOldResponse!: () => void;
  let notifyOldRequest!: () => void;
  const oldResponseGate = new Promise<void>((resolve) => { releaseOldResponse = resolve; });
  const oldRequestStarted = new Promise<void>((resolve) => { notifyOldRequest = resolve; });
  await page.goto(`/${company.issuePrefix}/dashboard`);
  await page.route(`**/api/companies/${company.id}/projects?includeArchived=true`, async (route) => {
    directoryCalls += 1;
    if (directoryCalls === 1) {
      notifyOldRequest();
      await oldResponseGate;
      await route.fulfill({ json: [{ ...source, urlKey: reusedKey }] }).catch(() => undefined);
      return;
    }
    await route.fulfill({ json: [{ ...current, urlKey: reusedKey }] });
  });

  await navigateWithinSpa(page, path);
  await oldRequestStarted;
  await navigateWithinSpa(page, `/${company.issuePrefix}/dashboard`);
  await navigateWithinSpa(page, path);
  await expect.poll(() => directoryCalls).toBeGreaterThanOrEqual(2);
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Current lookup project");

  releaseOldResponse();
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Current lookup project");
  await expect(page.getByPlaceholder("Project name")).not.toHaveValue("Stale lookup project");
  await expect(page).toHaveURL((url) => url.pathname === path);
});

test("a renamed short route keeps its fresh key while the renamed project detail is delayed", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route renamed key reuse" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const sourceResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Twin Route", description: "Original project" },
  });
  expect(sourceResponse.ok()).toBe(true);
  const source = await sourceResponse.json();

  await page.goto(`/${company.issuePrefix}/projects/${source.urlKey}/configuration`);
  await expect(page.getByPlaceholder("Project name")).toHaveValue("Twin Route");
  await navigateWithinSpa(page, `/${company.issuePrefix}/dashboard`);

  const renameResponse = await page.request.patch(`/api/projects/${source.id}?companyId=${company.id}`, {
    data: { name: "Renamed Target" },
  });
  expect(renameResponse.ok()).toBe(true);
  const renamed = await renameResponse.json();
  expect(renamed.urlKey).not.toBe(source.urlKey);
  const replacementResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Twin Route", description: "Different project" },
  });
  expect(replacementResponse.ok()).toBe(true);
  const replacement = await replacementResponse.json();
  expect(replacement.urlKey).toBe(source.urlKey);

  let releaseSourceDetail!: () => void;
  let notifySourceDetail!: () => void;
  const sourceDetailGate = new Promise<void>((resolve) => { releaseSourceDetail = resolve; });
  const sourceDetailRequested = new Promise<void>((resolve) => { notifySourceDetail = resolve; });
  let replacementDetailRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/api/projects/${replacement.id}`) replacementDetailRequests++;
  });
  const sourceDetailRoute = `**/api/projects/${source.id}?companyId=${company.id}`;
  await page.route(sourceDetailRoute, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    notifySourceDetail();
    await sourceDetailGate;
    await route.continue().catch(() => undefined);
  });

  const renamedPath = `/${company.issuePrefix}/projects/${renamed.urlKey}/configuration`;
  try {
    await navigateWithinSpa(page, renamedPath);
    await sourceDetailRequested;
    await expect(page).toHaveURL((url) => url.pathname === renamedPath);
    await expect(page.getByPlaceholder("Project name")).toHaveCount(0);
    await expect(page.getByText("Different project")).toHaveCount(0);
    expect(replacementDetailRequests).toBe(0);

    releaseSourceDetail();
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Renamed Target");
    await expect(page.getByText("Original project")).toBeVisible();
    expect(replacementDetailRequests).toBe(0);
    await expect(page).toHaveURL((url) => url.pathname === renamedPath);
  } finally {
    releaseSourceDetail();
    await page.unroute(sourceDetailRoute);
  }
});

test("a failed short-route lookup retries automatically after the browser reconnects", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route failed reconnect" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, {
    data: { name: "Automatic reconnect target" },
  });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  await page.goto(`/${company.issuePrefix}/dashboard`);

  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  let directoryRequests = 0;
  let detailRequests = 0;
  let allowReconnectRetry = false;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === `/api/projects/${project.id}` && url.searchParams.get("companyId") === company.id) detailRequests++;
  });
  await page.route(projectListRoute, async (route) => {
    if (!new URL(page.url()).pathname.includes("/projects/")) {
      await route.continue();
      return;
    }
    directoryRequests++;
    if (!allowReconnectRetry) {
      await route.abort("internetdisconnected");
      return;
    }
    await route.continue();
  });

  try {
    await navigateWithinSpa(page, `/${company.issuePrefix}/projects/${project.urlKey}/configuration`);
    await expect.poll(() => directoryRequests).toBeGreaterThan(0);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    const failedDirectoryRequests = directoryRequests;
    expect(detailRequests).toBe(0);

    await page.context().setOffline(true);
    allowReconnectRetry = true;
    await page.context().setOffline(false);
    await expect.poll(() => directoryRequests).toBeGreaterThan(failedDirectoryRequests);
    await expect.poll(() => detailRequests).toBeGreaterThan(0);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Automatic reconnect target");
    await expect(page.getByRole("tab", { name: "Configuration" })).toBeVisible();
    await expect(page).toHaveURL((url) => url.pathname.endsWith(`/projects/${project.urlKey}/configuration`));
  } finally {
    await page.context().setOffline(false);
    await page.unroute(projectListRoute);
  }
});

test("a late transient route lookup failure retries after health confirms recovery", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route late recovery" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Late recovery target" } });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  const detailReads = observeProjectDetailReads(page);
  await tagProjectRouteDirectoryRequests(page);
  await page.goto(`/${company.issuePrefix}/projects`);
  await expect(page.getByText("Late recovery target")).toBeVisible();
  let releaseHeldLookup!: () => void;
  let notifyHeldLookup!: () => void;
  const heldLookupGate = new Promise<void>((resolve) => { releaseHeldLookup = resolve; });
  const heldLookupRequested = new Promise<void>((resolve) => { notifyHeldLookup = resolve; });
  let routeLookups = 0;
  let heldLookupsReleased = false;
  const projectListRoute = `**/api/companies/${company.id}/projects?includeArchived=true`;
  await page.route(projectListRoute, async (route) => {
    if (route.request().headers()[PROJECT_ROUTE_SOURCE_HEADER] !== "route") return route.continue();
    routeLookups++;
    if (heldLookupsReleased) return route.continue();
    notifyHeldLookup();
    await heldLookupGate;
    await route.abort("internetdisconnected").catch(() => undefined);
  });
  const healthRoute = "**/api/health";
  await page.route(healthRoute, (route) => route.continue());
  try {
    const routePath = `/${company.issuePrefix}/projects/${project.urlKey}/configuration?view=board`;
    await navigateWithinSpa(page, routePath);
    await heldLookupRequested;
    await expect.poll(() => routeLookups).toBeGreaterThanOrEqual(2);
    const heldRouteLookups = routeLookups;
    await page.context().setOffline(true);
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toBeVisible();
    const healthRecovered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/health" && response.ok());
    await page.context().setOffline(false);
    await healthRecovered;
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toHaveCount(0);
    expect(detailReads).toEqual([]);
    expect(routeLookups).toBe(heldRouteLookups);
    heldLookupsReleased = true;
    releaseHeldLookup();
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Late recovery target");
    await expect(page.getByRole("tab", { name: "Configuration" })).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL((url) => url.pathname + url.search === routePath);
    expect(detailReads).toEqual([{ projectId: project.id, companyId: company.id }]);
    expect(routeLookups).toBeGreaterThan(heldRouteLookups);
  } finally {
    releaseHeldLookup();
    await page.context().setOffline(false);
    await page.unroute(projectListRoute);
    await page.unroute(healthRoute);
  }
});

test("a short-route transient failure retries after health alone confirms recovery", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route health recovery" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Health recovery target" } });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  const detailReads = observeProjectDetailReads(page);
  await page.goto(`/${company.issuePrefix}/projects`);
  await expect(page.getByText("Health recovery target")).toBeVisible();

  let directoryRequests = 0;
  let healthRequests = 0;
  const projectListRoute = `**/api/companies/${company.id}/projects*`;
  await page.route(projectListRoute, async (route) => {
    directoryRequests += 1;
    if (healthRequests < 2) return route.abort("connectionreset");
    await route.continue();
  });
  await page.route("**/api/health", async (route) => {
    healthRequests += 1;
    if (healthRequests === 1) return route.abort("connectionreset");
    await route.continue();
  });

  try {
    await navigateWithinSpa(page, `/${company.issuePrefix}/projects/${project.urlKey}/configuration`);
    await expect.poll(() => healthRequests).toBeGreaterThanOrEqual(2);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Health recovery target");
    await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${project.urlKey}/configuration`);
    expect(detailReads).toEqual([{ projectId: project.id, companyId: company.id }]);
    expect(directoryRequests).toBeGreaterThanOrEqual(2);
  } finally {
    await page.unroute(projectListRoute);
    await page.unroute("**/api/health");
  }
});

test("a catalog 403 never retries automatically after connectivity recovers", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route denied catalog" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Denied catalog target" } });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  const detailReads = observeProjectDetailReads(page);
  await page.goto(`/${company.issuePrefix}/projects`);
  await expect(page.getByText("Denied catalog target")).toBeVisible();

  let catalogRequests = 0;
  let allowCatalog = false;
  const projectListRoute = `**/api/companies/${company.id}/projects*`;
  await page.route(projectListRoute, async (route) => {
    catalogRequests += 1;
    if (!allowCatalog) return route.fulfill({ status: 403, json: { error: "Forbidden" } });
    await route.continue();
  });

  try {
    await navigateWithinSpa(page, `/${company.issuePrefix}/projects/${project.urlKey}/configuration`);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
    await page.context().setOffline(true);
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toBeVisible();
    allowCatalog = true;
    const healthRecovered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/health" && response.ok());
    await page.context().setOffline(false);
    await healthRecovered;
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toHaveCount(0);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.getByPlaceholder("Project name")).toHaveCount(0);
    await expect.poll(() => catalogRequests).toBeGreaterThanOrEqual(2); // Shared company list refresh only.
    expect(detailReads).toEqual([]);
    await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${project.urlKey}/configuration`);
  } finally {
    await page.context().setOffline(false);
    await page.unroute(projectListRoute);
  }
});

test("a late lookup failure cannot escape to another company with the same short key", async ({ page }) => {
  const firstCompanyResponse = await page.request.post("/api/companies", { data: { name: "Project route recovery source" } });
  const secondCompanyResponse = await page.request.post("/api/companies", { data: { name: "Project route recovery destination" } });
  expect(firstCompanyResponse.ok()).toBe(true);
  expect(secondCompanyResponse.ok()).toBe(true);
  const firstCompany = await firstCompanyResponse.json();
  const secondCompany = await secondCompanyResponse.json();
  const firstProjectResponse = await page.request.post(`/api/companies/${firstCompany.id}/projects`, { data: { name: "Same short key" } });
  const secondProjectResponse = await page.request.post(`/api/companies/${secondCompany.id}/projects`, { data: { name: "Same short key" } });
  expect(firstProjectResponse.ok()).toBe(true);
  expect(secondProjectResponse.ok()).toBe(true);
  const firstProject = await firstProjectResponse.json();
  const secondProject = await secondProjectResponse.json();
  expect(firstProject.urlKey).toBe(secondProject.urlKey);
  await page.goto(`/${firstCompany.issuePrefix}/projects`);
  await expect(page.getByText("Same short key")).toBeVisible();
  await page.goto(`/${secondCompany.issuePrefix}/projects`);
  await expect(page.getByText("Same short key")).toBeVisible();

  const detailReads = observeProjectDetailReads(page);
  let releaseOldLookup!: () => void;
  let notifyOldLookup!: () => void;
  const oldLookupGate = new Promise<void>((resolve) => { releaseOldLookup = resolve; });
  const oldLookupRequested = new Promise<void>((resolve) => { notifyOldLookup = resolve; });
  const firstCompanyListRoute = `**/api/companies/${firstCompany.id}/projects*`;
  await page.route(firstCompanyListRoute, async (route) => {
    notifyOldLookup();
    await oldLookupGate;
    await route.abort("internetdisconnected").catch(() => undefined);
  });

  try {
    await navigateWithinSpa(page, `/${firstCompany.issuePrefix}/projects/${firstProject.urlKey}/configuration`);
    await oldLookupRequested;
    await navigateWithinSpa(page, `/${secondCompany.issuePrefix}/projects/${secondProject.urlKey}/configuration`);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Same short key");
    await expect(page).toHaveURL((url) => url.pathname === `/${secondCompany.issuePrefix}/projects/${secondProject.urlKey}/configuration`);

    await page.context().setOffline(true);
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toBeVisible();
    const healthRecovered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/health" && response.ok());
    await page.context().setOffline(false);
    await healthRecovered;
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toHaveCount(0);
    releaseOldLookup();

    await expect(page.getByPlaceholder("Project name")).toHaveValue("Same short key");
    await expect(page).toHaveURL((url) => url.pathname === `/${secondCompany.issuePrefix}/projects/${secondProject.urlKey}/configuration`);
    expect(detailReads.length).toBeGreaterThan(0);
    expect(detailReads.every((read) => read.projectId === secondProject.id && read.companyId === secondCompany.id)).toBe(true);
  } finally {
    releaseOldLookup();
    await page.context().setOffline(false);
    await page.unroute(firstCompanyListRoute);
  }
});

test("one automatic retry is allowed per visit and manual Retry starts a new chain", async ({ page }) => {
  const companyResponse = await page.request.post("/api/companies", { data: { name: "Project route retry limit" } });
  expect(companyResponse.ok()).toBe(true);
  const company = await companyResponse.json();
  const projectResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Retry limit target" } });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  const detailReads = observeProjectDetailReads(page);
  await tagProjectRouteDirectoryRequests(page);
  await page.goto(`/${company.issuePrefix}/projects`);
  await expect(page.getByText("Retry limit target")).toBeVisible();

  let routeAttempts = 0;
  let sharedRefreshes = 0;
  let allowRoute = false;
  const projectListRoute = `**/api/companies/${company.id}/projects*`;
  await page.route(projectListRoute, async (route) => {
    const source = route.request().headers()[PROJECT_ROUTE_SOURCE_HEADER];
    if (source === "route") routeAttempts++;
    else sharedRefreshes++;
    if (source !== "route" || allowRoute) return route.continue();
    return route.abort("internetdisconnected");
  });
  const recover = async () => {
    await page.context().setOffline(true);
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toBeVisible();
    const healthRecovered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/health" && response.ok());
    await page.context().setOffline(false);
    await healthRecovered;
    await expect(page.getByText("You’re offline. Reconnecting when your network is back…")).toHaveCount(0);
  };

  try {
    await navigateWithinSpa(page, `/${company.issuePrefix}/projects/${project.urlKey}/configuration`);
    await expect(page.getByRole("alert")).toBeVisible();
    const initialAttempts = routeAttempts;
    expect(initialAttempts).toBeGreaterThan(0);
    await recover();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect.poll(() => routeAttempts).toBe(initialAttempts + 1);
    expect(detailReads).toEqual([]);

    // The next recovery refreshes the shared list but the route retry budget is spent.
    allowRoute = true;
    const sharedBeforeRecovery = sharedRefreshes;
    await recover();
    await expect.poll(() => sharedRefreshes).toBeGreaterThan(sharedBeforeRecovery);
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.getByPlaceholder("Project name")).toHaveCount(0);
    expect(routeAttempts).toBe(initialAttempts + 1);
    expect(detailReads).toEqual([]);

    // Manual Retry itself fails transiently. Its recovery cycle gets one new automatic retry.
    allowRoute = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(() => routeAttempts).toBe(initialAttempts + 2);
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    expect(detailReads).toEqual([]);
    allowRoute = true;
    await recover();
    await expect.poll(() => routeAttempts).toBe(initialAttempts + 3);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Retry limit target");
    await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${project.urlKey}/configuration`);
    expect(detailReads).toEqual([{ projectId: project.id, companyId: company.id }]);
  } finally {
    await page.context().setOffline(false);
    await page.unroute(projectListRoute);
  }
});

for (const outcome of ["success", "error"] as const) {
  test(`a late ${outcome} archive response cannot affect another active project`, async ({ page }) => {
    const companyResponse = await page.request.post("/api/companies", { data: { name: `Project route late archive ${outcome}` } });
    expect(companyResponse.ok()).toBe(true);
    const company = await companyResponse.json();
    const sourceResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Archive source" } });
    const currentResponse = await page.request.post(`/api/companies/${company.id}/projects`, { data: { name: "Archive destination" } });
    expect(sourceResponse.ok()).toBe(true);
    expect(currentResponse.ok()).toBe(true);
    const source = await sourceResponse.json();
    const current = await currentResponse.json();

    await page.goto(`/${company.issuePrefix}/projects/${source.urlKey}/configuration`);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Archive source");

    let releaseArchive!: () => void;
    let notifyArchive!: () => void;
    const archiveGate = new Promise<void>((resolve) => { releaseArchive = resolve; });
    const archiveRequested = new Promise<void>((resolve) => { notifyArchive = resolve; });
    await page.route(`**/api/projects/${source.id}?companyId=${company.id}`, async (route) => {
      if (route.request().method() !== "PATCH" || !route.request().postDataJSON()?.archivedAt) {
        await route.continue();
        return;
      }
      notifyArchive();
      await archiveGate;
      if (outcome === "error") {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Archive failed" }) });
        return;
      }
      await route.continue();
    });
    await page.getByRole("button", { name: "Archive project" }).click();
    await page.getByRole("button", { name: "Confirm" }).click();
    await archiveRequested;
    await expect(page.getByRole("button", { name: "Archiving..." })).toBeVisible();

    await navigateWithinSpa(page, `/${company.issuePrefix}/dashboard`);
    await navigateWithinSpa(page, `/${company.issuePrefix}/projects/${current.urlKey}/configuration`);
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Archive destination");
    await expect(page.getByRole("button", { name: "Archive project" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Archiving..." })).toHaveCount(0);

    const archiveResponsePromise = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url().includes(`/api/projects/${source.id}?companyId=${company.id}`));
    releaseArchive();
    const archiveResponse = await archiveResponsePromise;
    expect(archiveResponse.status()).toBe(outcome === "error" ? 500 : 200);
    if (outcome === "success") {
      expect((await archiveResponse.json()).archivedAt).toBeTruthy();
    }
    await expect(page.getByPlaceholder("Project name")).toHaveValue("Archive destination");
    await expect(page).toHaveURL((url) => url.pathname === `/${company.issuePrefix}/projects/${current.urlKey}/configuration`);
    await expect(page.getByText('"Archive source" has been archived', { exact: true })).toHaveCount(0);
    await expect(page.getByText("Failed to archive project", { exact: true })).toHaveCount(0);
    await page.unroute(`**/api/projects/${source.id}?companyId=${company.id}`);

    if (outcome === "success") {
      let releaseDetail!: () => void;
      let notifyDetail!: () => void;
      const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve; });
      const detailRequested = new Promise<void>((resolve) => { notifyDetail = resolve; });
      const detailRoute = `**/api/projects/${source.id}?companyId=${company.id}`;
      try {
        await page.route(detailRoute, async (route) => {
          if (route.request().method() !== "GET") {
            await route.continue();
            return;
          }
          notifyDetail();
          await detailGate;
          await route.continue().catch(() => undefined);
        });
        await navigateWithinSpa(page, `/${company.issuePrefix}/projects/${source.urlKey}/configuration`);
        const detailWasRequested = await Promise.race([
          detailRequested.then(() => true),
          page.waitForTimeout(250).then(() => false),
        ]);
        if (detailWasRequested) {
          await expect(page.getByRole("button", { name: "Unarchive project" })).toBeVisible();
        }
        await expect(page.getByRole("button", { name: "Unarchive project" })).toBeVisible();
      } finally {
        releaseDetail();
        await page.unroute(detailRoute);
      }
    }
  });
}

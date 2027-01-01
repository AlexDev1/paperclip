import { QueryClient } from "@tanstack/react-query";
import { queryViewKind } from "@/components/QueryView";
import { describe, expect, it, vi } from "vitest";
import { queryKeys } from "@/lib/queryKeys";
import type { Project } from "@paperclipai/shared";
import { createProjectResponseOrder, isProjectDirectoryLookupPending, resolveProjectIdFromRoute, resolveProjectRouteTail, syncProjectRouteAfterRename } from "./project-route";

const PROJECT_ID = "abcdefab-cdef-4abc-8def-abcdefabcdef";

describe("resolveProjectIdFromRoute", () => {
  it("resolves a short route key only against the selected company's projects", () => {
    const selectedCompanyProjects = [
      { id: PROJECT_ID, companyId: "company-a", name: "Roadmap", urlKey: "roadmap" },
      { id: "22222222-3333-4444-8555-666666666666", companyId: "company-a", name: "Archived", urlKey: "archived" },
    ];

    expect(resolveProjectIdFromRoute("roadmap", selectedCompanyProjects)).toBe(PROJECT_ID);
    expect(resolveProjectIdFromRoute("archived", selectedCompanyProjects)).toBe("22222222-3333-4444-8555-666666666666");
    expect(resolveProjectIdFromRoute("other-company-roadmap", selectedCompanyProjects)).toBeNull();
  });

  it("keeps UUID routes and refuses ambiguous short keys", () => {
    expect(resolveProjectIdFromRoute(PROJECT_ID, [])).toBe(PROJECT_ID);
    expect(resolveProjectIdFromRoute(PROJECT_ID.toUpperCase(), [])).toBe(PROJECT_ID);
    expect(resolveProjectIdFromRoute("ROADMAP", [
      { id: PROJECT_ID, name: "Roadmap", urlKey: "roadmap" },
    ])).toBe(PROJECT_ID);
    expect(resolveProjectIdFromRoute("roadmap", [
      { id: PROJECT_ID, name: "Roadmap", urlKey: "roadmap" },
      { id: "22222222-3333-4444-8555-666666666666", name: "Roadmap", urlKey: "roadmap" },
    ])).toBeNull();
  });

  it("normalizes underscores and case in short route keys", () => {
    expect(resolveProjectIdFromRoute("route_with-hyphen", [
      { id: PROJECT_ID, name: "Route With-Hyphen", urlKey: "route-with-hyphen" },
    ])).toBe(PROJECT_ID);
  });
});

describe("resolveProjectRouteTail", () => {
  it("matches UUID path segments regardless of case", () => {
    expect(resolveProjectRouteTail(`/PAP/projects/${PROJECT_ID.toUpperCase()}/configuration`, PROJECT_ID))
      .toEqual(["configuration"]);
  });
});

describe("project directory loading", () => {
  it("keeps a cold short route waiting while the offline directory request is paused", () => {
    const viewKind = queryViewKind({
      data: undefined,
      error: null,
      status: "pending",
      fetchStatus: "paused",
    }, "offline");

    expect(viewKind).toBe("reconnecting");
    expect(isProjectDirectoryLookupPending(viewKind)).toBe(true);
  });

  it("continues waiting through reconnect, then resolves by company or leaves a missing key unresolved", () => {
    const paused = queryViewKind({
      data: undefined,
      error: null,
      status: "pending",
      fetchStatus: "paused",
    }, "offline");
    expect(isProjectDirectoryLookupPending(paused)).toBe(true);

    const retrying = queryViewKind({
      data: undefined,
      error: null,
      status: "pending",
      fetchStatus: "fetching",
    }, "online");
    expect(isProjectDirectoryLookupPending(retrying)).toBe(true);

    const accessible = queryViewKind({
      data: [{ id: PROJECT_ID, companyId: "company-a", name: "Roadmap", urlKey: "roadmap" }],
      error: null,
      status: "success",
      fetchStatus: "idle",
    }, "online");
    expect(isProjectDirectoryLookupPending(accessible)).toBe(false);
    expect(resolveProjectIdFromRoute("roadmap", [
      { id: PROJECT_ID, companyId: "company-a", name: "Roadmap", urlKey: "roadmap" },
    ])).toBe(PROJECT_ID);

    const confirmedMissing = queryViewKind({
      data: [],
      error: null,
      status: "success",
      fetchStatus: "idle",
    }, "online");
    expect(isProjectDirectoryLookupPending(confirmedMissing)).toBe(false);
    expect(resolveProjectIdFromRoute("roadmap", [])).toBeNull();
  });

  it("does not treat a completed empty directory as loading", () => {
    const viewKind = queryViewKind({
      data: [],
      error: null,
      status: "success",
      fetchStatus: "idle",
    }, "online");

    expect(isProjectDirectoryLookupPending(viewKind)).toBe(false);
  });
});

describe("syncProjectRouteAfterRename", () => {
  it("cancels a stale directory read and updates the company directory before replacing the route", async () => {
    const queryClient = new QueryClient();
    const companyId = "company-1";
    const previous = { id: PROJECT_ID, companyId, name: "Old Project", urlKey: "old-project" } as Project;
    const updated = { ...previous, name: "Renamed Project", urlKey: "renamed-project" } as Project;
    const directoryKey = queryKeys.projects.list(companyId, { includeArchived: true });
    queryClient.setQueryData(directoryKey, [previous]);
    queryClient.setQueryData([...queryKeys.projects.detail("old-project"), "company-1"], previous);
    let markFetchStarted!: () => void;
    let releaseStaleFetch!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    const staleFetch = queryClient.fetchQuery({
      queryKey: directoryKey,
      staleTime: 0,
      queryFn: () => {
        markFetchStarted();
        return new Promise<Project[]>((resolve) => { releaseStaleFetch = () => resolve([previous]); });
      },
    }).catch(() => undefined);
    await fetchStarted;
    const navigate = vi.fn(() => {
      const directory = queryClient.getQueryData<Project[]>(directoryKey) ?? [];
      expect(resolveProjectIdFromRoute("renamed-project", directory)).toBe(PROJECT_ID);
      expect(queryClient.getQueryData([...queryKeys.projects.detail(PROJECT_ID), companyId])).toEqual(updated);
    });
    const onRouteResolved = vi.fn();

    const redirected = await syncProjectRouteAfterRename(queryClient, navigate, {
      routeProjectRef: "old-project",
      lookupCompanyId: companyId,
      pathname: "/PAP/projects/old-project/issues/backlog",
      search: "?view=board",
      updated,
      onRouteResolved,
    });
    releaseStaleFetch();
    await staleFetch;

    expect(redirected).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/projects/renamed-project/issues/backlog?view=board", { replace: true });
    expect(queryClient.getQueryData([...queryKeys.projects.detail("old-project"), companyId])).toBeUndefined();
    expect(queryClient.getQueryData([...queryKeys.projects.detail("renamed-project"), companyId])).toEqual(updated);
    expect(queryClient.getQueryData([...queryKeys.projects.detail(PROJECT_ID), companyId])).toEqual(updated);
    expect(queryClient.getQueryData<Project[]>(directoryKey)).toEqual([updated]);
    expect(onRouteResolved).toHaveBeenCalledWith(companyId, "renamed-project");
  });

  it.each(["old-project", "old%2Dproject"])("preserves the configuration tab and query after rename from %s", async (routeRef) => {
    const queryClient = new QueryClient();
    const navigate = vi.fn();
    const updated = { id: PROJECT_ID, companyId: "company-1", name: "Renamed Project", urlKey: "renamed-project" };

    const redirected = await syncProjectRouteAfterRename(queryClient, navigate, {
      routeProjectRef: "old-project",
      lookupCompanyId: "company-1",
      pathname: `/PAP/projects/${routeRef}/configuration`,
      search: "?view=board",
      updated,
    });

    expect(redirected).toBe(true);
    expect(navigate).toHaveBeenCalledWith("/projects/renamed-project/configuration?view=board", { replace: true });
  });

  it("keeps the project cache update but skips a rename redirect when route ownership changes during cache work", async () => {
    const queryClient = new QueryClient();
    const navigate = vi.fn();
    const updated = { id: PROJECT_ID, companyId: "company-1", name: "Renamed Project", urlKey: "renamed-project" };
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((resolve) => { releaseCancel = resolve; });
    vi.spyOn(queryClient, "cancelQueries").mockImplementation(async () => {
      await cancelGate;
      return undefined;
    });
    let routeStillOwned = true;

    const syncPromise = syncProjectRouteAfterRename(queryClient, navigate, {
      routeProjectRef: "old-project",
      lookupCompanyId: "company-1",
      pathname: "/projects/old-project/configuration",
      search: "?view=board",
      updated,
      canSyncRoute: () => routeStillOwned,
    });
    routeStillOwned = false;
    releaseCancel();

    expect(await syncPromise).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(queryClient.getQueryData([...queryKeys.projects.detail(PROJECT_ID), "company-1"])).toEqual(updated);
    expect(queryClient.getQueryData([...queryKeys.projects.detail("renamed-project"), "company-1"])).toEqual(updated);
  });

  it("does not redirect when the route ref still resolves", async () => {
    const queryClient = new QueryClient();
    const navigate = vi.fn();
    const updated = { id: PROJECT_ID, companyId: "company-1", name: "Same Project", urlKey: "same-project" };

    expect(await syncProjectRouteAfterRename(queryClient, navigate, {
      routeProjectRef: "same-project",
      lookupCompanyId: "company-1",
      pathname: "/projects/same-project/configuration",
      search: "",
      updated,
    })).toBe(false);
    expect(await syncProjectRouteAfterRename(queryClient, navigate, {
      routeProjectRef: PROJECT_ID,
      lookupCompanyId: "company-1",
      pathname: `/projects/${PROJECT_ID}/configuration`,
      search: "",
      updated: { ...updated, name: "Renamed", urlKey: "renamed" },
    })).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("createProjectResponseOrder", () => {
  it("rejects a response older than one already applied", () => {
    const order = createProjectResponseOrder();

    expect(order.accept("2026-12-02T03:00:02.000Z")).toBe(true);
    expect(order.accept("2026-12-02T03:00:01.000Z")).toBe(false);
    expect(order.accept("2026-12-02T03:00:02.000Z")).toBe(true);
  });

  it("applies a successful rename even when a later save fails", () => {
    const order = createProjectResponseOrder();

    // The later save never returns a project, so it cannot block the rename.
    expect(order.accept("2026-12-02T03:00:01.000Z")).toBe(true);
  });

  it("accepts responses without a usable timestamp", () => {
    const order = createProjectResponseOrder();
    order.accept("2026-12-02T03:00:02.000Z");

    expect(order.accept(undefined)).toBe(true);
    expect(order.accept("not-a-date")).toBe(true);
  });
});

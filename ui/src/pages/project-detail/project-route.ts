import type { QueryClient } from "@tanstack/react-query";
import type { NavigateFunction } from "@/lib/router";
import { isUuidLike, normalizeProjectUrlKey } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { projectRouteRef } from "@/lib/utils";
import type { QueryViewKind } from "@/components/QueryView";

type RoutableProject = { id: string; companyId?: string; urlKey?: string | null; name?: string | null };

export function decodeProjectRouteSegment(segment: string | undefined): string | undefined {
  if (!segment) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Normalize UUID route refs before they are used for cache and detail identity. */
export function normalizeProjectRouteRef(routeRef: string): string {
  return isUuidLike(routeRef) ? routeRef.toLowerCase() : routeRef;
}

/** Return the route suffix when the pathname points at this project ref. */
export function resolveProjectRouteTail(pathname: string, routeProjectRef: string): string[] {
  const segments = pathname.split("/").filter(Boolean);
  const projectsIdx = segments.indexOf("projects");
  const pathProjectRef = decodeProjectRouteSegment(segments[projectsIdx + 1]) ?? "";
  if (projectsIdx === -1 || normalizeProjectRouteRef(pathProjectRef) !== normalizeProjectRouteRef(routeProjectRef)) return [];
  return segments.slice(projectsIdx + 2);
}

export function isProjectDirectoryLookupPending(kind: QueryViewKind): boolean {
  return kind === "loading" || kind === "reconnecting";
}

/** Resolve a short project URL against the project list already scoped to one company. */
export function resolveProjectIdFromRoute(routeRef: string, projects: RoutableProject[]): string | null {
  if (isUuidLike(routeRef)) return routeRef.toLowerCase();
  const normalizedRouteRef = normalizeProjectUrlKey(routeRef);
  if (!normalizedRouteRef) return null;
  const matches = projects.filter((project) => normalizeProjectUrlKey(projectRouteRef(project)) === normalizedRouteRef);
  return matches.length === 1 ? matches[0]!.id : null;
}

/**
 * Project detail URLs use a name-derived key, so a rename can invalidate the
 * reference currently in the URL. Refetching the old reference would 404 with
 * "Project not found". Instead, seed the cache under the new reference, drop
 * the stale queries, and replace the URL with the new canonical reference,
 * keeping the current tab path and query string. UUID routes keep resolving
 * after a rename, so they are left alone. Returns true when a redirect happened.
 */
export async function syncProjectRouteAfterRename<T extends RoutableProject>(
  queryClient: QueryClient,
  navigate: NavigateFunction,
  options: {
    routeProjectRef: string;
    lookupCompanyId: string | null | undefined;
    pathname: string;
    search: string;
    updated: T;
    /** Rechecked after cache work so an old page cannot navigate a newer route. */
    canSyncRoute?: () => boolean;
    onRouteResolved?: (companyId: string | null, routeRef: string) => void;
  },
): Promise<boolean> {
  const { routeProjectRef, lookupCompanyId, pathname, search, updated, onRouteResolved } = options;
  const nextRef = projectRouteRef(updated);
  if (!routeProjectRef || routeProjectRef === updated.id || routeProjectRef === nextRef) return false;

  const tail = resolveProjectRouteTail(pathname, routeProjectRef);

  const companyId = updated.companyId ?? lookupCompanyId;
  if (companyId) {
    await queryClient.cancelQueries({
      queryKey: queryKeys.projects.list(companyId, { includeArchived: true }),
      exact: true,
    });
    queryClient.setQueryData<T[]>(queryKeys.projects.list(companyId, { includeArchived: true }), (projects) => {
      if (!projects) return projects;
      const index = projects.findIndex((project) => project.id === updated.id);
      if (index === -1) return [...projects, updated];
      return projects.map((project) => project.id === updated.id ? updated : project);
    });
  }
  queryClient.setQueryData([...queryKeys.projects.detail(updated.id), companyId ?? null], updated);
  queryClient.setQueryData([...queryKeys.projects.detail(nextRef), companyId ?? null], updated);
  queryClient.removeQueries({ queryKey: queryKeys.projects.detail(routeProjectRef) });
  if (options.canSyncRoute && !options.canSyncRoute()) return false;
  const tailPath = tail.length > 0 ? `/${tail.join("/")}` : "";
  navigate(`/projects/${nextRef}${tailPath}${search}`, { replace: true });
  onRouteResolved?.(companyId ?? null, nextRef);
  return true;
}

/**
 * Orders save responses from one project detail page (title, configuration
 * fields, archive toggle) by the server's `updatedAt`. Responses can arrive out
 * of order, and a later save can fail; only a response at least as new as the
 * last one applied may move the URL or seed the cache, or an older rename would
 * send the user back to a URL key the server no longer resolves.
 */
export function createProjectResponseOrder() {
  let lastAppliedAt = Number.NEGATIVE_INFINITY;
  return {
    accept(updatedAt: Date | string | null | undefined): boolean {
      const time = updatedAt == null ? Number.NaN : new Date(updatedAt).getTime();
      if (Number.isNaN(time)) return true;
      if (time < lastAppliedAt) return false;
      lastAppliedAt = time;
      return true;
    },
  };
}

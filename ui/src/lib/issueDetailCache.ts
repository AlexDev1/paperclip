import type { QueryClient } from "@tanstack/react-query";
import type { InstanceExperimentalSettings, Issue, IssueComment } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
import { issuesApi } from "@/api/issues";
import { getIssueRecentCommentsQueryOptions } from "./issue-comment-window-query";
import {
  prefetchIssueChatHistory,
  prefetchIssueCommentInputFacts,
  recentIssueActivityQueryKey,
  recentIssueRunWindowQueryKey,
} from "./issue-chat-history-queries";
import { readFromIssueChatBootstrap, startIssueChatBootstrap } from "./issue-chat-bootstrap";
import { isConfirmedQueryRead, isRestoredSavedRead, recordManualIssueHistoryDenial } from "./persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";
import { getNextIssueCommentPageParam, ISSUE_COMMENT_PAGE_SIZE, loadRemainingIssueCommentPages } from "@/lib/optimistic-issue-comments";

const ISSUE_DETAIL_QUERY_PREFIX = ["issues", "detail"] as const;
export const ISSUE_DETAIL_STALE_TIME_MS = 60_000;
/**
 * Freshness window for a prefetched first comments page. Matches the global
 * query staleTime so a warm navigation that arrives within the window renders
 * the seeded comments without an immediate refetch (no loading state), while a
 * later revisit still revalidates in the background.
 */
export const ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS = 30_000;
const ISSUE_CORE_REVALIDATION_AFTER_DETAIL_DENIAL_MS = 30_000;
/** A page backfill may write only while its task and source query are still current. */
export function isCurrentIssueCommentPageRead(params: {
  issueRef: string;
  activeIssueRef: string;
  signal: AbortSignal;
  expectedData: unknown;
  currentData: unknown;
  expectedDataUpdatedAt: number;
  currentDataUpdatedAt: number;
  currentStatus: string | undefined;
  currentFetchStatus: string | undefined;
}) {
  return params.issueRef === params.activeIssueRef
    && !params.signal.aborted
    && params.expectedData === params.currentData
    && params.expectedDataUpdatedAt === params.currentDataUpdatedAt
    && params.currentStatus === "success"
    && params.currentFetchStatus === "idle";
}

export async function backfillIssueCommentPages<T extends { id: string }>(params: {
  queryClient: QueryClient;
  issueRef: string;
  getActiveIssueRef: () => string | undefined;
  signal: AbortSignal;
  refetchResult: {
    isSuccess: boolean;
    isError: boolean;
    data?: { pages: ReadonlyArray<ReadonlyArray<T>>; pageParams?: ReadonlyArray<unknown> };
  };
  pageSize: number;
  maxPages: number;
  fetchPage: (afterCommentId: string, signal: AbortSignal) => Promise<ReadonlyArray<T>>;
  commit: (data: { pages: T[][]; pageParams: Array<string | null> }) => void;
}): Promise<boolean> {
  const queryKey = queryKeys.issues.comments(params.issueRef);
  if (!params.refetchResult.isSuccess || params.refetchResult.isError || !params.refetchResult.data) return false;
  const expectedData = params.refetchResult.data;
  const expectedDataUpdatedAt = params.queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
  const isCurrent = () => {
    const state = params.queryClient.getQueryState(queryKey);
    return isCurrentIssueCommentPageRead({
      issueRef: params.issueRef,
      activeIssueRef: params.getActiveIssueRef() ?? "",
      signal: params.signal,
      expectedData,
      currentData: params.queryClient.getQueryData(queryKey),
      expectedDataUpdatedAt,
      currentDataUpdatedAt: state?.dataUpdatedAt ?? 0,
      currentStatus: state?.status,
      currentFetchStatus: state?.fetchStatus,
    });
  };
  if (!isCurrent()) return false;

  let loaded: { pages: T[][]; pageParams: Array<string | null> };
  try {
    loaded = await loadRemainingIssueCommentPages<T>({
      pages: expectedData.pages,
      pageParams: expectedData.pageParams as ReadonlyArray<string | null> | undefined,
      pageSize: params.pageSize,
      maxPages: params.maxPages,
      fetchPage: async (afterCommentId) => {
        if (!isCurrent()) return [];
        try {
          const page = await params.fetchPage(afterCommentId, params.signal);
          return isCurrent() ? page : [];
        } catch (error) {
          if (params.signal.aborted) return [];
          throw error;
        }
      },
    });
  } catch (error) {
    if (params.signal.aborted) return false;
    if (isCurrent() && isIssueReadAccessError(error)) {
      recordManualIssueHistoryDenial(params.queryClient, params.issueRef, error);
    }
    throw error;
  }

  if (!isCurrent()) return false;
  params.commit(loaded);
  return true;
}

function isIssueReadAccessError(error: unknown): error is ApiError {
  if (error instanceof ApiError) return [401, 403, 404].includes(error.status);
  return typeof error === "object" && error !== null && "status" in error
    && typeof error.status === "number" && [401, 403, 404].includes(error.status);
}

/** Keep the task open when either existing task projection is readable. */
export function getIssueReadAccessError(
  detailError: unknown,
  coreError: unknown,
  hasConfirmedReadableIssue: boolean,
  hasPendingAlternativeRead = false,
) {
  const detailDenied = isIssueReadAccessError(detailError);
  const coreDenied = isIssueReadAccessError(coreError);
  if (detailDenied && coreDenied) return coreError;
  if (!hasConfirmedReadableIssue && !hasPendingAlternativeRead) return detailDenied ? detailError : coreDenied ? coreError : undefined;
  return undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function collectIssueRefs(
  issueRef: string | null | undefined,
  issue?: Pick<Issue, "id" | "identifier"> | null,
): string[] {
  const refs = new Set<string>();
  if (isNonEmptyString(issueRef)) refs.add(issueRef);
  if (isNonEmptyString(issue?.id)) refs.add(issue.id);
  if (isNonEmptyString(issue?.identifier)) refs.add(issue.identifier);
  return Array.from(refs);
}

function matchesIssueRef(issue: Pick<Issue, "id" | "identifier">, refs: Iterable<string>) {
  const refSet = refs instanceof Set ? refs : new Set(refs);
  return refSet.has(issue.id) || (!!issue.identifier && refSet.has(issue.identifier));
}

function isCompleteIssueSnapshot(value: unknown): value is Issue {
  if (typeof value !== "object" || value === null) return false;
  const issue = value as Partial<Issue>;
  return (
    issue.listProjection === undefined
    && isNonEmptyString(issue.id)
    && isNonEmptyString(issue.companyId)
    && typeof issue.title === "string"
    && typeof issue.status === "string"
    && typeof issue.workMode === "string"
    && typeof issue.priority === "string"
    && (issue.projectId === null || typeof issue.projectId === "string")
    && (issue.parentId === null || typeof issue.parentId === "string")
    && (issue.identifier === null || typeof issue.identifier === "string")
    && (issue.description === null || typeof issue.description === "string")
    && (issue.assigneeAgentId === null || typeof issue.assigneeAgentId === "string")
    && (issue.assigneeUserId === null || typeof issue.assigneeUserId === "string")
    && (issue.executionRunId === null || typeof issue.executionRunId === "string")
    && (issue.issueNumber === null || typeof issue.issueNumber === "number")
    && typeof issue.requestDepth === "number"
    && issue.createdAt != null
    && issue.updatedAt != null
  );
}

function mergeIssueSnapshots(existing: Issue | undefined, incoming: Issue): Issue {
  if (!existing) return incoming;
  return {
    ...existing,
    ...incoming,
  };
}

export function getIssueDetailCacheRefs(issue: Pick<Issue, "id" | "identifier">): string[] {
  return collectIssueRefs(null, issue);
}

/** Whether this client has confirmed a full or core projection in the current session. */
export function hasConfirmedIssueProjection(
  queryClient: QueryClient,
  issueRef: string | null | undefined,
  issue?: Pick<Issue, "id" | "identifier"> | null,
): boolean {
  return collectIssueRefs(issueRef, issue).some(ref => {
    const detailKey = queryKeys.issues.detail(ref);
    return isConfirmedQueryRead(queryClient, detailKey)
      || isConfirmedQueryRead(queryClient, [...detailKey, "core"]);
  });
}

export function getCachedIssueDetail(
  queryClient: QueryClient,
  issueRef: string | null | undefined,
  issue?: Pick<Issue, "id" | "identifier"> | null,
): Issue | undefined {
  const refs = collectIssueRefs(issueRef, issue);

  for (const ref of refs) {
    const cached = queryClient.getQueryData<Issue>(queryKeys.issues.detail(ref));
    if (isCompleteIssueSnapshot(cached)) return cached;
  }

  const cachedEntries = queryClient.getQueriesData<Issue>({ queryKey: ISSUE_DETAIL_QUERY_PREFIX });
  return cachedEntries
    // Core reads share invalidation/mutation updates with detail, but cannot
    // stand in for its related data or suppress the enrichment request.
    .filter(([key]) => key.length === ISSUE_DETAIL_QUERY_PREFIX.length + 1)
    .map(([, cachedIssue]) => cachedIssue)
    .find((cachedIssue): cachedIssue is Issue =>
      isCompleteIssueSnapshot(cachedIssue) && matchesIssueRef(cachedIssue, refs)
    );
}

export function seedIssueDetailCache(
  queryClient: QueryClient,
  issue: Issue,
  options?: {
    issueRef?: string | null;
  },
): Issue {
  if (!isCompleteIssueSnapshot(issue)) return issue;

  const refs = collectIssueRefs(options?.issueRef, issue);
  const merged = mergeIssueSnapshots(getCachedIssueDetail(queryClient, options?.issueRef, issue), issue);

  for (const ref of refs) {
    queryClient.setQueryData<Issue>(
      queryKeys.issues.detail(ref),
      (existing) => mergeIssueSnapshots(existing, merged),
    );
  }

  return merged;
}

/** Retain authenticated core aliases and saved projections without replacing
 * data already read or refreshed. Core entries never fill full-detail keys. */
export function seedIssueDetailProjections(
  queryClient: QueryClient,
  issue: Issue,
  issueRef?: string | null,
) {
  // Canonical navigation must not discard metadata just fetched through a UUID.
  // Only the response's own refs are aliases; an arbitrary requested ref is not.
  for (const ref of getIssueDetailCacheRefs(issue)) {
    const key = [...queryKeys.issues.detail(ref), "core"];
    if (queryClient.getQueryData(key) === undefined || isRestoredSavedRead(queryClient, key)) {
      queryClient.setQueryData(key, issue);
    }
  }
  const planKey = [...queryKeys.issues.documents(issue.id), "plan"];
  if (issue.planDocument !== undefined && queryClient.getQueryData(planKey) === undefined) {
    queryClient.setQueryData(planKey, issue.planDocument);
  }
  if (issue.workProducts !== undefined) {
    for (const ref of collectIssueRefs(issueRef, issue)) {
      const key = queryKeys.issues.workProducts(ref);
      // The stored request can already be pending when core arrives. Its
      // background refresh should not hold the first saved cards behind a gate.
      if (queryClient.getQueryData(key) === undefined) {
        queryClient.setQueryData(key, issue.workProducts);
      }
    }
  }
}

export function getIssueCoreQueryOptions(queryClient: QueryClient, issueRef: string) {
  return {
    queryKey: [...queryKeys.issues.detail(issueRef), "core"] as const,
    // Once the richer projection is refused, keep checking the readable core
    // projection so a later permission change can restore the complete view.
    refetchInterval: (query: { state: { status: string } }) => {
      const detailError = queryClient.getQueryState(queryKeys.issues.detail(issueRef))?.error;
      return query.state.status === "success" && isIssueReadAccessError(detailError)
        ? ISSUE_CORE_REVALIDATION_AFTER_DETAIL_DENIAL_MS
        : false;
    },
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const key = [...queryKeys.issues.detail(issueRef), "core"];
      const read = () => issuesApi.getCore(issueRef, { signal });
      // The header shows a restored task at once, so its revalidation can
      // wait for the page's chat bootstrap. Otherwise this small read keeps
      // the header from waiting on the larger bootstrap.
      const issue = isRestoredSavedRead(queryClient, key)
        ? await readFromIssueChatBootstrap(queryClient, key, issueRef, (item) => item.issue, read)
        : await read();
      seedIssueDetailProjections(queryClient, issue, issueRef);
      return issue;
    },
  };
}

export async function fetchIssueDetail(
  queryClient: QueryClient,
  issueRef: string,
  options?: { signal?: AbortSignal },
): Promise<Issue> {
  const issue = options ? await issuesApi.get(issueRef, options) : await issuesApi.get(issueRef);
  seedIssueDetailProjections(queryClient, issue, issueRef);
  return seedIssueDetailCache(queryClient, issue, { issueRef });
}

export function getIssueDetailQueryOptions(
  queryClient: QueryClient,
  issueRef: string,
  options?: {
    placeholderIssue?: Pick<Issue, "id" | "identifier"> | null;
  },
) {
  return {
    queryKey: queryKeys.issues.detail(issueRef),
    queryFn: ({ signal }: { signal?: AbortSignal }) => fetchIssueDetail(queryClient, issueRef, { signal }),
    placeholderData: getCachedIssueDetail(queryClient, issueRef, options?.placeholderIssue ?? undefined),
  };
}

export function prefetchIssueDetail(
  queryClient: QueryClient,
  issueRef: string,
  options?: {
    issue?: Issue | null;
  },
) {
  if (isCompleteIssueSnapshot(options?.issue)) {
    seedIssueDetailCache(queryClient, options.issue, { issueRef });
  }

  return queryClient.prefetchQuery({
    queryKey: queryKeys.issues.detail(issueRef),
    queryFn: () => fetchIssueDetail(queryClient, issueRef),
    staleTime: ISSUE_DETAIL_STALE_TIME_MS,
  });
}

/** Share the exact page reader between navigation prefetch and full history. */
export function getIssueCommentPagesQueryOptions(issueRef: string) {
  const queryKey = queryKeys.issues.comments(issueRef);
  return {
    queryKey,
    queryFn: ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) =>
      issuesApi.listComments(issueRef, {
        order: "desc",
        limit: ISSUE_COMMENT_PAGE_SIZE,
        ...(pageParam ? { after: pageParam } : {}),
      }, { signal, fresh: true }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage: IssueComment[]) =>
      getNextIssueCommentPageParam(lastPage, ISSUE_COMMENT_PAGE_SIZE),
    staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
  };
}

/**
 * Warm the first page of the issue-detail comment feed under the exact infinite
 * query key IssueDetail mounts, so a subsequent navigation paints comments from
 * cache instead of waiting on a fetch. Keyed by issue ref and always background
 * revalidated by the mounted query, so it never surfaces stale cross-issue data.
 */
export function prefetchIssueComments(queryClient: QueryClient, issueRef: string) {
  return queryClient.prefetchInfiniteQuery({
    ...getIssueCommentPagesQueryOptions(issueRef),
    pages: 1,
  });
}

/**
 * Warm what a task's first frame needs before the person opens it.
 *
 * `history: true` also warms every other read that gates the compact chat's
 * first reveal (activity, runs, comment input facts, interactions,
 * attachments, live runs), in one chat-bootstrap request when none of them
 * is cached yet. Callers
 * pass it when an open is likely: a mouse or pen press, a click, keyboard
 * selection, or a hover or focus that rests on the link. A pointer, touch or
 * focus passing over rows warms only the issue and its recent comments.
 */
export function prefetchIssueDetailForNavigation(
  queryClient: QueryClient,
  issueRef: string,
  options?: { issue?: Issue | null; history?: boolean },
) {
  const fullHistory = queryClient.getQueryData(["issues", "history-expanded", issueRef]) === true
    || queryClient.getQueryData<InstanceExperimentalSettings>(queryKeys.instance.experimentalSettings)?.enableClassicTaskInterface === true;
  if (fullHistory) {
    return Promise.all([
      prefetchIssueDetail(queryClient, issueRef, options),
      prefetchIssueComments(queryClient, issueRef),
    ]);
  }
  if (isCompleteIssueSnapshot(options?.issue)) {
    seedIssueDetailCache(queryClient, options.issue, { issueRef });
  }
  // A task with none of its chat history cached warms it in one bootstrap
  // request; the recent-comments read below shares it. A task seen before
  // refreshes and reconciles its cached reads one by one.
  const coldChat = !!options?.history && [
    recentIssueActivityQueryKey(issueRef),
    recentIssueRunWindowQueryKey(issueRef),
    queryKeys.issues.interactions(issueRef),
    queryKeys.issues.attachments(issueRef),
    queryKeys.issues.liveRuns(issueRef),
  ].every((key) => queryClient.getQueryData(key) === undefined);
  const bootstrap = coldChat ? startIssueChatBootstrap(queryClient, options?.issue?.companyId, issueRef) : null;
  const history = !!options?.history && !coldChat;
  return Promise.all([
    queryClient.prefetchQuery({
      ...getIssueCoreQueryOptions(queryClient, issueRef),
      staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
    }),
    queryClient.prefetchQuery({
      ...getIssueRecentCommentsQueryOptions(queryClient, issueRef),
      staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
    }).then(() => history
      // The chat also waits for the input facts of the comments it shows.
      ? prefetchIssueCommentInputFacts(queryClient, issueRef, ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS)
      : undefined),
    ...(bootstrap ? [bootstrap] : []),
    ...(history
      ? [prefetchIssueChatHistory(queryClient, issueRef, {
          issue: options.issue ?? getCachedIssueDetail(queryClient, issueRef),
          staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
        })]
      : []),
  ]);
}

// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { InfiniteQueryObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Issue, IssueComment } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issuesApi } from "@/api/issues";
import { api, detachInflightGets } from "@/api/client";
import { ApiError } from "@/api/api-error";
import { activityApi } from "@/api/activity";
import { backfillIssueCommentPages, getIssueCommentPagesQueryOptions, getIssueCoreQueryOptions, prefetchIssueComments, prefetchIssueDetailForNavigation } from "./issueDetailCache";
import { queryKeys } from "./queryKeys";
import { startPersistedQueryCache } from "./persisted-query-cache";
import { useConversationHistoryPages } from "@/hooks/useConversationHistoryPages";

vi.mock("@/api/issues", () => ({
  issuesApi: {
    get: vi.fn(),
    getCore: vi.fn(),
    recentComments: vi.fn(),
    listComments: vi.fn(),
  },
}));

vi.mock("@/api/activity", () => ({
  activityApi: {
    forIssue: vi.fn(),
    runsForIssue: vi.fn(),
  },
}));

function createComment(overrides: Partial<IssueComment> = {}): IssueComment {
  return {
    id: "comment-1",
    issueId: "issue-1",
    body: "hello",
    createdAt: new Date("2026-04-11T00:00:00.000Z"),
    ...overrides,
  } as IssueComment;
}

function createIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    identifier: "PAP-1",
    companyId: "company-1",
    projectId: null,
    parentId: null,
    title: "Fast link target",
    description: "A complete snapshot.",
    status: "todo",
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: null,
    executionRunId: null,
    issueNumber: 1,
    requestDepth: 0,
    createdAt: new Date("2026-04-11T00:00:00.000Z"),
    updatedAt: new Date("2026-04-11T00:00:00.000Z"),
    ...overrides,
    workMode: overrides.workMode ?? "standard",
  } as Issue;
}

function denyCommentPages(client: QueryClient, issueRef: string, status: number) {
  const query = client.getQueryCache().build(client, {
    queryKey: queryKeys.issues.comments(issueRef),
    queryFn: async () => [],
  });
  query.setState({
    ...query.state,
    data: undefined,
    dataUpdatedAt: 0,
    error: new ApiError("Forbidden", status, null),
    errorUpdatedAt: Date.now(),
    status: "error",
    fetchStatus: "idle",
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function commentPageResponse(comments: IssueComment[], status = 200) {
  return new Response(JSON.stringify(status >= 400 ? { error: "Forbidden" } : comments), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function useStockIssueTransport() {
  const { issuesApi: stockIssuesApi } = await vi.importActual<typeof import("@/api/issues")>("@/api/issues");
  vi.mocked(issuesApi.getCore).mockImplementation(stockIssuesApi.getCore);
  vi.mocked(issuesApi.listComments).mockImplementation(stockIssuesApi.listComments);
}

class TestStorage {
  values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

afterEach(() => {
  detachInflightGets();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("prefetchIssueComments", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.clearAllMocks();
  });

  it("warms the first comments page under the infinite query key IssueDetail mounts", async () => {
    const firstPage = [createComment({ id: "c1" }), createComment({ id: "c2" })];
    vi.mocked(issuesApi.listComments).mockResolvedValue(firstPage);

    await prefetchIssueComments(queryClient, "PAP-1");

    expect(issuesApi.listComments).toHaveBeenCalledWith("PAP-1", { order: "desc", limit: 50 }, { signal: expect.any(AbortSignal), fresh: true });
    const cached = queryClient.getQueryData<{ pages: IssueComment[][]; pageParams: unknown[] }>(
      queryKeys.issues.comments("PAP-1"),
    );
    expect(cached?.pages).toEqual([firstPage]);
    expect(cached?.pageParams).toEqual([null]);
  });

  it("passes fresh and the query signal for every requested page cursor", async () => {
    const signal = new AbortController().signal;
    vi.mocked(issuesApi.listComments).mockResolvedValue([]);
    const options = getIssueCommentPagesQueryOptions("PAP-1");

    await options.queryFn({ pageParam: null, signal });
    await options.queryFn({ pageParam: "row-50", signal });

    expect(issuesApi.listComments).toHaveBeenNthCalledWith(1, "PAP-1", { order: "desc", limit: 50 }, { signal, fresh: true });
    expect(issuesApi.listComments).toHaveBeenNthCalledWith(2, "PAP-1", { order: "desc", limit: 50, after: "row-50" }, { signal, fresh: true });
  });

  it("coalesces concurrent observers with the same page key into one GET", async () => {
    const firstPage = [createComment({ id: "shared-page" })];
    const request = deferred<IssueComment[]>();
    vi.mocked(issuesApi.listComments).mockReturnValue(request.promise);
    const options = getIssueCommentPagesQueryOptions("PAP-1");
    const firstObserver = new InfiniteQueryObserver(queryClient, { ...options, enabled: true });
    const secondObserver = new InfiniteQueryObserver(queryClient, { ...options, enabled: true });
    const unsubscribeFirst = firstObserver.subscribe(() => {});
    const unsubscribeSecond = secondObserver.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(issuesApi.listComments).toHaveBeenCalledTimes(1));
      request.resolve(firstPage);
      await vi.waitFor(() => expect(firstObserver.getCurrentResult().isSuccess).toBe(true));
      await vi.waitFor(() => expect(secondObserver.getCurrentResult().isSuccess).toBe(true));
      expect(issuesApi.listComments).toHaveBeenCalledOnce();
      expect(firstObserver.getCurrentResult().data?.pages).toEqual([firstPage]);
      expect(secondObserver.getCurrentResult().data?.pages).toEqual([firstPage]);
    } finally {
      unsubscribeFirst();
      unsubscribeSecond();
    }
  });

  it("does not refetch comments that are already fresh in cache", async () => {
    const firstPage = [createComment({ id: "c1" })];
    vi.mocked(issuesApi.listComments).mockResolvedValue(firstPage);

    await prefetchIssueComments(queryClient, "PAP-1");
    await prefetchIssueComments(queryClient, "PAP-1");

    // Second prefetch sees fresh data within staleTime and is a no-op.
    expect(issuesApi.listComments).toHaveBeenCalledTimes(1);
  });

  it("opens the prefetched first page from cache without another GET", async () => {
    const firstPage = [createComment({ id: "warm-page" })];
    vi.mocked(issuesApi.listComments).mockResolvedValue(firstPage);
    await prefetchIssueComments(queryClient, "PAP-1");

    const observer = new InfiniteQueryObserver(queryClient, {
      ...getIssueCommentPagesQueryOptions("PAP-1"),
      enabled: true,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
      expect(observer.getCurrentResult().data?.pages).toEqual([firstPage]);
      expect(issuesApi.listComments).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("loads mounted historyExpanded pages with a fresh signal after refusal", async () => {
    const firstPage = [createComment({ id: "recovered-page" })];
    vi.mocked(issuesApi.listComments)
      .mockRejectedValueOnce(new ApiError("Forbidden", 403, null))
      .mockResolvedValueOnce(firstPage);
    const observer = new InfiniteQueryObserver(queryClient, {
      ...getIssueCommentPagesQueryOptions("PAP-1"),
      enabled: true,
    });
    const unsubscribe = observer.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
      await observer.refetch();
      await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
      expect(observer.getCurrentResult().data?.pages).toEqual([firstPage]);
      expect(issuesApi.listComments).toHaveBeenNthCalledWith(1, "PAP-1", { order: "desc", limit: 50 }, { signal: expect.any(AbortSignal), fresh: true });
      expect(issuesApi.listComments).toHaveBeenCalledWith("PAP-1", { order: "desc", limit: 50 }, {
        signal: expect.any(AbortSignal), fresh: true,
      });
      expect(issuesApi.listComments).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryState(queryKeys.issues.comments("PAP-1"))?.status).toBe("success");
    } finally {
      unsubscribe();
    }
  });

  it.each(["old-before-fresh", "fresh-before-old"] as const)("keeps a fresh GET separate from a live older GET (%s)", async (order) => {
    const requests: Array<{ input: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const request = deferred<Response>();
      requests.push({ input: String(input), init, resolve: request.resolve });
      return request.promise;
    }));
    const path = "/issues/PAP-1/comments?order=desc&limit=50";
    const oldSignal = new AbortController().signal;
    const oldRead = api.get<IssueComment[]>(path, { signal: oldSignal });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    denyCommentPages(queryClient, "PAP-1", 403);

    const freshSignal = new AbortController().signal;
    const freshRead = api.get<IssueComment[]>(path, { signal: freshSignal, fresh: true });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests.map(request => request.input)).toEqual([`/api${path}`, `/api${path}`]);
    expect(requests[0]!.init?.signal).toBeDefined();
    expect(requests[1]!.init?.signal).toBeDefined();
    expect(requests[1]!.init?.signal).not.toBe(requests[0]!.init?.signal);
    const resolveOld = () => requests[0]!.resolve(commentPageResponse([createComment({ id: "old-page" })]));
    const resolveFresh = () => requests[1]!.resolve(commentPageResponse([createComment({ id: "fresh-page" })]));
    if (order === "old-before-fresh") {
      resolveOld();
      await expect(oldRead).resolves.toMatchObject([{ id: "old-page" }]);
      resolveFresh();
    } else {
      resolveFresh();
    }
    await expect(freshRead).resolves.toMatchObject([{ id: "fresh-page" }]);
    if (order === "fresh-before-old") {
      resolveOld();
      await expect(oldRead).resolves.toMatchObject([{ id: "old-page" }]);
    }
    expect(requests[0]!.init?.signal?.aborted).toBe(false);
    expect(requests[1]!.init?.signal?.aborted).toBe(false);
  });

  it.each(["old-before-fresh", "fresh-before-old"] as const)("recovers the UUID page after a persisted identifier refusal with a separate GET (%s)", async order => {
    const requests: Array<{ input: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const request = deferred<Response>();
      requests.push({ input: String(input), init, resolve: request.resolve });
      return request.promise;
    }));
    const issue = createIssue();
    queryClient.setQueryData(queryKeys.issues.detail(issue.id), issue);
    queryClient.setQueryData(queryKeys.issues.detail(issue.identifier!), issue);
    const persistence = startPersistedQueryCache(queryClient, { storage: new TestStorage(), buildId: "test", eventTarget: null });
    const path = "/issues/issue-1/comments?order=desc&limit=50";
    vi.mocked(issuesApi.listComments).mockImplementation((ref, filters, options) => {
      const params = new URLSearchParams();
      if (filters?.order) params.set("order", filters.order);
      if (filters?.limit) params.set("limit", String(filters.limit));
      if (filters?.after) params.set("after", filters.after);
      const query = params.toString();
      return api.get(`/issues/${ref}/comments${query ? `?${query}` : ""}`, options);
    });

    // Keep an ordinary UUID GET live while fresh page reads bypass transport
    // coalescing. Its late response must not replace the QueryClient page data.
    const transportConsumer = api.get<IssueComment[]>(path, { signal: new AbortController().signal });
    void transportConsumer.catch(() => {});
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const prefetch = prefetchIssueComments(queryClient, issue.id);
    void prefetch.catch(() => {});
    const uuidObserver = new InfiniteQueryObserver(queryClient, { ...getIssueCommentPagesQueryOptions(issue.id), enabled: true });
    const identifierObserver = new InfiniteQueryObserver(queryClient, { ...getIssueCommentPagesQueryOptions(issue.identifier!), enabled: true });
    const unsubscribeUuid = uuidObserver.subscribe(() => {});
    const unsubscribeIdentifier = identifierObserver.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      expect(requests[0]!.input).toBe(`/api${path}`);
      expect(requests[1]!.input).toBe(`/api${path}`);
      expect(requests[2]!.input).toBe("/api/issues/PAP-1/comments?order=desc&limit=50");
      requests[2]!.resolve(commentPageResponse([], 403));
      await vi.waitFor(() => expect(identifierObserver.getCurrentResult().isError).toBe(true));
      await vi.waitFor(() => expect(queryClient.getQueryState(queryKeys.issues.comments(issue.id))?.status).toBe("error"));

      const retry = uuidObserver.refetch();
      await vi.waitFor(() => expect(requests).toHaveLength(4));
      expect(requests[3]!.input).toBe(`/api${path}`);
      expect(requests[0]!.init?.signal).not.toBe(requests[3]!.init?.signal);
      expect(requests[3]!.init?.signal).toBeDefined();
      expect(requests[0]!.init?.signal?.aborted).toBe(false);
      if (order === "old-before-fresh") {
        requests[0]!.resolve(commentPageResponse([createComment({ id: "old-A" })]));
        await Promise.resolve();
        requests[3]!.resolve(commentPageResponse([createComment({ id: "fresh-B" })]));
      } else {
        requests[3]!.resolve(commentPageResponse([createComment({ id: "fresh-B" })]));
        await Promise.resolve();
        requests[0]!.resolve(commentPageResponse([createComment({ id: "old-A" })]));
      }
      await retry;
      await vi.waitFor(() => expect(uuidObserver.getCurrentResult().isSuccess).toBe(true));
      expect(uuidObserver.getCurrentResult().data?.pages).toMatchObject([[{ id: "fresh-B" }]]);
      expect(requests).toHaveLength(4);
      expect(queryClient.getQueryState(queryKeys.issues.comments(issue.identifier!))?.status).toBe("error");
      expect(queryClient.getQueryState(queryKeys.issues.comments(issue.id))?.status).toBe("success");
    } finally {
      unsubscribeUuid();
      unsubscribeIdentifier();
      persistence.dispose();
    }
  });

  it.each(
    (["old-before-fresh", "fresh-before-old"] as const).flatMap(order => [
      ["identifier", order, "PAP-1"],
      ["UUID", order, "issue-1"],
    ] as const),
  )("recovers pages freshly after the earlier collection refuses via %s (%s)", async (_refKind, order, earlierRef) => {
    const requests: Array<{ input: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const request = deferred<Response>();
      requests.push({ input: String(input), init, resolve: request.resolve });
      return request.promise;
    }));
    const issue = createIssue();
    queryClient.setQueryData(queryKeys.issues.detail(issue.id), issue);
    queryClient.setQueryData(queryKeys.issues.detail(issue.identifier!), issue);
    const persistence = startPersistedQueryCache(queryClient, { storage: new TestStorage(), buildId: "test", eventTarget: null });
    const path = "/issues/issue-1/comments?order=desc&limit=50";
    vi.mocked(issuesApi.listComments).mockImplementation((ref, filters, options) => {
      const params = new URLSearchParams();
      if (filters?.after) params.set("after", filters.after);
      if (filters?.order) params.set("order", filters.order);
      if (filters?.limit) params.set("limit", String(filters.limit));
      const query = params.toString();
      return api.get(`/issues/${ref}/comments${query ? `?${query}` : ""}`, options);
    });

    // This ordinary UUID GET remains live independently of the fresh page
    // reads and must not overwrite the QueryClient's later recovery response.
    const transportConsumer = api.get<IssueComment[]>(path, { signal: new AbortController().signal });
    void transportConsumer.catch(() => {});
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const prefetch = prefetchIssueComments(queryClient, issue.id);
    void prefetch.catch(() => {});
    const uuidObserver = new InfiniteQueryObserver(queryClient, { ...getIssueCommentPagesQueryOptions(issue.id), enabled: true });
    const unsubscribeUuid = uuidObserver.subscribe(() => {});

    const root = createRoot(document.createElement("div"));
    const recent = [createComment({ id: "row-50" })];
    let history!: ReturnType<typeof useConversationHistoryPages>;
    function Probe() {
      history = useConversationHistoryPages(earlierRef, true, "row-50", recent);
      return null;
    }
    try {
      await act(async () => { root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))); });
      await act(async () => { history.load(); });
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      expect(requests[0]!.input).toBe(`/api${path}`);
      expect(requests[1]!.input).toBe(`/api${path}`);
      expect(requests[2]!.input).toBe(`/api/issues/${earlierRef}/comments?after=row-50&order=desc&limit=50`);
      requests[2]!.resolve(commentPageResponse([], 403));
      await vi.waitFor(() => expect(history.isError).toBe(true));
      await vi.waitFor(() => expect(queryClient.getQueryState(queryKeys.issues.comments(issue.id))?.status).toBe("error"));

      const retry = uuidObserver.refetch();
      await vi.waitFor(() => expect(requests).toHaveLength(4));
      expect(requests[3]!.input).toBe(`/api${path}`);
      expect(requests[3]!.init?.signal).toBeDefined();
      expect(requests[3]!.init?.signal).not.toBe(requests[0]!.init?.signal);
      expect(requests[0]!.init?.signal?.aborted).toBe(false);
      if (order === "old-before-fresh") {
        requests[0]!.resolve(commentPageResponse([createComment({ id: "old-page" })]));
        await Promise.resolve();
        requests[3]!.resolve(commentPageResponse([createComment({ id: "fresh-page" })]));
      } else {
        requests[3]!.resolve(commentPageResponse([createComment({ id: "fresh-page" })]));
        await Promise.resolve();
        requests[0]!.resolve(commentPageResponse([createComment({ id: "old-page" })]));
      }
      await retry;
      await vi.waitFor(() => expect(uuidObserver.getCurrentResult().isSuccess).toBe(true));
      expect(uuidObserver.getCurrentResult().data?.pages).toMatchObject([[{ id: "fresh-page" }]]);
      expect(queryClient.getQueryState(queryKeys.issues.earlierComments(earlierRef))?.status).toBe("error");
      expect(queryClient.getQueryData(queryKeys.issues.comments(issue.identifier!))).toBeUndefined();
      expect(queryClient.getQueryState(queryKeys.issues.comments(issue.id))?.status).toBe("success");
    } finally {
      await act(async () => { root.unmount(); });
      unsubscribeUuid();
      persistence.dispose();
    }
  });

  it.each(["old-before-fresh", "fresh-before-old"] as const)("keeps the repeated cached49 cursor readable after earlier refusal (%s)", async order => {
    const requests: Array<{ input: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const request = deferred<Response>();
      requests.push({ input: String(input), init, resolve: request.resolve });
      return request.promise;
    }));
    const issue = createIssue();
    await useStockIssueTransport();

    // Exercise both real core readers through the transport. Core projections
    // populate both aliases without creating either full-detail query key.
    for (const ref of [issue.id, issue.identifier!]) {
      const coreRead = getIssueCoreQueryOptions(queryClient, ref).queryFn({ signal: new AbortController().signal });
      await vi.waitFor(() => expect(requests).toHaveLength(ref === issue.id ? 1 : 2));
      expect(requests.at(-1)!.input).toBe(`/api/issues/${ref}?view=core`);
      requests.at(-1)!.resolve(new Response(JSON.stringify(issue), { status: 200, headers: { "Content-Type": "application/json" } }));
      await coreRead;
    }
    expect(queryClient.getQueryData([...queryKeys.issues.detail(issue.id), "core"])).toMatchObject({ id: issue.id });
    expect(queryClient.getQueryData([...queryKeys.issues.detail(issue.identifier!), "core"])).toMatchObject({ id: issue.id });
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.id))).toBeUndefined();
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.identifier!))).toBeUndefined();
    expect(requests.map(request => request.input)).toEqual([
      `/api/issues/${issue.id}?view=core`,
      `/api/issues/${issue.identifier}?view=core`,
    ]);

    const firstPage = Array.from({ length: 50 }, (_, index) =>
      createComment({ id: index === 49 ? "cached49" : `cached-${index}` }),
    );
    queryClient.setQueryData(queryKeys.issues.comments(issue.id), { pages: [firstPage], pageParams: [null] });
    const persistence = startPersistedQueryCache(queryClient, { storage: new TestStorage(), buildId: "test", eventTarget: null });
    const pagesKey = queryKeys.issues.comments(issue.id);
    const pageObserver = new InfiniteQueryObserver(queryClient, {
      ...getIssueCommentPagesQueryOptions(issue.id),
      enabled: true,
    });
    const unsubscribePages = pageObserver.subscribe(() => {});

    const path = `/issues/${issue.id}/comments?after=cached49&order=desc&limit=50`;
    const ordinarySignal = new AbortController().signal;
    const ordinaryRead = issuesApi.listComments(issue.id, { after: "cached49", order: "desc", limit: 50 }, { signal: ordinarySignal });
    void ordinaryRead.catch(() => {});
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]!.input).toBe(`/api${path}`);

    const root = createRoot(document.createElement("div"));
    const recent = [createComment({ id: "cached49" })];
    let history!: ReturnType<typeof useConversationHistoryPages>;
    function Probe() {
      history = useConversationHistoryPages(issue.identifier!, true, "cached49", recent);
      return null;
    }
    try {
      await act(async () => { root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))); });
      await act(async () => { history.load(); });
      await vi.waitFor(() => expect(requests).toHaveLength(4));
      expect(requests[3]!.input).toBe("/api/issues/PAP-1/comments?after=cached49&order=desc&limit=50");
      requests[3]!.resolve(commentPageResponse([], 403));
      await vi.waitFor(() => expect(history.isError).toBe(true));
      await vi.waitFor(() => expect(queryClient.getQueryData(pagesKey)).toBeUndefined());

      const recovery = pageObserver.refetch();
      await vi.waitFor(() => expect(requests).toHaveLength(5));
      expect(requests[4]!.input).toBe("/api/issues/issue-1/comments?order=desc&limit=50");
      expect(requests[4]!.init?.signal).toBeDefined();
      expect(requests[2]!.init?.signal).toBeDefined();
      expect(requests[2]!.init?.signal?.aborted).toBe(false);

      const recoveredPage = Array.from({ length: 50 }, (_, index) =>
        createComment({ id: index === 49 ? "cached49" : `fresh-${index}` }),
      );
      requests[4]!.resolve(commentPageResponse(recoveredPage));
      await recovery;

      expect(pageObserver.getCurrentResult().data?.pages).toHaveLength(1);
      expect(pageObserver.getCurrentResult().data?.pages[0]?.[0]).toMatchObject({ id: "fresh-0" });
      expect(pageObserver.getCurrentResult().data?.pages[0]?.at(-1)?.id).toBe("cached49");
      expect(pageObserver.getCurrentResult().data?.pages.flat().some(comment => comment.id === "old-A")).toBe(false);
      expect(pageObserver.getCurrentResult().hasNextPage).toBe(true);

      const fetchNext = pageObserver.fetchNextPage();
      await vi.waitFor(() => expect(requests).toHaveLength(6));
      expect(requests[5]!.input).toBe(`/api${path}`);
      expect(requests[5]!.init?.signal).toBeDefined();
      expect(requests[5]!.init?.signal).not.toBe(requests[2]!.init?.signal);
      expect(requests[2]!.init?.signal?.aborted).toBe(false);
      expect(requests[2]!.init?.signal).not.toBe(requests[5]!.init?.signal);
      if (order === "old-before-fresh") {
        requests[2]!.resolve(commentPageResponse([createComment({ id: "old-A" })]));
        await expect(ordinaryRead).resolves.toMatchObject([{ id: "old-A" }]);
        requests[5]!.resolve(commentPageResponse([createComment({ id: "new-tail" })]));
      } else {
        requests[5]!.resolve(commentPageResponse([createComment({ id: "new-tail" })]));
      }
      await fetchNext;
      if (order === "fresh-before-old") {
        expect(requests[2]!.init?.signal?.aborted).toBe(false);
        requests[2]!.resolve(commentPageResponse([createComment({ id: "old-A" })]));
        await expect(ordinaryRead).resolves.toMatchObject([{ id: "old-A" }]);
      }

      expect(pageObserver.getCurrentResult().data?.pageParams).toEqual([null, "cached49"]);
      expect(pageObserver.getCurrentResult().data?.pages[0]?.[0]).toMatchObject({ id: "fresh-0" });
      expect(pageObserver.getCurrentResult().data?.pages[1]).toMatchObject([{ id: "new-tail" }]);
      expect(pageObserver.getCurrentResult().data?.pages.flat().map(comment => comment.id)).not.toContain("old-A");
      expect(requests.slice(2).map(request => request.input)).toEqual([
        `/api${path}`,
        "/api/issues/PAP-1/comments?after=cached49&order=desc&limit=50",
        "/api/issues/issue-1/comments?order=desc&limit=50",
        `/api${path}`,
      ]);
    } finally {
      await act(async () => { root.unmount(); });
      unsubscribePages();
      persistence.dispose();
    }
  });

  it("keeps denied state on both task refs and forces fresh for repeated recovery attempts", async () => {
    const issueId = "issue-1";
    const issueRef = "PAP-1";
    denyCommentPages(queryClient, issueId, 403);
    denyCommentPages(queryClient, issueRef, 403);

    for (const ref of [issueId, issueRef]) {
      const options = getIssueCommentPagesQueryOptions(ref);
      const signal = new AbortController().signal;
      vi.mocked(issuesApi.listComments).mockRejectedValueOnce(new ApiError("Forbidden", 403, null));
      await expect(options.queryFn({ pageParam: null, signal })).rejects.toMatchObject({ status: 403 });
      expect(issuesApi.listComments).toHaveBeenLastCalledWith(ref, { order: "desc", limit: 50 }, { signal, fresh: true });
      denyCommentPages(queryClient, ref, 403);
    }
    expect(issuesApi.listComments).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryState(queryKeys.issues.comments(issueId))?.status).toBe("error");
    expect(queryClient.getQueryState(queryKeys.issues.comments(issueRef))?.status).toBe("error");
  });

  it.each(["old-before-fresh", "fresh-before-old"] as const)("recovers a core-only UUID page separately from a live GET after identifier earlier refusal (%s)", async order => {
    const requests: Array<{ input: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const request = deferred<Response>();
      requests.push({ input: String(input), init, resolve: request.resolve });
      return request.promise;
    }));
    const issue = createIssue();
    await useStockIssueTransport();

    const firstPage = Array.from({ length: 50 }, (_, index) =>
      createComment({ id: index === 49 ? "cached49" : `cached-${index}` }),
    );
    queryClient.setQueryData(queryKeys.issues.comments(issue.id), { pages: [firstPage], pageParams: [null] });
    const persistence = startPersistedQueryCache(queryClient, { storage: new TestStorage(), buildId: "test", eventTarget: null });
    for (const ref of [issue.id, issue.identifier!]) {
      const coreRead = getIssueCoreQueryOptions(queryClient, ref).queryFn({ signal: new AbortController().signal });
      await vi.waitFor(() => expect(requests).toHaveLength(ref === issue.id ? 1 : 2));
      expect(requests.at(-1)!.input).toBe(`/api/issues/${ref}?view=core`);
      requests.at(-1)!.resolve(new Response(JSON.stringify(issue), { status: 200, headers: { "Content-Type": "application/json" } }));
      await coreRead;
    }
    expect(queryClient.getQueryData([...queryKeys.issues.detail(issue.id), "core"])).toMatchObject({ id: issue.id });
    expect(queryClient.getQueryData([...queryKeys.issues.detail(issue.identifier!), "core"])).toMatchObject({ id: issue.id });
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.id))).toBeUndefined();
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.identifier!))).toBeUndefined();

    const path = `/issues/${issue.id}/comments?order=desc&limit=50`;
    const ordinaryRead = issuesApi.listComments(issue.id, { order: "desc", limit: 50 }, { signal: new AbortController().signal });
    void ordinaryRead.catch(() => {});
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]!.input).toBe(`/api${path}`);

    const root = createRoot(document.createElement("div"));
    const recent = [createComment({ id: "cached49" })];
    let history!: ReturnType<typeof useConversationHistoryPages>;
    function Probe() {
      history = useConversationHistoryPages(issue.identifier!, true, "cached49", recent);
      return null;
    }
    let unsubscribePages = () => {};
    try {
      await act(async () => { root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))); });
      await act(async () => { history.load(); });
      await vi.waitFor(() => expect(requests).toHaveLength(4));
      expect(requests[3]!.input).toBe("/api/issues/PAP-1/comments?after=cached49&order=desc&limit=50");
      requests[3]!.resolve(commentPageResponse([], 403));
      await vi.waitFor(() => expect(history.isError).toBe(true));
      await vi.waitFor(() => expect(queryClient.getQueryData(queryKeys.issues.comments(issue.id))).toBeUndefined());

      // Core-only projections contain the aliases but no full-detail data.
      // A UUID recovery must still bypass the live ordinary UUID GET.
      const pageObserver = new InfiniteQueryObserver(queryClient, {
        ...getIssueCommentPagesQueryOptions(issue.id),
        enabled: true,
      });
      unsubscribePages = pageObserver.subscribe(() => {});
      const pageRead = vi.waitFor(() => expect(requests).toHaveLength(5));
      await pageRead;
      expect(requests[4]!.input).toBe(`/api${path}`);
      expect(requests[4]!.init?.signal).toBeDefined();
      expect(requests[2]!.init?.signal).toBeDefined();
      expect(requests[4]!.init?.signal).not.toBe(requests[2]!.init?.signal);
      expect(requests[2]!.init?.signal?.aborted).toBe(false);

      const freshPage = [createComment({ id: "fresh-core-recovery" })];
      if (order === "old-before-fresh") {
        requests[2]!.resolve(commentPageResponse([createComment({ id: "old-core-A" })]));
        await expect(ordinaryRead).resolves.toMatchObject([{ id: "old-core-A" }]);
        requests[4]!.resolve(commentPageResponse(freshPage));
      } else {
        requests[4]!.resolve(commentPageResponse(freshPage));
      }
      await vi.waitFor(() => expect(pageObserver.getCurrentResult().isSuccess).toBe(true));
      if (order === "fresh-before-old") {
        expect(requests[2]!.init?.signal?.aborted).toBe(false);
        requests[2]!.resolve(commentPageResponse([createComment({ id: "old-core-A" })]));
        await expect(ordinaryRead).resolves.toMatchObject([{ id: "old-core-A" }]);
      }
      expect(pageObserver.getCurrentResult().data?.pages).toMatchObject([[{ id: "fresh-core-recovery" }]]);
      expect(pageObserver.getCurrentResult().data?.pages.flat().some(comment => comment.id === "old-core-A")).toBe(false);
      expect(queryClient.getQueryData(queryKeys.issues.detail(issue.id))).toBeUndefined();
      expect(queryClient.getQueryData(queryKeys.issues.detail(issue.identifier!))).toBeUndefined();
    } finally {
      await act(async () => { root.unmount(); });
      unsubscribePages();
      persistence.dispose();
    }
  });

  it("does no backfill GET or cache write after refetch fails with retained data", async () => {
    const ref = "PAP-1";
    const key = queryKeys.issues.comments(ref);
    const staleData = { pages: [[createComment({ id: "stale" })]], pageParams: [null] };
    queryClient.setQueryData(key, staleData);
    const fetchPage = vi.fn(async () => [] as IssueComment[]);
    const commit = vi.fn();

    const committed = await backfillIssueCommentPages({
      queryClient,
      issueRef: ref,
      getActiveIssueRef: () => ref,
      signal: new AbortController().signal,
      refetchResult: { isSuccess: false, isError: true, data: staleData },
      pageSize: 50,
      maxPages: 10,
      fetchPage,
      commit,
    });

    expect(committed).toBe(false);
    expect(fetchPage).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(["clear", "fresh-B", "replace-page", "owner-change", "session-change"] as const)("stops page backfill after %s makes the snapshot stale", async (change) => {
    const ref = "PAP-1";
    const key = queryKeys.issues.comments(ref);
    const firstPage = Array.from({ length: 50 }, (_, index) => createComment({ id: `page-${index}` }));
    const data = { pages: [firstPage], pageParams: [null] };
    queryClient.setQueryData(key, data);
    let activeRef: string | undefined = ref;
    const controller = new AbortController();
    const fetchPage = vi.fn(async (after: string, signal: AbortSignal) => {
      expect(after).toBe("page-49");
      expect(signal).toBe(controller.signal);
      if (change === "clear") queryClient.clear();
      if (change === "fresh-B") queryClient.setQueryData(key, { pages: [[createComment({ id: "fresh-B" })]], pageParams: [null] });
      if (change === "replace-page") queryClient.setQueryData(key, { pages: [[createComment({ id: "replacement-page" })]], pageParams: [null] });
      if (change === "owner-change") activeRef = "OTHER-OWNER";
      if (change === "session-change") controller.abort();
      return firstPage;
    });
    const commit = vi.fn();

    const committed = await backfillIssueCommentPages({
      queryClient,
      issueRef: ref,
      getActiveIssueRef: () => activeRef,
      signal: controller.signal,
      refetchResult: { isSuccess: true, isError: false, data },
      pageSize: 50,
      maxPages: 10,
      fetchPage,
      commit,
    });

    expect(committed).toBe(false);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    if (change === "fresh-B") expect(queryClient.getQueryData(key)).toMatchObject({ pages: [[{ id: "fresh-B" }]] });
    if (change === "replace-page") expect(queryClient.getQueryData(key)).toMatchObject({ pages: [[{ id: "replacement-page" }]] });
  });

  it("writes one complete snapshot for the current owner and signal", async () => {
    const ref = "PAP-1";
    const key = queryKeys.issues.comments(ref);
    const firstPage = Array.from({ length: 50 }, (_, index) => createComment({ id: `page-${index}` }));
    const data = { pages: [firstPage], pageParams: [null] };
    queryClient.setQueryData(key, data);
    const extraPage = [createComment({ id: "page-50" })];
    const fetchPage = vi.fn(async (after: string, signal: AbortSignal) => {
      expect(after).toBe("page-49");
      expect(signal.aborted).toBe(false);
      return extraPage;
    });
    const commit = vi.fn();

    const committed = await backfillIssueCommentPages({
      queryClient,
      issueRef: ref,
      getActiveIssueRef: () => ref,
      signal: new AbortController().signal,
      refetchResult: { isSuccess: true, isError: false, data },
      pageSize: 50,
      maxPages: 10,
      fetchPage,
      commit,
    });

    expect(committed).toBe(true);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ pages: [firstPage, extraPage] }));
  });

  it.each([401, 403, 404] as const)("clears memory and persisted history once on manual backfill %s without touching neighbor", async (status) => {
    const issue = createIssue({ id: "manual-deny-id", identifier: "PAP-91", companyId: "company-1" });
    const neighbor = createIssue({ id: "neighbor-id", identifier: "PAP-92", companyId: "company-1" });
    const storage = new TestStorage();
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    queryClient.setQueryData(queryKeys.companies.list("alice"), { companies: [{ id: "company-1", name: "Synthetic" }] });
    const persistence = startPersistedQueryCache(queryClient, { storage, buildId: "manual-denial-test", eventTarget: null, debounceMs: 100_000 });
    await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(issue.id), "core"], queryFn: async () => issue });
    await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(issue.identifier!), "core"], queryFn: async () => issue });
    await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(neighbor.id), "core"], queryFn: async () => neighbor });

    const firstPage = Array.from({ length: 50 }, (_, index) => createComment({ id: `page-${index}`, issueId: issue.id }));
    const data = { pages: [firstPage], pageParams: [null] };
    const recentPayload = { comments: [createComment({ id: "recent-target", issueId: issue.id })], oldestCommentId: "recent-target", latestCommentId: "recent-target", hasMore: false };
    const neighborRecent = { comments: [createComment({ id: "recent-neighbor", issueId: neighbor.id })], oldestCommentId: "recent-neighbor", latestCommentId: "recent-neighbor", hasMore: false };
    queryClient.setQueryData(queryKeys.issues.comments(issue.id), data);
    queryClient.setQueryData(queryKeys.issues.comments(issue.identifier!), data);
    queryClient.setQueryData([...queryKeys.issues.comments(issue.id), "recent"], recentPayload);
    queryClient.setQueryData([...queryKeys.issues.comments(issue.identifier!), "recent"], recentPayload);
    queryClient.setQueryData([...queryKeys.issues.comments(neighbor.id), "recent"], neighborRecent);
    persistence.flush();

    const refusal = Object.assign(new Error(`Denied ${status}`), { status });
    const commit = vi.fn();
    await expect(backfillIssueCommentPages({
      queryClient,
      issueRef: issue.id,
      getActiveIssueRef: () => issue.id,
      signal: new AbortController().signal,
      refetchResult: { isSuccess: true, isError: false, data },
      pageSize: 50,
      maxPages: 10,
      fetchPage: async () => { throw refusal; },
      commit,
    })).rejects.toBe(refusal);

    expect(commit).not.toHaveBeenCalled();
    for (const ref of [issue.id, issue.identifier!]) {
      expect(queryClient.getQueryData(queryKeys.issues.comments(ref))).toBeUndefined();
      expect(queryClient.getQueryData([...queryKeys.issues.comments(ref), "recent"])).toBeUndefined();
      expect(queryClient.getQueryState(queryKeys.issues.comments(ref))?.status).toBe("error");
    }
    expect(queryClient.getQueryData([...queryKeys.issues.comments(neighbor.id), "recent"])).toEqual(neighborRecent);
    const saved = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").map(k => storage.getItem(k) ?? "").join(" ");
    expect(saved).not.toContain("recent-target");
    expect(saved).toContain("recent-neighbor");

    // Rehydrating a fresh client before any network request must not resurrect target history.
    const restoredClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const restored = startPersistedQueryCache(restoredClient, { storage, buildId: "manual-denial-test", eventTarget: null });
    for (const ref of [issue.id, issue.identifier!]) {
      expect(restoredClient.getQueryData([...queryKeys.issues.comments(ref), "recent"])).toBeUndefined();
      expect(restoredClient.getQueryData(queryKeys.issues.comments(ref))).toBeUndefined();
    }
    expect(restoredClient.getQueryData([...queryKeys.issues.comments(neighbor.id), "recent"])).toMatchObject({
      comments: [{ id: "recent-neighbor" }],
    });
    restored.dispose();
    persistence.dispose();
  });

  it("preserves cached history when manual backfill encounters a transient 503", async () => {
    const issue = createIssue({ id: "manual-503-id", identifier: "PAP-93", companyId: "company-1" });
    const storage = new TestStorage();
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    queryClient.setQueryData(queryKeys.companies.list("alice"), { companies: [{ id: "company-1", name: "Synthetic" }] });
    const persistence = startPersistedQueryCache(queryClient, { storage, buildId: "manual-503-test", eventTarget: null, debounceMs: 100_000 });
    await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(issue.id), "core"], queryFn: async () => issue });

    const firstPage = Array.from({ length: 50 }, (_, index) => createComment({ id: `page-${index}`, issueId: issue.id }));
    const data = { pages: [firstPage], pageParams: [null] };
    const recentPayload = { comments: [createComment({ id: "keep-503", issueId: issue.id })], oldestCommentId: "keep-503", latestCommentId: "keep-503", hasMore: false };
    queryClient.setQueryData(queryKeys.issues.comments(issue.id), data);
    queryClient.setQueryData([...queryKeys.issues.comments(issue.id), "recent"], recentPayload);
    persistence.flush();

    const transient = Object.assign(new Error("Service Unavailable"), { status: 503 });
    await expect(backfillIssueCommentPages({
      queryClient,
      issueRef: issue.id,
      getActiveIssueRef: () => issue.id,
      signal: new AbortController().signal,
      refetchResult: { isSuccess: true, isError: false, data },
      pageSize: 50,
      maxPages: 10,
      fetchPage: async () => { throw transient; },
      commit: vi.fn(),
    })).rejects.toBe(transient);

    expect(queryClient.getQueryData([...queryKeys.issues.comments(issue.id), "recent"])).toEqual(recentPayload);
    expect(Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").map(k => storage.getItem(k) ?? "").join(" ")).toContain("keep-503");
    persistence.dispose();
  });

  it("does not clear cached history when a manual backfill 403 arrives after switching task or aborting", async () => {
    const issue = createIssue({ id: "manual-stale-id", identifier: "PAP-94", companyId: "company-1" });
    const storage = new TestStorage();
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    queryClient.setQueryData(queryKeys.companies.list("alice"), { companies: [{ id: "company-1", name: "Synthetic" }] });
    const persistence = startPersistedQueryCache(queryClient, { storage, buildId: "manual-stale-test", eventTarget: null, debounceMs: 100_000 });
    await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(issue.id), "core"], queryFn: async () => issue });

    const firstPage = Array.from({ length: 50 }, (_, index) => createComment({ id: `page-${index}`, issueId: issue.id }));
    const data = { pages: [firstPage], pageParams: [null] };
    const recentPayload = { comments: [createComment({ id: "keep-stale", issueId: issue.id })], oldestCommentId: "keep-stale", latestCommentId: "keep-stale", hasMore: false };
    queryClient.setQueryData(queryKeys.issues.comments(issue.id), data);
    queryClient.setQueryData([...queryKeys.issues.comments(issue.id), "recent"], recentPayload);
    persistence.flush();

    let activeRef = issue.id;
    const refusal = Object.assign(new Error("Forbidden"), { status: 403 });
    await expect(backfillIssueCommentPages({
      queryClient,
      issueRef: issue.id,
      getActiveIssueRef: () => activeRef,
      signal: new AbortController().signal,
      refetchResult: { isSuccess: true, isError: false, data },
      pageSize: 50,
      maxPages: 10,
      fetchPage: async () => {
        activeRef = "other-task";
        throw refusal;
      },
      commit: vi.fn(),
    })).rejects.toBe(refusal);

    expect(queryClient.getQueryData([...queryKeys.issues.comments(issue.id), "recent"])).toEqual(recentPayload);
    expect(Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "").map(k => storage.getItem(k) ?? "").join(" ")).toContain("keep-stale");
    persistence.dispose();
  });

  it.each(["index", "rows"] as const)("fetches the compact task when navigating from a %s projection", async (listProjection) => {
    const issue = createIssue();
    vi.mocked(issuesApi.getCore).mockResolvedValue(issue);
    vi.mocked(issuesApi.recentComments).mockResolvedValue({ comments: [], latestCommentId: null, oldestCommentId: null, hasMore: false });
    await prefetchIssueDetailForNavigation(queryClient, issue.identifier!, {
      issue: { ...issue, listProjection, description: null },
    });
    expect(issuesApi.getCore).toHaveBeenCalledWith(issue.identifier!, { signal: expect.any(AbortSignal) });
    expect(queryClient.getQueryData([...queryKeys.issues.detail(issue.id), "core"])).toEqual(issue);
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.id))).toBeUndefined();
  });

  it("seeds a complete snapshot and warms recent messages for navigation", async () => {
    const issue = createIssue();
    const firstPage = [createComment({ id: "c1" })];
    vi.mocked(issuesApi.getCore).mockResolvedValue(issue);
    vi.mocked(issuesApi.recentComments).mockResolvedValue({ comments: firstPage, latestCommentId: "c1", oldestCommentId: "c1", hasMore: false });

    await prefetchIssueDetailForNavigation(queryClient, issue.identifier!, { issue });

    // Complete snapshot seeds the detail cache without a network fetch.
    expect(issuesApi.get).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.identifier!))).toEqual(issue);
    expect(queryClient.getQueryData(queryKeys.issues.detail(issue.id))).toEqual(issue);

    const cachedComments = queryClient.getQueryData<{ comments: IssueComment[] }>(
      [...queryKeys.issues.comments(issue.identifier!), "recent"],
    );
    expect(cachedComments?.comments).toEqual(firstPage);
    // Hover/focus uses this helper too. Full history starts only once the task
    // page mounts, so moving across links does not fan out expensive reads.
    expect(activityApi.forIssue).not.toHaveBeenCalled();
    expect(activityApi.runsForIssue).not.toHaveBeenCalled();
  });
});

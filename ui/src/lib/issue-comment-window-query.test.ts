import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/api-error";
import { detachInflightGets } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { loadIssueChatBootstraps } from "./issue-chat-bootstrap";
import { prefetchIssueComments } from "./issueDetailCache";
import { startPersistedQueryCache } from "./persisted-query-cache";
import { getIssueRecentCommentsQueryOptions, issueCommentCollectionHasError } from "./issue-comment-window-query";
import { queryKeys } from "./queryKeys";

class MemoryStorage {
  values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

const persistenceCleanup: Array<() => void> = [];

vi.mock("@/api/issues", () => ({
  issuesApi: {
    recentComments: vi.fn(),
    listComments: vi.fn(),
    chatBootstrap: vi.fn(),
  },
}));

describe("getIssueRecentCommentsQueryOptions", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const cleanup of persistenceCleanup.splice(0)) cleanup();
    detachInflightGets();
    vi.unstubAllGlobals();
  });

  it("uses the permitted paginated comments read when the recent window is forbidden", async () => {
    vi.mocked(issuesApi.recentComments).mockRejectedValue({ status: 403 });
    vi.mocked(issuesApi.listComments).mockResolvedValue([
      { id: "new", issueId: "issue-1", createdAt: new Date("2026-01-02") },
      { id: "old", issueId: "issue-1", createdAt: new Date("2026-01-01") },
    ] as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, "PAP-1");
    const result = await options.queryFn({ signal: new AbortController().signal });

    expect(result).toMatchObject({
      comments: [{ id: "old" }, { id: "new" }],
      oldestCommentId: "old",
      latestCommentId: "new",
      hasMore: false,
    });
    expect(issuesApi.listComments).toHaveBeenCalledWith("PAP-1", { order: "desc", limit: 50 }, expect.any(Object));
  });

  it("preserves denial when the permitted comments read is also forbidden", async () => {
    vi.mocked(issuesApi.recentComments).mockRejectedValue(new ApiError("Forbidden", 403, {}));
    vi.mocked(issuesApi.listComments).mockRejectedValue(new ApiError("Forbidden", 403, {}));

    const options = getIssueRecentCommentsQueryOptions(queryClient, "PAP-1");
    await expect(options.queryFn({ signal: new AbortController().signal })).rejects.toMatchObject({ status: 403 });
    expect(issuesApi.listComments).toHaveBeenCalledOnce();
    expect(issuesApi.listComments).toHaveBeenCalledWith("PAP-1", { order: "desc", limit: 50 }, expect.any(Object));
  });

  it("represents an empty permitted history as an empty first page", async () => {
    vi.mocked(issuesApi.recentComments).mockRejectedValue(new ApiError("Forbidden", 403, {}));
    vi.mocked(issuesApi.listComments).mockResolvedValue([]);

    const options = getIssueRecentCommentsQueryOptions(queryClient, "PAP-1");
    await expect(options.queryFn({ signal: new AbortController().signal })).resolves.toMatchObject({
      comments: [], oldestCommentId: null, latestCommentId: null, hasMore: false,
    });
  });

  it("marks a full fallback page as having older history", async () => {
    vi.mocked(issuesApi.recentComments).mockRejectedValue(new ApiError("Forbidden", 403, {}));
    vi.mocked(issuesApi.listComments).mockResolvedValue(
      Array.from({ length: 50 }, (_, index) => ({
        id: `comment-${index}`,
        issueId: "issue-1",
        createdAt: new Date(2026, 0, 50 - index),
      })) as never,
    );

    const options = getIssueRecentCommentsQueryOptions(queryClient, "PAP-1");
    await expect(options.queryFn({ signal: new AbortController().signal })).resolves.toMatchObject({
      oldestCommentId: "comment-49",
      latestCommentId: "comment-0",
      hasMore: true,
    });
  });

  it("continues after a recovered read and a later invalidation without truncating the live window", async () => {
    const issueRef = "PAP-61-recovered";
    const rows = Array.from({ length: 61 }, (_, index) => ({
      id: `c${index + 1}`,
      issueId: issueRef,
      createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    vi.mocked(issuesApi.recentComments)
      .mockResolvedValueOnce({ comments: [rows[0]], oldestCommentId: "c1", latestCommentId: "c1", hasMore: false } as never)
      .mockRejectedValueOnce(new ApiError("Forbidden", 403, {}))
      .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never);
    vi.mocked(issuesApi.listComments)
      .mockResolvedValueOnce([rows[0]] as never)
      .mockResolvedValueOnce(rows.slice(1, 51) as never)
      .mockResolvedValueOnce(rows.slice(51) as never);

    const firstOptions = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    await queryClient.fetchQuery({ ...firstOptions, retry: false });
    await queryClient.fetchQuery({
      queryKey: queryKeys.issues.comments(issueRef),
      queryFn: async () => { throw new ApiError("Forbidden", 403, {}); },
      retry: false,
    }).catch(() => undefined);

    // Keep the options built while the refusal is visible, as an open task
    // can retry without remounting or rebuilding its query options.
    const recoveredOptions = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    await queryClient.fetchQuery({ ...recoveredOptions, retry: false });
    await queryClient.invalidateQueries({ queryKey: recoveredOptions.queryKey, exact: true });
    const result = await queryClient.fetchQuery({ ...recoveredOptions, retry: false });

    expect(result.comments.map((comment) => comment.id)).toEqual(rows.map((comment) => comment.id));
    expect(new Set(result.comments.map((comment) => comment.id)).size).toBe(61);
    expect(result).toMatchObject({ oldestCommentId: "c1", latestCommentId: "c61", hasMore: false });
    expect(issuesApi.listComments).toHaveBeenNthCalledWith(2, issueRef, { after: "c1", order: "asc", limit: 50 }, expect.any(Object));
    expect(issuesApi.listComments).toHaveBeenNthCalledWith(3, issueRef, { after: "c51", order: "asc", limit: 50 }, expect.any(Object));
  });

  it("continues the confirmed UUID window after a final refusal on its identifier alias", async () => {
    vi.mocked(issuesApi.recentComments).mockReset();
    vi.mocked(issuesApi.listComments).mockReset();
    const issueId = "33333333-3333-4333-8333-333333333333";
    const issueRef = "PAP-alias-denial-cursor";
    const issue = { id: issueId, identifier: issueRef, companyId: "company-alias-cursor" };
    queryClient.setQueryData([...queryKeys.issues.detail(issueId), "core"], issue);
    queryClient.setQueryData([...queryKeys.issues.detail(issueRef), "core"], issue);
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    await queryClient.fetchQuery({
      queryKey: queryKeys.issues.earlierComments(issueRef),
      queryFn: async () => { throw new ApiError("Forbidden", 403, {}); },
      retry: false,
    }).catch(() => undefined);

    const rows = Array.from({ length: 61 }, (_, index) => ({
      id: `c${index + 1}`,
      issueId,
      createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    vi.mocked(issuesApi.recentComments)
      .mockRejectedValueOnce(new ApiError("Forbidden", 403, {}))
      .mockResolvedValueOnce({
        comments: rows.slice(11),
        oldestCommentId: "c12",
        latestCommentId: "c61",
        hasMore: true,
      } as never);
    vi.mocked(issuesApi.listComments)
      .mockResolvedValueOnce([rows[0]] as never)
      .mockResolvedValueOnce(rows.slice(1, 51) as never)
      .mockResolvedValueOnce(rows.slice(51) as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueId);
    await queryClient.fetchQuery({ ...options, retry: false });
    await queryClient.invalidateQueries({ queryKey: options.queryKey, exact: true });
    const result = await queryClient.fetchQuery({ ...options, retry: false });

    expect(result.comments.map((comment) => comment.id)).toEqual(rows.map((comment) => comment.id));
    expect(new Set(result.comments.map((comment) => comment.id)).size).toBe(61);
    expect(result).toMatchObject({ oldestCommentId: "c1", latestCommentId: "c61", hasMore: false });
    expect(issuesApi.listComments).toHaveBeenNthCalledWith(2, issueId, { after: "c1", order: "asc", limit: 50 }, expect.any(Object));
    expect(issuesApi.listComments).toHaveBeenNthCalledWith(3, issueId, { after: "c51", order: "asc", limit: 50 }, expect.any(Object));
  });

  it.each([
    { direction: "uuid-to-identifier", refusalStatus: 401, suffix: "000000000001" },
    { direction: "uuid-to-identifier", refusalStatus: 403, suffix: "000000000002" },
    { direction: "uuid-to-identifier", refusalStatus: 404, suffix: "000000000003" },
    { direction: "identifier-to-uuid", refusalStatus: 401, suffix: "000000000004" },
    { direction: "identifier-to-uuid", refusalStatus: 403, suffix: "000000000005" },
    { direction: "identifier-to-uuid", refusalStatus: 404, suffix: "000000000006" },
  ] as const)(
    "keeps the refusal boundary and confirmed cursor across a first read of the other ref ($direction, $refusalStatus)",
    async ({ direction, refusalStatus, suffix }) => {
      vi.mocked(issuesApi.recentComments).mockReset();
      vi.mocked(issuesApi.listComments).mockReset();
      vi.mocked(issuesApi.chatBootstrap).mockReset();
      const issueId = `22222222-2222-4222-8222-${suffix}`;
      const issueIdentifier = `PAP-refusal-switch-${suffix}`;
      const companyId = "company-refusal-switch";
      const issue = {
        id: issueId,
        identifier: issueIdentifier,
        companyId,
        title: "Synthetic task",
        status: "todo",
        priority: "medium",
        workMode: "standard",
        projectId: null,
        parentId: null,
        description: null,
        assigneeAgentId: null,
        assigneeUserId: null,
        executionRunId: null,
        issueNumber: 1,
        requestDepth: 0,
        createdAt: new Date("2026-01-01"),
        updatedAt: new Date("2026-01-01"),
      };
      const firstRef = direction === "uuid-to-identifier" ? issueId : issueIdentifier;
      const secondRef = direction === "uuid-to-identifier" ? issueIdentifier : issueId;
      const stale = {
        comments: [{ id: "cstale", issueId, createdAt: new Date("2026-01-01") }],
        oldestCommentId: "cstale",
        latestCommentId: "cstale",
        hasMore: false,
      };
      const fresh = (ref: string) => [{ id: `c1-${ref}`, issueId, createdAt: new Date("2026-01-02") }];
      const storage = new MemoryStorage();
      queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
      queryClient.setQueryData(queryKeys.companies.list("alice"), { companies: [{ id: companyId, name: "Synthetic" }] });
      const persisted = startPersistedQueryCache(queryClient, {
        storage,
        buildId: `recent-refusal-switch-${direction}`,
        eventTarget: null,
        debounceMs: 100_000,
      });
      await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(issueId), "core"], queryFn: async () => issue });
      await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(issueIdentifier), "core"], queryFn: async () => issue });
      persistenceCleanup.push(() => { persisted.dispose(); queryClient.clear(); });

      vi.mocked(issuesApi.chatBootstrap).mockResolvedValue({
        items: [{ ref: issueId, issue, recentComments: stale }],
      } as never);
      await loadIssueChatBootstraps(queryClient, companyId, [{ id: issueId, identifier: issueIdentifier }]);
      queryClient.removeQueries({
        queryKey: [...queryKeys.issues.comments(secondRef), "recent"],
        exact: true,
      });
      expect(queryClient.getQueryState([...queryKeys.issues.comments(secondRef), "recent"])).toBeUndefined();

      const requests: string[] = [];
      let recoveredFirstRef = false;
      const rows = Array.from({ length: 61 }, (_, index) => ({
        id: `c${index + 1}`,
        issueId,
        createdAt: new Date(Date.UTC(2026, 0, index + 1)),
      }));
      vi.mocked(issuesApi.recentComments).mockImplementation(async (ref) => {
        requests.push(`/issues/${ref}/recent-comments`);
        if (recoveredFirstRef && ref === firstRef) return {
            comments: rows.slice(11),
            oldestCommentId: "c12",
            latestCommentId: "c61",
            hasMore: true,
          } as never;
        throw new ApiError("Forbidden", 403, {});
      });
      vi.mocked(issuesApi.listComments).mockImplementation(async (ref, filters) => {
        const query = new URLSearchParams(filters as Record<string, string>).toString();
        requests.push(`/issues/${ref}/comments?${query}`);
        if (filters?.after === "R") throw new ApiError("Denied", refusalStatus, {});
        if (filters?.after === "c1" || filters?.after === `c1-${firstRef}`) return rows.slice(1, 51) as never;
        if (filters?.after === "c51") return rows.slice(51) as never;
        if (filters?.order === "desc") return fresh(ref) as never;
        return [] as never;
      });

      await queryClient.fetchQuery({
        queryKey: queryKeys.issues.earlierComments(firstRef),
        queryFn: () => issuesApi.listComments(firstRef, { after: "R", order: "desc", limit: 50 }),
        retry: false,
      }).catch(() => undefined);
      const firstOptions = getIssueRecentCommentsQueryOptions(queryClient, firstRef);
      const first = await queryClient.fetchQuery({ ...firstOptions, retry: false });
      expect(first.comments.map((comment) => comment.id)).toEqual([`c1-${firstRef}`]);

      const secondOptions = getIssueRecentCommentsQueryOptions(queryClient, secondRef);
      const second = await queryClient.fetchQuery({ ...secondOptions, retry: false });
      expect(second.comments.map((comment) => comment.id)).toEqual([`c1-${secondRef}`]);
      expect(second).toMatchObject({ oldestCommentId: `c1-${secondRef}`, latestCommentId: `c1-${secondRef}`, hasMore: false });
      expect(requests).toHaveLength(5);
      expect(requests.filter((request) => request.endsWith("/recent-comments"))).toHaveLength(2);
      expect(requests.filter((request) => request.includes("order=desc"))).toHaveLength(3);
      expect(queryClient.getQueryData([...queryKeys.issues.comments(secondRef), "recent"])).not.toMatchObject({
        comments: [{ id: "cstale" }],
        oldestCommentId: "cstale",
        latestCommentId: "cstale",
      });

      persisted.flush();
      const saved = [...storage.values.values()].join(" ");
      expect(saved).not.toContain("cstale");
      expect(saved).toContain(`c1-${firstRef}`);
      expect(saved).toContain(`c1-${secondRef}`);
      const restoredClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const restored = startPersistedQueryCache(restoredClient, {
        storage,
        buildId: `recent-refusal-switch-${direction}`,
        eventTarget: null,
      });
      persistenceCleanup.push(() => { restored.dispose(); restoredClient.clear(); });
      expect(restoredClient.getQueryData([...queryKeys.issues.comments(secondRef), "recent"])).toMatchObject({
        comments: [{ id: `c1-${secondRef}` }],
        oldestCommentId: `c1-${secondRef}`,
        latestCommentId: `c1-${secondRef}`,
        hasMore: false,
      });
      expect(restoredClient.getQueryData([...queryKeys.issues.comments(secondRef), "recent"])).not.toMatchObject({
        comments: [{ id: "cstale" }],
      });

      recoveredFirstRef = true;
      await queryClient.invalidateQueries({ queryKey: firstOptions.queryKey, exact: true, refetchType: "none" });
      const continuous = await queryClient.fetchQuery({ ...firstOptions, retry: false });
      expect(continuous.comments.map((comment) => comment.id)).toEqual([`c1-${firstRef}`, ...rows.slice(1).map((comment) => comment.id)]);
      expect(new Set(continuous.comments.map((comment) => comment.id)).size).toBe(61);
      expect(continuous).toMatchObject({ oldestCommentId: `c1-${firstRef}`, latestCommentId: "c61", hasMore: false });
      expect(requests.filter((request) => request.includes(`after=c1-${firstRef}`))).toHaveLength(1);
      expect(requests.filter((request) => request.includes("after=c51"))).toHaveLength(1);
    },
  );

  it("continues from confirmed data after a transient 503 retry", async () => {
    const issueRef = "PAP-61-retry";
    const rows = Array.from({ length: 61 }, (_, index) => ({
      id: `c${index + 1}`,
      issueId: issueRef,
      createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    vi.mocked(issuesApi.recentComments)
      .mockResolvedValueOnce({ comments: [rows[0]], oldestCommentId: "c1", latestCommentId: "c1", hasMore: false } as never)
      .mockRejectedValueOnce(new ApiError("Temporary outage", 503, {}))
      .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never);
    vi.mocked(issuesApi.listComments)
      .mockResolvedValueOnce(rows.slice(1, 51) as never)
      .mockResolvedValueOnce(rows.slice(51) as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    await queryClient.fetchQuery({ ...options, retry: false });
    await queryClient.fetchQuery({ ...options, retry: false }).catch(() => undefined);
    const result = await queryClient.fetchQuery({ ...options, retry: false });

    expect(result.comments.map((comment) => comment.id)).toEqual(rows.map((comment) => comment.id));
    expect(new Set(result.comments.map((comment) => comment.id)).size).toBe(61);
    expect(result).toMatchObject({ oldestCommentId: "c1", latestCommentId: "c61", hasMore: false });
    expect(issuesApi.listComments).toHaveBeenNthCalledWith(1, issueRef, { after: "c1", order: "asc", limit: 50 }, expect.any(Object));
    expect(issuesApi.listComments).toHaveBeenNthCalledWith(2, issueRef, { after: "c51", order: "asc", limit: 50 }, expect.any(Object));
  });

  it("keeps the previous confirmation when catch-up fails before a local update and retry", async () => {
    const issueRef = "PAP-catchup-503-local";
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    const rows = Array.from({ length: 61 }, (_, index) => ({
      id: `c${index + 1}`,
      issueId: issueRef,
      body: `body-${index + 1}`,
      createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    vi.mocked(issuesApi.recentComments)
      .mockResolvedValueOnce({ comments: rows.slice(0, 50), oldestCommentId: "c1", latestCommentId: "c50", hasMore: false } as never)
      .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never)
      .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never);
    vi.mocked(issuesApi.listComments)
      .mockRejectedValueOnce(new ApiError("Temporary outage", 503, {}))
      .mockResolvedValueOnce(rows.slice(50) as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    await queryClient.fetchQuery({ ...options, retry: false });
    await queryClient.invalidateQueries({ queryKey: options.queryKey, exact: true, refetchType: "none" });
    await queryClient.fetchQuery({ ...options, retry: false }).catch(() => undefined);

    const recentKey = options.queryKey;
    const previous = queryClient.getQueryData(recentKey) as { comments: typeof rows; oldestCommentId: string; latestCommentId: string; hasMore: boolean };
    queryClient.setQueryData(recentKey, {
      ...previous,
      comments: previous.comments.map((comment, index) => index === 0 ? { ...comment, body: "local-edit" } : comment),
    });
    const result = await queryClient.fetchQuery({ ...options, retry: false });

    expect(result.comments.map((comment) => comment.id)).toEqual(rows.map((comment) => comment.id));
    expect(new Set(result.comments.map((comment) => comment.id)).size).toBe(61);
    expect(result).toMatchObject({ oldestCommentId: "c1", latestCommentId: "c61", hasMore: false });
  });

  it("keeps the previous confirmation when catch-up is canceled before a local update and retry", async () => {
    const issueRef = "PAP-catchup-abort-local";
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    const rows = Array.from({ length: 61 }, (_, index) => ({
      id: `c${index + 1}`,
      issueId: issueRef,
      body: `body-${index + 1}`,
      createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    const controller = new AbortController();
    vi.mocked(issuesApi.recentComments)
      .mockResolvedValueOnce({ comments: rows.slice(0, 50), oldestCommentId: "c1", latestCommentId: "c50", hasMore: false } as never)
      .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never)
      .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never);
    vi.mocked(issuesApi.listComments)
      .mockImplementationOnce(async () => {
        controller.abort();
        return rows.slice(50) as never;
      })
      .mockResolvedValueOnce(rows.slice(50) as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    await queryClient.fetchQuery({ ...options, retry: false });
    await expect(options.queryFn({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    const recentKey = options.queryKey;
    const previous = queryClient.getQueryData(recentKey) as { comments: typeof rows; oldestCommentId: string; latestCommentId: string; hasMore: boolean };
    queryClient.setQueryData(recentKey, {
      ...previous,
      comments: previous.comments.map((comment, index) => index === 0 ? { ...comment, body: "local-edit" } : comment),
    });
    const result = await queryClient.fetchQuery({ ...options, retry: false });

    expect(result.comments.map((comment) => comment.id)).toEqual(rows.map((comment) => comment.id));
    expect(new Set(result.comments.map((comment) => comment.id)).size).toBe(61);
    expect(result).toMatchObject({ oldestCommentId: "c1", latestCommentId: "c61", hasMore: false });
  });

  it("extends an already confirmed 61-comment window to 62 comments", async () => {
    const issueRef = "PAP-confirmed-window-62";
    const rows = Array.from({ length: 62 }, (_, index) => ({
      id: `c${index + 1}`,
      issueId: issueRef,
      createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    vi.mocked(issuesApi.recentComments)
      .mockResolvedValueOnce({ comments: rows.slice(0, 61), oldestCommentId: "c1", latestCommentId: "c61", hasMore: false } as never)
      .mockResolvedValueOnce({ comments: rows.slice(12), oldestCommentId: "c13", latestCommentId: "c62", hasMore: true } as never);
    vi.mocked(issuesApi.listComments).mockResolvedValueOnce([rows[61]] as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    await queryClient.fetchQuery({ ...options, retry: false });
    await queryClient.invalidateQueries({ queryKey: options.queryKey, exact: true });
    const result = await queryClient.fetchQuery({ ...options, retry: false });

    expect(result.comments.map((comment) => comment.id)).toEqual(rows.map((comment) => comment.id));
    expect(new Set(result.comments.map((comment) => comment.id)).size).toBe(62);
    expect(result).toMatchObject({ oldestCommentId: "c1", latestCommentId: "c62", hasMore: false });
    expect(issuesApi.listComments).toHaveBeenCalledWith(issueRef, { after: "c61", order: "asc", limit: 50 }, expect.any(Object));
  });

  it.each([401, 403, 404])("does not mix stale alias bootstrap data into the first read after a related %i refusal", async (status) => {
    const issueId = "22222222-2222-4222-8222-222222222222";
    const issueRef = "PAP-refusal-alias-first-read";
    const companyId = "company-first-read";
    const issue = { id: issueId, identifier: issueRef, companyId, title: "Synthetic", status: "todo", priority: "medium", createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01") };
    const old = { comments: [{ id: "old-bootstrap", issueId, createdAt: new Date("2026-01-01") }], oldestCommentId: "old-bootstrap", latestCommentId: "old-bootstrap", hasMore: false };
    const fresh = { comments: [{ id: "fresh", issueId, createdAt: new Date("2026-01-02") }], oldestCommentId: "fresh", latestCommentId: "fresh", hasMore: false };
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    queryClient.setQueryData(queryKeys.companies.list("alice"), { companies: [{ id: companyId, name: "Synthetic" }] });
    queryClient.setQueryData([...queryKeys.issues.detail(issueId), "core"], issue);
    queryClient.setQueryData(queryKeys.issues.detail(issueRef), { id: issueId, identifier: issueRef });
    await queryClient.fetchQuery({
      queryKey: queryKeys.issues.comments(issueId),
      queryFn: async () => { throw new ApiError("Denied", status, {}); },
      retry: false,
    }).catch(() => undefined);
    vi.mocked(issuesApi.chatBootstrap).mockResolvedValue({ items: [{ ref: issueId, issue, recentComments: old }] } as never);
    await loadIssueChatBootstraps(queryClient, companyId, [{ id: issueId, identifier: issueRef }]);
    // The bootstrap registry still knows both aliases, but the identifier
    // Query did not exist when the refusal arrived.
    queryClient.removeQueries({ queryKey: [...queryKeys.issues.comments(issueRef), "recent"], exact: true });
    vi.mocked(issuesApi.recentComments).mockResolvedValue(fresh as never);

    const result = await queryClient.fetchQuery({
      ...getIssueRecentCommentsQueryOptions(queryClient, issueRef),
      retry: false,
    });

    expect(result.comments.map((comment) => comment.id)).toEqual(["fresh"]);
    expect(result).toMatchObject({ oldestCommentId: "fresh", latestCommentId: "fresh", hasMore: false });
    expect(issuesApi.recentComments).toHaveBeenCalledOnce();
  });

  it.each(["identical local write", "content update with the same window"] as const)(
    "keeps the confirmed cursor after an %s",
    async (localChange) => {
      const issueRef = `PAP-local-${localChange.replaceAll(" ", "-")}`;
      queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
      const rows = Array.from({ length: 61 }, (_, index) => ({
        id: `c${index + 1}`,
        issueId: issueRef,
        body: `body-${index + 1}`,
        createdAt: new Date(Date.UTC(2026, 0, index + 1)),
      }));
      const recentKey = [...queryKeys.issues.comments(issueRef), "recent"];
      vi.mocked(issuesApi.recentComments)
        .mockResolvedValueOnce({ comments: rows.slice(0, 1), oldestCommentId: "c1", latestCommentId: "c1", hasMore: false } as never)
        .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never);
      vi.mocked(issuesApi.listComments).mockResolvedValueOnce(rows.slice(1, 51) as never).mockResolvedValueOnce(rows.slice(51) as never);

      const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
      await queryClient.fetchQuery({ ...options, retry: false });
      const window = queryClient.getQueryData(recentKey) as {
        comments: typeof rows;
        oldestCommentId: string;
        latestCommentId: string;
        hasMore: boolean;
      };
      if (localChange === "content update with the same window") {
        queryClient.setQueryData(recentKey, {
          ...window,
          comments: window.comments.map((comment, index) => index === 0 ? { ...comment, body: "locally-updated" } : comment),
        });
      } else {
        queryClient.setQueryData(recentKey, window);
      }

      await queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueRef), exact: false, refetchType: "none" });
      const result = await queryClient.fetchQuery({ ...options, retry: false });

      expect(result.comments.map((comment) => comment.id)).toEqual(rows.map((comment) => comment.id));
      expect(result).toMatchObject({ oldestCommentId: "c1", latestCommentId: "c61", hasMore: false });
      expect(issuesApi.listComments).toHaveBeenCalledWith(issueRef, { after: "c1", order: "asc", limit: 50 }, expect.any(Object));
    },
  );

  it("keeps the accepted window after prefix invalidation when a sibling query retains its refusal", async () => {
    const issueRef = "PAP-group-invalidation";
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    const rows = Array.from({ length: 61 }, (_, index) => ({
      id: `c${index + 1}`,
      issueId: issueRef,
      createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    const persisted = startPersistedQueryCache(queryClient, {
      storage: new MemoryStorage(),
      buildId: "recent-prefix-invalidation",
      eventTarget: null,
      debounceMs: 100_000,
    });
    persistenceCleanup.push(() => { persisted.dispose(); queryClient.clear(); });
    const pagesKey = queryKeys.issues.comments(issueRef);
    queryClient.setQueryData(pagesKey, { pages: [[{ id: "old-page", issueId: issueRef }]], pageParams: [null] });
    const pagesQuery = queryClient.getQueryCache().find({ queryKey: pagesKey, exact: true })!;
    await queryClient.fetchQuery({
      queryKey: queryKeys.issues.earlierComments(issueRef),
      queryFn: async () => { throw new ApiError("Forbidden", 403, {}); },
      retry: false,
    }).catch(() => undefined);
    expect(queryClient.getQueryState(pagesKey)).toMatchObject({ status: "error", error: { status: 403 } });
    expect(pagesQuery.state.isInvalidated).toBe(false);
    vi.mocked(issuesApi.recentComments)
      .mockResolvedValueOnce({ comments: rows, oldestCommentId: "c1", latestCommentId: "c61", hasMore: false } as never)
      .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never);

    const accepted = await queryClient.fetchQuery({ ...options, retry: false });
    expect(accepted.comments).toHaveLength(61);

    await queryClient.invalidateQueries({ queryKey: ["issues", "comments"], exact: false, refetchType: "none" });
    const result = await queryClient.fetchQuery({ ...options, retry: false });

    expect(result.comments.map((comment) => comment.id)).toEqual(rows.map((comment) => comment.id));
    expect(new Set(result.comments.map((comment) => comment.id)).size).toBe(61);
    expect(result).toMatchObject({ oldestCommentId: "c1", latestCommentId: "c61", hasMore: false });
    expect(issuesApi.listComments).not.toHaveBeenCalled();
    expect(queryClient.getQueryState(pagesKey)).toMatchObject({
      status: "error", error: { status: 403 },
    });
    expect(queryClient.getQueryState(options.queryKey)?.status).toBe("success");
  });

  it("does not treat locally populated recent data as a confirmed network window", async () => {
    const issueRef = "PAP-unconfirmed-local";
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    const localRow = { id: "local", issueId: issueRef, createdAt: new Date("2026-01-01") };
    const freshRow = { id: "fresh", issueId: issueRef, createdAt: new Date("2026-01-02") };
    const recentKey = [...queryKeys.issues.comments(issueRef), "recent"];
    queryClient.setQueryData(recentKey, {
      comments: [localRow], oldestCommentId: "local", latestCommentId: "local", hasMore: false,
    });
    vi.mocked(issuesApi.recentComments).mockResolvedValue({
      comments: [freshRow], oldestCommentId: "fresh", latestCommentId: "fresh", hasMore: false,
    } as never);
    vi.mocked(issuesApi.listComments).mockResolvedValue([] as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    const result = await options.queryFn({ signal: new AbortController().signal });

    expect(issuesApi.recentComments).toHaveBeenCalledOnce();
    expect(issuesApi.listComments).not.toHaveBeenCalled();
    expect(result.comments.map((comment) => comment.id)).toEqual(["fresh"]);
  });

  it("confirms an alias only for the ref whose recent query completed", async () => {
    const issueId = "11111111-1111-4111-8111-111111111111";
    const issueRef = "PAP-alias-confirmation";
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    const recent = { comments: [{ id: "c1", issueId, createdAt: new Date("2026-01-01") }], oldestCommentId: "c1", latestCommentId: "c1", hasMore: false };
    queryClient.setQueryData(queryKeys.issues.detail(issueRef), { id: issueId, identifier: issueRef });
    vi.mocked(issuesApi.recentComments).mockResolvedValue(recent as never);

    const refOptions = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    await queryClient.fetchQuery({ ...refOptions, retry: false });
    expect(queryClient.getQueryData([...queryKeys.issues.comments(issueId), "recent"])).toBeUndefined();

    const idOptions = getIssueRecentCommentsQueryOptions(queryClient, issueId);
    await queryClient.fetchQuery({ ...idOptions, retry: false });
    expect(issuesApi.recentComments).toHaveBeenCalledTimes(2);
  });

  it("keeps a refusal scoped to its ref so another recent read cannot revive bootstrap data", async () => {
    const issueId = "11111111-1111-4111-8111-111111111111";
    const issueRef = "PAP-bootstrap-alias";
    const companyId = "company-1";
    const issue = {
      id: issueId,
      identifier: issueRef,
      companyId,
      title: "Synthetic task",
      status: "todo",
      priority: "medium",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    const oldBootstrap = {
      comments: [{ id: "old-bootstrap", issueId, createdAt: new Date("2026-01-01T00:00:00.000Z") }],
      oldestCommentId: "old-bootstrap",
      latestCommentId: "old-bootstrap",
      hasMore: false,
    };
    const storage = new MemoryStorage();
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    queryClient.setQueryData(queryKeys.companies.list("alice"), { companies: [{ id: companyId, name: "Synthetic" }] });
    const persisted = startPersistedQueryCache(queryClient, {
      storage,
      buildId: "recent-ref-isolation",
      eventTarget: null,
      debounceMs: 100_000,
    });
    await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(issueId), "core"], queryFn: async () => issue });
    persistenceCleanup.push(() => { persisted.dispose(); queryClient.clear(); });
    vi.mocked(issuesApi.chatBootstrap).mockResolvedValue({
      items: [{ ref: issueId, issue, recentComments: oldBootstrap }],
    } as never);
    await loadIssueChatBootstraps(queryClient, companyId, [{ id: issueId, identifier: issueRef }]);
    persisted.flush();
    expect(queryClient.getQueryData([...queryKeys.issues.comments(issueId), "recent"])).toMatchObject({ comments: [{ id: "old-bootstrap" }] });
    expect(queryClient.getQueryData([...queryKeys.issues.comments(issueRef), "recent"])).toMatchObject({ comments: [{ id: "old-bootstrap" }] });

    // A normal cold query may still consume the settled bootstrap answer.
    const coldOptions = getIssueRecentCommentsQueryOptions(queryClient, issueId);
    queryClient.removeQueries({ queryKey: [...queryKeys.issues.comments(issueId), "recent"], exact: true });
    queryClient.removeQueries({ queryKey: [...queryKeys.issues.comments(issueRef), "recent"], exact: true });
    const cold = await queryClient.fetchQuery({ ...coldOptions, retry: false });
    expect(cold.comments.map((comment) => comment.id)).toEqual(["old-bootstrap"]);
    expect(issuesApi.recentComments).not.toHaveBeenCalled();

    vi.mocked(issuesApi.listComments).mockRejectedValueOnce(new ApiError("Forbidden", 403, {}));
    await queryClient.fetchQuery({
      queryKey: queryKeys.issues.comments(issueRef),
      queryFn: () => issuesApi.listComments(issueRef, { after: "R", order: "desc", limit: 50 }),
      retry: false,
    }).catch(() => undefined);
    for (const ref of [issueId, issueRef]) {
      expect(queryClient.getQueryData([...queryKeys.issues.comments(ref), "recent"])).toBeUndefined();
    }
    expect(queryClient.getQueryState(queryKeys.issues.comments(issueRef))).toMatchObject({
      status: "error", error: { status: 403 },
    });

    const freshById = { comments: [{ id: "fresh-id", issueId, createdAt: new Date("2026-01-03T00:00:00.000Z") }], oldestCommentId: "fresh-id", latestCommentId: "fresh-id", hasMore: false };
    const freshByIdentifier = { comments: [{ id: "fresh-identifier", issueId, createdAt: new Date("2026-01-04T00:00:00.000Z") }], oldestCommentId: "fresh-identifier", latestCommentId: "fresh-identifier", hasMore: false };
    vi.mocked(issuesApi.recentComments).mockResolvedValueOnce(freshById as never).mockResolvedValueOnce(freshByIdentifier as never);
    const byId = await queryClient.fetchQuery({ ...getIssueRecentCommentsQueryOptions(queryClient, issueId), retry: false });
    const byIdentifier = await queryClient.fetchQuery({ ...getIssueRecentCommentsQueryOptions(queryClient, issueRef), retry: false });

    expect(byId.comments.map((comment) => comment.id)).toEqual(["fresh-id"]);
    expect(byIdentifier.comments.map((comment) => comment.id)).toEqual(["fresh-identifier"]);
    expect(issuesApi.recentComments).toHaveBeenCalledTimes(2);
    expect(issuesApi.chatBootstrap).toHaveBeenCalledOnce();
    expect(queryClient.getQueryState(queryKeys.issues.comments(issueRef))).toMatchObject({ status: "error", error: { status: 403 } });
    expect(queryClient.getQueryData([...queryKeys.issues.comments(issueId), "recent"])).toMatchObject({ comments: [{ id: "fresh-id" }] });
    expect(queryClient.getQueryData([...queryKeys.issues.comments(issueRef), "recent"])).toMatchObject({ comments: [{ id: "fresh-identifier" }] });

    persisted.flush();
    const saved = [...storage.values.values()].join(" ");
    expect(saved).toContain("fresh-id");
    expect(saved).toContain("fresh-identifier");
    expect(saved).not.toContain("old-bootstrap");
    const restoredClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const restored = startPersistedQueryCache(restoredClient, { storage, buildId: "recent-ref-isolation", eventTarget: null });
    persistenceCleanup.push(() => { restored.dispose(); restoredClient.clear(); });
    expect(restoredClient.getQueryData([...queryKeys.issues.comments(issueId), "recent"])).toMatchObject({ comments: [{ id: "fresh-id" }] });
    expect(restoredClient.getQueryData([...queryKeys.issues.comments(issueRef), "recent"])).toMatchObject({ comments: [{ id: "fresh-identifier" }] });
    expect([...storage.values.values()].join(" ")).not.toContain("old-bootstrap");
  });

  it.each(["owner change", "query removal"] as const)("drops recent confirmation after %s", async (change) => {
    const issueRef = `PAP-confirmation-${change.replaceAll(" ", "-")}`;
    const rows = Array.from({ length: 61 }, (_, index) => ({
      id: `c${index + 1}`,
      issueId: issueRef,
      createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    }));
    vi.mocked(issuesApi.recentComments)
      .mockResolvedValueOnce({ comments: [rows[0]], oldestCommentId: "c1", latestCommentId: "c1", hasMore: false } as never)
      .mockResolvedValueOnce({ comments: rows.slice(11), oldestCommentId: "c12", latestCommentId: "c61", hasMore: true } as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    await queryClient.fetchQuery({ ...options, retry: false });
    if (change === "owner change") queryClient.setQueryData(queryKeys.auth.session, { user: { id: "new-owner" } });
    else queryClient.removeQueries({ queryKey: options.queryKey, exact: true });
    await queryClient.invalidateQueries({ queryKey: options.queryKey, exact: true });

    const result = await queryClient.fetchQuery({ ...options, retry: false });
    expect(result.comments.map((comment) => comment.id)).toEqual(rows.slice(11).map((comment) => comment.id));
    expect(issuesApi.listComments).not.toHaveBeenCalled();
  });

  it("replaces an errored recent cache with the fresh permitted fallback window", async () => {
    const issueRef = "PAP-1";
    const recentKey = [...queryKeys.issues.comments(issueRef), "recent"];
    queryClient.setQueryData(recentKey, {
      comments: [
        { id: "stale", issueId: "issue-1", createdAt: new Date("2026-01-01") },
        { id: "latest", issueId: "issue-1", createdAt: new Date("2026-01-02") },
      ],
      oldestCommentId: "stale",
      latestCommentId: "latest",
      hasMore: true,
    });
    await queryClient.fetchQuery({
      queryKey: recentKey,
      queryFn: async () => { throw new ApiError("Forbidden", 403, {}); },
      retry: false,
    }).catch(() => {});

    vi.mocked(issuesApi.recentComments).mockRejectedValue(new ApiError("Forbidden", 403, {}));
    vi.mocked(issuesApi.listComments).mockResolvedValue([
      { id: "latest", issueId: "issue-1", createdAt: new Date("2026-01-02") },
    ] as never);

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    const result = await options.queryFn({ signal: new AbortController().signal });

    expect(result.comments.map((comment) => comment.id)).toEqual(["latest"]);
    expect(result.oldestCommentId).toBe("latest");
    expect(issuesApi.listComments).toHaveBeenCalledOnce();
    expect(issuesApi.listComments).toHaveBeenCalledWith(issueRef, { order: "desc", limit: 50 }, expect.any(Object));
  });

  it.each([
    { fallbackStatus: 200, oldAFirst: true },
    { fallbackStatus: 200, oldAFirst: false },
    { fallbackStatus: 403, oldAFirst: true },
    { fallbackStatus: 403, oldAFirst: false },
  ])("reads a fresh fallback independently of a pre-denial prefetch and stale bootstrap ($fallbackStatus, old A first: $oldAFirst)", async ({ fallbackStatus, oldAFirst }) => {
    const issueRef = "11111111-1111-4111-8111-111111111111";
    const issueIdentifier = "PAP-1";
    const companyId = "company-1";
    const issue = {
      id: issueRef,
      identifier: issueIdentifier,
      companyId,
      title: "Synthetic task",
      status: "todo",
      priority: "medium",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    const staleComments = [
      { id: "old-bootstrap", issueId: issueRef, createdAt: new Date("2026-01-01T00:00:00.000Z") },
    ];
    const freshComments = [
      { id: "fresh-latest", issueId: issueRef, createdAt: new Date("2026-01-03T00:00:00.000Z") },
      { id: "fresh-first", issueId: issueRef, createdAt: new Date("2026-01-02T00:00:00.000Z") },
    ];
    const staleWindow = {
      comments: staleComments,
      oldestCommentId: "old-bootstrap",
      latestCommentId: "old-bootstrap",
      hasMore: false,
    };
    const storage = new MemoryStorage();
    queryClient.setQueryData(queryKeys.auth.session, { user: { id: "alice" } });
    queryClient.setQueryData(queryKeys.companies.list("alice"), { companies: [{ id: companyId, name: "Synthetic" }] });
    const persisted = startPersistedQueryCache(queryClient, {
      storage,
      buildId: "recent-regression",
      eventTarget: null,
      debounceMs: 100_000,
    });
    await queryClient.fetchQuery({ queryKey: [...queryKeys.issues.detail(issueRef), "core"], queryFn: async () => issue });
    persistenceCleanup.push(() => { persisted.dispose(); queryClient.clear(); });

    vi.mocked(issuesApi.chatBootstrap).mockResolvedValue({
      items: [{ ref: issueRef, issue, recentComments: staleWindow }],
    } as never);
    await loadIssueChatBootstraps(queryClient, companyId, [{ id: issueRef, identifier: issueIdentifier }]);
    persisted.flush();

    const pagesKey = queryKeys.issues.comments(issueRef);
    const oldPages = { pages: [[{ id: "old-page", issueId: issueRef }]], pageParams: [null] };
    queryClient.setQueryData(pagesKey, oldPages, { updatedAt: Date.now() - 60_000 });
    queryClient.setQueryData(queryKeys.issues.comments(issueIdentifier), oldPages, { updatedAt: Date.now() - 60_000 });

    const actualIssuesApi = await vi.importActual<typeof import("@/api/issues")>("@/api/issues");
    const requests: Array<{ pathname: string; searchParams: URLSearchParams }> = [];
    let resolveOldPrefetch!: (response: Response) => void;
    const oldPrefetchResponse = new Promise<Response>((resolve) => { resolveOldPrefetch = resolve; });
    let resolveFreshFallback!: (response: Response) => void;
    const freshFallbackResponse = new Promise<Response>((resolve) => { resolveFreshFallback = resolve; });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
    let taskListReads = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://paperclip.test");
      requests.push({ pathname: url.pathname, searchParams: url.searchParams });
      if (url.pathname.endsWith("/recent-comments")) return Promise.resolve(json({ message: "Forbidden" }, 403));
      if (!url.pathname.endsWith("/comments")) return Promise.resolve(json({ message: "Not found" }, 404));
      if (url.searchParams.get("after") === "r-cursor") return Promise.resolve(json({ message: "Forbidden" }, 403));
      if (url.searchParams.get("order") === "desc" && url.searchParams.get("limit") === "50") {
        taskListReads += 1;
        return taskListReads === 1 ? oldPrefetchResponse : freshFallbackResponse;
      }
      return Promise.resolve(json({ message: "Not found" }, 404));
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(issuesApi.recentComments).mockImplementation((ref, options) =>
      actualIssuesApi.issuesApi.recentComments(ref, options));
    vi.mocked(issuesApi.listComments).mockImplementation((ref, filters, options) =>
      actualIssuesApi.issuesApi.listComments(ref, filters, options));

    const oldPrefetch = prefetchIssueComments(queryClient, issueRef).catch(() => undefined);
    await vi.waitFor(() => expect(taskListReads).toBe(1));

    await queryClient.fetchQuery({
      queryKey: queryKeys.issues.comments(issueIdentifier),
      queryFn: () => issuesApi.listComments(issueIdentifier, { after: "r-cursor", order: "asc", limit: 50 }),
      retry: false,
    }).catch(() => undefined);

    for (const ref of [issueRef, issueIdentifier]) {
      expect(queryClient.getQueryData([...queryKeys.issues.comments(ref), "recent"])).toBeUndefined();
      expect(queryClient.getQueryData(queryKeys.issues.comments(ref))).toBeUndefined();
      expect(queryClient.getQueryState(queryKeys.issues.comments(ref))).toMatchObject({
        status: "error", fetchStatus: "idle", error: { status: 403 },
      });
    }

    const options = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
    const freshRead = queryClient.fetchQuery({ ...options, retry: false });
    let result: Awaited<typeof freshRead> | undefined;
    let readError: unknown;
    const observedFreshRead = freshRead.then((value) => { result = value; }, (error: unknown) => { readError = error; });
    await vi.waitFor(() => expect(taskListReads).toBe(2));
    const oldAResponse = json([{ id: "old-A", issueId: issueRef, createdAt: new Date("2026-01-01T00:00:00.000Z") }]);
    const freshFallback = fallbackStatus === 200 ? json(freshComments) : json({ message: "Forbidden" }, 403);
    if (oldAFirst) {
      resolveOldPrefetch(oldAResponse);
      await oldPrefetch;
      resolveFreshFallback(freshFallback);
      await observedFreshRead;
    } else {
      resolveFreshFallback(freshFallback);
      await observedFreshRead;
      resolveOldPrefetch(oldAResponse);
      await oldPrefetch;
    }

    expect(requests.filter((request) => request.pathname.endsWith("/recent-comments"))).toHaveLength(1);
    expect(requests.filter((request) => request.pathname.endsWith("/comments"))).toHaveLength(3);
    expect(taskListReads).toBe(2);
    expect(requests.filter((request) => request.pathname.endsWith("/comments") && request.searchParams.get("order") === "desc"))
      .toHaveLength(2);
    expect(requests.filter((request) => request.pathname.endsWith("/comments") && request.searchParams.get("after") === "r-cursor"))
      .toHaveLength(1);

    if (fallbackStatus === 200) {
      expect(readError).toBeUndefined();
      expect(result?.comments.map((comment) => comment.id)).toEqual(["fresh-first", "fresh-latest"]);
      expect(result?.oldestCommentId).toBe("fresh-first");
      expect(result?.latestCommentId).toBe("fresh-latest");
      expect(queryClient.getQueryData([...queryKeys.issues.comments(issueRef), "recent"])).toMatchObject({
        comments: [{ id: "fresh-first" }, { id: "fresh-latest" }],
        oldestCommentId: "fresh-first",
        latestCommentId: "fresh-latest",
      });
    } else {
      expect(readError).toMatchObject({ status: 403 });
      expect(result).toBeUndefined();
      expect(queryClient.getQueryState([...queryKeys.issues.comments(issueRef), "recent"])).toMatchObject({
        status: "error", fetchStatus: "idle", error: { status: 403 },
      });
      expect(queryClient.getQueryData([...queryKeys.issues.comments(issueRef), "recent"])).toBeUndefined();
    }
    expect(queryClient.getQueryState([...queryKeys.issues.comments(issueRef), "recent"])?.status)
      .toBe(fallbackStatus === 200 ? "success" : "error");
    for (const ref of [issueRef, issueIdentifier]) {
      expect(queryClient.getQueryState(queryKeys.issues.comments(ref))?.status).toBe("error");
    }

    persisted.flush();
    const saved = [...storage.values.values()].join(" ");
    if (fallbackStatus === 200) expect(saved).toContain("fresh-first");
    expect(saved).not.toMatch(/old-bootstrap|old-page|old-A/);

    const restoredClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const restored = startPersistedQueryCache(restoredClient, {
      storage,
      buildId: "recent-regression",
      eventTarget: null,
    });
    persistenceCleanup.push(() => { restored.dispose(); restoredClient.clear(); });
    if (fallbackStatus === 200) {
      expect(restoredClient.getQueryData([...queryKeys.issues.comments(issueRef), "recent"])).toMatchObject({
        comments: [{ id: "fresh-first" }, { id: "fresh-latest" }],
        oldestCommentId: "fresh-first",
        latestCommentId: "fresh-latest",
      });
    } else {
      expect(restoredClient.getQueryData([...queryKeys.issues.comments(issueRef), "recent"])).toBeUndefined();
    }
    expect(restoredClient.getQueryData([...queryKeys.issues.comments(issueIdentifier), "recent"])).toBeUndefined();
    expect([...storage.values.values()].join(" ")).not.toMatch(/old-bootstrap|old-page|old-A/);
  });
});

describe("issueCommentCollectionHasError", () => {
  it("uses only the active collection status, including with a failed linked lookup", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const issueRef = "ABC-1";
    const recentKey = [...queryKeys.issues.comments(issueRef), "recent"];
    const linkedKey = [...queryKeys.issues.comments(issueRef), "linked", "comment-1"];
    const availableWindow = { comments: [{ id: "comment-2" }], latestCommentId: "comment-2" };
    client.setQueryData(recentKey, availableWindow);
    for (const status of [403, 404]) {
      await client.fetchQuery({
        queryKey: linkedKey,
        queryFn: async () => { throw new ApiError("Linked comment unavailable", status, {}); },
        retry: false,
      }).catch(() => {});
      expect(client.getQueryData(recentKey)).toEqual(availableWindow);
      expect(issueCommentCollectionHasError(false, false, false)).toBe(false);
    }
    expect(issueCommentCollectionHasError(true, true, false)).toBe(true);
    expect(issueCommentCollectionHasError(false, false, true)).toBe(true);
    client.clear();
  });
});

import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";
import type { IssueComment, IssueRecentComments } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
import { classifyError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { readFromIssueChatBootstrap } from "./issue-chat-bootstrap";
import { getKnownIssueHistoryAliases, hasRecordedHistoryRefusal } from "./persisted-query-cache";
import { queryKeys } from "./queryKeys";
import { ISSUE_COMMENT_PAGE_SIZE } from "@/lib/optimistic-issue-comments";

type RecentReadAuthority = {
  confirmed: WeakMap<Query, string | null | undefined>;
  confirmedRefusalEpoch: WeakMap<Query, number>;
  confirmedWindow: WeakMap<Query, string>;
  denied: WeakSet<Query>;
  refusalEpochByRef: Map<string, number>;
  owner: string | null | undefined;
};

const recentReadAuthorities = new WeakMap<QueryClient, RecentReadAuthority>();
const recentReadAuthoritySubscriptions = new WeakMap<QueryClient, () => void>();

function isHistoryCollectionKey(key: QueryKey): boolean {
  return key[0] === "issues" && key[1] === "comments" && typeof key[2] === "string"
    && (key.length === 3 || (key.length === 4 && (key[3] === "recent" || key[3] === "earlier")));
}

function isFinalReadRefusal(error: unknown): boolean {
  return ["auth", "forbidden", "not_found"].includes(classifyError(error));
}

function recentWindowSignature(data: unknown): string | undefined {
  if (!data || typeof data !== "object" || !("comments" in data) || !Array.isArray(data.comments)) return undefined;
  const window = data as Partial<IssueRecentComments>;
  const comments = (data as { comments: IssueComment[] }).comments;
  return JSON.stringify({
    ids: comments.map((comment) => comment.id),
    oldestCommentId: window.oldestCommentId,
    latestCommentId: window.latestCommentId,
    hasMore: window.hasMore,
  });
}

function currentOwner(queryClient: QueryClient): string | null | undefined {
  const session = queryClient.getQueryData<{ user?: { id?: unknown } | null } | null>(queryKeys.auth.session);
  if (session === undefined) return undefined;
  return typeof session?.user?.id === "string" ? session.user.id : null;
}

function ensureRecentReadAuthority(queryClient: QueryClient): RecentReadAuthority {
  let authority = recentReadAuthorities.get(queryClient);
  if (!authority) {
    authority = {
      confirmed: new WeakMap(),
      confirmedRefusalEpoch: new WeakMap(),
      confirmedWindow: new WeakMap(),
      denied: new WeakSet(),
      refusalEpochByRef: new Map(),
      owner: currentOwner(queryClient),
    };
    recentReadAuthorities.set(queryClient, authority);
    for (const query of queryClient.getQueryCache().getAll()) {
      if (isHistoryCollectionKey(query.queryKey) && query.state.status === "error" && isFinalReadRefusal(query.state.error)) {
        authority.denied.add(query);
        recordFinalHistoryRefusal(queryClient, authority, String(query.queryKey[2]));
      }
    }
  }
  if (!recentReadAuthoritySubscriptions.has(queryClient)) {
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "removed") {
        authority!.confirmed.delete(event.query);
        authority!.confirmedRefusalEpoch.delete(event.query);
        authority!.confirmedWindow.delete(event.query);
        authority!.denied.delete(event.query);
        return;
      }
      if (event.type !== "updated") return;
      if (event.query.queryKey[0] === "auth" && event.query.queryKey[1] === "session"
        && event.action.type === "success") {
        const nextOwner = currentOwner(queryClient);
        if (nextOwner !== authority!.owner) {
          for (const query of queryClient.getQueryCache().getAll()) {
            authority!.confirmed.delete(query);
            authority!.confirmedRefusalEpoch.delete(query);
            authority!.confirmedWindow.delete(query);
            authority!.denied.delete(query);
          }
          authority!.refusalEpochByRef.clear();
          authority!.owner = nextOwner;
        }
        return;
      }
      if (!isHistoryCollectionKey(event.query.queryKey)) return;
      if (event.action.type === "success" && event.action.manual) {
        // A local edit may refresh comment bodies without changing the window
        // whose cursor was confirmed by the network. Keep that authority only
        // while the same ordered IDs and boundary cursors remain in place.
        const previous = authority!.confirmedWindow.get(event.query);
        const next = recentWindowSignature(event.query.state.data);
        if (!authority!.confirmed.has(event.query) || previous === undefined || next !== previous) {
          authority!.confirmed.delete(event.query);
          authority!.confirmedRefusalEpoch.delete(event.query);
          authority!.confirmedWindow.delete(event.query);
        }
        return;
      }
      if (event.action.type === "success") {
        const signature = recentWindowSignature(event.query.state.data);
        if (signature !== undefined) authority!.confirmedWindow.set(event.query, signature);
      }
      if (event.action.type === "error"
        && event.query.state.status === "error" && isFinalReadRefusal(event.query.state.error)) {
        authority!.confirmed.delete(event.query);
        authority!.confirmedRefusalEpoch.delete(event.query);
        authority!.confirmedWindow.delete(event.query);
        authority!.denied.add(event.query);
        recordFinalHistoryRefusal(queryClient, authority!, String(event.query.queryKey[2]));
      }
      if (event.action.type === "setState"
        && event.query.state.status === "error" && isFinalReadRefusal(event.query.state.error)) {
        authority!.confirmed.delete(event.query);
        authority!.confirmedRefusalEpoch.delete(event.query);
        authority!.confirmedWindow.delete(event.query);
        authority!.denied.add(event.query);
      }
      if (event.query.state.data === undefined) {
        authority!.confirmed.delete(event.query);
        authority!.confirmedRefusalEpoch.delete(event.query);
        authority!.confirmedWindow.delete(event.query);
      }
    });
    recentReadAuthoritySubscriptions.set(queryClient, unsubscribe);
  }
  return authority;
}

function relatedIssueRefs(queryClient: QueryClient, issueRef: string): Set<string> {
  const lowerRef = issueRef.toLowerCase();
  const relatedRefs = new Set([lowerRef]);
  for (const alias of getKnownIssueHistoryAliases(queryClient, lowerRef)) {
    relatedRefs.add(alias.toLowerCase());
  }
  // A task can be read through either its UUID or identifier. Denial may be
  // observed before the other alias has a Query, so use the cached detail
  // projection to keep the refusal scoped to the same task across aliases.
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.queryKey[0] !== "issues" || query.queryKey[1] !== "detail") continue;
    const issue = query.state.data as { id?: unknown; identifier?: unknown } | undefined;
    if (!issue || typeof issue.id !== "string" || typeof issue.identifier !== "string") continue;
    if (issue.id.toLowerCase() === lowerRef || issue.identifier.toLowerCase() === lowerRef) {
      relatedRefs.add(issue.id.toLowerCase());
      relatedRefs.add(issue.identifier.toLowerCase());
    }
  }
  return relatedRefs;
}

function currentRefusalEpoch(queryClient: QueryClient, authority: RecentReadAuthority, issueRef: string): number {
  return Math.max(0, ...[...relatedIssueRefs(queryClient, issueRef)].map((ref) => authority.refusalEpochByRef.get(ref) ?? 0));
}

function recordFinalHistoryRefusal(queryClient: QueryClient, authority: RecentReadAuthority, issueRef: string) {
  const refs = relatedIssueRefs(queryClient, issueRef);
  const nextEpoch = Math.max(0, ...[...refs].map((ref) => authority.refusalEpochByRef.get(ref) ?? 0)) + 1;
  for (const ref of refs) authority.refusalEpochByRef.set(ref, nextEpoch);
}

function hasFinalHistoryRefusal(queryClient: QueryClient, issueRef: string): boolean {
  const authority = ensureRecentReadAuthority(queryClient);
  return currentRefusalEpoch(queryClient, authority, issueRef) > 0 || hasRecordedHistoryRefusal(queryClient, issueRef);
}

function hasConfirmedRecentNetworkRead(queryClient: QueryClient, issueRef: string): boolean {
  const authority = ensureRecentReadAuthority(queryClient);
  const query = queryClient.getQueryCache().find({ queryKey: [...queryKeys.issues.comments(issueRef), "recent"], exact: true });
  return Boolean(query && query.state.data !== undefined
    && authority.confirmed.has(query)
    && authority.confirmed.get(query) === currentOwner(queryClient)
    && authority.confirmedRefusalEpoch.get(query) === currentRefusalEpoch(queryClient, authority, issueRef));
}

function markRecentNetworkRead(
  queryClient: QueryClient,
  issueRef: string,
  expectedQuery: Query | undefined,
  expectedOwner: string | null | undefined,
  window: IssueRecentComments,
) {
  const authority = ensureRecentReadAuthority(queryClient);
  const query = queryClient.getQueryCache().find({ queryKey: [...queryKeys.issues.comments(issueRef), "recent"], exact: true });
  if (!query || query !== expectedQuery || currentOwner(queryClient) !== expectedOwner) return;
  authority.confirmed.set(query, expectedOwner);
  authority.confirmedRefusalEpoch.set(query, currentRefusalEpoch(queryClient, authority, issueRef));
  const signature = recentWindowSignature(window);
  if (signature !== undefined) authority.confirmedWindow.set(query, signature);
}

async function readRecentComments(issueRef: string, signal: AbortSignal): Promise<IssueRecentComments> {
  try {
    return await issuesApi.recentComments(issueRef, { signal });
  } catch (error) {
    // Some roles may read the task and its comments while the optimized recent
    // window is forbidden. Fall back to the existing paginated comments API;
    // if that read is also forbidden, its error still reaches the page.
    if (!isForbiddenRead(error)) throw error;
    const commentsDescending = await issuesApi.listComments(issueRef, {
      order: "desc",
      limit: ISSUE_COMMENT_PAGE_SIZE,
    }, { signal, fresh: true, cache: "no-store" });
    const comments = [...commentsDescending].reverse();
    return {
      comments,
      oldestCommentId: comments[0]?.id ?? null,
      latestCommentId: comments.at(-1)?.id ?? null,
      hasMore: commentsDescending.length === ISSUE_COMMENT_PAGE_SIZE,
    };
  }
}

function isForbiddenRead(error: unknown): boolean {
  return error instanceof ApiError
    ? error.status === 403
    : typeof error === "object" && error !== null && "status" in error && error.status === 403;
}

export function mergeWindowComments(...windows: readonly IssueComment[][]): IssueComment[] {
  return [...new Map(windows.flat().map((comment) => [comment.id, comment])).values()]
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime() || a.id.localeCompare(b.id));
}

/** Only the active collection read determines whether issue history is unavailable. */
export function issueCommentCollectionHasError(historyExpanded: boolean, pageError: boolean, recentError: boolean) {
  return historyExpanded ? pageError : recentError;
}

export function getIssueRecentCommentsQueryOptions(queryClient: QueryClient, issueRef: string) {
  const recentKey = [...queryKeys.issues.comments(issueRef), "recent"] as const;
  ensureRecentReadAuthority(queryClient);
  return {
    queryKey: recentKey,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<IssueRecentComments> => {
      const confirmed = hasConfirmedRecentNetworkRead(queryClient, issueRef);
      const previous = confirmed ? queryClient.getQueryData<IssueRecentComments>(recentKey) : undefined;
      const requestQuery = queryClient.getQueryCache().find({ queryKey: recentKey, exact: true });
      const requestOwner = currentOwner(queryClient);
      let networkReadCompleted = false;
      const readFresh = async () => {
        const result = await readRecentComments(issueRef, signal);
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        networkReadCompleted = true;
        return result;
      };
      // Refusals can arrive on either alias or on an earlier-page read. Check
      // at fetch time: options may have been created before the refusal, or
      // retained after a successful recovery in the still-open task.
      if (!previous && hasFinalHistoryRefusal(queryClient, issueRef)) {
        const result = await readFresh();
        markRecentNetworkRead(queryClient, issueRef, requestQuery, requestOwner, result);
        return result;
      }
      // A cold open may already have this window in a loading bootstrap.
      if (!previous) {
        const result = await readFromIssueChatBootstrap(queryClient, recentKey, issueRef, (item) => item.recentComments, readFresh);
        // Bootstrap data is useful on a cold open, but only a network result
        // can confirm a cursor for later recovery.
        if (networkReadCompleted) markRecentNetworkRead(queryClient, issueRef, requestQuery, requestOwner, result);
        return result;
      }
      const snapshot = await readFresh();
      // A burst can contain more than the cold-open window. Catch up from the
      // saved cursor instead of dropping messages between two invalidations.
      let cursor = previous.latestCommentId;
      const incoming: IssueComment[] = [];
      // Canceling queued input deletes its comment, including a saved cursor.
      // Retry from an earlier observed row, then from the start if that row
      // was also deleted. Never advance to the preview past unread replies.
      const recoveryAnchors = [
        previous.comments.findLast((comment) => comment.id !== cursor)?.id ?? null,
        null,
      ];
      while (cursor !== snapshot.latestCommentId) {
        const page = await issuesApi.listComments(issueRef, {
          order: "asc",
          ...(cursor ? { after: cursor } : {}),
          limit: 50,
        }, { signal });
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (!page.length) {
          if (cursor && recoveryAnchors.length) {
            cursor = recoveryAnchors.shift() ?? null;
            continue;
          }
          break;
        }
        incoming.push(...page);
        const next = page.at(-1)!.id;
        if (next === cursor) break;
        cursor = next;
        if (page.length < 50 || page.some((comment) => comment.id === snapshot.latestCommentId)) break;
      }
      const result = {
        ...snapshot,
        hasMore: previous.hasMore,
        oldestCommentId: previous.oldestCommentId,
        latestCommentId: incoming.at(-1)?.id ?? snapshot.latestCommentId,
        comments: mergeWindowComments(previous.comments, incoming, snapshot.comments),
      };
      // Do not move confirmation to the newer snapshot until catch-up finishes.
      // A failed or canceled cursor read must leave the last accepted window
      // and cursor available for a later retry.
      markRecentNetworkRead(queryClient, issueRef, requestQuery, requestOwner, result);
      return result;
    },
  };
}

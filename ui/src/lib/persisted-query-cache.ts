import { dehydrate, hashKey, hydrate, type DehydratedState, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { classifyError, isTransientError } from "@/api/errors";
import { detachInflightGets } from "@/api/client";
import { markCachedSession, verifyCachedSession, hasUnverifiedSession } from "./cached-session";
import { queryKeys } from "./queryKeys";
import { createUuid } from "./uuid";

export const QUERY_CACHE_PREFIX = "paperclip:query-cache:v1:";
export const QUERY_CACHE_ACTIVE = `${QUERY_CACHE_PREFIX}active`;
export const QUERY_CACHE_CLEARED = "paperclip:query-cache-cleared";
export const QUERY_CACHE_MAX_AGE = 24 * 60 * 60 * 1000;
export const QUERY_CACHE_MAX_ISSUES = 20;
const MAX_LINK_PREVIEWS = 100;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const REVISION_PREFIX = "paperclip:query-cache-revision:";
type HistoryStamp = { readonly controller: object; readonly epoch: number; readonly position: number };
type HistoryGuard = { sameSession: boolean; denied: boolean; order: "none" | "after" | "beforeOrEqual" | "unknown" };
type Controller = { clear: () => void; dispose?: () => void; open?: (issueId: string) => void; recordManualHistoryDenial?: (issueRef: string, error: unknown) => void; historyAliases: Map<string, Set<string>>; historyLinks: Map<string, Set<string>>; history: { epoch: number; position: number; denied: Map<string, number>; lastDenied: Map<string, number>; unknownDenied: Set<string> } };
const controllers = new WeakMap<QueryClient, Controller>();
const historyKey = (companyId: string, ref: string) => `${companyId.toLowerCase()}\0${ref.toLowerCase()}`;

/** Captures the current in-memory history boundary without creating a Query. */
export function captureHistoryStart(client: QueryClient): HistoryStamp | null {
  const controller = controllers.get(client);
  return controller ? { controller: controller.history, epoch: controller.history.epoch, position: ++controller.history.position } : null;
}

/** Checks whether history refs remain usable in the session that started the operation. */
export function readHistoryGuard(client: QueryClient, companyId: string, refs: readonly string[], stamp: HistoryStamp | null): HistoryGuard {
  const controller = controllers.get(client);
  if (!controller || !stamp || stamp.controller !== controller.history || stamp.epoch !== controller.history.epoch) {
    return { sameSession: false, denied: true, order: "unknown" };
  }
  let latest = 0;
  let denied = false;
  let unknown = false;
  for (const ref of refs) {
    const key = historyKey(companyId, ref);
    latest = Math.max(latest, controller.history.lastDenied.get(key) ?? 0);
    denied ||= controller.history.denied.has(key);
    if (controller.history.unknownDenied.has(ref.toLowerCase())) { denied = true; unknown = true; }
    const companies = controller.historyAliases.get(ref.toLowerCase());
    // Ambiguity is attached to the requested ref by unknownDenied. A collision
    // on a sibling identifier must not make an otherwise proven UUID unknown.
    if (!companies?.has(companyId)) {
      const liveOwner = client.getQueryCache().getAll().some(query =>
        query.queryKey[0] === "issues" && query.queryKey[1] === "detail"
        && issueRefs(query).some(candidate => candidate === ref.toLowerCase())
        && object(query.state.data)?.companyId === companyId);
      if (!liveOwner) { denied = true; unknown = true; }
    }
  }
  return { sameSession: true, denied, order: unknown ? "unknown" : latest === 0 ? "none" : stamp.position > latest ? "after" : "beforeOrEqual" };
}
/** Per client: each restored query's hash and the read time it was restored with. */
const restoredReads = new WeakMap<QueryClient, Map<string, number>>();
type CacheStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
type Envelope = { version: 1; userId: string; companyId: string | null; buildId: string; revision: string | null; savedAt: number; state: DehydratedState; visits?: Record<string, number> };
const object = (value: unknown): Record<string, unknown> | null => value != null && typeof value === "object" ? value as Record<string, unknown> : null;
const userIdOf = (value: unknown) => {
  const id = object(object(value)?.user)?.id;
  return typeof id === "string" && id ? id : null;
};
const recordKey = (userId: string, companyId: string | null) => `${QUERY_CACHE_PREFIX}${encodeURIComponent(userId)}:${companyId === null ? "root" : encodeURIComponent(companyId)}`;
const issueIdentity = (query: { queryKey: readonly unknown[]; state: { data: unknown } }) => String(object(query.state.data)?.id ?? query.queryKey[2]).toLowerCase();
const issueRefs = (query: { queryKey: readonly unknown[]; state: { data: unknown } }) => [query.queryKey[2], object(query.state.data)?.id, object(query.state.data)?.identifier]
  .filter((id): id is string => typeof id === "string").map(id => id.toLowerCase());
const excludedFields = new Set(["planDocument", "legacyPlanDocument", "documentSummaries", "documents", "comments", "workProducts", "browsers", "pairingCode", "viewerUrl", "accessToken", "refreshToken", "sessionToken", "token", "password", "apiKey", "privateKey", "authorization", "access_token", "refresh_token", "id_token", "clientSecret", "client_secret", "api_key", "private_key", "credentials", "env"].map(key => key.toLowerCase()));
// A saved task's chat keeps its comments (the owner approved saving recent
// comments on 2026-11-14); every other exclusion still applies.
const chatExcludedFields = new Set([...excludedFields].filter(key => key !== "comments"));
function displayData(value: unknown, denied: ReadonlySet<string>, excluded: ReadonlySet<string> = excludedFields): unknown {
  if (Array.isArray(value)) return value.map(item => displayData(item, denied, excluded)).filter(item => item !== undefined);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  const row = value as Record<string, unknown>;
  if (typeof row.id === "string" && denied.has(row.id.toLowerCase())) return undefined;
  return Object.fromEntries(Object.entries(row).filter(([key]) => !excluded.has(key.toLowerCase()))
    .map(([key, item]) => {
      if (key === "runtimeConfig") return [key, {}];
      if (key === "adapterConfig") {
        const config = object(item);
        return [key, Object.fromEntries(["provider", "model", "agent", "acpxAgent", "effort", "modelReasoningEffort", "reasoningEffort", "thinking", "variant"]
          .filter(field => typeof config?.[field] === "string").map(field => [field, config![field]]).concat(typeof config?.fastMode === "boolean" ? [["fastMode", config.fastMode]] : []))];
      }
      return [key, displayData(item, denied, excluded)];
    }));
}

function isLegacyInboxQuery(key: readonly unknown[]): boolean {
  const suffix = key[2] === "mine-by-me" || key[2] === "touched-by-me" ? key.slice(3) : key.slice(2);
  return key[0] === "issues" && suffix.length === 4 && suffix[0] === "compact"
    && suffix[1] === "with-routine-executions" && suffix[2] === "live-descendant-summary" && suffix[3] === 500;
}

function queryDisplayData(key: readonly unknown[], data: unknown, denied: ReadonlySet<string>): unknown {
  if (taskChatFirstFrameRef(key) !== null) return displayData(boundedChatData(key, data), denied, chatExcludedFields);
  return displayData(isLegacyInboxQuery(key) && Array.isArray(data) ? data.slice(0, 100) : data, denied);
}

/** Saved recent comments per task: the latest ones, enough for the first frame. */
export const SAVED_TASK_CHAT_MAX_COMMENTS = 50;
/** Saved chat bytes per task; a larger task opens through the bootstrap as before. */
export const SAVED_TASK_CHAT_MAX_TASK_BYTES = 192 * 1024;
/** Saved chat bytes per user across companies, newest tasks first. Keeps room for the rest of the cache. */
export const SAVED_TASK_CHAT_MAX_BYTES = 1024 * 1024;

/**
 * The task ref of a read that the first chat frame of a task waits for, or
 * null for any other key. These reads are saved only for recently opened tasks.
 */
export function taskChatFirstFrameRef(key: readonly unknown[]): string | null {
  const [root, kind, ref] = key;
  if (root !== "issues" || typeof ref !== "string" || !ref) return null;
  const rest = key.slice(3);
  const tail = (...values: string[]) => rest.length === values.length && values.every((value, index) => rest[index] === value);
  switch (kind) {
    // Only the recent window is part of the saved first chat frame. Pages and
    // earlier history are guarded separately and must not be persisted here.
    case "comments": return tail("recent") ? ref : null;
    case "activity": return tail("recent") ? ref : null;
    case "comment-inputs":
      if (tail("batch-ids")) return ref;
      return rest.length === 2 && rest[0] === "batch" && Array.isArray(rest[1]) ? ref : null;
    case "runs": return tail("recent-window") ? ref : null;
    case "documents": return tail("plan") ? ref : null;
    case "interactions": case "attachments": case "live-runs": case "active-run": case "work-products": return rest.length === 0 ? ref : null;
    default: return null;
  }
}

/** Returns proven task-local alias refs cached by the active history controller. */
export function getKnownIssueHistoryAliases(client: QueryClient, issueRef: string): readonly string[] {
  const controller = controllers.get(client);
  if (!controller) return [];
  const lowerRef = issueRef.toLowerCase();
  if (controller.history.unknownDenied.has(lowerRef)) return [];
  const aliases = new Set<string>();
  const suffix = `\0${lowerRef}`;
  for (const [key, linked] of controller.historyLinks) {
    if (!key.endsWith(suffix)) continue;
    for (const alias of linked) aliases.add(alias);
  }
  return [...aliases];
}

/** Returns whether history for `issueRef` has a recorded refusal in this controller. */
export function hasRecordedHistoryRefusal(client: QueryClient, issueRef: string): boolean {
  const controller = controllers.get(client);
  if (!controller) return false;
  const lowerRef = issueRef.toLowerCase();
  if (controller.history.unknownDenied.has(lowerRef)) return true;
  const refs = new Set<string>([lowerRef, ...getKnownIssueHistoryAliases(client, lowerRef)]);
  for (const key of controller.history.denied.keys()) {
    const sep = key.indexOf("\0");
    if (sep >= 0 && refs.has(key.slice(sep + 1))) return true;
  }
  return false;
}

/**
 * Records a final 401/403/404 refusal discovered outside React Query's error
 * action (for example manual comment-page backfill), reusing the active
 * controller's exact in-memory and persisted history cleanup path.
 */
export function recordManualIssueHistoryDenial(client: QueryClient, issueRef: string, error: unknown): void {
  controllers.get(client)?.recordManualHistoryDenial?.(issueRef, error);
}

/** A successful snapshot is confirmed only after this client has read it, not while it is being restored. */
export function isConfirmedQueryRead(client: QueryClient, queryKey: QueryKey): boolean {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  return query?.state.status === "success"
    && query.state.data !== undefined
    && !isRestoredSavedRead(client, query.queryKey);
}

function commentRefForQuery(key: readonly unknown[]): string | null {
  if (key[0] !== "issues" || key[1] !== "comments" || typeof key[2] !== "string" || !key[2]) return null;
  if (key.length === 3) return key[2];
  return key.length === 4 && ["recent", "earlier"].includes(String(key[3])) ? key[2] : null;
}

function boundedChatData(key: readonly unknown[], data: unknown): unknown {
  const recent = object(data);
  if (key[1] !== "comments" || !Array.isArray(recent?.comments) || recent.comments.length <= SAVED_TASK_CHAT_MAX_COMMENTS) return data;
  // The window is chronological; keep its newest comments and say more exist.
  const comments = recent.comments.slice(-SAVED_TASK_CHAT_MAX_COMMENTS);
  return { ...recent, comments, hasMore: true, oldestCommentId: object(comments[0])?.id ?? null };
}

/** Task ref (lowercase) → company, from saved or cached task records. */
function taskCompaniesOf(queries: Iterable<{ queryKey: readonly unknown[]; state: { data: unknown } }>, keep?: (query: { queryKey: readonly unknown[]; state: { data: unknown } }) => boolean) {
  const companies = new Map<string, string>();
  for (const query of queries) {
    if (!Array.isArray(query?.queryKey) || query.queryKey[0] !== "issues" || query.queryKey[1] !== "detail") continue;
    const companyId = object(query.state?.data)?.companyId;
    if (typeof companyId !== "string" || (keep && !keep(query))) continue;
    for (const ref of issueRefs(query)) companies.set(ref, companyId);
  }
  return companies;
}

function browserStorage(): CacheStorage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

// Native Storage can change enumeration order after a deletion.
const storageKeys = (storage: CacheStorage) => Array.from({ length: storage.length }, (_, i) => storage.key(i))
  .filter((key): key is string => key !== null);

function removeRecords(storage: CacheStorage) {
  for (const key of storageKeys(storage)) {
    if (key.startsWith(QUERY_CACHE_PREFIX)) storage.removeItem(key);
  }
}

function removeUserRecords(storage: CacheStorage, userId: string, keepRevision?: string | null) {
  const prefix = `${QUERY_CACHE_PREFIX}${encodeURIComponent(userId)}:`;
  for (const key of storageKeys(storage)) {
    if (!key.startsWith(prefix)) continue;
    if (keepRevision !== undefined) {
      try { if ((JSON.parse(storage.getItem(key) ?? "null")?.revision ?? null) === keepRevision) continue; } catch {}
    }
    storage.removeItem(key);
  }
  if (storage.getItem(QUERY_CACHE_ACTIVE) === userId && !storage.getItem(recordKey(userId, null))) storage.removeItem(QUERY_CACHE_ACTIVE);
}

/**
 * True while `key` holds only what this document restored from the saved read
 * cache: no read in this document has answered it yet. Such data is shown at
 * once, but its next read is a revalidation that may share a page bootstrap
 * instead of always asking the server.
 */
export function isRestoredSavedRead(client: QueryClient, key: readonly unknown[]) {
  const state = client.getQueryState(key);
  if (state?.data === undefined) return false;
  return restoredReads.get(client)?.get(hashKey(key)) === state.dataUpdatedAt;
}

/** Records that the task page opened this task, which ranks it for the saved recent tasks. */
export function recordTaskOpen(client: QueryClient, issue: { id: string }) {
  controllers.get(client)?.open?.(issue.id);
}

export function clearPersistedQueryCache(client: QueryClient) {
  controllers.get(client)?.clear();
}

function companyIdsFor(client: QueryClient, userId: string): string[] {
  const result = client.getQueryData<{ companies?: Array<{ id: string }> }>(queryKeys.companies.list(userId));
  return (result?.companies ?? []).map(company => company.id).filter(id => typeof id === "string" && id.length > 0);
}

export function persistedQueryScope(key: readonly unknown[], data: unknown, userId: string, companyIds: readonly string[], taskCompanies?: ReadonlyMap<string, string>): string | null | undefined {
  const [root, second, third] = key;
  const chatRef = taskChatFirstFrameRef(key);
  if (chatRef !== null) {
    // A chat read belongs to the company of a saved (recent) task record.
    const companyId = taskCompanies?.get(chatRef.toLowerCase());
    return companyId && companyIds.includes(companyId) ? companyId : undefined;
  }
  if (hashKey(key) === hashKey(queryKeys.auth.session)) return userIdOf(data) === userId ? null : undefined;
  if (key.length === 1 && root === "health") return null;
  if (root === "companies" && second === "list" && third === userId && key.length === 3) return null;
  if (root === "access" && second === "current-board-access" && third === userId && key.length === 3 && object(data)?.userId === userId) return null;
  if (root === "instance" && key.length === 2 && ["experimental-settings", "general-settings"].includes(String(second))) return null;
  if (root === "workspace-preferences" && second === userId && key.length === 2 && object(data)?.userId === userId) return null;
  if (root === "sidebar-preferences" && second === "company-order" && third === userId && key.length === 3) return null;
  if (root === "plugins" && second === "ui-contributions" && key.length === 2) return null;
  if (root === "issues" && second === "detail" && (key.length === 3 || (key.length === 4 && key[3] === "core"))) {
    const companyId = object(data)?.companyId;
    return typeof companyId === "string" && companyIds.includes(companyId) ? companyId : undefined;
  }
  if (typeof second !== "string" || !companyIds.includes(second)) return undefined;
  if (root === "link-preview" && typeof key[3] === "string"
    && hashKey(key) === hashKey(queryKeys.linkPreview(second, userId, key[3]))) return second;
  if (isLegacyInboxQuery(key) && Array.isArray(data)) return second;
  if (["sidebar-badges", "agents", "built-in-agents"].includes(String(root)) && key.length === 2) return second;
  if (root === "projects" && key.length <= 3) return second;
  if (root === "agent-chats" && key.length === 3 && third === userId) return second;
  if (root === "primary-agent" && third === userId && key.length === 3) return second;
  if (root === "issues" && third === "mine-context" && key.length === 4 && key[3] === userId && object(data)?.userId === userId) return second;
  if (root === "inbox" && third === "mine-reveal-sources" && key.length === 4 && key[3] === userId
    && object(data)?.userId === userId && object(data)?.companyId === second) return second;
  if (root === "issues" && ["mine-by-me", "touched-by-me"].includes(String(third))
    && key[3] === "index" && key[4] === "with-routine-executions" && key[5] === "live-descendant-summary"
    && key[6] === 100 && (third === "mine-by-me" ? key.length === 8 && key[7] === userId : key.length === 7)) return second;
  return undefined;
}

function clearAccountData(client: QueryClient) {
  detachInflightGets();
  const keep = (query: Query) => hashKey(query.queryKey) === hashKey(queryKeys.health) || hashKey(query.queryKey) === hashKey(queryKeys.auth.session);
  // Silent: the state written below is final. A non-silent cancel settles
  // later as a query error and would replace it with `CancelledError`.
  void client.cancelQueries({ predicate: query => !keep(query) }, { revert: false, silent: true });
  for (const query of client.getQueryCache().getAll()) {
    if (keep(query)) continue;
    query.setState({ data: undefined, dataUpdatedAt: 0, error: null, status: "pending", fetchStatus: "idle", dataUpdateCount: 0 });
    client.getQueryCache().remove(query);
  }
}

export function startPersistedQueryCache(client: QueryClient, options: {
  buildId: string | null;
  storage?: CacheStorage | null;
  now?: () => number;
  eventTarget?: Window | null;
  debounceMs?: number;
}): { flush: () => void; clear: () => void; dispose: () => void } {
  controllers.get(client)?.dispose?.();
  const buildId = options.buildId;
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const hasBuildStamp = !!buildId?.trim();
  const now = options.now ?? Date.now;
  const target = options.eventTarget === undefined ? (typeof window === "undefined" ? null : window) : options.eventTarget;
  let owner: string | null = null;
  let ownerRevision: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let suspended = false;
  let disposed = false;
  let sessionEpoch = 0;
  const history = { epoch: 0, position: 0, denied: new Map<string, number>(), lastDenied: new Map<string, number>(), unknownDenied: new Set<string>() };
  const historyReads = new WeakMap<Query, { epoch: number; position: number; companyId: string | null; ambiguous: boolean }>();
  const sessionReads = new WeakMap<Query, { epoch: number; clear: string | null; userId: string | null; revisions: Map<string, string | null> }>();
  const visits = new Map<string, number>();
  const deniedIssues = new Set<string>();
  const deniedDetails = new Set<string>();
  const confirmedDetails = new WeakSet<Query>();
  const confirmedDetailHashes = new Set<string>();
  // History denial removes only saved chat windows; core issue data stays usable.
  const deniedChatRefs = new Set<string>();
  // Keep the company/ref aliases for this controller generation: a history
  // refusal may remove the only cached core that can identify the company.
  const historyAliases = new Map<string, Set<string>>();
  // Preserve task-local alias groups after detail queries are removed or GC'd.
  const historyLinks = new Map<string, Set<string>>();
  const blockedQueries = new Set<string>();
  const clearToken = () => { try { return storage?.getItem(QUERY_CACHE_CLEARED) ?? null; } catch { return null; } };
  let observedClear = clearToken();
  const revisionKey = (userId: string) => `${REVISION_PREFIX}${encodeURIComponent(userId)}`;
  const revisionFor = (userId: string) => { try { return storage?.getItem(revisionKey(userId)) ?? null; } catch { return null; } };
  const captureSessionRead = (query: Query) => {
    const userId = owner ?? userIdOf(query.state.data);
    const revisions = new Map<string, string | null>();
    try {
      if (storage) for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key?.startsWith(REVISION_PREFIX)) revisions.set(key, storage.getItem(key));
      }
    } catch {}
    sessionReads.set(query, { epoch: sessionEpoch, clear: clearToken(), userId, revisions });
  };
  const safeRemove = () => { try { if (storage) removeRecords(storage); } catch {} };
  const removeUser = (userId: string | null, preserveCurrent = false) => {
    try { if (storage && userId) removeUserRecords(storage, userId, preserveCurrent ? revisionFor(userId) : undefined); } catch {}
  };
  const cancelTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
  const clear = () => {
    detachInflightGets();
    visits.clear();
    sessionEpoch += 1;
    history.epoch += 1; history.denied.clear(); history.lastDenied.clear(); history.unknownDenied.clear();
    deniedChatRefs.clear();
    deniedDetails.clear();
    historyAliases.clear();
    historyLinks.clear();
    cancelTimer();
    const previous = owner ?? userIdOf(client.getQueryData(queryKeys.auth.session));
    const token = createUuid();
    const publish = () => {
      if (previous) storage?.setItem(revisionKey(previous), token);
      observedClear = JSON.stringify({ token, userId: previous });
      storage?.setItem(QUERY_CACHE_CLEARED, observedClear);
    };
    try { publish(); }
    catch {
      if (previous) removeUser(previous);
      else safeRemove();
      try { publish(); } catch {}
    }
    if (previous) removeUser(previous, revisionFor(previous) === token);
    else safeRemove();
    suspended = true;
    owner = null;
    ownerRevision = null;
    verifyCachedSession(client);
  };
  const suspendAccount = () => {
    sessionEpoch += 1;
    history.epoch += 1; history.denied.clear(); history.lastDenied.clear(); history.unknownDenied.clear();
    deniedChatRefs.clear();
    deniedDetails.clear();
    historyAliases.clear();
    historyLinks.clear();
    visits.clear();
    removeUser(owner, true);
    suspended = true;
    cancelTimer();
    owner = null;
    ownerRevision = null;
    verifyCachedSession(client);
    clearAccountData(client);
    client.setQueryData(queryKeys.auth.session, null);
    void client.refetchQueries({ queryKey: queryKeys.auth.session, type: "active" });
  };
  const observeStorage = () => {
    const token = clearToken();
    if (token !== observedClear) {
      observedClear = token;
      let clearedUser: string | null = null;
      try { const id = object(JSON.parse(token ?? "null"))?.userId; clearedUser = typeof id === "string" ? id : null; } catch {}
      removeUser(clearedUser, true);
      if (!clearedUser) { removeUser(owner); suspendAccount(); return true; }
      if (clearedUser === owner && ownerRevision !== revisionFor(clearedUser)) { suspendAccount(); return true; }
    }
    try {
      const active = storage?.getItem(QUERY_CACHE_ACTIVE);
      if (owner && active && active !== owner) { suspendAccount(); return true; }
    } catch {}
    return false;
  };

  const read = (userId: string, companyId: string | null): Envelope | null => {
    if (!storage || !hasBuildStamp) return null;
    try {
      const key = recordKey(userId, companyId);
      const raw = storage.getItem(key);
      if (!raw) return null;
      const entry = JSON.parse(raw) as Envelope;
      if (raw.length > MAX_RECORD_BYTES || entry.version !== 1 || entry.userId !== userId || entry.companyId !== companyId
        || entry.buildId !== buildId || (entry.revision ?? null) !== revisionFor(userId) || !Number.isFinite(entry.savedAt) || now() - entry.savedAt < 0
        || now() - entry.savedAt > QUERY_CACHE_MAX_AGE || !Array.isArray(entry.state?.queries)) {
        storage.removeItem(key);
        return null;
      }
      return entry;
    } catch { return null; }
  };
  const fresh = (updatedAt: number) => Number.isFinite(updatedAt) && now() - updatedAt >= 0 && now() - updatedAt <= QUERY_CACHE_MAX_AGE;
  const savedQueries = (entry: Envelope, companyIds: string[], taskCompanies = taskCompaniesOf(entry.state.queries)) => {
    return entry.state.queries.filter(query => query?.state?.data !== undefined && query.state.status === "success"
      && fresh(query.state.dataUpdatedAt) && Array.isArray(query.queryKey) && !blockedQueries.has(hashKey(query.queryKey))
      && (persistedQueryScope(query.queryKey, query.state.data, entry.userId, companyIds, taskCompanies) === entry.companyId
        // A saved recent window already carries the company proven when it was
        // written. Keep that envelope scope across reloads even if its detail
        // query was evicted from the same snapshot.
        || (entry.companyId !== null && query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
          && query.queryKey.length === 4 && query.queryKey[3] === "recent" && companyIds.includes(entry.companyId))));
  };
  const readSaved = (userId: string): Envelope[] => {
    if (!storage || !hasBuildStamp) return [];
    const prefix = `${QUERY_CACHE_PREFIX}${encodeURIComponent(userId)}:`;
    try {
      return storageKeys(storage).flatMap(key => {
        if (!key.startsWith(prefix)) return [];
        try {
          const suffix = key.slice(prefix.length);
          const entry = read(userId, suffix === "root" ? null : decodeURIComponent(suffix));
          return entry ? [entry] : [];
        } catch { return []; }
      });
    } catch { return []; }
  };
  const approvedCompanies = (userId: string, entries: Envelope[]) => {
    const key = queryKeys.companies.list(userId);
    const live = client.getQueryState(key);
    if (blockedQueries.has(hashKey(key)) || (live?.status === "error" && !isTransientError(live.error))) return [];
    const saved = entries.find(entry => entry.companyId === null);
    const cached = saved && savedQueries(saved, []).find(query => hashKey(query.queryKey) === hashKey(key));
    const data = live?.data === undefined ? cached?.state.data : live.data;
    const companies = object(data)?.companies;
    return Array.isArray(companies) ? companies.flatMap(company => {
      const id = object(company)?.id;
      return typeof id === "string" && id ? [id] : [];
    }) : [];
  };
  type SavedQuery = DehydratedState["queries"][number];
  const projectQuery = (query: SavedQuery, userId: string): SavedQuery => {
    const confirmedCore = confirmedDetailHashes.has(hashKey(query.queryKey))
      && query.queryKey[0] === "issues" && query.queryKey[1] === "detail";
    const companyScopedRecent = query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
      && query.queryKey.length === 4 && query.queryKey[3] === "recent";
    const denied = companyScopedRecent ? new Set<string>() : confirmedCore
      ? new Set([...deniedIssues].filter(id => !issueRefs(query).includes(id)))
      : deniedIssues;
    let data = queryDisplayData(query.queryKey, query.state.data, denied);
    if (hashKey(query.queryKey) === hashKey(queryKeys.auth.session)) {
      const user = object(object(data)?.user)!;
      data = { session: { userId }, user: { id: userId, name: user.name, email: user.email, image: user.image }, sentryDsn: null };
    } else if (Array.isArray(object(data)?.pages)) {
      const value = object(data)!;
      data = { ...value, pages: (value.pages as unknown[]).slice(0, 1), pageParams: (value.pageParams as unknown[] | undefined)?.slice(0, 1) };
    }
    return { queryKey: query.queryKey, queryHash: hashKey(query.queryKey), state: { ...query.state, data, error: null, status: "success", fetchStatus: "idle", fetchFailureReason: null, fetchMeta: null } };
  };
  const allowedIssue = (query: { queryKey: readonly unknown[]; state: { data: unknown } }, companyId?: string) => {
    const chatRef = taskChatFirstFrameRef(query.queryKey);
    if (chatRef !== null) {
      // Recent windows are persisted per company. A colliding identifier in
      // another company must not inherit this controller's history refusal.
      if (query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
        && query.queryKey.length === 4 && query.queryKey[3] === "recent") {
        if (!companyId) return false;
        const ref = String(chatRef).toLowerCase();
        return !history.denied.has(historyKey(companyId, ref)) && !history.unknownDenied.has(ref);
      }
      return !deniedIssues.has(chatRef.toLowerCase()) && !deniedChatRefs.has(chatRef.toLowerCase());
    }
    if (query.queryKey[0] === "issues" && query.queryKey[1] === "detail") {
      const refs = issueRefs(query);
      if (query.queryKey.length === 3 && refs.some(id => deniedDetails.has(id))) return false;
      if (!confirmedDetails.has(query as Query) && !confirmedDetailHashes.has(hashKey(query.queryKey))
        && refs.some(id => deniedIssues.has(id))) return false;
    }
    return true;
  };
  const scrubIssueRows = (data: unknown, deniedRefs: Set<string>, companyId: string): unknown => {
    const matches = (row: unknown) => {
      const value = object(row);
      if (typeof value?.companyId === "string" && value.companyId !== companyId) return false;
      return [value?.id, value?.identifier]
        .some(ref => typeof ref === "string" && deniedRefs.has(ref.toLowerCase()));
    };
    if (Array.isArray(data)) return data.filter(row => !matches(row));
    const value = object(data);
    if (value && Array.isArray(value.issues)) return { ...value, issues: value.issues.filter(row => !matches(row)) };
    return data;
  };
  const isCompanyIssueList = (key: readonly unknown[], companyId: string) => {
    if (key[0] !== "issues" || key[1] !== companyId) return false;
    // Ordinary issue lists use the company as the second key element. The
    // only list-shaped data persisted by this cache are the supported Inbox
    // indexes; keep their discriminator and user/limit suffix intact.
    if (key.length === 2) return true;
    return (key[2] === "mine-by-me" || key[2] === "touched-by-me")
      && key[3] === "index" && key[4] === "with-routine-executions"
      && key[5] === "live-descendant-summary" && key[6] === 100
      && (key[2] === "mine-by-me" ? key.length === 8 : key.length === 7);
  };
  const scrubSaved = (userId: string, entries: Envelope[], scope?: { companyId: string; refs: Set<string> }) => {
    if (!storage || !hasBuildStamp || ownerRevision !== revisionFor(userId)) return;
    const companies = approvedCompanies(userId, entries);
    const liveConfirmed = client.getQueryCache().getAll().filter(query => confirmedDetails.has(query));
    const confirmedByHash = new Map(liveConfirmed.map(query => [query.queryHash, query]));
    for (const entry of entries) {
      if (ownerRevision !== revisionFor(userId)) return;
      const key = recordKey(userId, entry.companyId);
      const savedTaskCompanies = taskCompaniesOf(entry.state.queries);
      const queries = savedQueries(entry, companies, savedTaskCompanies).filter(query => allowedIssue(query, entry.companyId ?? undefined)).map(query => {
        const current = confirmedByHash.get(hashKey(query.queryKey));
        const source = current && confirmedDetails.has(current)
          && persistedQueryScope(current.queryKey, current.state.data, userId, companies, savedTaskCompanies) === entry.companyId
          ? current as SavedQuery : query;
        if (isCompanyIssueList(source.queryKey, entry.companyId ?? "") && deniedIssues.size > 0) {
          if (!scope || entry.companyId !== scope.companyId) return source;
          const refs = scope.refs;
          return { ...source, state: { ...source.state, data: scrubIssueRows(source.state.data, refs, scope.companyId) } };
        }
        return projectQuery(source, userId);
      }).filter(query => query.state.data !== undefined);
      try { storage.setItem(key, JSON.stringify({ ...entry, state: { mutations: [], queries } })); }
      catch { try { storage.removeItem(key); } catch {} }
    }
  };
  const scrubSavedQuery = (userId: string, queryHash: string) => {
    if (!storage || !hasBuildStamp || ownerRevision !== revisionFor(userId)) return;
    for (const entry of readSaved(userId)) {
      if (ownerRevision !== revisionFor(userId)) return;
      const key = recordKey(userId, entry.companyId);
      const queries = savedQueries(entry, approvedCompanies(userId, [entry]))
        .filter(query => query.queryHash !== queryHash);
      try { storage.setItem(key, JSON.stringify({ ...entry, state: { mutations: [], queries } })); }
      catch { try { storage.removeItem(key); } catch {} }
    }
  };
  const rememberVisits = (entry: Envelope) => {
    const saved = object(entry.visits);
    if (!saved) return;
    for (const [hash, at] of Object.entries(saved)) {
      if (typeof at === "number" && fresh(at) && at > (visits.get(hash) ?? -Infinity)) visits.set(hash, at);
    }
  };
  const restoreState = (entry: Envelope, companyIds: string[]) => {
    const queries = savedQueries(entry, companyIds).filter(query => allowedIssue(query, entry.companyId ?? undefined))
      .map(query => ({ queryKey: query.queryKey, queryHash: hashKey(query.queryKey), state: {
        data: queryDisplayData(query.queryKey, query.state.data, deniedIssues), dataUpdatedAt: query.state.dataUpdatedAt, dataUpdateCount: 1,
        error: null, errorUpdateCount: 0, errorUpdatedAt: 0, fetchFailureCount: 0, fetchFailureReason: null,
        // Optional link enrichment stays demand-driven. Keep its original read
        // time so a fresh hover reuses it and a stale hover refreshes it.
        fetchMeta: null, isInvalidated: query.queryKey[0] !== "link-preview", status: "success" as const, fetchStatus: "idle" as const,
      } }));
    hydrate(client, { mutations: [], queries });
    rememberVisits(entry);
    let restored = restoredReads.get(client);
    if (!restored) restoredReads.set(client, restored = new Map());
    for (const query of queries) restored.set(query.queryHash, query.state.dataUpdatedAt);
  };
  if (hasBuildStamp) try {
    const current = client.getQueryState(queryKeys.auth.session);
    const active = current?.status === "success" ? userIdOf(current.data) : storage?.getItem(QUERY_CACHE_ACTIVE);
    const entry = active ? read(active, null) : null;
    if (!entry) safeRemove();
    const cachedSession = entry?.state.queries.find(query => hashKey(query.queryKey) === hashKey(queryKeys.auth.session));
    if (entry && cachedSession?.state.status === "success" && fresh(cachedSession.state.dataUpdatedAt) && userIdOf(cachedSession.state.data) === active) {
      owner = active!;
      ownerRevision = entry.revision ?? null;
      if (current?.data === undefined) markCachedSession(client);
      restoreState(entry, []);
      const companyIds = companyIdsFor(client, owner);
      for (const companyId of companyIds) {
        const company = read(owner, companyId);
        if (company) restoreState(company, companyIds);
      }
    } else if (entry) safeRemove();
  } catch {}
  const pendingSession = client.getQueryCache().find({ queryKey: queryKeys.auth.session, exact: true });
  if (pendingSession && pendingSession.state.fetchStatus !== "idle") captureSessionRead(pendingSession);

  const flush = () => {
    cancelTimer();
    if (observeStorage()) return;
    if (!storage || !hasBuildStamp || disposed || suspended || hasUnverifiedSession(client)) return;
    const session = client.getQueryData(queryKeys.auth.session);
    const userId = userIdOf(session);
    if (!userId) return;
    if (owner !== userId) { owner = userId; ownerRevision = revisionFor(userId); }
    if (ownerRevision !== revisionFor(userId)) { suspendAccount(); return; }
    const entries = readSaved(userId);
    const companies = approvedCompanies(userId, entries);
    const knownTasks = taskCompaniesOf([...client.getQueryCache().getAll(), ...entries.flatMap(entry => entry.state.queries)]);
    // A history refusal can evict an unconfirmed core projection. Carry forward
    // uniquely proven company ownership from historyAliases so a subsequent
    // fresh 200 recent window can still persist in its company envelope.
    for (const [ref, aliasCompanies] of historyAliases) {
      if (knownTasks.has(ref) || history.unknownDenied.has(ref)) continue;
      const matching = [...aliasCompanies].filter(company => companies.includes(company));
      if (matching.length === 1) knownTasks.set(ref, matching[0]!);
    }
    const recentAllowed = (query: Query) => {
      if (!(query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
        && query.queryKey.length === 4 && query.queryKey[3] === "recent")) return allowedIssue(query);
      const companyId = persistedQueryScope(query.queryKey, query.state.data, userId, companies, knownTasks);
      return typeof companyId === "string" && allowedIssue(query, companyId);
    };
    const eligible = (query: Query) => query.state.data !== undefined
      && (query.state.status === "success" || isTransientError(query.state.error))
      && (!blockedQueries.has(hashKey(query.queryKey)) || confirmedDetails.has(query))
      && fresh(query.state.dataUpdatedAt)
      && recentAllowed(query)
      && persistedQueryScope(query.queryKey, query.state.data, userId, companies, knownTasks) !== undefined;
    // Memory GC is independent of the on-disk lifetime. Retain valid saved
    // reads, prefer newer data, and apply the same limits to the merged set.
    const merged = new Map<string, SavedQuery>();
    const savedRecentCompanies = new Map<SavedQuery, string>();
    const scopedHash = (query: { queryKey: readonly unknown[]; state: { data: unknown } }, companyId: string | null | undefined) =>
      `${companyId === null ? "global" : companyId === undefined ? "unknown" : companyId}\0${hashKey(query.queryKey)}`;
    const companyOf = (query: { queryKey: readonly unknown[]; state: { data: unknown } }, savedCompany?: string | null) =>
      query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
        && query.queryKey.length === 4 && query.queryKey[3] === "recent"
        ? persistedQueryScope(query.queryKey, query.state.data, userId, companies, knownTasks) ?? savedCompany
        : persistedQueryScope(query.queryKey, query.state.data, userId, companies, knownTasks);
    for (const entry of entries) for (const query of savedQueries(entry, companies)) {
      const key = scopedHash(query, companyOf(query, entry.companyId));
      merged.set(key, query);
      if (entry.companyId !== null && query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
        && query.queryKey.length === 4 && query.queryKey[3] === "recent") savedRecentCompanies.set(query, entry.companyId);
    }
    for (const entry of entries) rememberVisits(entry);
    for (const query of client.getQueryCache().getAll()) {
      if (query.state.status === "error" && !isTransientError(query.state.error)) {
        merged.delete(scopedHash(query, companyOf(query)));
      }
    }
    const state = dehydrate(client, { shouldDehydrateMutation: () => false, shouldDehydrateQuery: eligible });
    for (const query of state.queries) {
      const liveCompany = companyOf(query);
      const key = scopedHash(query, liveCompany);
      // A successful detail read in this controller generation is authoritative
      // even when its timestamp ties the hydrated snapshot's timestamp.
      const liveQuery = client.getQueryCache().get(query.queryHash);
      const saved = merged.get(key);
      const savedCompany = saved && companyOf(saved, savedRecentCompanies.get(saved));
      const sameCompany = liveCompany !== undefined && liveCompany === savedCompany;
      if (!saved || (sameCompany && liveQuery && confirmedDetails.has(liveQuery))
        || (sameCompany && saved.state.dataUpdatedAt <= query.state.dataUpdatedAt)) {
        merged.set(key, query);
        const savedRecentCompany = saved && savedRecentCompanies.get(saved);
        if (savedRecentCompany && query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
          && query.queryKey.length === 4 && query.queryKey[3] === "recent") savedRecentCompanies.set(query, savedRecentCompany);
      }
    }
    const rank = (query: SavedQuery) => {
      const visit = visits.get(issueIdentity(query));
      return visit === undefined ? [0, query.state.dataUpdatedAt] : [1, visit];
    };
    const recent = [...merged.values()].filter(query => query.queryKey[0] === "issues" && query.queryKey[1] === "detail" && allowedIssue(query))
      .sort((a, b) => { const [openedA, atA] = rank(a); const [openedB, atB] = rank(b); return openedB - openedA || atB - atA; });
    const issueIds = new Set<string>();
    for (const query of recent) if (issueIds.size < QUERY_CACHE_MAX_ISSUES) issueIds.add(issueIdentity(query));
    const previews = new Set([...merged.values()].filter(query => query.queryKey[0] === "link-preview")
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt).slice(0, MAX_LINK_PREVIEWS).map(query => hashKey(query.queryKey)));
    // Saved chat reads follow their task: only the recent tasks kept above,
    // newest first, within the per-task and total byte budgets.
    const keptTasks = recent.filter(query => issueIds.has(issueIdentity(query)));
    const taskCompanies = taskCompaniesOf(keptTasks);
    const taskIdentity = new Map<string, string>();
    const scopedTaskIdentity = new Map<string, string>();
    for (const query of keptTasks) {
      const identity = issueIdentity(query);
      const companyId = companyOf(query);
      for (const ref of issueRefs(query)) {
        taskIdentity.set(ref, identity);
        if (companyId) scopedTaskIdentity.set(`${companyId.toLowerCase()}\0${ref}`, identity);
      }
    }
    const recentCompanyOf = (query: SavedQuery) => companyOf(query, savedRecentCompanies.get(query));
    const projected = [...merged.values()].filter(query => {
      if (query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
        && query.queryKey.length === 4 && query.queryKey[3] === "recent") {
        const companyId = persistedQueryScope(query.queryKey, query.state.data, userId, companies, knownTasks)
          ?? savedRecentCompanies.get(query);
        const ref = taskChatFirstFrameRef(query.queryKey);
        return companyId !== undefined && ref !== null && allowedIssue(query, companyId)
          && scopedTaskIdentity.has(`${companyId.toLowerCase()}\0${ref.toLowerCase()}`);
      }
      return allowedIssue(query)
        && (query.queryKey[0] !== "link-preview" || previews.has(hashKey(query.queryKey)))
        && !(query.queryKey[0] === "issues" && query.queryKey[1] === "detail" && !issueIds.has(issueIdentity(query)));
    })
      .map(query => projectQuery(query, userId)).filter(query => query.state.data !== undefined);
    const chatTaskOf = (query: SavedQuery) => {
      if (query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
        && query.queryKey.length === 4 && query.queryKey[3] === "recent") {
        const companyId = recentCompanyOf(query);
        const ref = taskChatFirstFrameRef(query.queryKey);
        return companyId && ref !== null
          ? scopedTaskIdentity.get(`${companyId.toLowerCase()}\0${ref.toLowerCase()}`) ?? `recent:${companyId}\0${ref.toLowerCase()}`
          : "";
      }
      const ref = taskChatFirstFrameRef(query.queryKey);
      return ref === null ? null : taskIdentity.get(ref.toLowerCase()) ?? "";
    };
    const chatBytes = new Map<string, number>();
    for (const query of projected) {
      const task = chatTaskOf(query);
      if (task) chatBytes.set(task, (chatBytes.get(task) ?? 0) + JSON.stringify(query).length);
    }
    const savedChatTasks = new Set<string>();
    let chatTotal = 0;
    for (const task of new Set([...issueIds, ...chatBytes.keys()])) {
      const bytes = chatBytes.get(task);
      if (bytes === undefined || bytes > SAVED_TASK_CHAT_MAX_TASK_BYTES || chatTotal + bytes > SAVED_TASK_CHAT_MAX_BYTES) continue;
      chatTotal += bytes;
      savedChatTasks.add(task);
    }
    const queries = projected.filter(query => {
      const task = chatTaskOf(query);
      return task === null || savedChatTasks.has(task);
    });
    try {
      const expected = new Set([QUERY_CACHE_ACTIVE]);
      for (const companyId of [null, ...companies]) {
        const key = recordKey(userId, companyId);
        expected.add(key);
        const scoped = queries.filter(query => (query.queryKey[0] === "issues" && query.queryKey[1] === "comments"
          && query.queryKey.length === 4 && query.queryKey[3] === "recent"
          ? recentCompanyOf(query) : persistedQueryScope(query.queryKey, query.state.data, userId, companies, taskCompanies)) === companyId);
        const write = (records: SavedQuery[]) => {
          const savedVisits = Object.fromEntries(records.flatMap(query => {
            if (query.queryKey[0] !== "issues" || query.queryKey[1] !== "detail") return [];
            const identity = issueIdentity(query);
            const at = visits.get(identity);
            return at === undefined ? [] : [[identity, at]];
          }));
          const serialized = JSON.stringify({ version: 1, userId, companyId, buildId: buildId!, revision: ownerRevision, savedAt: now(),
            state: { mutations: [], queries: records }, visits: savedVisits } satisfies Envelope);
          if (serialized.length > MAX_RECORD_BYTES) return false;
          try { storage.setItem(key, serialized); return true; } catch { return false; }
        };
        // Saved chat is optional: when it does not fit, keep the rest of the record.
        if (!write(scoped) && !write(scoped.filter(query => taskChatFirstFrameRef(query.queryKey) === null))) storage.removeItem(key);
      }
      const userPrefix = `${QUERY_CACHE_PREFIX}${encodeURIComponent(userId)}:`;
      for (const key of storageKeys(storage)) {
        if (key.startsWith(userPrefix) && !expected.has(key)) storage.removeItem(key);
      }
      const active = storage.getItem(QUERY_CACHE_ACTIVE);
      if (ownerRevision !== revisionFor(userId) || (active && active !== userId)) { suspendAccount(); return; }
      if (active !== userId) storage.setItem(QUERY_CACHE_ACTIVE, userId);
    } catch {}
  };
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if (disposed) return;
    // Any answer or local write replaces what was restored.
    const wasRestored = event.type === "updated" && event.action.type === "success"
      && restoredReads.get(client)?.has(event.query.queryHash) === true;
    if (event.type === "updated" && event.action.type === "success") restoredReads.get(client)?.delete(event.query.queryHash);
    const sessionEvent = hashKey(event.query.queryKey) === hashKey(queryKeys.auth.session);
    const completedRead = sessionEvent && event.type === "updated" && event.action.type === "success" && !event.action.manual
      ? sessionReads.get(event.query) : undefined;
    if (sessionEvent && event.type === "updated" && event.action.type === "fetch") captureSessionRead(event.query);
    const issueDetail = event.query.queryKey[0] === "issues" && event.query.queryKey[1] === "detail";
    const collectionKey = event.query.queryKey;
    const collectionRef = collectionKey[0] === "issues" && collectionKey[1] === "comments"
      && typeof collectionKey[2] === "string" && collectionKey[2]
      && (collectionKey.length === 3 || ["recent", "earlier", "pages"].includes(String(collectionKey[3]))) ? collectionKey[2] : null;
    if ((issueDetail || collectionRef) && event.type === "updated" && event.action.type === "fetch") {
      const ref = collectionRef?.toLowerCase();
      const userId = owner ?? userIdOf(client.getQueryData(queryKeys.auth.session));
      const saved = userId ? readSaved(userId) : [];
      const savedCompanyIds = userId ? approvedCompanies(userId, saved) : [];
      const savedDetails = saved.flatMap(entry => savedQueries(entry, savedCompanyIds))
        .filter(query => query.queryKey[0] === "issues" && query.queryKey[1] === "detail");
      const allDetails = [
        ...client.getQueryCache().getAll().filter(query => query.queryKey[0] === "issues" && query.queryKey[1] === "detail"),
        ...savedDetails,
      ];
      const matches = ref ? allDetails.filter(query => issueRefs(query).some(id => id.toLowerCase() === ref)) : [];
      const owners = new Set(matches.flatMap(query => {
        const company = object(query.state.data)?.companyId;
        const id = object(query.state.data)?.id;
        return typeof company === "string" && company && typeof id === "string" && id
          ? [`${company.toLowerCase()}\0${id.toLowerCase()}`] : [];
      }));
      // Only fall back to historyAliases when no detail record currently
      // maps this ref; otherwise a known identifier (e.g. PAP-1) would get
      // paired with both (company, uuid) and (company, identifier) and falsely
      // look ambiguous!
      if (owners.size === 0) {
        for (const company of historyAliases.get(ref ?? "") ?? []) owners.add(`${company.toLowerCase()}\0${ref}`);
      } else {
        for (const company of historyAliases.get(ref ?? "") ?? []) {
          const lower = company.toLowerCase();
          if (![...owners].some(o => o.startsWith(`${lower}\0`))) {
            owners.add(`${lower}\0${ref}`);
          }
        }
      }
      const companies = new Set([...owners].map(owner => owner.split("\0", 1)[0]!));
      historyReads.set(event.query, { epoch: history.epoch, position: ++history.position,
        companyId: owners.size === 1 && companies.size === 1 ? [...companies][0]! : null, ambiguous: owners.size !== 1 });
      // Preserve proven ownership aliases even when the requested ref collides.
      // The collision itself remains unknown and never denies these UUIDs.
      for (const query of matches) {
        const company = object(query.state.data)?.companyId;
        if (typeof company !== "string" || !company) continue;
        for (const id of issueRefs(query)) {
          const aliases = historyAliases.get(id.toLowerCase()) ?? new Set<string>();
          aliases.add(company);
          historyAliases.set(id.toLowerCase(), aliases);
        }
      }
    }
    if (sessionEvent && event.type === "updated" && event.action.type === "success" && !event.action.manual) {
      const read = completedRead;
      sessionReads.delete(event.query);
      // A delayed response cannot verify identity across sign-out, including
      // before another tab's storage event has reached this event loop.
      if (observeStorage()) return;
      let clearedUser: string | null = null;
      try { const id = object(JSON.parse(clearToken() ?? "null"))?.userId; clearedUser = typeof id === "string" ? id : null; } catch {}
      const next = userIdOf(event.query.state.data);
      if (read && (read.epoch !== sessionEpoch
        || [read.userId, next].some(id => id && (read.revisions.get(revisionKey(id)) ?? null) !== revisionFor(id))
        || (read.clear !== clearToken() && (!clearedUser || clearedUser === read.userId || clearedUser === userIdOf(event.query.state.data))))) {
        suspendAccount(); return;
      }
    }
    if (sessionEvent && event.type === "updated" && event.action.type === "error"
      && ["auth", "forbidden"].includes(classifyError(event.action.error))) {
      clearAccountData(client);
      clear();
      client.setQueryData(queryKeys.auth.session, null);
      return;
    }
    if (suspended) {
      if (!sessionEvent || event.type !== "updated" || event.action.type !== "success" || event.action.manual || !userIdOf(event.query.state.data)) return;
      suspended = false;
    }
    if (sessionEvent && event.type === "updated" && event.action.type === "success") {
      if (!event.action.manual) { observedClear = completedRead ? completedRead.clear : clearToken(); verifyCachedSession(client); }
      const next = userIdOf(event.query.state.data);
      if (owner && next !== owner) {
        history.epoch += 1; history.denied.clear(); history.lastDenied.clear(); history.unknownDenied.clear();
        deniedChatRefs.clear(); historyAliases.clear(); historyLinks.clear();
        visits.clear();
        if (next) removeUser(owner);
        clearAccountData(client);
      }
      if (!next) { clear(); return; }
      if (next && (!event.action.manual || next !== owner)) ownerRevision = completedRead
        ? completedRead.revisions.get(revisionKey(next)) ?? null : revisionFor(next);
      owner = next;
    }
    const chatRef = taskChatFirstFrameRef(event.query.queryKey);
    const commentKey = event.query.queryKey;
    const commentRef = commentKey[0] === "issues" && commentKey[1] === "comments" && typeof commentKey[2] === "string" && commentKey[2]
      && (commentKey.length === 3 || (commentKey.length === 4 && ["recent", "earlier", "pages"].includes(String(commentKey[3]))))
      ? commentKey[2] : null;
    const commentWindow = commentRef !== null && commentKey.length === 4 && (commentKey[3] === "recent" || commentKey[3] === "earlier");
    const commentPages = commentRef !== null && (commentKey.length === 3 || (commentKey.length === 4 && commentKey[3] === "pages"));
  const linkedComment = commentKey[0] === "issues" && commentKey[1] === "comments"
    && typeof commentKey[2] === "string" && !!commentKey[2]
    && commentKey.length === 5 && commentKey[3] === "linked"
    && typeof commentKey[4] === "string" && !!commentKey[4];
    if (event.type === "updated" && event.action.type === "success" && !event.action.manual) {
      blockedQueries.delete(hashKey(event.query.queryKey));
      if (issueDetail) {
        historyReads.delete(event.query);
        confirmedDetails.add(event.query);
        confirmedDetailHashes.add(event.query.queryHash);
        // A successful core read restores task access; it never proves history access.
        // History refusals are cleared only by a later standalone collection read.
        for (const id of issueRefs(event.query)) {
          deniedIssues.delete(id);
          if (event.query.queryKey.length === 3) deniedDetails.delete(id);
        }
      }
      if (collectionRef) {
        const read = historyReads.get(event.query);
        historyReads.delete(event.query);
        if (read?.epoch === history.epoch) {
          const ref = collectionRef.toLowerCase();
          if (!read.companyId) history.unknownDenied.add(ref);
          else history.unknownDenied.delete(ref);
          const companies = historyAliases.get(ref) ?? new Set<string>();
          const cores = [...client.getQueryCache().getAll()].filter(query =>
            query.queryKey[0] === "issues" && query.queryKey[1] === "detail" && issueRefs(query).some(id => id.toLowerCase() === ref));
          for (const core of cores) {
            const company = object(core.state.data)?.companyId;
            if (typeof company === "string") companies.add(company);
          }
          for (const company of (read.companyId ? [read.companyId] : [])) {
            const key = historyKey(company, ref);
            const deniedAt = history.denied.get(key);
            if (deniedAt !== undefined && read.position > deniedAt) history.denied.delete(key);
            if (read.position > (history.lastDenied.get(key) ?? 0)) deniedChatRefs.delete(ref);
            // Also clear the refusal on proven aliases of the same task once a
            // fresh standalone collection read succeeds after the denial? No:
            // CMP-3941 clears only `ref` itself; keep that exact behavior!
          }
        }
      }
    }
    // A direct local core write can confirm the core projection over a restored
    // snapshot, but it must not revoke an access denial or open history.
    if (event.type === "updated" && event.action.type === "success" && event.action.manual && issueDetail && wasRestored) {
      confirmedDetails.add(event.query);
      confirmedDetailHashes.add(event.query.queryHash);
    }
    if (event.type === "updated" && event.action.type === "error" && !isTransientError(event.action.error)) {
      blockedQueries.add(hashKey(event.query.queryKey));
      const userId = owner ?? userIdOf(client.getQueryData(queryKeys.auth.session));
      const saved = userId ? readSaved(userId) : [];
      const refusal = classifyError(event.action.error);
      const issueReadDenied = issueDetail && ["auth", "forbidden", "not_found"].includes(refusal);
      const fullDetailDenied = issueReadDenied && event.query.queryKey.length === 3;
      const relatedDetailQueries = issueReadDenied ? client.getQueryCache().getAll().filter(query =>
        query.queryKey[0] === "issues" && query.queryKey[1] === "detail"
        && (query.queryKey.length === 3 || (query.queryKey.length === 4 && query.queryKey[3] === "core"))
        && issueRefs(query).some(id => issueRefs(event.query).includes(id))
      ) : [];
      const hasConfirmedReadableCore = fullDetailDenied && relatedDetailQueries.some(query =>
        query.queryKey[3] === "core" && isConfirmedQueryRead(client, query.queryKey));
      const hasPendingCore = fullDetailDenied && relatedDetailQueries.some(query =>
        query.queryKey[3] === "core" && query.state.fetchStatus !== "idle");
      if (fullDetailDenied) {
        const deniedIds = new Set(issueRefs(event.query));
        for (const id of deniedIds) deniedDetails.add(id);
        for (const query of client.getQueryCache().getAll()) {
          if (query.queryKey[0] === "issues" && query.queryKey[1] === "detail"
            && query.queryKey.length === 3 && issueRefs(query).some(id => deniedIds.has(id))) {
            confirmedDetails.delete(query);
            confirmedDetailHashes.delete(query.queryHash);
            query.setState({ data: undefined, dataUpdatedAt: 0, error: event.action.error, status: "error", fetchStatus: "idle" });
          }
        }
      }
      const revokesTask = issueDetail
        ? issueReadDenied && !(fullDetailDenied && (hasConfirmedReadableCore || hasPendingCore))
        : !commentRef && chatRef !== null && (["auth", "forbidden"].includes(refusal) || (refusal === "not_found" && event.query.queryKey[1] === "comments"));
      const refusesHistory = (commentWindow || commentPages || (commentRef !== null && commentKey[3] === "earlier"))
        && ["auth", "forbidden", "not_found"].includes(refusal);
      const refusesLinkedComment = linkedComment && ["auth", "forbidden", "not_found"].includes(refusal);
      if (refusesLinkedComment) {
        // A linked comment has its own authorization boundary. Clear only this
        // comment query and its persisted copy; it says nothing about history.
        event.query.setState({ data: undefined, dataUpdatedAt: 0, error: event.action.error, status: "error", fetchStatus: "idle" });
        if (userId) scrubSavedQuery(userId, event.query.queryHash);
        flush();
        return;
      }
      if (revokesTask || refusesHistory) {
        // A refused task read, or a refused read of its saved chat, removes the
        // task and its saved chat at once, from memory and from storage.
        const ids = new Set(issueDetail ? issueRefs(event.query) : [(chatRef ?? commentRef)!.toLowerCase()]);
        const matches = (query: Query) => {
          // First-frame persistence intentionally excludes pages and earlier.
          // A collection refusal still has to cancel and scrub every window.
          const ref = commentRefForQuery(query.queryKey) ?? taskChatFirstFrameRef(query.queryKey);
          if (ref !== null) return ids.has(ref.toLowerCase());
          if (!revokesTask || query.queryKey[0] !== "issues" || query.queryKey[1] !== "detail"
            || !issueRefs(query).some(id => ids.has(id))) return false;
          // A full-detail refusal invalidates cached projections, but it must
          // not cancel an independent core read already in flight.
          const isCore = query.queryKey[3] === "core";
          return !(isCore && query.state.fetchStatus === "fetching");
        };
        // Only a uniquely owned collection read may expand its ref to task
        // aliases. A colliding identifier must clear its own refused window
        // without deleting either candidate task's core projection.
        if (!refusesHistory || (historyReads.get(event.query)?.companyId && !historyReads.get(event.query)?.ambiguous)) {
          for (const query of [...client.getQueryCache().getAll(), ...saved.flatMap(entry => entry.state.queries)].filter(query => Array.isArray(query?.queryKey) && query.queryKey[0] === "issues" && query.queryKey[1] === "detail" && issueRefs(query).some(id => ids.has(id)))) {
            for (const id of issueRefs(query)) ids.add(id);
          }
        }
        const related = [...client.getQueryCache().getAll(), ...saved.flatMap(entry => entry.state.queries)]
          .filter(query => query?.queryKey?.[0] === "issues" && query.queryKey[1] === "detail" && issueRefs(query).some(id => ids.has(id)));
        const companyIds = new Set(related.map(query => object(query.state.data)?.companyId).filter((id): id is string => typeof id === "string"));
        const read = historyReads.get(event.query);
        const companyId = read?.companyId;
        if (typeof companyId === "string") companyIds.add(companyId);
        // A refused core/detail read has no history-read owner. Resolve its
        // company from the task projections captured above, before clearing
        // them; never scrub a list when the evidence spans companies.
        const provenCompanyId = companyId ?? (companyIds.size === 1 ? [...companyIds][0] : undefined);
        const collectionRefusal = refusesHistory;
        if (issueDetail || collectionRefusal) {
          const position = ++history.position;
          if (issueDetail) {
            for (const id of ids) for (const company of companyIds) {
              const key = historyKey(company, id);
              history.denied.set(key, position);
              history.lastDenied.set(key, position);
            }
          } else {
            const requestedRef = (chatRef ?? commentRef)!.toLowerCase();
            if (read?.ambiguous || !companyId) history.unknownDenied.add(requestedRef);
            const refsByCompany = new Map<string, Set<string>>();
            for (const query of (companyId ? related : [])) {
              const company = object(query.state.data)?.companyId;
              if (typeof company !== "string" || !company || company !== companyId) continue;
              const refs = refsByCompany.get(company) ?? new Set<string>();
              for (const id of issueRefs(query)) refs.add(id.toLowerCase());
              refsByCompany.set(company, refs);
            }
            if (read?.ambiguous || !companyId) {
              // Unknown ownership closes only the explicitly requested ref.
              // Never infer task-wide denial from a late or colliding alias.
              refsByCompany.clear();
            }
            if (typeof companyId === "string" && companyId) {
              const refs = refsByCompany.get(companyId) ?? new Set<string>();
              refs.add(requestedRef);
              refsByCompany.set(companyId, refs);
            }
            const companiesByRef = new Map<string, Set<string>>();
            for (const [company, refs] of refsByCompany) for (const id of refs) {
              const companies = companiesByRef.get(id) ?? new Set<string>();
              companies.add(company);
              companiesByRef.set(id, companies);
            }
            const ambiguousRefs = new Set([...companiesByRef].filter(([, companies]) => companies.size > 1).map(([id]) => id));
            for (const [id, companies] of companiesByRef) {
              const aliases = historyAliases.get(id) ?? new Set<string>();
              for (const company of companies) aliases.add(company);
              historyAliases.set(id, aliases);
            }
            for (const [company, refs] of refsByCompany) {
              // If a core's alias is ambiguous, none of its aliases can safely
              // inherit a refusal from that identifier.
              if ([...refs].some(id => ambiguousRefs.has(id))) refs.clear();
              if (refs.size === 0) refsByCompany.delete(company);
            }
            // Ref strings are not globally unique across companies. Preserve
            // only associations supported by a full/core row from that company.
            for (const [company, relatedIds] of refsByCompany) {
              // Repeated refusals may arrive after all detail projections have
              // been removed. Reuse the previously proven task-local alias set.
              for (const id of [...relatedIds]) {
                for (const alias of historyLinks.get(historyKey(company, id)) ?? []) relatedIds.add(alias);
              }
              for (const id of relatedIds) {
                const aliases = historyLinks.get(historyKey(company, id)) ?? new Set<string>();
                for (const alias of relatedIds) aliases.add(alias);
                historyLinks.set(historyKey(company, id), aliases);
              }
              for (const id of relatedIds) {
                const aliases = historyAliases.get(id) ?? new Set<string>();
                aliases.add(company);
                historyAliases.set(id, aliases);
                const key = historyKey(company, id);
                history.denied.set(key, position);
                history.lastDenied.set(key, position);
                deniedChatRefs.add(id);
              }
            }
          }
        }
        if (revokesTask) for (const id of ids) { deniedIssues.add(id); visits.delete(id); }
        if (revokesTask && typeof provenCompanyId === "string") for (const query of client.getQueryCache().getAll()) {
          if (isCompanyIssueList(query.queryKey, provenCompanyId)) {
            query.setData(scrubIssueRows(query.state.data, ids, provenCompanyId));
          }
        }
        // Chat keys of the task's other refs (an id when it was read by identifier).
        for (const query of client.getQueryCache().getAll()) {
          const ref = taskChatFirstFrameRef(query.queryKey);
          if (revokesTask && ref !== null && ids.has(ref.toLowerCase())) deniedIssues.add(ref.toLowerCase());
        }
        const unconfirmedSnapshotCore = collectionRefusal && typeof companyId === "string" && !read?.ambiguous ? client.getQueryCache().getAll().filter(query =>
          query.queryKey[0] === "issues" && query.queryKey[1] === "detail"
          && issueRefs(query).some(id => ids.has(id))
          && !confirmedDetails.has(query) && query.state.fetchStatus === "idle") : [];
        // A restored projection may have been removed from QueryCache before
        // this refusal. Scrub its disk-only full/core siblings as unverified
        // task data, while keeping any live confirmed or pending projection.
        if (collectionRefusal && typeof companyId === "string" && !read?.ambiguous) {
          const liveDetails = client.getQueryCache().getAll().filter(query =>
            query.queryKey[0] === "issues" && query.queryKey[1] === "detail"
            && issueRefs(query).some(id => ids.has(id)));
          for (const entry of saved) {
            if (entry.companyId !== companyId) continue;
            for (const query of savedQueries(entry, [companyId]).filter(query =>
              query.queryKey[0] === "issues" && query.queryKey[1] === "detail"
              && issueRefs(query).some(id => ids.has(id)))) {
              const hash = hashKey(query.queryKey);
              const live = liveDetails.find(candidate => candidate.queryHash === hash);
              if (live && (confirmedDetails.has(live) || live.state.fetchStatus !== "idle")) continue;
              for (const id of issueRefs(query)) deniedIssues.add(id.toLowerCase());
            }
          }
        }
        void client.cancelQueries({ predicate: matches }, { revert: false, silent: true });
        for (const query of unconfirmedSnapshotCore) {
          for (const id of issueRefs(query)) { deniedIssues.add(id); visits.delete(id); }
          query.setState({ data: undefined, dataUpdatedAt: 0, error: null, status: "pending", fetchStatus: "idle" });
        }
        for (const query of client.getQueryCache().getAll().filter(query => matches(query)
          && (revokesTask || (collectionRefusal && !confirmedDetails.has(query))))) query.setState({ data: undefined, dataUpdatedAt: 0,
          error: collectionRefusal && query.queryKey[0] === "issues" && query.queryKey[1] === "detail" ? null : event.action.error,
          status: collectionRefusal && query.queryKey[0] === "issues" && query.queryKey[1] === "detail" ? "pending" : "error", fetchStatus: "idle" });
        if (userId && (revokesTask || refusesHistory)) scrubSaved(userId, saved,
          revokesTask && typeof provenCompanyId === "string" ? { companyId: provenCompanyId, refs: ids } : undefined);
      }
      flush(); return;
    }
    cancelTimer();
    timer = setTimeout(flush, options.debounceMs ?? 250);
  });
  const onStorage = (event: StorageEvent) => {
    if (owner && event.key === revisionKey(owner) && event.newValue !== ownerRevision) { suspendAccount(); return; }
    if (event.key !== QUERY_CACHE_CLEARED && !(event.key === QUERY_CACHE_ACTIVE && event.newValue !== owner)) return;
    if (event.key === QUERY_CACHE_CLEARED && event.newValue !== clearToken()) return;
    if (event.key === QUERY_CACHE_CLEARED) {
      try { const id = object(JSON.parse(event.newValue ?? "null"))?.userId; if (typeof id === "string") removeUser(id, true); } catch {}
    }
    observeStorage();
  };
  const onPageHide = () => flush();
  target?.addEventListener("storage", onStorage);
  target?.addEventListener("pagehide", onPageHide);
  const dispose = () => {
    disposed = true;
    cancelTimer();
    unsubscribe();
    target?.removeEventListener("storage", onStorage);
    target?.removeEventListener("pagehide", onPageHide);
    if (controllers.get(client) === controller) controllers.delete(client);
  };
  const open = (issueId: string) => {
    const at = now();
    visits.set(issueId.toLowerCase(), at);
  };
  const recordManualHistoryDenial = (issueRef: string, error: unknown) => {
    if (disposed || isTransientError(error)) return;
    const refusal = classifyError(error);
    if (!["auth", "forbidden", "not_found"].includes(refusal)) return;
    const requestedRef = issueRef.toLowerCase();
    const userId = owner ?? userIdOf(client.getQueryData(queryKeys.auth.session));
    const saved = userId ? readSaved(userId) : [];
    const savedCompanyIds = userId ? approvedCompanies(userId, saved) : [];
    const allDetails = [
      ...client.getQueryCache().getAll().filter(query => query.queryKey[0] === "issues" && query.queryKey[1] === "detail"),
      ...saved.flatMap(entry => savedQueries(entry, savedCompanyIds)).filter(query => query.queryKey[0] === "issues" && query.queryKey[1] === "detail"),
    ];
    const matchesRef = allDetails.filter(query => issueRefs(query).some(id => id.toLowerCase() === requestedRef));
    const owners = new Set(matchesRef.flatMap(query => {
      const company = object(query.state.data)?.companyId;
      const id = object(query.state.data)?.id;
      return typeof company === "string" && company && typeof id === "string" && id
        ? [`${company.toLowerCase()}\0${id.toLowerCase()}`] : [];
    }));
    if (owners.size === 0) {
      for (const company of historyAliases.get(requestedRef) ?? []) owners.add(`${company.toLowerCase()}\0${requestedRef}`);
    } else {
      for (const company of historyAliases.get(requestedRef) ?? []) {
        const lower = company.toLowerCase();
        if (![...owners].some(o => o.startsWith(`${lower}\0`))) {
          owners.add(`${lower}\0${requestedRef}`);
        }
      }
    }
    const companies = new Set([...owners].map(o => o.split("\0", 1)[0]!));
    const ambiguous = owners.size !== 1;
    const companyId = owners.size === 1 && companies.size === 1 ? [...companies][0]! : null;
    const ids = new Set<string>([requestedRef]);
    if (companyId && !ambiguous) {
      for (const query of matchesRef) {
        if (String(object(query.state.data)?.companyId ?? "").toLowerCase() !== companyId) continue;
        for (const id of issueRefs(query)) ids.add(id.toLowerCase());
      }
      for (const id of [...ids]) {
        for (const alias of historyLinks.get(historyKey(companyId, id)) ?? []) ids.add(alias);
      }
    }
    const position = ++history.position;
    if (ambiguous || !companyId) {
      history.unknownDenied.add(requestedRef);
      deniedChatRefs.add(requestedRef);
    } else {
      for (const id of ids) {
        const aliases = historyLinks.get(historyKey(companyId, id)) ?? new Set<string>();
        for (const alias of ids) aliases.add(alias);
        historyLinks.set(historyKey(companyId, id), aliases);
        const companiesForId = historyAliases.get(id) ?? new Set<string>();
        companiesForId.add(companyId);
        historyAliases.set(id, companiesForId);
        const key = historyKey(companyId, id);
        history.denied.set(key, position);
        history.lastDenied.set(key, position);
        deniedChatRefs.add(id);
      }
    }
    const matches = (query: Query) => {
      const ref = commentRefForQuery(query.queryKey) ?? taskChatFirstFrameRef(query.queryKey);
      return ref !== null && ids.has(ref.toLowerCase());
    };
    void client.cancelQueries({ predicate: matches }, { revert: false, silent: true });
    for (const query of client.getQueryCache().getAll().filter(query => matches(query) && !confirmedDetails.has(query))) {
      blockedQueries.add(query.queryHash);
      query.setState({ data: undefined, dataUpdatedAt: 0, error: error instanceof Error ? error : new Error(String(error)), status: "error", fetchStatus: "idle" });
    }
    if (userId) scrubSaved(userId, saved);
    flush();
  };
  const controller = { clear, open, recordManualHistoryDenial, history, historyAliases, historyLinks, dispose };
  controllers.set(client, controller);
  return { flush, clear, dispose };
}

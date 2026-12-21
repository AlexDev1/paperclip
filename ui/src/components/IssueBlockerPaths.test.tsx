// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { LiveEvent } from "@paperclipai/shared";
import { afterEach, expect, it, vi } from "vitest";
import { IssueBlockerPaths } from "./IssueBlockerPaths";

const live = vi.hoisted(() => ({ handler: null as ((event: LiveEvent) => void) | null }));
vi.mock("@/context/LiveUpdatesProvider", () => ({ useCompanyLiveEvent: (handler: (event: LiveEvent) => void) => { live.handler = handler; } }));
vi.mock("@/api/issues", () => ({ issuesApi: { blockerPaths: vi.fn(async () => ({ paths: [] })) } }));
vi.mock("@/lib/router", () => ({ Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span> }));

afterEach(() => { vi.useRealTimers(); live.handler = null; });

it("refreshes an open path after related task activity, coalescing events", () => {
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(<QueryClientProvider client={client}><IssueBlockerPaths issueId="target" agentNames={new Map()} /></QueryClientProvider>));
  const event = (action: string): LiveEvent => ({ id: 1, companyId: "company", type: "activity.logged", createdAt: "2026-12-20T00:00:00Z", payload: { entityType: "issue", entityId: "blocker", action } });
  live.handler?.(event("issue.updated"));
  vi.advanceTimersByTime(250);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["issues", "detail", "target"] });
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["issue-blocker-paths", "target"], exact: true });
  const details = host.querySelector("details")!;
  flushSync(() => { details.open = true; details.dispatchEvent(new Event("toggle", { bubbles: true })); });
  vi.advanceTimersByTime(0); // jsdom also emits its own toggle event.
  invalidate.mockClear();
  live.handler?.(event("issue.updated"));
  live.handler?.(event("issue.relation_created"));
  live.handler?.(event("issue.comment_added"));
  vi.advanceTimersByTime(250);
  expect(invalidate).toHaveBeenCalledTimes(2);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["issue-blocker-paths", "target"], exact: true });
  flushSync(() => root.unmount());
  client.clear();
});

it("orders verified roots by attention and shows live work only from run presence", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (id: string) => ({ id, identifier: id, title: id, status: "todo", assigneeAgentId: null, assigneeUserId: null });
  client.setQueryData(["issue-blocker-paths", "target"], { paths: [
    { complete: true, nodes: [node("target"), node("A-1")] },
    { complete: true, nodes: [node("target"), node("B-2")] },
  ] });
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(<QueryClientProvider client={client}><IssueBlockerPaths issueId="target" agentNames={new Map()} attentionId="B-2" liveIssueIds={new Set(["B-2"])} /></QueryClientProvider>));
  const details = host.querySelector("details")!;
  flushSync(() => { details.open = true; details.dispatchEvent(new Event("toggle", { bubbles: true })); });
  const rows = [...host.querySelectorAll("li")];
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("B-2 · todo · Running · Root blocker");
  expect(rows[1].textContent).toContain("A-1 · todo · Root blocker");
  flushSync(() => root.unmount());
  client.clear();
});

it("shows a verified root before expansion and hides counts for incomplete paths", () => {
  const client = new QueryClient();
  const node = (id: string) => ({ id, identifier: id, title: id, status: "todo", assigneeAgentId: null, assigneeUserId: null });
  const host = document.createElement("div");
  const root = createRoot(host);
  const summary = { complete: true, roots: [
    { direct: node("DIRECT"), root: node("A-1") },
    { direct: node("OTHER"), root: node("B-2") },
  ] };
  const render = (complete: boolean) => <QueryClientProvider client={client}><IssueBlockerPaths issueId="target" agentNames={new Map()} attentionId="B-2" summary={{ ...summary, complete }} /></QueryClientProvider>;
  flushSync(() => root.render(render(true)));
  expect(host.querySelector("p")?.textContent).toContain("Root blocker B-2 · todo · Direct blocker OTHER · 1 more");
  expect(host.querySelector("details")?.open).toBe(false);
  flushSync(() => root.render(render(false)));
  expect(host.querySelector("p")?.textContent).not.toContain("more");
  flushSync(() => root.unmount());
  client.clear();
});

it("places the blocker summary in details when a run is the primary state", () => {
  const client = new QueryClient();
  const node = { id: "ROOT", identifier: "ROOT", title: "Root", status: "todo", assigneeAgentId: null, assigneeUserId: null };
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(<QueryClientProvider client={client}><IssueBlockerPaths issueId="target" agentNames={new Map()} secondary summary={{ complete: true, roots: [{ direct: node, root: node }] }} /></QueryClientProvider>));
  const outer = host.querySelector("details")!;
  expect(outer.open).toBe(false);
  expect(outer.querySelector(":scope > summary")?.textContent).toBe("Show blocker details");
  expect(outer.querySelector("p")?.textContent).toContain("Root blocker ROOT");
  flushSync(() => root.unmount());
  client.clear();
});

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { useCompanyLiveEvent } from "@/context/LiveUpdatesProvider";
import { isVisibleRowDetailRelationAction } from "@/lib/live-invalidation-policy";
import { issueWaitingOf } from "@/lib/liveIssueIds";
import { Link } from "@/lib/router";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { queryKeys } from "@/lib/queryKeys";
import type { IssueVisibleBlockerSummary } from "@paperclipai/shared";

export function IssueBlockerPaths({ issueId, issueRef, agentNames, attentionId, liveIssueIds, summary, secondary = false }: {
  issueId: string;
  issueRef?: string;
  agentNames: ReadonlyMap<string, string>;
  attentionId?: string | null;
  liveIssueIds?: ReadonlySet<string>;
  summary?: IssueVisibleBlockerSummary | null;
  secondary?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const paths = useQuery({ queryKey: ["issue-blocker-paths", issueId], queryFn: () => issuesApi.blockerPaths(issueId), enabled: open });
  useEffect(() => () => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
  }, [issueId, open]);
  useCompanyLiveEvent(event => {
    if (event.type !== "activity.logged" || event.payload.entityType !== "issue") return;
    const action = typeof event.payload.action === "string" ? event.payload.action : null;
    // A previously closed or inaccessible node can become part of a path, so
    // the currently visible node ids are insufficient to filter this event.
    if (action !== "issue.updated" && !isVisibleRowDetailRelationAction(action)) return;
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      if (open) void queryClient.invalidateQueries({ queryKey: ["issue-blocker-paths", issueId], exact: true });
      for (const ref of new Set([issueId, issueRef].filter((value): value is string => Boolean(value)))) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(ref) });
      }
    }, 250);
  });
  const orderedPaths = [...(paths.data?.paths ?? [])].sort((a, b) => {
    const left = a.nodes[a.nodes.length - 1];
    const right = b.nodes[b.nodes.length - 1];
    return Number(b.complete && right?.id === attentionId) - Number(a.complete && left?.id === attentionId)
      || Number(b.complete) - Number(a.complete)
      || (left?.identifier ?? left?.id ?? "").localeCompare(right?.identifier ?? right?.id ?? "");
  });
  const roots = [...(summary?.roots ?? [])].sort((a, b) =>
    Number(b.root.id === attentionId) - Number(a.root.id === attentionId)
    || (a.root.identifier ?? a.root.id).localeCompare(b.root.identifier ?? b.root.id));
  const first = roots[0];
  const content = <div className="my-2 text-sm text-muted-foreground">
    {first ? <p>Root blocker <Link className="underline underline-offset-2" to={createIssueDetailPath(first.root.identifier ?? first.root.id)}>{first.root.identifier ?? first.root.title}</Link>
      {` · ${first.root.status}${first.root.assigneeAgentId && agentNames.has(first.root.assigneeAgentId) ? ` · ${agentNames.get(first.root.assigneeAgentId)}` : ""}${liveIssueIds?.has(first.root.id) ? issueWaitingOf(liveIssueIds, first.root.id) ? " · Queued" : " · Running" : ""}`}
      {first.direct.id !== first.root.id ? <> · Direct blocker <Link className="underline underline-offset-2" to={createIssueDetailPath(first.direct.identifier ?? first.direct.id)}>{first.direct.identifier ?? first.direct.title}</Link></> : null}
      {summary?.complete && roots.length > 1 ? ` · ${roots.length - 1} more` : null}
    </p> : summary && !summary.complete ? <p>Blocker path incomplete.</p> : null}
    <details onToggle={event => {
    const nextOpen = event.currentTarget.open;
    if (nextOpen) void queryClient.invalidateQueries({ queryKey: ["issue-blocker-paths", issueId], exact: true, refetchType: "none" });
    setOpen(nextOpen);
  }}>
    <summary className="cursor-pointer">Show blocker paths</summary>
    {paths.isLoading ? <p>Loading blocker paths…</p> : paths.isError ? <p role="alert">Could not load blocker paths.</p> : paths.data ? (
      orderedPaths.length ? <ul className="mt-1 space-y-1">{orderedPaths.map((path, index) => <li key={index}>
        {path.nodes.map((node, nodeIndex) => <span key={node.id}>{nodeIndex ? " → " : ""}<Link className="underline underline-offset-2" to={createIssueDetailPath(node.identifier ?? node.id)}>{node.identifier ?? node.title}</Link>{nodeIndex === path.nodes.length - 1 ? ` · ${node.status}${node.assigneeAgentId && agentNames.has(node.assigneeAgentId) ? ` · ${agentNames.get(node.assigneeAgentId)}` : ""}${liveIssueIds?.has(node.id) ? issueWaitingOf(liveIssueIds, node.id) ? " · Queued" : " · Running" : ""}` : ""}</span>)}
        {path.complete ? " · Root blocker" : " · Path incomplete"}
      </li>)}</ul> : <p>No open formal blockers.</p>
    ) : null}
    </details>
  </div>;
  return secondary ? <details className="my-2 text-sm text-muted-foreground"><summary className="cursor-pointer">Show blocker details</summary>{content}</details> : content;
}

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { DocumentRevision, Issue } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { issuesApi } from "@/api/issues";
import { executionWorkspacesApi } from "@/api/execution-workspaces";
import { workTimelineApi } from "@/api/workTimeline";
import { queryKeys } from "@/lib/queryKeys";
import { buildLineDiff } from "@/lib/line-diff";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { agentName, assignment, ref, type TaskContext } from "./RoadmapViews";
import { workspaceFor, type Membership } from "./roadmap";

export function Choice({ label, value, onChange, options }: {
  label: string; value: string; onChange: (value: string) => void; options: [string, string][];
}) {
  return <Select value={value} onValueChange={onChange}>
    <SelectTrigger aria-label={label} className="max-w-full min-w-0"><SelectValue placeholder={label} /></SelectTrigger>
    <SelectContent>{options.map(([id, text]) => <SelectItem key={id} value={id}>{text}</SelectItem>)}</SelectContent>
  </Select>;
}

function stamp(value: Date | string) {
  return new Date(value).toLocaleString();
}

export function PlanHistory({ revisions, selected, records, tasks, agents, decisions, select }: {
  revisions: DocumentRevision[]; selected?: DocumentRevision; records: Membership[]; decisions: Map<string, string>;
  tasks: Map<string, Issue>; agents: TaskContext["agents"]; select: (id: string) => void;
}) {
  const current = selected ?? revisions[0];
  const [compareId, setCompareId] = useState("");
  const other = revisions.find(r => r.id === compareId && r.id !== current?.id);
  const [a, b] = current && other && current.revisionNumber < other.revisionNumber ? [current, other] : [other, current];
  const byRevision = new Map(records.map(r => [r.acceptedPlanRevisionId, r]));
  const before = a && byRevision.get(a.id);
  const after = b && byRevision.get(b.id);
  const left = new Set(before?.childIssueIds);
  const right = new Set(after?.childIssueIds);
  const changes = [
    ...[...left].filter(id => !right.has(id)).map(id => ({ id, marker: "−" })),
    ...[...right].filter(id => !left.has(id)).map(id => ({ id, marker: "+" })),
  ];
  const diff = useMemo(() => {
    if (!a || !b) return null;
    // buildLineDiff uses a matrix. Fall back to side-by-side text for large plans.
    if (a.body.split("\n").length * b.body.split("\n").length > 1_000_000) return null;
    return buildLineDiff(a.body, b.body);
  }, [a, b]);
  if (!current) return <p>No saved revisions.</p>;
  return <section className={cn("space-y-3 rounded-lg border p-4 text-sm", ANALYTICS_MASK_CLASS)}>
    <div className="flex flex-wrap items-center gap-2">
      <Choice label="Plan revision" value={current.id} onChange={select}
        options={revisions.map(r => [r.id, "r" + r.revisionNumber + (byRevision.has(r.id) ? " · Accepted" : decisions.has(r.id) ? " · " + decisions.get(r.id) : "")])} />
      {!selected && <Button variant="outline" size="sm" onClick={() => select(current.id)}>View r{current.revisionNumber} tasks</Button>}
      {revisions.length > 1 && <Choice label="Compare revisions" value={other?.id ?? "none"}
        onChange={setCompareId} options={[["none", "Compare with…"], ...revisions.filter(r => r !== current)
          .map((r): [string, string] => [r.id, "r" + r.revisionNumber])]} />}
      <span className="text-xs text-muted-foreground">{stamp(current.createdAt)} · {current.createdByAgentId
        ? agentName(current.createdByAgentId, agents) : current.createdByUserId ?? "System"}</span>
    </div>
    {current.changeSummary && <p>{current.changeSummary}</p>}
    {a && b ? <>
      <h4 className="font-medium">r{a.revisionNumber} → r{b.revisionNumber}</h4>
      {before && after ? <div className="space-y-1">
        <p className="text-xs text-muted-foreground">Created tasks by revision · Current titles · Removal does not imply cancellation</p>
        {changes.length === 0 && <p>No membership changes.</p>}
        {changes.map(({ id, marker }) => {
          const task = tasks.get(id);
          return task && <p key={id}>{marker} {ref(task)} · {task.title}</p>;
        })}
      </div> : <p>Task membership is unavailable for one or both revisions.</p>}
      {diff ? <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words bg-muted/30 p-3 font-mono text-xs">
        {diff.map((line, i) => <span key={i} className={cn("block", line.kind === "added" && "bg-(--status-task-done)/15", line.kind === "removed" && "bg-destructive/10")}>
          {line.kind === "added" ? "+ " : line.kind === "removed" ? "− " : "  "}{line.text}
        </span>)}
      </pre> : <div className="grid gap-3 md:grid-cols-2">{[a, b].map(r =>
        <pre key={r.id} className="max-h-72 overflow-auto whitespace-pre-wrap text-xs">{r.body}</pre>)}</div>}
    </> : <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-sm">{current.body}</pre>}
  </section>;
}

export function RoadmapTask({ task, tasks, agents, spaces, open, close, hidePaths, origin, manage }: TaskContext & {
  task: Issue; tasks: Map<string, Issue>; close: () => void; hidePaths: boolean;
}) {
  const space = workspaceFor(task, spaces);
  const wsId = space?.execution && !space.archived ? space.id : null;
  const ready = useQuery({
    queryKey: queryKeys.executionWorkspaces.closeReadiness(wsId ?? ""),
    queryFn: () => executionWorkspacesApi.getCloseReadiness(wsId!),
    enabled: !!wsId, retry: false,
  });
  const interactions = useQuery({
    queryKey: queryKeys.issues.interactions(task.id),
    queryFn: () => issuesApi.listInteractions(task.id),
  });
  const approvals = useQuery({
    queryKey: queryKeys.issues.approvals(task.id),
    queryFn: () => issuesApi.listApprovals(task.id),
  });
  const products = useQuery({
    queryKey: queryKeys.issues.workProducts(task.id),
    queryFn: ({ signal }) => issuesApi.listWorkProducts(task.id, { signal }),
  });
  const timeline = useQuery({
    queryKey: queryKeys.workTimeline(task.companyId, "roadmap:" + task.id),
    queryFn: ({ signal }) => workTimelineApi.get(task.companyId, { issueId: task.id }, { signal }),
    retry: false,
  });
  const pause = useQuery({
    queryKey: ["issues", "tree-control-state", task.id],
    queryFn: () => issuesApi.getTreeControlState(task.id),
    enabled: !!manage,
  });
  const actors = new Map(timeline.data?.actors.map(actor => [actor.id, actor.name]));
  const spans = timeline.data?.spans.filter(span => span.issueId === task.id);
  const git = wsId && !ready.isError ? ready.data?.git : null;
  const dependents = [...tasks.values()].filter(t => t.blockedBy?.some(b => !("locked" in b) && b.id === task.id));
  const parent = task.parentId ? tasks.get(task.parentId) : null;
  const related = (edge: NonNullable<Issue["blockedBy"]>[number] | Issue, index: number) => {
    if ("locked" in edge) return <p key={index} className="text-muted-foreground">Private task</p>;
    const label = (edge.identifier ?? "") + " " + edge.title;
    return <div key={edge.id} className="flex items-center justify-between gap-2 py-1">
      {tasks.has(edge.id)
        ? <button type="button" className="text-left hover:underline" onClick={() => open(edge.id)}>{label}</button>
        : <Link to={"/issues/" + (edge.identifier ?? edge.id)}>{label}</Link>}
      <IssueStatusBadge status={edge.status} displayStatus={edge.displayStatus} />
    </div>;
  };
  return <Sheet open onOpenChange={value => { if (!value) close(); }}>
    <SheetContent className={cn("w-full overflow-y-auto sm:max-w-lg", ANALYTICS_MASK_CLASS)}>
      <SheetHeader>
        <SheetTitle className="mr-6 break-words">{ref(task)} · {task.title}</SheetTitle>
        <SheetDescription>Current task state · {origin(task) || "Project"}</SheetDescription>
      </SheetHeader>
      <div className="space-y-5 break-words px-4 pb-6 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2"><IssueStatusBadge {...task} />
          {manage && <Button size="sm" variant="outline" onClick={() => manage([task])}>Manage task</Button>}
          <Button size="sm" variant="outline" asChild><Link to={"/issues/" + (task.identifier ?? task.id)}>Open task</Link></Button>
        </div>
        <div className="space-y-1">
          {pause.isError ? <p role="alert">Pause state unavailable.</p> : pause.data?.activePauseHold &&
            <p className="font-semibold">{pause.data.activePauseHold.isRoot ? "Work paused" : "Work paused by parent"}</p>}
          <p>Assigned · {assignment(task, agents)}</p>
          <p>Run · {task.activeRun ? task.activeRun.status + " · " + agentName(task.activeRun.agentId, agents) : "No active run reported"}</p>
          {task.startedAt && <p>Started · {stamp(task.startedAt)}</p>}
          {task.completedAt && <p>Completed · {stamp(task.completedAt)}</p>}
          {parent && <button type="button" onClick={() => open(parent.id)} className="underline">Parent · {ref(parent)} {parent.title}</button>}
        </div>
        <section className="space-y-2 border-t pt-4">
          <h3 className="font-medium">Dependencies</h3>
          {interactions.isError || approvals.isError ? <p role="alert">Decision status unavailable.</p> :
            (interactions.data?.some(i => i.status === "pending") || approvals.data?.some(a => a.status === "pending"))
              && <p>Awaiting a decision or response</p>}
          {task.blockedBy?.some(edge => !("locked" in edge) && edge.status !== "done" && edge.status !== "cancelled")
            && <p>Unfinished prerequisites</p>}
          {task.blockedBy?.length ? task.blockedBy.map(related) : <p className="text-muted-foreground">No recorded incoming links</p>}
          <h3 className="font-medium">Downstream in project</h3>
          {dependents.length ? dependents.map(related) : <p className="text-muted-foreground">None visible</p>}
        </section>
        <section className="space-y-2 border-t pt-4">
          <h3 className="font-medium">Git &amp; workspace</h3>
          {space ? <>
            <p>{space.name} {space.archived && "· Archived"}</p>
            <p>Recorded branch · <code>{space.branch ?? "Unknown"}</code></p>
            <p>Base ref · <code>{space.base ?? "Unknown"}</code></p>
            {!hidePaths && space.path && <p>Worktree · <code className="break-all">{space.path}</code></p>}
          </> : <p>No workspace details available</p>}
          {wsId && ready.isLoading && <p>Checking Git…</p>}
          {wsId && ready.isError && <p role="alert">Git inspection unavailable.</p>}
          {git ? <>
            <p>Git check · {stamp(new Date(ready.dataUpdatedAt))}</p>
            <p>Branch · <code>{git.branchName ?? "Unknown"}</code></p>
            {git.headSha && <code className="break-all">{git.headSha}</code>}
            <p>Included in {git.baseRef ?? "base"} · {!git.baseRef || git.isMergedIntoBase == null ? "Unknown" : git.isMergedIntoBase ? "Yes" : "No"}</p>
          </> : <p>Merge into base · Unknown</p>}
          {products.isError ? <p role="alert">Pull request data unavailable.</p> :
            products.data?.filter(p => p.type === "pull_request").map(p => <p key={p.id}>PR · {p.title} · {p.status}</p>)}
        </section>
        <section className="space-y-2 border-t pt-4">
          <h3 className="font-medium">Recent runs</h3>
          {timeline.isError ? <p role="alert">Timeline unavailable.</p> : timeline.data &&
            <><p className="text-xs text-muted-foreground">{stamp(timeline.data.window.from)} – {stamp(timeline.data.window.to)}</p>
              {!spans?.length && <p>No runs in this window</p>}
              {spans?.map(s => <p key={s.runId}>{actors.get(s.actorId) ?? "Unknown actor"} · {s.status} · {stamp(s.start)} – {s.end ? stamp(s.end) : "Ongoing"}</p>)}</>}
        </section>
      </div>
    </SheetContent>
  </Sheet>;
}

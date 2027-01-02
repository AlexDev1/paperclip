import { useState } from "react";
import type { Issue, IssueDocumentSummary } from "@paperclipai/shared";
import { ArrowRight, GitBranch, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Choice } from "./RoadmapDetails";
import { agentName, assignment, ref, roadmapGrid, TaskGrid, type TaskContext } from "./RoadmapViews";
import { progress, workspaceFor } from "./roadmap";
import { groupings, type Grouping, type Overview, type RoadmapGroup } from "./roadmap-overview";

function owner(task: Issue, context: TaskContext) {
  return task.activeRun?.status === "running" ? agentName(task.activeRun.agentId, context.agents) : assignment(task, context.agents);
}

export function groupName(group: RoadmapGroup, by: Grouping, context: TaskContext) {
  const task = group.anchor ?? group.primary;
  if (by === "agents") return owner(task, context);
  if (by === "workspaces") return workspaceFor(task, context.spaces)?.name ?? "No visible workspace";
  if (by === "plans" && !group.anchor) return "No visible plan";
  return ref(task) + " · " + task.title;
}

function SummaryLine({ values, branch }: { values: string[]; branch?: boolean }) {
  const Icon = branch ? GitBranch : Users;
  const entries = [...new Set(values)];
  return <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" title={entries.join(", ")}>
    <Icon className="size-3.5 shrink-0" />
    <span className="truncate">{entries.slice(0, 2).join(", ")}</span>
    {entries.length > 2 && <span>+{entries.length - 2}</span>}
  </span>;
}

export function RoadmapOverview({ data, by, change, focus, selectPlan, documents, context, revealClosed }: {
  data: Overview; by: Grouping; change: (by: string) => void; focus: (task: Issue) => void;
  selectPlan: (id: string) => void; documents: Map<string, IssueDocumentSummary>; context: TaskContext; revealClosed: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [allBlockers, setAllBlockers] = useState(false);
  const { groups, open, closed, blockers, singles } = data;
  const showClosed = expanded || revealClosed;
  const statuses = new Map<string, number>();
  for (const task of open) statuses.set(task.status, (statuses.get(task.status) ?? 0) + 1);
  return <div className="@container space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <strong className="text-foreground">{open.length} open</strong>
        {[...statuses].map(([s, n]) => <span key={s}>{n} {s.replaceAll("_", " ")}</span>)}
      </div>
      <Choice label="Group by" value={by} onChange={change} options={Object.entries(groupings)} />
    </div>
    {!!blockers.length && <section className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="text-sm font-semibold">What's blocking progress</h3>
        <span className="text-xs text-muted-foreground">Direct open dependents</span>
      </div>
      {blockers.slice(0, allBlockers ? undefined : 3).map(({ task, count }) =>
        <button key={task.id} type="button" onClick={() => context.open(task.id)}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted">
          <span className="font-mono text-xs text-muted-foreground">{ref(task)}</span>
          <span className="truncate">{task.title}</span>
          <span className="ml-auto shrink-0 text-xs">{task.status.replaceAll("_", " ")} · <strong>{count}</strong></span>
        </button>)}
      {blockers.length > 3 && <Button size="xs" variant="ghost" aria-expanded={allBlockers} onClick={() => setAllBlockers(!allBlockers)}>
        {allBlockers ? "Show fewer" : "All blockers · " + blockers.length}
      </Button>}
    </section>}
    {!!groups.length && <section className="space-y-2">
      <h3 className="text-sm font-semibold">{groupings[by]} · {groups.length}</h3>
      {by === "plans" && <p className="text-xs text-muted-foreground">Nearest plan in the task hierarchy. Open a plan to check accepted revision membership.</p>}
      {by === "dependencies" && <p className="text-xs text-muted-foreground">Progress includes completed direct prerequisites. Groups can share these tasks.</p>}
      <div className={roadmapGrid}>
        {groups.map(group => {
          const { primary, tasks, count, anchor } = group;
          const summary = progress([...tasks, ...group.closed]);
          const blocked = tasks.filter(t => t.status === "blocked").length;
          const name = groupName(group, by, context);
          const doc = anchor && documents.get(anchor.id);
          return <article key={group.id} className="flex min-w-0 flex-col rounded-xl border bg-card text-card-foreground shadow-xs">
            <button type="button" aria-label={"Open group " + name} onClick={() => focus(primary)}
              className="flex min-w-0 flex-1 flex-col gap-2 rounded-xl p-3 text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
              <span className="flex items-start justify-between gap-2">
                <span className="line-clamp-2 break-words text-sm font-semibold" title={name}>{name}</span>
                <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
              </span>
              <span className="flex flex-wrap gap-x-2 text-xs">
                <strong>{tasks.length} open</strong><span>{blocked} blocked</span><span className="ml-auto">{summary.done} done</span>
              </span>
              <progress aria-label="Completed tasks" className="h-1.5 w-full accent-foreground" value={summary.done} max={summary.total} />
              <span className="mb-auto text-xs">{ref(primary)} · {primary.status.replaceAll("_", " ")}{count > 0 && " · blocking " + count}</span>
              <SummaryLine values={tasks.map(t => owner(t, context))} />
              <SummaryLine branch values={tasks.map(t => {
                const ws = workspaceFor(t, context.spaces);
                return ws ? [ws.branch, ws.name].filter(Boolean).join(" · ") : "No visible workspace";
              })} />
            </button>
            <div className="flex flex-wrap items-center justify-between gap-1 px-3 pb-2">
              {by === "plans" && anchor && <Button size="xs" variant="outline" onClick={() => selectPlan(anchor.id)}>
                {doc ? "Plan · r" + doc.latestRevisionNumber : "Legacy plan"}
              </Button>}
              {context.manage && <Button size="xs" variant="ghost" onClick={() => context.manage?.(tasks)}>Manage group</Button>}
            </div>
          </article>;
        })}
      </div>
    </section>}
    {!!singles.length && <section className="space-y-2">
      <h3 className="text-sm font-semibold">No open links in this view · {singles.length}</h3>
      <TaskGrid {...context} tasks={singles} />
    </section>}
    {!!closed.length && <section className="space-y-2">
      <Button size="sm" variant="outline" aria-expanded={showClosed} disabled={revealClosed}
        onClick={() => setExpanded(!expanded)}>Completed and cancelled · {closed.length}</Button>
      {showClosed && <TaskGrid {...context} tasks={closed} />}
    </section>}
  </div>;
}

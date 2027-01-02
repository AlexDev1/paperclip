import { useMemo, useState } from "react";
import type { Agent, Issue } from "@paperclipai/shared";
import { ArrowRight, GitBranch, Minus, Plus, Scan } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AgentAvatar } from "@/components/AgentAvatar";
import { IssueStatusBadge } from "@/components/StatusBadge";
import { taskStatusVar, taskStatusVarDefault } from "@/lib/status-colors";
import { cn } from "@/lib/utils";
import { graphLevels, interval, workspaceFor, type RoadmapWorkspace } from "./roadmap";

export type TaskContext = {
  agents: Map<string, Agent>;
  spaces: Map<string, RoadmapWorkspace>;
  origin: (task: Issue) => string;
  open: (id: string) => void;
  manage?: (tasks: Issue[]) => void;
};

export function ref(task: Issue) {
  return task.identifier ?? task.id.slice(0, 8);
}

export function agentName(id: string | null, agents: TaskContext["agents"]) {
  return id ? agents.get(id)?.name ?? "Agent unavailable" : "Unassigned";
}

export function assignment(task: Issue, agents: TaskContext["agents"]) {
  return task.assigneeUserId ? "Board · " + task.assigneeUserId : agentName(task.assigneeAgentId, agents);
}

function AgentLine({ task, agents }: { task: Issue; agents: TaskContext["agents"] }) {
  const run = task.activeRun;
  const running = run?.status === "running";
  const agent = agents.get((running ? run.agentId : task.assigneeAgentId) ?? "");
  return <span className="flex min-w-0 items-center gap-2 text-xs">
    {agent && <AgentAvatar agent={agent} size={20} />}
    <span className="truncate">{running ? agentName(run.agentId, agents) : assignment(task, agents)}</span>
    {running && <span className="shrink-0 font-medium text-(--status-task-in_progress)">Running</span>}
    {run?.status === "queued" && <span className="text-muted-foreground">Queued</span>}
  </span>;
}

type ViewProps = TaskContext & { tasks: Issue[] };

function TaskCard({ task, context }: { task: Issue; context: TaskContext }) {
  const space = workspaceFor(task, context.spaces);
  return (
    <button type="button" onClick={() => context.open(task.id)}
      className="flex h-36 w-full min-w-0 flex-col justify-between rounded-xl border bg-card p-3 text-left text-card-foreground shadow-xs hover:border-foreground/50 focus-visible:ring-2 focus-visible:ring-ring">
      <span className="flex items-center justify-between gap-2">
        <span className="truncate font-mono text-xs text-muted-foreground">{ref(task)} {context.origin(task)}</span>
        <IssueStatusBadge {...task} />
      </span>
      <span className="line-clamp-2 text-sm font-semibold leading-tight" title={task.title}>{task.title}</span>
      <AgentLine task={task} agents={context.agents} />
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <GitBranch className="size-3.5 shrink-0" />
        <span className="truncate font-mono">{space?.branch ?? "Branch unknown"}</span>
        {space && <span className="ml-auto truncate">{space.name}</span>}
      </span>
    </button>
  );
}

export const roadmapGrid = "grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-3 @6xl:grid-cols-4";

export function TaskGrid(props: ViewProps) {
  return <div className={roadmapGrid}>
    {props.tasks.map(task => <TaskCard key={task.id} task={task} context={props} />)}
  </div>;
}

export function DependencyGraph(props: ViewProps) {
  const { tasks } = props;
  const { linked, singles } = useMemo(() => {
    const ids = new Set(tasks.map(t => t.id));
    const connected = new Set<string>();
    for (const t of tasks) {
      for (const edge of t.blockedBy ?? []) {
        if ("locked" in edge || !ids.has(edge.id)) continue;
        connected.add(t.id);
        connected.add(edge.id);
      }
    }
    return { linked: tasks.filter(t => connected.has(t.id)), singles: tasks.filter(t => !connected.has(t.id)) };
  }, [tasks]);
  return <div className="@container space-y-3">
    {!!linked.length && <LinkedGraph {...props} tasks={linked} />}
    {!!singles.length && <>
      <h3 className="text-sm font-medium">No links in this view · {singles.length}</h3>
      <TaskGrid {...props} tasks={singles} />
    </>}
  </div>;
}

function LinkedGraph(props: ViewProps) {
  const [zoom, setZoom] = useState(1);
  const { tasks } = props;
  const { levels, outgoing, hasCycle } = useMemo(() => graphLevels(tasks), [tasks]);
  // Geometry in rem matches w-64 / h-36, with a lane for skipping edges.
  const height = levels.reduce((max, level) => Math.max(max, level.length), 0) * 11 + 4;
  const width = levels.length * 20;
  const positions = new Map<string, { x: number; y: number }>();
  levels.forEach((level, i) => level.forEach((task, j) => positions.set(task.id, {
    x: 2 + i * 20, y: 4 + Math.min(11, (height - 4 - level.length * 11) / 2) + j * 11,
  })));
  const label = (i: number) => hasCycle && i === levels.length - 1 ? "Cycle or downstream" : "Level " + (i + 1);
  return <div>
    {hasCycle && <p role="status" className="p-3 text-sm text-destructive">Dependency cycle detected. Check incoming links in the final group.</p>}
    <div className="hidden md:block">
      <div className="overflow-auto rounded-lg border bg-muted/30" style={{ maxHeight: "70vh" }}>
        <div className="relative mx-auto" style={{ width: width + "rem", height: height + "rem", zoom }}>
          {levels.map((level, i) => <div key={i} className="absolute top-4 text-xs font-medium text-muted-foreground" style={{ left: (2 + i * 20) + "rem" }}>
            {label(i)} · {level.length}
          </div>)}
          <svg className="pointer-events-none absolute inset-0 size-full" viewBox={"0 0 " + width + " " + height} aria-hidden="true">
            {tasks.map(task => {
              const a = positions.get(task.id)!;
              const x = a.x + 16, y = a.y + 4.5;
              return outgoing.get(task.id)?.map(id => {
                const b = positions.get(id)!;
                const u = b.x, v = b.y + 4.5;
                const d = u === x + 4
                  ? "M" + x + " " + y + " C" + (x+2) + " " + y + " " + (u-2) + " " + v + " " + u + " " + v
                  : "M" + x + " " + y + " h1 V3 H" + (u-1) + " V" + v + " H" + u;
                return <g key={id} fill="none" strokeWidth=".12" stroke={task.status === "done" ? "var(--status-task-done)" : "var(--muted-foreground)"}>
                  <path d={d} strokeDasharray={task.status === "done" ? undefined : ".32 .22"} />
                  <path d={"M" + (u-.5) + " " + (v-.3) + " l.44 .3 -.44 .3"} />
                </g>;
              });
            })}
          </svg>
          {tasks.map(task => {
            const point = positions.get(task.id)!;
            return <div className="absolute w-64" key={task.id} style={{ left: point.x + "rem", top: point.y + "rem" }}>
              <TaskCard task={task} context={props} />
            </div>;
          })}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs text-muted-foreground">
        <span className="flex items-center gap-2"><ArrowRight className="size-4" /> Prerequisite to dependent · Solid when done</span>
        <div className="flex items-center gap-1">
          <Button size="icon-sm" variant="ghost" aria-label="Zoom out" disabled={zoom <= .5} onClick={() => setZoom(zoom - .25)}><Minus /></Button>
          <span className="font-mono">{Math.round(zoom * 100)}%</span>
          <Button size="icon-sm" variant="ghost" aria-label="Zoom in" disabled={zoom >= 2} onClick={() => setZoom(zoom + .25)}><Plus /></Button>
          <Button size="icon-sm" variant="ghost" aria-label="Reset zoom" onClick={() => setZoom(1)}><Scan /></Button>
        </div>
      </div>
    </div>
    <div className="space-y-4 md:hidden">
      {levels.map((level, i) => <section key={i} className="space-y-2">
        <h3 className="text-xs font-medium text-muted-foreground">{label(i)}</h3>
        {level.map(task => <div key={task.id}>
          <TaskCard task={task} context={props} />
          {!!task.blockedBy?.length && <p className="py-1 text-xs text-muted-foreground">Depends on {dependencies(task)}</p>}
        </div>)}
      </section>)}
    </div>
  </div>;
}

function dependencies(task: Issue) {
  return task.blockedBy?.map(edge => "locked" in edge ? "Private task" : edge.identifier ?? edge.title).join(", ") || "—";
}

function date(time: number) {
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function RoadmapRows({ tasks, agents, spaces, open, origin, gantt, targetDate, now }: ViewProps & {
  gantt: boolean; targetDate: string | null; now: number;
}) {
  const periods = tasks.map(task => interval(task, now));
  const target = targetDate ? new Date(targetDate + "T00:00:00").getTime() : NaN;
  let min = Number.isFinite(target) ? target : Infinity;
  let max = Number.isFinite(target) ? target : -Infinity;
  for (const p of periods) {
    if (p) { min = Math.min(min, p.start); max = Math.max(max, p.end); }
  }
  const pos = (ts: number) => (ts - min) * 100 / Math.max(1, max - min) + "%";
  return <div className="overflow-auto rounded-lg border">
    <table className="w-full text-left text-sm">
      <thead className="bg-muted/50 text-xs text-muted-foreground">
        <tr><th className="min-w-40 p-3 font-medium">Task</th>
          {gantt ? <th className="w-2/3 min-w-80 p-3 font-medium">
            Actual duration · Includes pauses {Number.isFinite(target) && "· Target " + date(target)}
            {Number.isFinite(min) && <div className="mt-2 flex justify-between font-mono"><span>{date(min)}</span><span>{date(max)}</span></div>}
          </th> : ["Status", "Agent", "Branch / workspace", "Depends on"].map(name =>
            <th key={name} className="whitespace-nowrap p-3 font-medium">{name}</th>)}
        </tr>
      </thead>
      <tbody>{tasks.map((task, i) => {
        const space = workspaceFor(task, spaces);
        const period = periods[i];
        return <tr key={task.id} className="border-t hover:bg-muted/30">
          <td className="p-3"><button type="button" onClick={() => open(task.id)} className="text-left hover:underline">
            <span className="block font-mono text-xs text-muted-foreground">{ref(task)} {origin(task)}</span>{task.title}
          </button></td>
          {gantt ? <td className="px-3"><div className="relative flex min-h-14 items-center">
            {Number.isFinite(target) && <div className="absolute inset-y-0 border-l border-dashed border-foreground" style={{ left: pos(target) }} />}
            {period ? <button type="button" className="absolute h-5 min-w-1 rounded-sm" onClick={() => open(task.id)}
              style={{ left: pos(period.start), width: pos(min + period.end - period.start), background: "var(" + (taskStatusVar[task.status] ?? taskStatusVarDefault) + ")" }}
              aria-label={ref(task) + " · " + date(period.start) + " – " + date(period.end)} title={date(period.start) + " – " + date(period.end)} />
              : <span className="text-xs text-muted-foreground">No recorded interval</span>}
          </div></td> : <>
            <td className="p-3"><IssueStatusBadge {...task} /></td>
            <td className="min-w-44 p-3"><AgentLine task={task} agents={agents} /></td>
            <td className="p-3"><code className="text-xs">{space?.branch ?? "Unknown"}</code><div className="text-xs text-muted-foreground">{space?.name ?? "—"}</div></td>
            <td className={cn("p-3 text-xs", task.status === "blocked" && "text-destructive")}>{dependencies(task)}</td>
          </>}
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

import type { Issue } from "@paperclipai/shared";
import { workspaceFor, type RoadmapWorkspace } from "./roadmap";

export const groupings = {
  dependencies: "Dependencies", plans: "Plans", parents: "Parent tasks", workspaces: "Workspaces", agents: "Agents",
};
export type Grouping = keyof typeof groupings;

export function isOpen(t: Issue) {
  return t.status !== "done" && t.status !== "cancelled";
}

// Resolve the nearest plan or the top visible parent once per path, including corrupt cycles.
function ancestorKey(index: Map<string, Issue>, plans?: Set<string>) {
  const cache = new Map<string, string>();
  return (start: Issue) => {
    const path = new Map<string, number>();
    let node = start;
    let key = "none";
    while (true) {
      const known = cache.get(node.id);
      if (known) { key = known; break; }
      if (plans?.has(node.id)) { key = node.id; break; }
      const cycle = path.get(node.id);
      if (cycle !== undefined) {
        if (!plans) key = [...path.keys()].slice(cycle).sort()[0]!;
        break;
      }
      path.set(node.id, path.size);
      const parent = index.get(node.parentId ?? "");
      if (!parent) {
        if (!plans) key = node.id;
        break;
      }
      node = parent;
    }
    for (const id of path.keys()) cache.set(id, key);
    return key;
  };
}

export function buildOverview(rows: Issue[], by: Grouping, index: Map<string, Issue>,
  plans: Set<string>, spaces: Map<string, RoadmapWorkspace>) {
  const open = rows.filter(isOpen);
  const closed = rows.filter(t => !isOpen(t));
  const visible = new Map(rows.map(t => [t.id, t]));
  const neighbors = new Map(open.map(t => [t.id, new Set<string>()]));
  const counts = new Map<string, number>();
  const waiting = new Set<string>();
  const finished = new Map<string, Set<Issue>>();
  for (const task of open) {
    const seen = new Set<string>();
    for (const edge of task.blockedBy ?? []) {
      if ("locked" in edge || edge.id === task.id || seen.has(edge.id)) continue;
      seen.add(edge.id);
      const pre = visible.get(edge.id);
      if (!pre) continue;
      if (!isOpen(pre)) {
        if (pre.status === "done") {
          const previous = finished.get(task.id) ?? new Set<Issue>();
          finished.set(task.id, previous.add(pre));
        }
        continue;
      }
      neighbors.get(task.id)!.add(pre.id);
      neighbors.get(pre.id)!.add(task.id);
      counts.set(pre.id, (counts.get(pre.id) ?? 0) + 1);
      waiting.add(task.id);
    }
  }
  const rank = (a: Issue, b: Issue) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0)
    || Number(waiting.has(a.id)) - Number(waiting.has(b.id))
    || Number(b.status === "in_review") - Number(a.status === "in_review") || a.id.localeCompare(b.id);
  const blockers = open.filter(t => counts.has(t.id)).sort(rank).map(task => ({ task, count: counts.get(task.id)! }));
  const singles: Issue[] = [];
  const buckets = new Map<string, { tasks: Issue[]; closed: Issue[] }>();
  if (by === "dependencies") {
    // Closed bridges must never merge two streams of current work.
    const visited = new Set<string>();
    for (const start of open) {
      if (visited.has(start.id)) continue;
      if (!neighbors.get(start.id)!.size) { singles.push(start); continue; }
      const tasks = [start];
      const previous = new Set<Issue>();
      let id = start.id;
      visited.add(id);
      for (const task of tasks) {
        if (task.id < id) id = task.id;
        for (const pre of finished.get(task.id) ?? []) previous.add(pre);
        for (const next of neighbors.get(task.id)!) {
          if (visited.has(next)) continue;
          visited.add(next);
          tasks.push(visible.get(next)!);
        }
      }
      buckets.set(id, { tasks, closed: [...previous] });
    }
  } else {
    const ancestor = ancestorKey(index, by === "plans" ? plans : undefined);
    for (const t of rows) {
      const agent = t.activeRun?.status === "running" ? t.activeRun.agentId : t.assigneeAgentId;
      const key = by === "agents" ? (agent ? "agent-" + agent : t.assigneeUserId ? "user-" + t.assigneeUserId : "none")
        : by === "workspaces" ? workspaceFor(t, spaces)?.id ?? "none" : ancestor(t);
      const group = buckets.get(key) ?? { tasks: [], closed: [] };
      (isOpen(t) ? group.tasks : group.closed).push(t);
      buckets.set(key, group);
    }
  }
  const groups = [...buckets].filter(([, g]) => g.tasks.length).map(([id, g]) => {
    const primary = g.tasks.reduce((a, b) => rank(a, b) <= 0 ? a : b);
    return { ...g, id, primary, count: counts.get(primary.id) ?? 0,
      anchor: by === "plans" || by === "parents" ? index.get(id) : undefined };
  }).sort((a, b) => b.tasks.length - a.tasks.length || a.id.localeCompare(b.id));
  return { groups, singles, blockers, closed, open };
}

export type Overview = ReturnType<typeof buildOverview>;
export type RoadmapGroup = Overview["groups"][number];

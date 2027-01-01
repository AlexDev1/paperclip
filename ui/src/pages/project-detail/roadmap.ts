import type { AcceptedPlanDecompositionSummary, ExecutionWorkspace, Issue, Project } from "@paperclipai/shared";

export type Membership = Pick<AcceptedPlanDecompositionSummary,
  "acceptedPlanRevisionId" | "acceptedPlanRevisionNumber" | "status" | "childIssueIds"
>;

export type RoadmapWorkspace = {
  id: string;
  name: string;
  branch: string | null;
  base: string | null;
  path: string | null;
  execution: boolean;
  archived: boolean;
};

export function workspaceIndex(project: Project, executions: ExecutionWorkspace[], hidePaths: boolean) {
  const entries = new Map<string, RoadmapWorkspace>();
  for (const ws of project.workspaces) {
    if (ws.projectId !== project.id || ws.companyId !== project.companyId) continue;
    entries.set(ws.id, {
      id: ws.id, name: ws.name, branch: null, base: ws.repoRef ?? ws.defaultRef,
      path: hidePaths ? null : ws.cwd, execution: false, archived: false,
    });
  }
  for (const ws of executions) {
    if (ws.companyId !== project.companyId || ws.projectId !== project.id) continue;
    entries.set(ws.id, {
      id: ws.id, name: ws.name, branch: ws.branchName, base: ws.baseRef,
      path: hidePaths ? null : ws.cwd, execution: true, archived: ws.status === "archived",
    });
  }
  return entries;
}

export function workspaceFor(task: Issue, index: Map<string, RoadmapWorkspace>) {
  const id = task.executionWorkspaceId ?? task.projectWorkspaceId;
  return id ? index.get(id) : undefined;
}

export function planMembership(records: Membership[], revisionId: string | null) {
  const membership = new Map<string, Membership[]>();
  for (const record of records) {
    if (revisionId && record.acceptedPlanRevisionId !== revisionId) continue;
    for (const id of record.childIssueIds) {
      const rows = membership.get(id) ?? [];
      rows.push(record);
      membership.set(id, rows);
    }
  }
  return membership;
}

export function progress(tasks: Issue[]) {
  let done = 0;
  let cancelled = 0;
  for (const task of tasks) {
    if (task.status === "done") done++;
    if (task.status === "cancelled") cancelled++;
  }
  const total = tasks.length - cancelled;
  return { done, total, cancelled, percent: total ? Math.round(100 * done / total) : null };
}

export function legacyPlan(task: Issue) {
  return task.legacyPlanDocument?.body || /<plan>\s*([\s\S]*?)\s*<\/plan>/i.exec(task.description ?? "")?.[1]?.trim();
}

// Parentage is not a dependency. Keep filtered and external blockers in the
// task details, but only draw edges with both endpoints in this projection.
export function graphLevels(tasks: Issue[]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const outgoing = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  const queue: string[] = [];
  for (const task of tasks) {
    const seen = new Set<string>();
    for (const edge of task.blockedBy ?? []) {
      if ("locked" in edge || !byId.has(edge.id) || seen.has(edge.id)) continue;
      seen.add(edge.id);
      const targets = outgoing.get(edge.id) ?? [];
      targets.push(task.id);
      outgoing.set(edge.id, targets);
    }
    remaining.set(task.id, seen.size);
    if (!seen.size) queue.push(task.id);
  }
  const levels: Issue[][] = [];
  const depth = new Map<string, number>();
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    const level = depth.get(id) ?? 0;
    (levels[level] ??= []).push(byId.get(id)!);
    for (const next of outgoing.get(id) ?? []) {
      depth.set(next, Math.max(depth.get(next) ?? 0, level + 1));
      const count = remaining.get(next)! - 1;
      remaining.set(next, count);
      if (!count) queue.push(next);
    }
  }
  const unresolved = tasks.filter((task) => remaining.get(task.id)! > 0);
  if (unresolved.length) levels.push(unresolved);
  return { levels, outgoing, hasCycle: unresolved.length > 0 };
}

export function interval(task: Issue, now: number) {
  if (!task.startedAt) return null;
  const start = new Date(task.startedAt).getTime();
  const endDate = task.completedAt ?? task.cancelledAt;
  if (!endDate && (task.status === "done" || task.status === "cancelled")) return null;
  const end = endDate ? new Date(endDate).getTime() : now;
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : null;
}

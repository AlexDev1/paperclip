import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ExecutionWorkspace, Issue, Project } from "@paperclipai/shared";
import { ChartGantt, FileText, History, LayoutGrid, Table2, Workflow } from "lucide-react";
import { useSearchParams, Link } from "@/lib/router";
import { accessApi } from "@/api/access";
import { authApi } from "@/api/auth";
import { agentsApi } from "@/api/agents";
import { issuesApi } from "@/api/issues";
import { useManagedSandboxOnly } from "@/hooks/useManagedSandboxOnly";
import { useIssuePlanDocument } from "@/hooks/useIssuePlanDocument";
import { queryKeys } from "@/lib/queryKeys";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { deriveDocumentRevisionState } from "@/lib/document-revisions";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AgentAvatar } from "@/components/AgentAvatar";
import { DependencyGraph, RoadmapRows, agentName, assignment, ref } from "./RoadmapViews";
import { Choice, PlanHistory, RoadmapTask } from "./RoadmapDetails";
import { legacyPlan, planMembership, progress, workspaceFor, workspaceIndex } from "./roadmap";
import { buildOverview, groupings, isOpen, type Grouping } from "./roadmap-overview";
import { RoadmapOverview, groupName } from "./RoadmapOverview";
import { RoadmapActions } from "./RoadmapActions";

const views = [["overview", "Overview", LayoutGrid], ["graph", "Graph", Workflow], ["gantt", "Gantt", ChartGantt], ["table", "Table", Table2]] as const;
const emptyTasks: Issue[] = [];

export function ProjectRoadmap({ project, workspaces, workspaceError, workspaceEnabled }: {
  project: Project; workspaces?: ExecutionWorkspace[]; workspaceError: boolean; workspaceEnabled: boolean;
}) {
  const { companyId, id: projectId } = project;
  const [params, setParams] = useSearchParams();
  const set = (changes: Record<string, string | null>) => {
    // BrowserRouter updates history before React commits its transition.
    // A second quick action must preserve the first navigation.
    const next = new URLSearchParams(window.location.search);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { preventScrollReset: true });
  };
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [agent, setAgent] = useState("all");
  const [workspace, setWorkspace] = useState("all");
  const [history, setHistory] = useState(false);
  const clear = () => { setQuery(""); setStatus("all"); setAgent("all"); setWorkspace("all"); };
  const [selection, setSelection] = useState<{ tasks: Issue[]; group: Issue[] } | null>(null);
  const [includeClosed, setIncludeClosed] = useState(false);
  const groupBy = Object.keys(groupings).find(key => key === params.get("groupBy")) as Grouping | undefined;
  const by = groupBy ?? "dependencies";
  const groupKey = params.get("group");
  const mode = views.find(([id]) => id === params.get("view"))?.[0] ?? (params.has("plan") || groupKey ? "graph" : "overview");
  const session = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession() });
  const board = useQuery({
    queryKey: queryKeys.access.currentBoardAccess, queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: !!session.data?.user?.id,
  });
  const canManage = !!session.data?.user?.id && !board.isError && board.data?.companyIds?.includes(companyId);
  const { hideHostPaths } = useManagedSandboxOnly();
  const projectKey = queryKeys.issues.listByProject(companyId, projectId);
  const filters = { projectId, includeRoutineExecutions: true, includeAgentCreatedTasks: true };
  const list = useQuery({
    queryKey: [...projectKey, "roadmap"],
    queryFn: ({ signal }) => issuesApi.listAll(companyId, { ...filters, includeBlockedBy: true }, { signal }),
  });
  const documents = useQuery({
    queryKey: [...projectKey, "roadmap-plans"],
    queryFn: async ({ signal }) => {
      const rows = await issuesApi.listAll(companyId, { ...filters, hasPlanDocument: true }, { signal });
      return issuesApi.planSummaries(companyId, rows.map(t => t.id), { signal });
    },
  });
  const people = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const all = list.data ?? emptyTasks;
  const tasks = useMemo(() => new Map(all.map(t => [t.id, t])), [all]);
  const agents = useMemo(() => new Map((people.isError ? [] : people.data ?? []).map(a => [a.id, a])), [people.data, people.isError]);
  const spaces = useMemo(() => workspaceIndex(project, workspaceEnabled ? workspaces ?? [] : [], hideHostPaths),
    [project, workspaces, hideHostPaths, workspaceEnabled]);
  const modern = useMemo(() => new Map((documents.isError ? [] : documents.data ?? []).map(d => [d.issueId, d])), [documents.data, documents.isError]);
  const plans = useMemo(() => all.filter(t => modern.has(t.id) || legacyPlan(t)), [all, modern]);
  const selected = params.get("plan");
  const source = selected ? plans.find(t => t.id === selected) : undefined;
  const planId = source && modern.has(source.id) ? source.id : null;
  const revisionId = planId ? params.get("revision") : null;
  const plan = useIssuePlanDocument(planId);
  const confirmations = useQuery({
    queryKey: queryKeys.issues.interactions(planId ?? ""),
    queryFn: () => issuesApi.listInteractions(planId!),
    enabled: !!planId,
  });
  const versions = useQuery({
    queryKey: queryKeys.issues.documentRevisions(planId ?? "", "plan"),
    queryFn: () => issuesApi.listDocumentRevisions(planId!, "plan"),
    enabled: !!planId,
  });
  const members = useQuery({
    queryKey: [...queryKeys.issues.acceptedPlanDecompositions(planId ?? ""), "roadmap", projectId],
    queryFn: () => issuesApi.roadmapMembership(planId!),
    enabled: !!planId,
  });
  const revisions = useMemo(() => plan.data && !plan.isError && !versions.isError
    ? deriveDocumentRevisionState(plan.data, versions.data ?? []).revisions : [], [plan.data, plan.isError, versions.data, versions.isError]);
  const revision = revisions.find(r => r.id === revisionId);
  const decisions = useMemo(() => {
    const result = new Map<string, string>();
    if (confirmations.isError) return result;
    for (const entry of confirmations.data ?? []) {
      if (entry.kind !== "request_confirmation") continue;
      const target = entry.payload.target;
      if (target?.type !== "issue_document" || target.key !== "plan") continue;
      if (entry.status === "accepted") result.set(target.revisionId, "Accepted");
      if (entry.status === "pending" && !result.has(target.revisionId)) result.set(target.revisionId, "Awaiting decision");
    }
    return result;
  }, [confirmations.data, confirmations.isError]);
  const records = members.isError ? undefined : members.data;
  const membership = useMemo(() => planMembership(records ?? [], revisionId), [records, revisionId]);
  const scoped = useMemo(() => !selected ? all : !source ? [] : all.filter(t => t.id !== source.id &&
    (membership.has(t.id) || (!revisionId && t.parentId === source.id))), [all, selected, source, membership, revisionId]);
  const planIds = useMemo(() => new Set(plans.map(t => t.id)), [plans]);
  // Keep the focused group stable while narrowing the search within it.
  const focused = useMemo(() => {
    if (!groupKey) return undefined;
    return buildOverview(scoped, by, tasks, planIds, spaces).groups.find(g => g.tasks.some(t => t.id === groupKey));
  }, [scoped, by, tasks, planIds, spaces, groupKey]);
  const scope = useMemo(() => focused ? [...focused.tasks, ...focused.closed] : scoped, [focused, scoped]);
  const summary = progress(scope);
  const facets = useMemo(() => {
    const assigned = new Set<string>(), running = new Set<string>(), statuses = new Set<string>();
    const used = new Map<string, number>();
    for (const task of scoped) {
      if (task.assigneeAgentId) assigned.add(task.assigneeAgentId);
      if (task.activeRun?.status === "running") {
        assigned.add(task.activeRun.agentId);
        running.add(task.activeRun.agentId);
      }
      statuses.add(task.status);
      const ws = workspaceFor(task, spaces);
      if (ws && task.status !== "done" && task.status !== "cancelled") used.set(ws.id, (used.get(ws.id) ?? 0) + 1);
    }
    return { assigned, running, statuses, used };
  }, [scoped, spaces]);
  const filtered = useMemo(() => {
    const search = query.trim().toLowerCase();
    return scope.filter(t => {
      const ws = workspaceFor(t, spaces);
      return (status === "all" || status === t.status)
        && (agent === "all" || agent === t.assigneeAgentId || (t.activeRun?.status === "running" && t.activeRun.agentId === agent))
        && (workspace === "all" || ws?.id === workspace)
        && (!search || [ref(t), t.title, assignment(t, agents), t.activeRun && agentName(t.activeRun.agentId, agents),
          ws?.branch, ws?.name, ws?.path].join(" ").toLowerCase().includes(search));
    });
  }, [query, scope, status, agent, workspace, agents, spaces]);
  const overview = useMemo(() => buildOverview(filtered, by, tasks, planIds, spaces), [filtered, by, tasks, planIds, spaces]);
  const revealClosed = !!query.trim() || status === "done" || status === "cancelled";
  const showAll = includeClosed || revealClosed || !overview.open.length || (!!selected && !groupKey);
  const task = tasks.get(params.get("task") ?? "");
  const origin = (t: Issue) => {
    if (!source) return "";
    const rows = membership.get(t.id);
    if (rows?.length) return rows.map(row => "r" + (row.acceptedPlanRevisionNumber ?? "?")).join(", ");
    return t.parentId === source.id ? "Linked subtask" : "";
  };
  const context = { agents, spaces, origin, open: (id: string) => set({ task: id }) };
  const manage = canManage ? (rows: Issue[]) => {
    const group = rows.length === 1 ? overview.groups.find(g => g.tasks.some(t => t.id === rows[0]!.id)) : undefined;
    setSelection({ tasks: rows, group: group?.tasks ?? rows });
  } : undefined;
  const back = () => set({ group: null, view: "overview" });
  const selectPlan = (id: string | null, showHistory = false) => {
    set({ plan: id, revision: null, task: null, group: null, view: id ? "graph" : "overview" });
    setHistory(showHistory);
    setIncludeClosed(false);
    clear();
  };
  if (list.isError) return <div role="alert">Could not load project tasks. <Button variant="outline" onClick={() => list.refetch()}>Retry</Button></div>;
  if (!list.data) return <p role="status">Loading roadmap…</p>;
  const loadingPlan = !!selected && (documents.isLoading || members.isLoading || plan.isLoading || versions.isLoading);
  const hasFilters = !!query || agent !== "all" || workspace !== "all" || status !== "all";
  const created = new Set(records?.map(r => r.acceptedPlanRevisionId));
  const activeRevision = revisionId && created.has(revisionId);
  return <div className={cn("flex min-w-0 flex-col gap-5 xl:flex-row", ANALYTICS_MASK_CLASS)}>
    <aside className="min-w-0 space-y-4 xl:w-52 xl:shrink-0">
      <div className="space-y-1">
        <h3 className="text-xs font-medium text-muted-foreground">Project plans</h3>
        <div className="flex gap-1 overflow-auto xl:max-h-80 xl:flex-col">
          <Button variant={!selected ? "secondary" : "ghost"} size="sm" className="justify-start" onClick={() => selectPlan(null)}>All tasks · {all.length}</Button>
          {plans.map(p => {
            const doc = modern.get(p.id);
            const author = doc?.updatedByAgentId ? agentName(doc.updatedByAgentId, agents) : doc?.updatedByUserId ?? "System";
            return <Button key={p.id} size="sm" variant={p.id === selected ? "secondary" : "ghost"}
              className="h-auto max-w-56 justify-start py-2 text-left" aria-label={p.title} aria-pressed={p.id === selected}
              title={p.title} onClick={() => selectPlan(p.id)}>
              <FileText />
              <span className="min-w-0">
                <span className="block truncate">{doc?.title || p.title}</span>
                <span className="block truncate text-xs text-muted-foreground">{ref(p)} · {doc ? "r" + doc.latestRevisionNumber : "Legacy"}</span>
                {doc && <span className="block truncate text-xs text-muted-foreground" title={author}>
                  {new Date(doc.updatedAt).toLocaleDateString()} · {author}
                </span>}
              </span>
            </Button>;
          })}
        </div>
        {documents.isLoading && <p role="status" className="text-xs">Loading plans…</p>}
        {documents.isError && <p role="alert" className="text-xs">Plan list unavailable. <button className="underline" onClick={() => documents.refetch()}>Retry</button></p>}
        {!plans.length && documents.isSuccess && <p className="text-xs text-muted-foreground">No plan documents yet.</p>}
      </div>
      {facets.assigned.size > 0 && <div className="space-y-1">
        <h3 className="text-xs font-medium text-muted-foreground">Assigned or running</h3>
        <div className="flex gap-1 overflow-auto xl:max-h-60 xl:flex-col">
          {[...facets.assigned].map(id => <Button key={id} variant={agent === id ? "secondary" : "ghost"}
            className="justify-start" size="sm" aria-pressed={agent === id} onClick={() => setAgent(agent === id ? "all" : id)}>
            {agents.has(id) && <AgentAvatar agent={agents.get(id)} size={20} />}
            <span className="truncate">{agentName(id, agents)}</span>
            {facets.running.has(id) && <span className="ml-auto text-xs text-(--status-task-in_progress)">Running</span>}
          </Button>)}
        </div>
      </div>}
      {people.isError && <p role="alert" className="text-xs">Agent list unavailable.</p>}
      {spaces.size > 0 && <div className="space-y-1">
        <h3 className="text-xs font-medium text-muted-foreground">Workspaces · Open tasks in view</h3>
        <div className="flex gap-1 overflow-auto xl:max-h-60 xl:flex-col">
          {[...spaces.values()].sort((a, b) => (facets.used.get(b.id) ?? 0) - (facets.used.get(a.id) ?? 0)).map(ws => <Button key={ws.id} size="sm" variant={workspace === ws.id ? "secondary" : "ghost"}
            className="justify-start" aria-pressed={workspace === ws.id} title={ws.branch ?? ws.name}
            onClick={() => setWorkspace(workspace === ws.id ? "all" : ws.id)}>
            <span className="truncate">{ws.name}{ws.archived && " · Archived"}</span>
            <span className="ml-auto font-mono text-xs">{facets.used.get(ws.id) ?? 0}</span>
          </Button>)}
        </div>
      </div>}
      {workspaceError && <p role="alert" className="text-xs">Execution workspaces unavailable.</p>}
    </aside>
    <div className="min-w-0 flex-1 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-2">
          <h2 className="break-words text-xl font-semibold">{source ? (!plan.isError && plan.data?.title) || source.title : selected ? "Plan" : project.name}</h2>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {summary.percent != null && <><progress className="h-2 w-28 accent-foreground" max={summary.total} value={summary.done} />
              <strong className="text-foreground">{summary.percent}%</strong></>}
            {summary.total ? summary.done + " of " + summary.total + " done" : "No tasks"}{summary.cancelled > 0 && " · " + summary.cancelled + " cancelled"}
            {source && <Link className="underline" to={"/issues/" + (source.identifier ?? source.id) + "#document-plan"}>Source · {ref(source)}</Link>}
          </div>
        </div>
        {planId && <Button variant="outline" size="sm" aria-expanded={history} onClick={() => setHistory(!history)}>
          <History /> Revisions · {revisions.length}
        </Button>}
      </div>
      {planId && <div className="space-y-2 text-sm">
        {plan.data && !plan.isError && <p>Latest text · r{revisions[0]?.revisionNumber ?? plan.data.latestRevisionNumber}
          {records?.length ? " · Accepted revisions with tasks: " + records.map(r => "r" + (r.acceptedPlanRevisionNumber ?? "?") + (r.status === "in_flight" ? " (creating tasks)" : "")).join(", ") : ""}
        </p>}
        {confirmations.isError && <p role="alert">Confirmation history unavailable.</p>}
        {revisions.map(r => decisions.has(r.id) && !created.has(r.id)
          ? <p key={r.id}>r{r.revisionNumber} · {decisions.get(r.id)} · Task creation unconfirmed</p> : null)}
        {revisionId ? <div className="flex flex-wrap items-center gap-2">
          {revision && <span>r{revision.revisionNumber} · Current task states</span>}
          <Button variant="outline" size="xs" onClick={() => set({ revision: null, group: null })}>All plan tasks</Button>
        </div> : <p className="text-xs text-muted-foreground">All revisions and directly linked subtasks · Current task states</p>}
        {(plan.isError || versions.isError || members.isError || plan.data === null) &&
          <p role="alert">Plan data incomplete. <button className="underline" onClick={() => { void plan.refetch(); void versions.refetch(); void members.refetch(); }}>Retry</button></p>}
        {history && !loadingPlan && (!revisionId || revision) && <PlanHistory key={planId} revisions={revisions} selected={revision} decisions={decisions} records={records ?? []} tasks={tasks} agents={agents}
          select={revision => { set({ revision, group: null }); clear(); }} />}
      </div>}
      {source && !planId && documents.isSuccess && <details><summary>Legacy plan · No saved revisions</summary>
        <pre className="whitespace-pre-wrap text-sm">{legacyPlan(source)}</pre></details>}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex max-w-full flex-wrap rounded-lg bg-muted p-1">
          {views.map(([id, text, Icon]) => <Button key={id} size="sm" variant={mode === id ? "outline" : "ghost"}
            aria-pressed={mode === id} onClick={() => id === "overview" ? back() : set({ view: id })}><Icon />{text}</Button>)}
        </div>
        <Input aria-label="Search tasks, branches or agents" className="min-w-36 flex-1" placeholder="Task, branch or agent" value={query} onChange={e => setQuery(e.target.value)} />
        <Choice label="Task status" value={status} onChange={setStatus} options={[["all", "All statuses"],
          ...[...facets.statuses].map((s): [string, string] => [s, s.replaceAll("_", " ")])]} />
      </div>
      {groupKey && <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={back}>Back to overview</Button>
        {focused && <strong className="min-w-0 flex-1 truncate text-sm">{groupName(focused, by, context)}</strong>}
        {focused && manage && !!overview.open.length &&
          <Button size="sm" variant="outline" onClick={() => manage(overview.open)}>Manage group · {overview.open.length}</Button>}
      </div>}
      {board.isError && <p role="alert">Task controls unavailable. Could not verify board access.</p>}
      {hasFilters && <div className="flex items-center gap-2 text-xs">{filtered.length} of {scope.length} tasks
        <Button size="xs" variant="outline" onClick={clear}>Clear filters</Button>
      </div>}
      {loadingPlan ? <p role="status">Loading plan…</p>
        : selected && !source ? <p role="alert">Plan unavailable in this project.</p>
        : planId && revisionId && !revision ? <p role="alert">Revision unavailable.</p>
        : revisionId && members.isError ? <p>Task membership unavailable.</p>
        : revisionId && !activeRevision ? <p>No recorded task membership for this revision.</p>
        : groupKey && !focused ? <p role="status">This group has changed or is no longer open.</p>
        : !filtered.length ? <p className="text-muted-foreground">{hasFilters ? "No matching tasks." : "No visible tasks in this selection."}</p>
        : mode === "overview" ? <RoadmapOverview data={overview} by={by} change={groupBy => set({ groupBy, group: null })}
            focus={t => { setIncludeClosed(false); set({ group: t.id, view: "graph" }); }}
            selectPlan={id => selectPlan(id, true)} documents={modern} context={{ ...context, manage }} revealClosed={revealClosed} />
        : mode === "graph" ? <>
            {!!overview.closed.length && !!overview.open.length && !revealClosed && (!selected || groupKey) &&
              <Button variant="outline" size="sm" aria-pressed={includeClosed} onClick={() => setIncludeClosed(!includeClosed)}>
                {includeClosed ? "Hide" : "Show"} completed and cancelled · {overview.closed.length}
              </Button>}
            <DependencyGraph tasks={showAll ? filtered : overview.open} {...context} />
          </>
        : <RoadmapRows tasks={filtered} {...context} gantt={mode === "gantt"} targetDate={project.targetDate} now={list.dataUpdatedAt} />}
    </div>
    {task && <RoadmapTask key={task.id} task={task} tasks={tasks} {...context} close={() => set({ task: null })}
      hidePaths={hideHostPaths} manage={manage} />}
    {selection && canManage && selection.tasks[0]?.projectId === projectId && selection.tasks[0].companyId === companyId &&
      <RoadmapActions {...selection} projectTasks={tasks} close={() => setSelection(null)} />}
  </div>;
}

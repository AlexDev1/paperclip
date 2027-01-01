import { useShowAgentCreatedTasks } from "../hooks/useShowAgentCreatedTasks";
import { configurationWarningMessages } from "../lib/configuration-warnings";
import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { Link, useParams, useNavigate, useLocation, Navigate } from "@/lib/router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { PROJECT_COLORS, PROJECT_ICON_NAMES, isUuidLike, normalizeProjectUrlKey, type BudgetPolicySummary, type Project } from "@paperclipai/shared";
import { budgetsApi } from "../api/budgets";
import { executionWorkspacesApi } from "../api/execution-workspaces";
import { instanceSettingsApi } from "../api/instanceSettings";
import { projectsApi } from "../api/projects";
import { isTransientError } from "../api/errors";
import { issuesApi } from "../api/issues";
import { agentsApi } from "../api/agents";
import { heartbeatsApi } from "../api/heartbeats";
import { assetsApi } from "../api/assets";
import { usePanel } from "../context/PanelContext";
import { useCompany } from "../context/CompanyContext";
import { useToastActions } from "../context/ToastContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { ProjectProperties, type ProjectConfigFieldKey, type ProjectFieldSaveState } from "../components/ProjectProperties";
import { InlineEditor } from "../components/InlineEditor";
import { StatusBadge } from "../components/StatusBadge";
import { ProjectTile } from "../components/ProjectTile";
import { BudgetPolicyCard } from "../components/BudgetPolicyCard";
import { IssuesList } from "../components/IssuesList";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { PageTabBar } from "../components/PageTabBar";
import { ProjectWorkspacesContent } from "../components/ProjectWorkspacesContent";
import { SummarySlotCard } from "../components/SummarySlotCard";
import { MembershipAction } from "../components/MembershipAction";
import { useCoordinatorWorkspaceEnabled } from "../hooks/useCoordinatorWorkspaceEnabled";
import { StarToggle } from "../components/StarToggle";
import { buildProjectWorkspaceSummaries } from "../lib/project-workspaces-tab";
import { collectLiveIssueIds } from "../lib/liveIssueIds";
import { projectRouteRef } from "../lib/utils";
import {
  createProjectResponseOrder,
  decodeProjectRouteSegment,
  normalizeProjectRouteRef,
  resolveProjectIdFromRoute,
  resolveProjectRouteTail,
  syncProjectRouteAfterRename,
} from "./project-detail/project-route";
import { PROJECT_ICONS } from "../lib/project-icons";
import { usePublishSharedQueryData, useSharedPollingQuery } from "../hooks/useSharedPolling";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { Tabs } from "@/components/ui/tabs";
import { PluginLauncherOutlet } from "@/plugins/launchers";
import { PluginSlotMount, PluginSlotOutlet, usePluginSlots } from "@/plugins/slots";
import {
  isStarred,
  resourceMembershipState,
  useResourceMembershipMutation,
  useResourceMemberships,
} from "../hooks/useResourceMemberships";
import { useUpdateIssueMutation } from "../hooks/useUpdateIssueMutation";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { NotFoundPage } from "./NotFound";
import { useConnectivity, useConnectivityStore } from "../lib/connectivity";

/* ── Top-level tab types ── */

type ProjectBaseTab = "list" | "plugin-operations" | "workspaces" | "configuration" | "budget";
type ProjectPluginTab = `plugin:${string}`;
type ProjectTab = ProjectBaseTab | ProjectPluginTab;
type ArchiveProjectVariables = { archived: boolean; projectId: string; companyId?: string };

// Query keys must remain unique when a project page unmounts and mounts again
// while an earlier short-key directory lookup is still in flight.
let projectRouteLookupSequence = 0;
let activeProjectRoute: { owner: symbol; projectId: string | null; companyId: string | null } | null = null;

function isOwnedActiveProjectRoute(owner: symbol, projectId: string, companyId?: string | null): boolean {
  return activeProjectRoute?.owner === owner &&
    activeProjectRoute.projectId === projectId &&
    activeProjectRoute.companyId === (companyId ?? null);
}

function isProjectPluginTab(value: string | null): value is ProjectPluginTab {
  return typeof value === "string" && value.startsWith("plugin:");
}

function resolveProjectTab(pathname: string, projectId: string): ProjectTab | null {
  const tab = resolveProjectRouteTail(pathname, projectId)[0];
  if (tab === "overview") return "configuration";
  if (tab === "configuration") return "configuration";
  if (tab === "budget") return "budget";
  if (tab === "issues") return "list";
  if (tab === "plugin-operations") return "plugin-operations";
  if (tab === "workspaces") return "workspaces";
  return null;
}

/* ── Combined icon + color picker popover (PAP-72 / PAP-68 part 4) ── */

const DEFAULT_PROJECT_ICON = "folder";

function ProjectTilePicker({
  color,
  icon,
  onSelectIcon,
  onSelectColor,
}: {
  color: string | null;
  icon: string | null;
  onSelectIcon: (icon: string) => void;
  onSelectColor: (color: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const filteredIcons = useMemo(() => {
    const entries = PROJECT_ICON_NAMES.map((name) => [name, PROJECT_ICONS[name]] as const);
    if (!search) return entries;
    const q = search.toLowerCase();
    return entries.filter(([name]) => name.includes(q));
  }, [search]);

  // Keep the popover open across selections so the user can pick both an icon
  // and a color in one pass; reset the search when it closes.
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="shrink-0 rounded-lg cursor-pointer hover:ring-2 hover:ring-foreground/20 transition-(--tp-box-shadow)"
          aria-label="Change project icon and color"
        >
          <ProjectTile color={color} icon={icon} size="md" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-3" align="start">
        {/* Icon search + grid */}
        <p className="text-xs font-medium text-muted-foreground mb-2">Icon</p>
        <Input
          placeholder="Search icons..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="mb-2 h-8 text-sm"
          autoFocus
        />
        <div className="grid grid-cols-7 gap-1 max-h-40 overflow-y-auto">
          {filteredIcons.map(([name, Icon]) => (
            <button
              key={name}
              type="button"
              onClick={() => onSelectIcon(name)}
              className={cn(
                "flex items-center justify-center h-8 w-8 rounded hover:bg-accent transition-colors",
                (icon ?? DEFAULT_PROJECT_ICON) === name && "bg-accent ring-1 ring-primary",
              )}
              title={name}
            >
              <Icon className="h-4 w-4" />
            </button>
          ))}
          {filteredIcons.length === 0 && (
            <p className="col-span-7 text-xs text-muted-foreground text-center py-2">No icons match</p>
          )}
        </div>

        {/* Color swatches */}
        <div className="mt-3 border-t border-border pt-3">
          <p className="text-xs font-medium text-muted-foreground mb-2">Color</p>
          <div className="grid grid-cols-5 gap-1.5">
            {/* Neutral / reset-to-gray option */}
            <button
              type="button"
              onClick={() => onSelectColor(null)}
              className={`h-6 w-6 cursor-pointer transition-(--tp-transform-box-shadow) duration-150 hover:scale-110 ${
                color === null
                  ? "ring-2 ring-foreground ring-offset-1 ring-offset-background rounded-md"
                  : ""
              }`}
              aria-label="Reset to neutral gray"
              title="Neutral (default)"
            >
              <ProjectTile color={null} size="sm" />
            </button>
            {PROJECT_COLORS.map((swatch) => (
              <button
                key={swatch}
                type="button"
                onClick={() => onSelectColor(swatch)}
                className={`h-6 w-6 rounded-md cursor-pointer transition-(--tp-transform-box-shadow) duration-150 hover:scale-110 ${
                  swatch === color
                    ? "ring-2 ring-foreground ring-offset-1 ring-offset-background"
                    : "hover:ring-2 hover:ring-foreground/30"
                }`}
                style={{ backgroundColor: swatch }}
                aria-label={`Select color ${swatch}`}
              />
            ))}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/* ── List (issues) tab content ── */

function ProjectIssuesList({ projectId, companyId }: { projectId: string; companyId: string }) {
  const showAgentCreatedTasks = useShowAgentCreatedTasks(companyId, "paperclip:project-issues-view");
  const queryClient = useQueryClient();

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: !!companyId,
  });

  const liveRunsQueryKey = queryKeys.liveRuns(companyId);
  const sharedLiveRuns = useSharedPollingQuery({
    companyId,
    resourceKey: "live-runs",
    queryKey: liveRunsQueryKey,
    enabled: !!companyId,
    // Event-sourced via LiveUpdatesProvider (issue 9627); no interval poll needed.
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId),
    enabled: sharedLiveRuns.enabled,
    refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);
  const { data: projects } = useQuery({
    ...companyProjectsQuery(companyId),
    enabled: !!companyId,
  });

  const issuesQuery = useQuery({
    queryKey: [...queryKeys.issues.listByProject(companyId, projectId), showAgentCreatedTasks],
    queryFn: () => issuesApi.listAll(companyId, { projectId, includeRoutineExecutions: true, includeAgentCreatedTasks: showAgentCreatedTasks }),
    enabled: !!companyId,
  });
  const { data: issues } = issuesQuery;
  const issuesView = useQueryView(issuesQuery);
  const liveIssueIds = useMemo(() => collectLiveIssueIds(liveRuns, issues), [issues, liveRuns]);

  const updateIssue = useUpdateIssueMutation({
    companyId,
    invalidateKeys: [queryKeys.issues.listByProject(companyId, projectId), queryKeys.issues.list(companyId)],
  });

  if (issuesView.kind === "error") return <QueryErrorState error={issuesView.error} action="load project tasks" onRetry={issuesView.retry} retrying={issuesView.isFetching} />;

  return (
    <IssuesList
      issues={issues ?? []}
      isLoading={issuesView.kind === "loading" || issuesView.kind === "reconnecting"}
      agents={agents}
      projects={projects}
      liveIssueIds={liveIssueIds}
      projectId={projectId}
      enableAgentCreatedVisibilityFilter
      toolbarPresentation="collection"
      viewStateKey="paperclip:project-issues-view"
      onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })}
    />
  );
}

function ProjectPluginOperationsList({
  projectId,
  companyId,
  pluginKey,
}: {
  projectId: string;
  companyId: string;
  pluginKey: string;
}) {
  const queryClient = useQueryClient();
  const originKindPrefix = `plugin:${pluginKey}`;

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: !!companyId,
  });
  const { data: projects } = useQuery({
    ...companyProjectsQuery(companyId),
    enabled: !!companyId,
  });
  const liveRunsQueryKey = queryKeys.liveRuns(companyId);
  const sharedLiveRuns = useSharedPollingQuery({
    companyId,
    resourceKey: "live-runs",
    queryKey: liveRunsQueryKey,
    enabled: !!companyId,
    // Event-sourced via LiveUpdatesProvider (issue 9627); no interval poll needed.
    refetchInterval: false,
    leaderOnly: true,
  });
  const { data: liveRuns, dataUpdatedAt: liveRunsUpdatedAt } = useQuery({
    queryKey: liveRunsQueryKey,
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId),
    enabled: sharedLiveRuns.enabled,
    refetchInterval: sharedLiveRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedLiveRuns, liveRuns, liveRunsUpdatedAt);
  const issuesQuery = useQuery({
    queryKey: queryKeys.issues.listPluginOperationsByProject(companyId, projectId, originKindPrefix),
    queryFn: () => issuesApi.list(companyId, { projectId, originKindPrefix }),
    enabled: !!companyId && !!projectId,
  });
  const { data: issues } = issuesQuery;
  const issuesView = useQueryView(issuesQuery);
  const liveIssueIds = useMemo(() => collectLiveIssueIds(liveRuns, issues), [issues, liveRuns]);

  const updateIssue = useUpdateIssueMutation({
    companyId,
    invalidateKeys: [
      queryKeys.issues.listPluginOperationsByProject(companyId, projectId, originKindPrefix),
      queryKeys.issues.listByProject(companyId, projectId),
      queryKeys.issues.list(companyId),
    ],
  });

  if (issuesView.kind === "error") return <QueryErrorState error={issuesView.error} action="load project tasks" onRetry={issuesView.retry} retrying={issuesView.isFetching} />;

  return (
    <IssuesList
      issues={issues ?? []}
      isLoading={issuesView.kind === "loading" || issuesView.kind === "reconnecting"}
      agents={agents}
      projects={projects}
      liveIssueIds={liveIssueIds}
      projectId={projectId}
      toolbarPresentation="collection"
      viewStateKey={`paperclip:project-plugin-operations-view:${pluginKey}`}
      onUpdateIssue={(id, data) => updateIssue.mutate({ id, data })}
    />
  );
}

/* ── Main project page ── */

export function ProjectDetail() {
  const { companyPrefix, projectId, filter } = useParams<{
    companyPrefix?: string;
    projectId: string;
    filter?: string;
  }>();
  const { companies, selectedCompanyId, setSelectedCompanyId } = useCompany();
  const connectivityStore = useConnectivityStore();
  const { status: connectivityStatus } = useConnectivity();
  const workspace = useCoordinatorWorkspaceEnabled();
  const classicWorkspace = workspace.loaded && !workspace.enabled;
  const { closePanel } = usePanel();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [fieldSaveStates, setFieldSaveStates] = useState<Record<string, ProjectFieldSaveState>>({});
  const [dismissedLeftProjectIds, setDismissedLeftProjectIds] = useState<Set<string>>(() => new Set());
  const [browserRouteVisitVersion, setBrowserRouteVisitVersion] = useState(0);
  const [routeRecoveryVersion, setRouteRecoveryVersion] = useState(0);
  const [routeDirectoryCheck, setRouteDirectoryCheck] = useState<{
    key: string;
    status: "pending" | "resolved" | "confirmed-missing" | "error";
    attempt: number;
    recoveryNumber: number;
    visitVersion: number;
    projectId?: string;
    projectUrlKey?: string;
    needsFreshProjectRead?: boolean;
    error?: unknown;
  } | null>(null);
  const currentBrowserRouteVisitVersionRef = useRef(browserRouteVisitVersion);
  currentBrowserRouteVisitVersionRef.current = browserRouteVisitVersion;
  const fieldSaveRequestIds = useRef<Record<string, number>>({});
  const fieldSaveTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const routeProjectRef = projectId ? normalizeProjectRouteRef(projectId) : "";
  const routeCompanyId = useMemo(() => {
    if (!companyPrefix) return null;
    const requestedPrefix = companyPrefix.toUpperCase();
    return companies.find((company) => company.issuePrefix.toUpperCase() === requestedPrefix)?.id ?? null;
  }, [companies, companyPrefix]);
  const lookupCompanyId = routeCompanyId ?? selectedCompanyId ?? undefined;
  const needsProjectKeyLookup = routeProjectRef.length > 0 && !isUuidLike(routeProjectRef);
  const routeDirectoryCheckKey = needsProjectKeyLookup && lookupCompanyId
    ? `${lookupCompanyId}:${normalizeProjectUrlKey(routeProjectRef)}`
    : null;
  const routeDirectoryNavigationRef = useRef<{ key: string; projectId: string } | null>(null);
  const browserRouteSegments = window.location.pathname.split("/").filter(Boolean);
  const browserProjectsIndex = browserRouteSegments.indexOf("projects");
  const browserProjectSegment = browserProjectsIndex >= 0 ? browserRouteSegments[browserProjectsIndex + 1] : undefined;
  // React Router exposes decoded params while window.location.pathname retains
  // escapes. Decode the browser segment once so both route identity checks agree.
  const browserProjectRef = browserProjectSegment
    ? normalizeProjectRouteRef(decodeProjectRouteSegment(browserProjectSegment) ?? browserProjectSegment)
    : undefined;
  const browserCompanyPrefix = browserProjectsIndex > 0 ? browserRouteSegments[browserProjectsIndex - 1] : null;
  const browserCompanyId = browserCompanyPrefix
    ? companies.find((company) => company.issuePrefix.toUpperCase() === browserCompanyPrefix.toUpperCase())?.id
    : lookupCompanyId;
  const browserRouteDirectoryCheckKey = browserProjectRef && !isUuidLike(browserProjectRef) && browserCompanyId
    ? `${browserCompanyId}:${normalizeProjectUrlKey(browserProjectRef)}`
    : null;
  const activeRouteDirectoryCheckKeyRef = useRef(routeDirectoryCheckKey);
  const pendingRouteResolution = routeDirectoryNavigationRef.current;
  if (pendingRouteResolution && routeDirectoryCheckKey === pendingRouteResolution.key) {
    routeDirectoryNavigationRef.current = null;
  } else if (pendingRouteResolution && browserRouteDirectoryCheckKey !== pendingRouteResolution.key) {
    routeDirectoryNavigationRef.current = null;
  }
  activeRouteDirectoryCheckKeyRef.current = routeDirectoryNavigationRef.current?.key ?? browserRouteDirectoryCheckKey;
  const routeDirectoryAttemptRef = useRef(0);
  const routeResolutionOwnerVersionRef = useRef(0);
  const activeRouteOwnerRef = useRef(Symbol("ProjectDetail route"));
  const recoveryNumberRef = useRef(0);
  const autoRetryUsedRef = useRef(false);
  const routeDirectoryResolutionRef = useRef<{ key: string; projectId: string } | null>(null);
  const observedRouteDirectoryCheckKeyRef = useRef<string | null>(null);
  const observedBrowserRouteVisitVersionRef = useRef(browserRouteVisitVersion);
  useEffect(() => {
    const ownerVersion = ++routeResolutionOwnerVersionRef.current;
    return () => {
      if (routeResolutionOwnerVersionRef.current !== ownerVersion) return;
      // Invalidate pending directory attempts before a late response can touch
      // the detail cache. A new ProjectDetail instance gets its own owner and
      // starts a fresh lookup through the normal route effect.
      routeResolutionOwnerVersionRef.current += 1;
      routeDirectoryAttemptRef.current += 1;
    };
  }, []);
  const verifiedRouteProjectId = routeDirectoryCheck?.key === routeDirectoryCheckKey && routeDirectoryCheck.status === "resolved"
    ? routeDirectoryCheck.projectId
    : undefined;
  const resolvedProjectId = needsProjectKeyLookup
    ? verifiedRouteProjectId
    : routeProjectRef;
  const refreshDirectoryForRouteMiss = useCallback((
    key: string,
    routeRef = routeProjectRef,
    options: { automatic?: boolean } = {},
  ) => {
    if (activeRouteDirectoryCheckKeyRef.current !== key || routeDirectoryResolutionRef.current?.key === key) return;
    const attempt = ++routeDirectoryAttemptRef.current;
    if (!options.automatic) autoRetryUsedRef.current = false;
    const companyId = lookupCompanyId;
    const recoveryNumber = recoveryNumberRef.current;
    const visitVersion = browserRouteVisitVersion;
    const owner = activeRouteOwnerRef.current;
    const ownerVersion = routeResolutionOwnerVersionRef.current;
    const ownsAttempt = () => attempt === routeDirectoryAttemptRef.current &&
      activeRouteDirectoryCheckKeyRef.current === key &&
      visitVersion === currentBrowserRouteVisitVersionRef.current &&
      ownerVersion === routeResolutionOwnerVersionRef.current &&
      activeProjectRoute?.owner === owner;
    setRouteDirectoryCheck({ key, status: "pending", attempt, recoveryNumber, visitVersion });
    const fetchFreshDirectory = async () => {
      if (!companyId) return;
      try {
        // Keep route verification separate from the shared sidebar directory query:
        // broad directory cancellation can restore cached data without a network read.
        const projects = await queryClient.fetchQuery({
          queryKey: ["project-route-resolution", companyId, normalizeProjectUrlKey(routeRef), ++projectRouteLookupSequence],
          queryFn: ({ signal }) => projectsApi.list(companyId, { includeArchived: true, fresh: true, signal }),
          staleTime: 0,
          retry: false,
        });
        if (!ownsAttempt()) return;
        const projectId = resolveProjectIdFromRoute(routeRef, projects);
        if (projectId) {
          const directoryProject = projects.find((project) => project.id === projectId)!;
          const projectUrlKey = projectRouteRef(directoryProject);
          const detailKey = [...queryKeys.projects.detail(projectId), companyId];
          const cachedProject = queryClient.getQueryData<Project>(detailKey);
          const needsFreshProjectRead = Boolean(cachedProject && projectRouteRef(cachedProject) !== projectUrlKey);
          if (needsFreshProjectRead && ownsAttempt()) {
            queryClient.removeQueries({ queryKey: detailKey, exact: true });
          }
          if (!ownsAttempt()) return;
          routeDirectoryResolutionRef.current = { key, projectId };
          setRouteDirectoryCheck({ key, status: "resolved", attempt, recoveryNumber, visitVersion, projectId, projectUrlKey, needsFreshProjectRead });
          return;
        }
        if (!ownsAttempt()) return;
        setRouteDirectoryCheck({ key, status: "confirmed-missing", attempt, recoveryNumber, visitVersion });
      } catch (error) {
        if (!ownsAttempt()) return;
        setRouteDirectoryCheck({ key, status: "error", attempt, recoveryNumber, visitVersion, error });
        return;
      }
    };
    void fetchFreshDirectory();
  }, [browserRouteVisitVersion, lookupCompanyId, queryClient, routeProjectRef]);
  useEffect(() => connectivityStore.onRecover(() => {
    recoveryNumberRef.current += 1;
    // The counter is local to this route visit; changing it reevaluates a
    // pending lookup as well as an error that arrived before recovery.
    setRouteRecoveryVersion((version) => version + 1);
  }), [connectivityStore]);
  useEffect(() => {
    const onBrowserRouteVisit = () => setBrowserRouteVisitVersion((version) => version + 1);
    window.addEventListener("popstate", onBrowserRouteVisit);
    return () => window.removeEventListener("popstate", onBrowserRouteVisit);
  }, []);
  useEffect(() => {
    if (observedBrowserRouteVisitVersionRef.current !== browserRouteVisitVersion) {
      observedBrowserRouteVisitVersionRef.current = browserRouteVisitVersion;
      observedRouteDirectoryCheckKeyRef.current = routeDirectoryCheckKey;
      if (routeDirectoryCheckKey) {
        routeDirectoryResolutionRef.current = null;
        refreshDirectoryForRouteMiss(routeDirectoryCheckKey, routeProjectRef);
      }
      return;
    }
    if (observedRouteDirectoryCheckKeyRef.current !== routeDirectoryCheckKey) {
      observedRouteDirectoryCheckKeyRef.current = routeDirectoryCheckKey;
      routeDirectoryAttemptRef.current += 1;
      if (!routeDirectoryCheckKey) {
        routeDirectoryResolutionRef.current = null;
        if (routeDirectoryCheck) setRouteDirectoryCheck(null);
        return;
      }
      if (routeDirectoryNavigationRef.current?.key !== routeDirectoryCheckKey) {
        routeDirectoryResolutionRef.current = null;
      }
      if (routeDirectoryCheck?.key !== routeDirectoryCheckKey) {
        refreshDirectoryForRouteMiss(routeDirectoryCheckKey, routeProjectRef);
      }
      return;
    }
    if (!routeDirectoryCheckKey) {
      if (routeDirectoryCheck) setRouteDirectoryCheck(null);
      return;
    }
    if (routeDirectoryCheck?.key === routeDirectoryCheckKey) return;
    refreshDirectoryForRouteMiss(routeDirectoryCheckKey, routeProjectRef);
  }, [
    refreshDirectoryForRouteMiss,
    routeProjectRef,
    resolvedProjectId,
    routeDirectoryCheck,
    routeDirectoryCheckKey,
    browserRouteVisitVersion,
  ]);
  useEffect(() => {
    if (
      routeDirectoryCheck?.status !== "error" ||
      routeDirectoryCheck.key !== routeDirectoryCheckKey ||
      routeDirectoryCheck.visitVersion !== browserRouteVisitVersion ||
      routeDirectoryCheck.attempt !== routeDirectoryAttemptRef.current ||
      connectivityStatus !== "online" ||
      !isTransientError(routeDirectoryCheck.error) ||
      recoveryNumberRef.current <= routeDirectoryCheck.recoveryNumber ||
      autoRetryUsedRef.current
    ) return;

    // Claim the one retry before starting it so simultaneous recovery and
    // manual Retry events cannot create two directory requests.
    autoRetryUsedRef.current = true;
    refreshDirectoryForRouteMiss(routeDirectoryCheck.key, routeProjectRef, { automatic: true });
  }, [
    browserRouteVisitVersion,
    connectivityStatus,
    routeRecoveryVersion,
    refreshDirectoryForRouteMiss,
    routeDirectoryCheck,
    routeDirectoryCheckKey,
    routeProjectRef,
  ]);
  const waitingForFreshRouteDirectory = Boolean(
    routeDirectoryCheckKey &&
    routeDirectoryCheck?.key !== routeDirectoryCheckKey,
  ) || routeDirectoryCheck?.status === "pending";
  const routeDirectoryVerified = !needsProjectKeyLookup || (
    routeDirectoryCheck?.key === routeDirectoryCheckKey && routeDirectoryCheck.status === "resolved"
  );
  const canFetchProject = routeProjectRef.length > 0 && Boolean(resolvedProjectId) && routeDirectoryVerified;
  const activeRouteTab = routeProjectRef ? resolveProjectTab(location.pathname, routeProjectRef) : null;
  const pluginTabFromSearch = useMemo(() => {
    const tab = new URLSearchParams(location.search).get("tab");
    return isProjectPluginTab(tab) ? tab : null;
  }, [location.search]);
  const activeTab = activeRouteTab ?? pluginTabFromSearch;

  const projectQuery = useQuery({
    queryKey: [...queryKeys.projects.detail(resolvedProjectId ?? routeProjectRef), lookupCompanyId ?? null],
    queryFn: ({ signal }) => projectsApi.get(resolvedProjectId ?? routeProjectRef, lookupCompanyId, { signal }),
    enabled: canFetchProject,
    // Canonicalizing the same project's URL must not unmount its edit form
    // while the alias query loads. The route key is not an identity: a short
    // key can be reused after a rename, so only retain the resolved UUID.
    placeholderData: (previous) => previous &&
      previous.companyId === lookupCompanyId &&
      previous.id === resolvedProjectId
      ? previous
      : undefined,
  });
  const { data: projectData, isLoading, error } = projectQuery;
  const projectDataMatchesRoute = projectData &&
    projectData.companyId === lookupCompanyId &&
    projectData.id === resolvedProjectId &&
    !(routeDirectoryCheck?.key === routeDirectoryCheckKey && routeDirectoryCheck.needsFreshProjectRead && projectQuery.isPlaceholderData);
  const project = routeDirectoryVerified && projectDataMatchesRoute ? projectData : undefined;
  const projectView = useQueryView(projectQuery);
  const canonicalProjectRef = project
    ? (needsProjectKeyLookup && routeDirectoryCheck?.key === routeDirectoryCheckKey
      ? routeDirectoryCheck.projectUrlKey ?? projectRouteRef(project)
      : projectRouteRef(project))
    : routeProjectRef;
  const projectLookupRef = project?.id ?? routeProjectRef;
  const resolvedCompanyId = project?.companyId ?? selectedCompanyId;
  const membershipsQuery = useResourceMemberships(resolvedCompanyId);
  const membershipMutation = useResourceMembershipMutation(resolvedCompanyId);
  const projectMembershipState = project?.id
    ? resourceMembershipState(membershipsQuery.data, "project", project.id)
    : "joined";
  const experimentalSettingsQuery = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  const {
    slots: pluginDetailSlots,
    isLoading: pluginDetailSlotsLoading,
  } = usePluginSlots({
    slotTypes: ["detailTab"],
    entityType: "project",
    companyId: resolvedCompanyId,
    enabled: !!resolvedCompanyId,
  });
  const pluginTabItems = useMemo(
    () => pluginDetailSlots.map((slot) => ({
      value: `plugin:${slot.pluginKey}:${slot.id}` as ProjectPluginTab,
      label: slot.displayName,
      slot,
    })),
    [pluginDetailSlots],
  );
  const activePluginTab = pluginTabItems.find((item) => item.value === activeTab) ?? null;
  // The slots query is disabled until the project's company resolves, and a
  // disabled query reports isLoading=false — so "not loading" alone cannot
  // distinguish "contribution unavailable" from "not asked yet" on cold loads.
  const pluginTabDecisionLoaded = Boolean(resolvedCompanyId) && !pluginDetailSlotsLoading;
  const isolatedWorkspacesEnabled = experimentalSettingsQuery.data?.enableIsolatedWorkspaces === true;
  const workspaceTabProjectId = project?.id ?? null;
  const workspaceTabIssuesQuery = useQuery({
    queryKey: workspaceTabProjectId && resolvedCompanyId
      ? queryKeys.issues.listByProject(resolvedCompanyId, workspaceTabProjectId)
      : ["issues", "__workspace-tab__", "disabled"],
    queryFn: () => issuesApi.list(resolvedCompanyId!, { projectId: workspaceTabProjectId! }),
    enabled: Boolean(resolvedCompanyId && workspaceTabProjectId && isolatedWorkspacesEnabled),
  });
  const { data: workspaceTabIssues = [], isLoading: isWorkspaceTabIssuesLoading } = workspaceTabIssuesQuery;
  const workspaceTabIssuesView = useQueryView(workspaceTabIssuesQuery);
  const workspaceTabExecutionWorkspacesQuery = useQuery({
    queryKey: workspaceTabProjectId && resolvedCompanyId
      ? queryKeys.executionWorkspaces.list(resolvedCompanyId, { projectId: workspaceTabProjectId })
      : ["execution-workspaces", "__workspace-tab__", "disabled"],
    queryFn: () => executionWorkspacesApi.list(resolvedCompanyId!, { projectId: workspaceTabProjectId! }),
    enabled: Boolean(resolvedCompanyId && workspaceTabProjectId && isolatedWorkspacesEnabled),
  });
  const {
    data: workspaceTabExecutionWorkspaces = [],
    isLoading: isWorkspaceTabExecutionWorkspacesLoading,
  } = workspaceTabExecutionWorkspacesQuery;
  const workspaceTabExecutionWorkspacesView = useQueryView(workspaceTabExecutionWorkspacesQuery);
  const workspaceSummaries = useMemo(() => {
    if (!project || !isolatedWorkspacesEnabled) return [];
    return buildProjectWorkspaceSummaries({
      project,
      issues: workspaceTabIssues,
      executionWorkspaces: workspaceTabExecutionWorkspaces,
    });
  }, [project, isolatedWorkspacesEnabled, workspaceTabIssues, workspaceTabExecutionWorkspaces]);
  const showWorkspacesTab = isolatedWorkspacesEnabled && workspaceSummaries.length > 0;
  const workspaceTabReconnecting =
    workspaceTabIssuesView.kind === "reconnecting" || workspaceTabExecutionWorkspacesView.kind === "reconnecting";
  const workspaceTabDecisionLoaded =
    routeDirectoryVerified && project?.id === resolvedProjectId &&
    experimentalSettingsQuery.isFetched &&
    (!isolatedWorkspacesEnabled ||
      (!isWorkspaceTabIssuesLoading && !isWorkspaceTabExecutionWorkspacesLoading && !workspaceTabReconnecting));
  // Only a real failure shows an error; loaded summaries stay through an outage.
  const workspaceTabFailure = workspaceTabIssuesView.kind === "error"
    ? workspaceTabIssuesView
    : workspaceTabExecutionWorkspacesView.kind === "error"
      ? workspaceTabExecutionWorkspacesView
      : null;

  useEffect(() => {
    if (!project?.companyId || project.companyId === selectedCompanyId) return;
    setSelectedCompanyId(project.companyId, { source: "route_sync" });
  }, [project?.companyId, selectedCompanyId, setSelectedCompanyId]);

  const [projectResponseOrder] = useState(createProjectResponseOrder);
  // Save callbacks can outlive the render that started them; read the live route
  // and project identity before applying route or UI effects.
  const liveRouteRef = useRef({
    routeProjectRef,
    lookupCompanyId,
    resolvedProjectId: resolvedProjectId ?? null,
    projectId: project?.id ?? null,
    companyId: project?.companyId ?? null,
    pathname: location.pathname,
    search: location.search,
  });
  liveRouteRef.current = {
    routeProjectRef,
    lookupCompanyId,
    resolvedProjectId: resolvedProjectId ?? null,
    projectId: project?.id ?? null,
    companyId: project?.companyId ?? null,
    pathname: location.pathname,
    search: location.search,
  };
  const activeRouteProjectId = resolvedProjectId ?? null;
  const activeRouteCompanyId = project?.companyId ?? lookupCompanyId ?? null;
  useEffect(() => {
    const owner = activeRouteOwnerRef.current;
    activeProjectRoute = { owner, projectId: activeRouteProjectId, companyId: activeRouteCompanyId };
    return () => {
      if (activeProjectRoute?.owner === owner) activeProjectRoute = null;
    };
  }, [activeRouteCompanyId, activeRouteProjectId]);

  const isProjectArchiveForActiveRoute = (variables: ArchiveProjectVariables) => {
    return isOwnedActiveProjectRoute(activeRouteOwnerRef.current, variables.projectId, variables.companyId);
  };

  const isProjectSaveForActiveRoute = (updated: Project) => {
    const route = liveRouteRef.current;
    const companyId = updated.companyId ?? route.companyId ?? route.lookupCompanyId;
    return route.resolvedProjectId === updated.id && route.projectId === updated.id &&
      (!companyId || route.companyId === companyId) &&
      isOwnedActiveProjectRoute(activeRouteOwnerRef.current, updated.id, companyId);
  };

  const invalidateProject = async (updated?: Project | null) => {
    const route = liveRouteRef.current;
    if (updated && !isProjectSaveForActiveRoute(updated)) {
      const updatedCompanyId = updated.companyId ?? route.lookupCompanyId;
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(updated.id) });
      if (updatedCompanyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(updatedCompanyId) });
      }
      return null;
    }
    // An older save response arriving after a newer one must not move the URL back or
    // refetch a route ref the newer rename replaced; the newer response handled both.
    const isLatestSave = !updated || projectResponseOrder.accept(updated.updatedAt);
    // A rename changes the name-derived URL key, so the old route ref would 404 on refetch.
    const redirected = updated && isLatestSave
      ? await syncProjectRouteAfterRename(queryClient, navigate, {
          ...route,
          updated,
          canSyncRoute: () => isProjectSaveForActiveRoute(updated),
          onRouteResolved: (companyId, routeRef) => {
            if (!companyId) return;
            const resolvedKey = `${companyId}:${normalizeProjectUrlKey(routeRef)}`;
            // The rename already supplies an authoritative UUID for its new key.
            // Supersede any lookup that raced with this save before publishing it.
            routeDirectoryAttemptRef.current += 1;
            routeDirectoryNavigationRef.current = { key: resolvedKey, projectId: updated.id };
            activeRouteDirectoryCheckKeyRef.current = resolvedKey;
            routeDirectoryResolutionRef.current = { key: resolvedKey, projectId: updated.id };
            setRouteDirectoryCheck({
              key: resolvedKey,
              status: "resolved",
              attempt: routeDirectoryAttemptRef.current,
              recoveryNumber: recoveryNumberRef.current,
              visitVersion: currentBrowserRouteVisitVersionRef.current,
              projectId: updated.id,
            });
          },
        })
      : false;
    if (!redirected && isLatestSave) {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(route.routeProjectRef) });
    }
    queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(projectLookupRef) });
    if (resolvedCompanyId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(resolvedCompanyId) });
    }
  };

  const updateProject = useMutation({
    mutationFn: (data: Record<string, unknown>) =>
      projectsApi.update(projectLookupRef, data, resolvedCompanyId ?? lookupCompanyId),
    onSuccess: async (updated, data) => {
      if (!isProjectSaveForActiveRoute(updated)) {
        await invalidateProject(updated);
        return;
      }
      await invalidateProject(updated);
      if (isProjectSaveForActiveRoute(updated)) {
        const notice = configurationWarningMessages(updated);
        if (notice) pushToast({ title: "Project saved", body: notice, tone: "warn" });
      }
      if (data.visibility !== undefined) queryClient.invalidateQueries({ queryKey: ["issues"] });
    },
  });

  const archiveProject = useMutation({
    mutationFn: ({ archived, projectId, companyId }: ArchiveProjectVariables) =>
      projectsApi.update(
        projectId,
        { archivedAt: archived ? new Date().toISOString() : null },
        companyId,
      ),
    onSuccess: async (updatedProject, variables) => {
      const detailKey = [...queryKeys.projects.detail(updatedProject.id), variables.companyId ?? null];
      await queryClient.cancelQueries({ queryKey: detailKey });
      queryClient.setQueryData<Project>(detailKey, (current) => {
        // API JSON timestamps are strings at runtime even though the shared
        // Project contract models them as Dates. Parse both forms defensively
        // so the archive response always reaches the detail cache.
        const currentTime = current?.updatedAt
          ? Date.parse(String(current.updatedAt))
          : Number.NEGATIVE_INFINITY;
        const updatedTime = Date.parse(String(updatedProject.updatedAt));
        return current && Number.isFinite(currentTime) && Number.isFinite(updatedTime) && currentTime > updatedTime
          ? current
          : updatedProject;
      });
      if (variables.companyId) {
        await queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(variables.companyId) });
      }
      const stillActive = isProjectArchiveForActiveRoute(variables);
      if (!stillActive) return;
      const name = updatedProject?.name ?? "Project";
      if (variables.archived) {
        pushToast({ title: `"${name}" has been archived`, tone: "success" });
        navigate("/dashboard");
      } else {
        pushToast({ title: `"${name}" has been unarchived`, tone: "success" });
      }
    },
    onError: (_, variables) => {
      if (!isProjectArchiveForActiveRoute(variables)) return;
      pushToast({
        title: variables.archived ? "Failed to archive project" : "Failed to unarchive project",
        tone: "error",
      });
    },
  });

  const uploadImage = useMutation({
    mutationFn: async (file: File) => {
      if (!resolvedCompanyId) throw new Error("No organization selected");
      return assetsApi.uploadImage(resolvedCompanyId, file, `projects/${projectLookupRef || "draft"}`);
    },
  });

  const { data: budgetOverview } = useQuery({
    queryKey: queryKeys.budgets.overview(resolvedCompanyId ?? "__none__"),
    queryFn: () => budgetsApi.overview(resolvedCompanyId!),
    enabled: !!resolvedCompanyId,
    refetchInterval: 30_000,
    staleTime: 5_000,
  });

  useEffect(() => {
    setBreadcrumbs([
      { label: "Projects", href: "/projects" },
      { label: project?.name ?? routeProjectRef ?? "Project" },
    ]);
  }, [setBreadcrumbs, project, routeProjectRef]);

  useEffect(() => {
    if (!project || (needsProjectKeyLookup && !routeDirectoryVerified)) return;
    if (routeProjectRef === canonicalProjectRef && !location.pathname.endsWith("/overview")) return;
    if (isProjectPluginTab(activeTab)) {
      navigate(`/projects/${canonicalProjectRef}?tab=${encodeURIComponent(activeTab)}`, { replace: true });
      return;
    }
    if (activeTab === "configuration") {
      navigate(`/projects/${canonicalProjectRef}/configuration${location.search}`, { replace: true });
      return;
    }
    if (activeTab === "budget") {
      navigate(`/projects/${canonicalProjectRef}/budget${location.search}`, { replace: true });
      return;
    }
    if (activeTab === "plugin-operations") {
      navigate(`/projects/${canonicalProjectRef}/plugin-operations${location.search}`, { replace: true });
      return;
    }
    if (activeTab === "workspaces") {
      navigate(`/projects/${canonicalProjectRef}/workspaces${location.search}`, { replace: true });
      return;
    }
    if (activeTab === "list") {
      if (filter) {
        navigate(`/projects/${canonicalProjectRef}/issues/${filter}${location.search}`, { replace: true });
        return;
      }
      navigate(`/projects/${canonicalProjectRef}/issues${location.search}`, { replace: true });
      return;
    }
    navigate(`/projects/${canonicalProjectRef}${location.search}`, { replace: true });
  }, [project, routeProjectRef, canonicalProjectRef, activeTab, filter, navigate, location.pathname, location.search]);

  useEffect(() => {
    closePanel();
    return () => closePanel();
  }, [closePanel]);

  useEffect(() => {
    if (!project?.id || projectMembershipState !== "joined") return;
    setDismissedLeftProjectIds((current) => {
      if (!current.has(project.id)) return current;
      const next = new Set(current);
      next.delete(project.id);
      return next;
    });
  }, [project?.id, projectMembershipState]);

  useEffect(() => {
    return () => {
      Object.values(fieldSaveTimers.current).forEach((timer) => {
        if (timer) clearTimeout(timer);
      });
    };
  }, []);

  const setFieldState = useCallback((saveKey: string, state: ProjectFieldSaveState) => {
    setFieldSaveStates((current) => ({ ...current, [saveKey]: state }));
  }, []);

  const scheduleFieldReset = useCallback((saveKey: string, delayMs: number) => {
    const existing = fieldSaveTimers.current[saveKey];
    if (existing) clearTimeout(existing);
    fieldSaveTimers.current[saveKey] = setTimeout(() => {
      setFieldSaveStates((current) => {
        const next = { ...current };
        delete next[saveKey];
        return next;
      });
      delete fieldSaveTimers.current[saveKey];
    }, delayMs);
  }, []);

  const updateProjectField = useCallback(async (field: ProjectConfigFieldKey, data: Record<string, unknown>) => {
    const saveKey = `${resolvedCompanyId ?? lookupCompanyId ?? ""}:${projectLookupRef}:${field}`;
    const requestId = (fieldSaveRequestIds.current[saveKey] ?? 0) + 1;
    fieldSaveRequestIds.current[saveKey] = requestId;
    setFieldState(saveKey, "saving");
    try {
      const updated = await projectsApi.update(projectLookupRef, data, resolvedCompanyId ?? lookupCompanyId);
      if (!isProjectSaveForActiveRoute(updated)) {
        await invalidateProject(updated);
        if (fieldSaveRequestIds.current[saveKey] === requestId) {
          setFieldState(saveKey, "saved");
          scheduleFieldReset(saveKey, 1800);
        }
        return;
      }
      await invalidateProject(updated);
      if (data.visibility !== undefined) queryClient.invalidateQueries({ queryKey: ["issues"] });
      if (fieldSaveRequestIds.current[saveKey] !== requestId) return;
      setFieldState(saveKey, "saved");
      scheduleFieldReset(saveKey, 1800);
      if (isProjectSaveForActiveRoute(updated)) {
        const notice = configurationWarningMessages(updated);
        if (notice) pushToast({ title: "Project saved", body: notice, tone: "warn" });
      }
    } catch (error) {
      if (fieldSaveRequestIds.current[saveKey] !== requestId) return;
      setFieldState(saveKey, "error");
      scheduleFieldReset(saveKey, 3000);
      throw error;
    }
  }, [invalidateProject, lookupCompanyId, projectLookupRef, pushToast, queryClient, resolvedCompanyId, scheduleFieldReset, setFieldState]);

  const projectBudgetSummary = useMemo(() => {
    const matched = budgetOverview?.policies.find(
      (policy) => policy.scopeType === "project" && policy.scopeId === (project?.id ?? routeProjectRef),
    );
    if (matched) return matched;
    return {
      policyId: "",
      companyId: resolvedCompanyId ?? "",
      scopeType: "project",
      scopeId: project?.id ?? routeProjectRef,
      scopeName: project?.name ?? "Project",
      metric: "billed_cents",
      windowKind: "lifetime",
      amount: 0,
      unpricedEventCount: 0, pendingRunCount: 0,
      unpricedUsagePolicy: "block",
      observedAmount: 0,
      remainingAmount: 0,
      utilizationPercent: 0,
      warnPercent: 80,
      hardStopEnabled: true,
      notifyEnabled: true,
      isActive: false,
      status: "ok",
      paused: Boolean(project?.pausedAt),
      pauseReason: project?.pauseReason ?? null,
      windowStart: new Date(),
      windowEnd: new Date(),
    } satisfies BudgetPolicySummary;
  }, [budgetOverview?.policies, project, resolvedCompanyId, routeProjectRef]);

  const budgetMutation = useMutation({
    mutationFn: (amount: number) =>
      budgetsApi.upsertPolicy(resolvedCompanyId!, {
        scopeType: "project",
        scopeId: project?.id ?? routeProjectRef,
        amount,
        windowKind: "lifetime",
      }),
    onSuccess: () => {
      if (!resolvedCompanyId) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.budgets.overview(resolvedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(routeProjectRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(projectLookupRef) });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(resolvedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(resolvedCompanyId) });
    },
  });

  if (routeDirectoryCheck?.key === routeDirectoryCheckKey && routeDirectoryCheck.status === "error") {
    return <QueryErrorState
      error={routeDirectoryCheck.error}
      action="find this project"
      onRetry={() => routeDirectoryCheckKey && refreshDirectoryForRouteMiss(routeDirectoryCheckKey, routeProjectRef)}
      retrying={false}
    />;
  }
  if (routeDirectoryCheck?.key === routeDirectoryCheckKey && routeDirectoryCheck.status === "confirmed-missing") {
    return <NotFoundPage scope="board" />;
  }
  if (
    isLoading ||
    projectView.kind === "reconnecting" ||
    waitingForFreshRouteDirectory
  ) return <PageSkeleton variant="detail" />;
  if (needsProjectKeyLookup && !lookupCompanyId) return <PageSkeleton variant="detail" />;
  if (needsProjectKeyLookup && !resolvedProjectId) return <NotFoundPage scope="board" />;
  if (projectView.kind === "error") {
    return <QueryErrorState size="page" error={error} action="load this project" onRetry={projectView.retry} retrying={projectView.isFetching} />;
  }
  if (!project) return null;

  // Normalize accepted UUID routes after the project has been confirmed so
  // server UUID casing cannot leave the route/detail identity mismatched.
  if (isUuidLike(projectId) && projectId !== routeProjectRef) {
    const tail = resolveProjectRouteTail(location.pathname, projectId!);
    const tailPath = tail.length > 0 ? `/${tail.join("/")}` : "";
    return <Navigate to={`/projects/${routeProjectRef}${tailPath}${location.search}`} replace />;
  }

  if (pluginTabFromSearch && !activePluginTab && !error) {
    if (!pluginTabDecisionLoaded) {
      return <PageSkeleton variant="detail" />;
    }
    return <Navigate to={`/projects/${canonicalProjectRef}/issues`} replace />;
  }

  if (activeTab === "workspaces" && workspaceTabDecisionLoaded && !showWorkspacesTab) {
    return <Navigate to={`/projects/${canonicalProjectRef}/issues`} replace />;
  }

  // Restore a bare project's saved tab only after its short key has been
  // resolved from the fresh company directory and its detail is loaded.
  // Until then `project` can be absent or can belong to the route we came from;
  // redirecting at that point loses the saved tab or navigates with stale data.
  if (routeProjectRef && activeTab === null) {
    let cachedTab: string | null = null;
    try { cachedTab = localStorage.getItem(`paperclip:project-tab:${project.id}`); } catch {}
    if (cachedTab === "overview") {
      return <Navigate to={`/projects/${canonicalProjectRef}/configuration`} replace />;
    }
    if (cachedTab === "configuration") {
      return <Navigate to={`/projects/${canonicalProjectRef}/configuration`} replace />;
    }
    if (cachedTab === "budget") {
      return <Navigate to={`/projects/${canonicalProjectRef}/budget`} replace />;
    }
    if (cachedTab === "plugin-operations" && project.managedByPlugin) {
      return <Navigate to={`/projects/${canonicalProjectRef}/plugin-operations`} replace />;
    }
    if (cachedTab === "workspaces" && workspaceTabDecisionLoaded && showWorkspacesTab) {
      return <Navigate to={`/projects/${canonicalProjectRef}/workspaces`} replace />;
    }
    if (cachedTab === "workspaces" && !workspaceTabDecisionLoaded) {
      return <PageSkeleton variant="detail" />;
    }
    if (isProjectPluginTab(cachedTab)) {
      return <Navigate to={`/projects/${canonicalProjectRef}?tab=${encodeURIComponent(cachedTab)}`} replace />;
    }
    return <Navigate to={`/projects/${canonicalProjectRef}/issues`} replace />;
  }

  const showLeftProjectNotice =
    classicWorkspace && projectMembershipState === "left" && !dismissedLeftProjectIds.has(project.id);
  const projectMembershipPending =
    membershipMutation.isPending &&
    membershipMutation.variables?.resourceType === "project" &&
    membershipMutation.variables.resourceId === project.id;
  const projectStarred = isStarred(membershipsQuery.data, "project", project.id);
  const projectStarPending = projectMembershipPending && membershipMutation.variables?.starred !== undefined;
  const projectJoinLeavePending = projectMembershipPending && membershipMutation.variables?.starred === undefined;

  const handleTabChange = (tab: ProjectTab) => {
    // Cache the active tab per project
    if (project?.id) {
      try { localStorage.setItem(`paperclip:project-tab:${project.id}`, tab); } catch {}
    }
    if (isProjectPluginTab(tab)) {
      navigate(`/projects/${canonicalProjectRef}?tab=${encodeURIComponent(tab)}`);
      return;
    }
    if (tab === "workspaces") {
      navigate(`/projects/${canonicalProjectRef}/workspaces`);
    } else if (tab === "budget") {
      navigate(`/projects/${canonicalProjectRef}/budget`);
    } else if (tab === "plugin-operations") {
      navigate(`/projects/${canonicalProjectRef}/plugin-operations`);
    } else if (tab === "configuration") {
      navigate(`/projects/${canonicalProjectRef}/configuration`);
    } else {
      navigate(`/projects/${canonicalProjectRef}/issues`);
    }
  };

  return (
    <div className="space-y-6">
      {showLeftProjectNotice ? (
        <div className="flex flex-wrap items-center gap-3 border border-yellow-300/35 bg-yellow-300/10 px-3 py-2 text-sm text-yellow-900 dark:text-yellow-100">
          <p className="min-w-0 flex-1">
            You left this project. It no longer appears in your sidebar.
          </p>
          <MembershipAction
            compact
            state="left"
            pending={projectJoinLeavePending}
            pendingState={projectJoinLeavePending ? membershipMutation.variables?.state : null}
            resourceName={project.name}
            onJoin={() => membershipMutation.mutate({
              resourceType: "project",
              resourceId: project.id,
              resourceName: project.name,
              state: "joined",
            })}
            onLeave={() => membershipMutation.mutate({
              resourceType: "project",
              resourceId: project.id,
              resourceName: project.name,
              state: "left",
            })}
          />
          <button
            type="button"
            className="h-6 w-6 shrink-0 text-yellow-900/70 hover:text-yellow-900 dark:text-yellow-100/70 dark:hover:text-yellow-100"
            aria-label="Dismiss project membership notice"
            onClick={() => setDismissedLeftProjectIds((current) => new Set(current).add(project.id))}
          >
            ×
          </button>
        </div>
      ) : null}
      <div className="flex items-start gap-3">
        <div className="h-7 flex items-center">
          <ProjectTilePicker
            color={project.color ?? null}
            icon={project.icon ?? null}
            onSelectIcon={(icon) => updateProject.mutate({ icon })}
            onSelectColor={(color) => updateProject.mutate({ color })}
          />
        </div>
        <div className="min-w-0 space-y-2">
          <InlineEditor
            value={project.name}
            onSave={(name) => updateProject.mutate({ name })}
            as="h2"
            className="text-xl font-bold"
          />
          {project.pauseReason === "budget" ? (
            <div className="inline-flex items-center gap-2 rounded-full border border-red-500/30 bg-red-500/10 px-3 py-1 text-(length:--text-micro) font-medium uppercase tracking-(--tracking-caps) text-red-800 dark:text-red-200">
              <span className="h-2 w-2 rounded-full bg-red-400" />
              Paused by budget hard stop
            </div>
          ) : null}
          {project.managedByPlugin ? (
            <div className="inline-flex items-center gap-2 rounded-full border border-border bg-muted px-3 py-1 text-(length:--text-micro) font-medium text-muted-foreground">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: project.color ?? "var(--project-seed)" }} />
              Managed by {project.managedByPlugin.pluginDisplayName}
            </div>
          ) : null}
        </div>
        {classicWorkspace && (
          <div className="ml-auto flex items-center gap-2">
            <StarToggle
              size="button"
              starred={projectStarred}
              pending={projectStarPending}
              resourceName={project.name}
              onToggle={(next) => membershipMutation.mutate({
                resourceType: "project",
                resourceId: project.id,
                resourceName: project.name,
                starred: next,
              })}
            />
          </div>
        )}
      </div>

      <SummarySlotCard
        companyId={resolvedCompanyId}
        scopeKind="project"
        scopeId={project.id}
        title="Project summary"
        description="Summarizer keeps the latest project status, next step, and operator-needed items here."
      />

      <PluginSlotOutlet
        slotTypes={["toolbarButton", "contextMenuItem"]}
        entityType="project"
        context={{
          companyId: resolvedCompanyId ?? null,
          companyPrefix: companyPrefix ?? null,
          projectId: project.id,
          projectRef: canonicalProjectRef,
          entityId: project.id,
          entityType: "project",
        }}
        className="flex flex-wrap gap-2"
        itemClassName="inline-flex"
        missingBehavior="placeholder"
      />

      <PluginLauncherOutlet
        placementZones={["toolbarButton"]}
        entityType="project"
        context={{
          companyId: resolvedCompanyId ?? null,
          companyPrefix: companyPrefix ?? null,
          projectId: project.id,
          projectRef: canonicalProjectRef,
          entityId: project.id,
          entityType: "project",
        }}
        className="flex flex-wrap gap-2"
        itemClassName="inline-flex"
      />

      <Tabs value={activeTab ?? "list"} onValueChange={(value) => handleTabChange(value as ProjectTab)}>
        <PageTabBar
          items={[
            { value: "list", label: "Tasks" },

            ...(project.managedByPlugin ? [{ value: "plugin-operations", label: "Plugin operations" }] : []),
            ...(showWorkspacesTab ? [{ value: "workspaces", label: "Workspaces" }] : []),
            { value: "configuration", label: "Configuration" },
            { value: "budget", label: "Budget" },
            ...pluginTabItems.map((item) => ({
              value: item.value,
              label: item.label,
            })),
          ]}
          align="start"
          value={activeTab ?? "list"}
          onValueChange={(value) => handleTabChange(value as ProjectTab)}
        />
      </Tabs>



      {activeTab === "list" && project?.id && resolvedCompanyId && (
        <ProjectIssuesList projectId={project.id} companyId={resolvedCompanyId} />
      )}

      {activeTab === "plugin-operations" && project?.id && resolvedCompanyId && project.managedByPlugin && (
        <ProjectPluginOperationsList
          projectId={project.id}
          companyId={resolvedCompanyId}
          pluginKey={project.managedByPlugin.pluginKey}
        />
      )}

      {activeTab === "workspaces" ? (
        workspaceTabDecisionLoaded ? (
          workspaceTabFailure ? (
            <QueryErrorState
              error={workspaceTabFailure.error}
              action="load workspaces"
              onRetry={workspaceTabFailure.retry}
              retrying={workspaceTabFailure.isFetching}
            />
          ) : (
            <ProjectWorkspacesContent
              companyId={resolvedCompanyId!}
              projectId={project.id}
              projectRef={canonicalProjectRef}
              summaries={workspaceSummaries}
            />
          )
        ) : (
          <p className="text-sm text-muted-foreground">Loading workspaces...</p>
        )
      ) : null}

      {activeTab === "configuration" && (
        <div className="max-w-4xl">
          <ProjectProperties
            project={project}
            onUpdate={(data) => updateProject.mutate(data)}
            onFieldUpdate={updateProjectField}
            getFieldSaveState={(field) => fieldSaveStates[`${resolvedCompanyId ?? lookupCompanyId ?? ""}:${projectLookupRef}:${field}`] ?? "idle"}
            onArchive={(archived) => archiveProject.mutate({
              archived,
              projectId: projectLookupRef,
              companyId: resolvedCompanyId ?? lookupCompanyId,
            })}
            archivePending={archiveProject.isPending &&
              archiveProject.variables?.projectId === projectLookupRef &&
              archiveProject.variables?.companyId === (resolvedCompanyId ?? lookupCompanyId)}
          />
        </div>
      )}

      {activeTab === "budget" && resolvedCompanyId ? (
        <div className="max-w-3xl">
          <BudgetPolicyCard
            summary={projectBudgetSummary}
            variant="plain"
            isSaving={budgetMutation.isPending}
            onSave={(amount) => budgetMutation.mutate(amount)}
          />
        </div>
      ) : null}

      {activePluginTab && (
        <PluginSlotMount
          slot={activePluginTab.slot}
          context={{
            companyId: resolvedCompanyId,
            companyPrefix: companyPrefix ?? null,
            projectId: project.id,
            projectRef: canonicalProjectRef,
            entityId: project.id,
            entityType: "project",
          }}
          missingBehavior="placeholder"
        />
      )}
    </div>
  );
}

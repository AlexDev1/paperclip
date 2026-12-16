// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue } from "@paperclipai/shared";
import { BreadcrumbBar } from "../components/BreadcrumbBar";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DialogProvider } from "../context/DialogContext";
import { PropertiesPanel } from "../components/PropertiesPanel";
import { TaskDetailSurface } from "./IssueDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const AGENT: Agent = {
  id: "agent-cos",
  companyId: COMPANY_ID,
  name: "Chief of Staff",
  urlKey: "chief-of-staff",
  role: "ceo",
  title: "Chief of Staff",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "claude_local",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const BASE_ISSUE: Issue = {
  id: "11111111-1111-4111-8111-111111111111",
  companyId: COMPANY_ID,
  projectId: null,
  projectWorkspaceId: null,
  goalId: null,
  parentId: null,
  title: "Streamlined mobile task detail test",
  description: "Verify mobile Properties sheet and More task actions menu.",
  status: "in_progress",
  priority: "medium",
  reviewPolicy: null,
  assigneeAgentId: AGENT.id,
  assigneeUserId: null,
  responsibleUserId: null,
  checkoutRunId: null,
  executionRunId: null,
  executionAgentNameKey: null,
  executionLockedAt: null,
  createdByAgentId: null,
  createdByUserId: "user-1",
  issueNumber: 6794,
  identifier: "PAP-6794",
  originKind: "manual",
  originId: null,
  originRunId: null,
  requestDepth: 0,
  billingCode: null,
  assigneeAdapterOverrides: null,
  executionPolicy: null,
  executionState: null,
  executionWorkspaceId: null,
  executionWorkspacePreference: null,
  executionWorkspaceSettings: null,
  startedAt: null,
  completedAt: null,
  cancelledAt: null,
  hiddenAt: null,
  project: null,
  goal: null,
  currentExecutionWorkspace: null,
  workProducts: [],
  mentionedProjects: [],
  myLastTouchAt: null,
  lastExternalCommentAt: null,
  lastActivityAt: null,
  isUnreadForMe: false,
  workMode: "standard",
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const CHAT_ISSUE: Issue = {
  ...BASE_ISSUE,
  id: "22222222-2222-4222-8222-222222222222",
  identifier: "PAP-9001",
  title: "Chat with Chief of Staff",
  conversationAgentId: AGENT.id,
};

const testState = vi.hoisted(() => ({
  issue: null as Issue | null,
  coordinator: false,
  liveRuns: [] as Array<Record<string, unknown>>,
  liveRunsAfterCommentSave: null as Array<Record<string, unknown>> | null,
  savedIssueId: null as string | null,
  requireSavedIssueForLiveRuns: false,
  cancelledRunIds: [] as string[],
  postCommentDelay: null as (() => Promise<void>) | null,
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: false,
    sidebarOpen: false,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP" },
    companies: [{ id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP" }],
    setSelectedCompanyId: vi.fn(),
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP" },
    companies: [{ id: COMPANY_ID, name: "Paperclip", issuePrefix: "PAP" }],
  }),
}));

vi.mock("../context/LiveUpdatesProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../context/LiveUpdatesProvider")>();
  return {
    ...actual,
    useTaskRunLiveUpdates: () => ({
      subscribe: () => () => undefined,
    }),
    useTranscriptLiveStream: () => ({
      events: [],
      connected: false,
    }),
  };
});

vi.mock("../context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("../hooks/useClassicTaskInterfaceEnabled", () => ({
  useClassicTaskInterfaceEnabled: () => ({ enabled: false, loaded: true }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: testState.coordinator, loaded: true, userId: "user-1" }),
}));

const NO_SLOTS = vi.hoisted(() => ({ slots: [] as unknown[], launchers: [] as unknown[] }));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => NO_SLOTS,
  PluginSlotOutlet: () => null,
  PluginSlotMount: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  usePluginLaunchers: () => NO_SLOTS,
  PluginLauncherOutlet: () => null,
}));

vi.mock("../components/task-side-panel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/task-side-panel")>();
  return {
    ...actual,
    TaskSidePanel: (props: Parameters<typeof actual.TaskSidePanel>[0]) => testState.coordinator
      ? <actual.TaskSidePanel {...props} />
      : <div data-testid="task-side-panel-sentinel"><span>Side panel for {props.issue.identifier}</span></div>,
  };
});

vi.mock("../components/MarkdownEditor", async () => {
  const React = await import("react");
  const MarkdownEditor = React.forwardRef(function MockMarkdownEditor(
    props: { value?: string; onChange?: (value: string) => void; readOnly?: boolean },
    ref: React.ForwardedRef<{ focus: () => void }>,
  ) {
    const inputRef = React.useRef<HTMLTextAreaElement>(null);
    React.useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus() }));
    return (
      <textarea
        ref={inputRef}
        data-testid="mock-markdown-editor"
        value={props.value ?? ""}
        readOnly={props.readOnly}
        onChange={(event) => props.onChange?.(event.target.value)}
      />
    );
  });
  return { MarkdownEditor };
});

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({ to, children, ...props }: { to: string; children: ReactNode } & React.ComponentProps<"a">) => (
      <a href={to} {...props}>{children}</a>
    ),
  };
});

function installMockFetch() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(rawUrl, "http://localhost").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (method === "POST" && /^\/api\/issues\/[^/]+\/comments$/.test(pathname)) {
      const parsed = typeof init?.body === "string" ? JSON.parse(init.body) as { body?: string; clientRequestId?: string } : {};
      if (testState.postCommentDelay) await testState.postCommentDelay();
      const issueId = pathname.split("/")[3]!;
      return json({
        id: "33333333-3333-4333-8333-333333333333",
        companyId: COMPANY_ID,
        issueId,
        authorType: "user",
        authorAgentId: null,
        authorUserId: "user-1",
        body: parsed.body ?? "",
        clientRequestId: parsed.clientRequestId ?? null,
        presentation: null,
        metadata: null,
        createdAt: "2026-12-04T15:00:00Z",
        updatedAt: "2026-12-04T15:00:00Z",
      });
    }
    if (method === "POST" && /^\/api\/heartbeat-runs\/([^/]+)\/cancel$/.test(pathname)) {
      const runId = pathname.split("/")[3]!;
      testState.cancelledRunIds.push(runId);
      testState.liveRuns = [];
      return json({
        id: runId,
        companyId: COMPANY_ID,
        agentId: AGENT.id,
        status: "cancelled",
        runtimeMode: "legacy",
        resultJson: { executionCancellation: { state: "acknowledged" } },
      });
    }
    if (/^\/api\/issues\/[^/]+\/live-runs$/.test(pathname)) {
      if (method !== "GET") return json([]);
      const issueId = pathname.split("/")[3]!;
      if (testState.requireSavedIssueForLiveRuns && (issueId !== CHAT_ISSUE.id || testState.savedIssueId !== issueId)) {
        return json([]);
      }
      return json(testState.liveRuns);
    }

    if (pathname === "/api/auth/get-session") {
      return json({
        session: { id: "session-1", userId: "user-1" },
        user: { id: "user-1", email: "riley@example.com", name: "Riley Board", image: null },
        sentryDsn: null,
      });
    }
    if (pathname === "/api/health") {
      return json({ status: "ok", deploymentMode: "local_trusted" });
    }
    if (pathname === "/api/instance/settings/experimental") {
      return json({ enableStreamlinedUi: true, enableAgentChat: true });
    }
    if (pathname === "/api/workspace-preferences/me") {
      return json({ userId: "user-1", coordinatorWorkspaceEnabled: false, updatedAt: null });
    }
    if (pathname === "/api/cli-auth/me") {
      return json({ source: "local_implicit", isInstanceAdmin: true, companyIds: [COMPANY_ID], memberships: [] });
    }
    if (pathname === `/api/companies/${COMPANY_ID}/agents`) {
      return json([AGENT]);
    }
    if (pathname === `/api/companies/${COMPANY_ID}/access/user-directory`) {
      return json({ users: [{ principalId: "user-1", status: "active", user: { name: "Riley Board" } }] });
    }
    if (/^\/api\/issues\/[^/]+\/(chat-handoffs|decision-receipts)$/.test(pathname)) {
      return json({ items: [], nextCursor: null });
    }
    if (/^\/api\/issues\/[^/]+$/.test(pathname)) {
      return json(testState.issue ?? BASE_ISSUE);
    }
    if (pathname === `/api/issues/${BASE_ISSUE.id}/inbox-archive`) {
      return json({ id: BASE_ISSUE.id, archivedAt: "2026-08-01T11:00:00Z" });
    }
    if (method === "GET" && /^\/api\/(issues|conversations)\/[^/]+\/communication$/.test(pathname)) {
      return json({ policy: { mode: "off" }, reports: [] });
    }
    if (/^\/api\/issues\/[^/]+\/recent-comments$/.test(pathname)) {
      return json({ comments: [], hasMore: false, latestCommentId: null });
    }
    if (/^\/api\/issues\/[^/]+\/queued-comments$/.test(pathname)) {
      return json({ queues: [], items: [], revision: "rev-1" });
    }
    if (/^\/api\/issues\/[^/]+\/tree-control\/state$/.test(pathname)) {
      return json({ activePauseHold: null });
    }
    if (/^\/api\/issues\/[^/]+\/documents\/plan$/.test(pathname)) {
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (/^\/api\/issues\/[^/]+\/(active-run|runner-goal)$/.test(pathname)) {
      return json(null);
    }
    if (/^\/api\/companies\/[^/]+\/email\/tasks\/[^/]+$/.test(pathname)) {
      return json(null);
    }
    return json([]);
  }) as typeof fetch;

  return () => {
    globalThis.fetch = originalFetch;
  };
}

describe("AgentChat desktop side panel toggle", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let restoreFetch: () => void;

  beforeEach(() => {
    testState.issue = BASE_ISSUE;
    testState.coordinator = false;
    testState.liveRuns = [];
    testState.liveRunsAfterCommentSave = null;
    testState.savedIssueId = null;
    testState.requireSavedIssueForLiveRuns = false;
    testState.cancelledRunIds = [];
    testState.postCommentDelay = null;
    localStorage.clear();
    restoreFetch = installMockFetch();
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    restoreFetch();
  });

  async function flush() {
    for (let i = 0; i < 6; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  }

  function Harness({ children, initialEntry }: { children: ReactNode; initialEntry: string }) {
    return (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <ToastProvider>
            <DialogProvider>
              <PanelProvider>
                <BreadcrumbProvider>
                  <MemoryRouter initialEntries={[initialEntry]}>
                    <TooltipProvider>{children}</TooltipProvider>
                  </MemoryRouter>
                </BreadcrumbProvider>
              </PanelProvider>
            </DialogProvider>
          </ToastProvider>
        </ThemeProvider>
      </QueryClientProvider>
    );
  }

  function panelText() {
    return container.querySelector("aside")?.textContent ?? "";
  }

  async function renderChat(issue: Issue | null) {
    await act(async () => {
      root.render(
        <Harness initialEntry="/PAP/chats/chief-of-staff">
          <BreadcrumbBar showPropertiesToggle />
          <TaskDetailSurface
            conversation={{
              agent: AGENT,
              issue,
              ensureIssue: async () => CHAT_ISSUE,
            }}
          />
          <PropertiesPanel taskDetailLayout />
        </Harness>,
      );
    });
    await flush();
  }

  async function clickToggle() {
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Show properties"], button[aria-label="Hide properties"]');
    expect(toggle).not.toBeNull();
    await act(async () => toggle!.click());
    await flush();
  }

  it("opens the drawer for a saved chat and closes it again", async () => {
    localStorage.setItem("paperclip:panel-visible", "false");
    testState.issue = CHAT_ISSUE;
    await renderChat(CHAT_ISSUE);
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    expect(panelText()).toContain("Side panel for PAP-9001");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("opens the drawer with the chat task list before the chat is saved", async () => {
    localStorage.setItem("paperclip:panel-visible", "false");
    await renderChat(null);
    expect(container.querySelector('button[aria-label="Show properties"]')).not.toBeNull();
    await clickToggle();
    const aside = container.querySelector("aside");
    expect(aside?.getAttribute("aria-hidden")).not.toBe("true");
    expect(panelText()).toContain("Tasks");
    expect(panelText()).toContain("This agent hasn't worked on any tasks yet.");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("opens a coordinator chat's drawer on the tasks from that conversation", async () => {
    testState.coordinator = true;
    testState.issue = CHAT_ISSUE;
    await renderChat(CHAT_ISSUE);
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).toBe("true");
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    expect(container.querySelector('section[aria-label="Tasks from this conversation"]')).not.toBeNull();
    expect(panelText()).toContain("Tasks created from this conversation will appear here.");
  });

  it("opens an unsaved coordinator chat's drawer on its empty task list", async () => {
    testState.coordinator = true;
    await renderChat(null);
    await clickToggle();
    expect(container.querySelector("aside")?.getAttribute("aria-hidden")).not.toBe("true");
    expect(panelText()).toContain("Tasks created from this conversation will appear here.");
  });

  it("lets the user stop a just-sent chat message before liveRuns arrives while typing a follow-up draft", async () => {
    let releaseCommentPost!: () => void;
    testState.issue = CHAT_ISSUE;
    testState.postCommentDelay = () => new Promise<void>((resolve) => { releaseCommentPost = resolve; });
    await renderChat(CHAT_ISSUE);
    const setEditorValue = async (value: string) => {
      const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      await act(async () => {
        setter.call(editor, value);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setEditorValue("That's so ineffective. It");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    // Optimistic startup is visible before liveRuns returns any run; Stop must already be shown.
    expect(container.textContent).toContain("Getting ready");
    await setEditorValue("it's your job");
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop).not.toBeNull();
    // Clicking Stop awaits the comment save, discovers the newly queued run, and cancels it.
    await act(async () => {
      stop!.click();
    });
    testState.liveRuns = [{
      id: "run-booting-1",
      status: "queued",
      runtimeMode: "legacy",
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: null,
      finishedAt: null,
      createdAt: "2026-12-04T15:00:00Z",
      agentId: AGENT.id,
      agentName: AGENT.name,
      adapterType: AGENT.adapterType,
    }];
    await act(async () => { releaseCommentPost(); });
    await flush();
    expect(testState.cancelledRunIds).toEqual(["run-booting-1"]);
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')?.value).toBe("it's your job");
  });

  it("stops the first message of an unsaved draft agent chat using the persisted issue id rather than chat:<agentId>", async () => {
    let releaseCommentPost!: () => void;
    testState.issue = CHAT_ISSUE;
    testState.requireSavedIssueForLiveRuns = true;
    testState.postCommentDelay = () => new Promise<void>((resolve) => { releaseCommentPost = resolve; });
    testState.liveRunsAfterCommentSave = [{
      id: "run-draft-booting-1",
      status: "queued",
      runtimeMode: "legacy",
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: null,
      finishedAt: null,
      createdAt: "2026-12-04T15:00:00Z",
      agentId: AGENT.id,
      agentName: AGENT.name,
      adapterType: AGENT.adapterType,
    }];
    type ApiExchange = {
      requestIndex: number;
      method: string;
      path: string;
      rawPath: string;
      responseIndex?: number;
      status?: number;
      body?: unknown;
    };
    const exchanges: ApiExchange[] = [];
    let sequence = 0;
    const wrappedFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const rawPath = new URL(rawUrl, "http://localhost").pathname;
      const path = decodeURIComponent(rawPath);
      const exchange: ApiExchange | null = path.startsWith("/api/")
        ? { requestIndex: sequence++, method, path, rawPath }
        : null;
      if (exchange) exchanges.push(exchange);
      const response = await wrappedFetch(input, init);
      if (exchange) {
        let body: unknown;
        try { body = await response.clone().json(); } catch { body = undefined; }
        exchange.responseIndex = sequence++;
        exchange.status = response.status;
        exchange.body = body;
        if (method === "POST" && path === `/api/issues/${CHAT_ISSUE.id}/comments`
          && response.status >= 200 && response.status < 300
          && typeof body === "object" && body !== null && "issueId" in body
          && body.issueId === CHAT_ISSUE.id) {
          // Publish the run only after the successful save response has been recorded.
          testState.savedIssueId = CHAT_ISSUE.id;
          testState.liveRuns = testState.liveRunsAfterCommentSave ?? [];
          testState.liveRunsAfterCommentSave = null;
        }
      }
      return response;
    }) as typeof fetch;

    // Render an unsaved draft conversation (issue=null => agentChatDraft with id="chat:<agentId>").
    await renderChat(null);
    const setEditorValue = async (value: string) => {
      const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="mock-markdown-editor"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      await act(async () => {
        setter.call(editor, value);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setEditorValue("Half-finished first message");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-send"]')!.click();
    });
    expect(container.textContent).toContain("Getting ready");
    const stop = container.querySelector<HTMLButtonElement>('[data-testid="task-chat-composer-stop"]');
    expect(stop).not.toBeNull();
    await act(async () => {
      stop!.click();
    });
    expect(exchanges.filter((exchange) => exchange.path.endsWith("/cancel"))).toEqual([]);
    await act(async () => { releaseCommentPost(); });
    await flush();
    expect(testState.cancelledRunIds).toEqual(["run-draft-booting-1"]);

    const commentPath = `/api/issues/${CHAT_ISSUE.id}/comments`;
    const liveRunsPath = `/api/issues/${CHAT_ISSUE.id}/live-runs`;
    const cancelPath = "/api/heartbeat-runs/run-draft-booting-1/cancel";
    const runId = "run-draft-booting-1";
    const hasRunId = (body: unknown): boolean => Array.isArray(body)
      && body.some((run) => typeof run === "object" && run !== null && "id" in run && run.id === runId);
    const assertDraftStopProtocol = (journal: ApiExchange[]) => {
      const commentSave = journal.find((exchange) => exchange.method === "POST" && exchange.path === commentPath
        && exchange.status !== undefined && exchange.status >= 200 && exchange.status < 300
        && typeof exchange.body === "object" && exchange.body !== null && "issueId" in exchange.body
        && exchange.body.issueId === CHAT_ISSUE.id);
      expect(commentSave).toBeDefined();
      expect(commentSave?.responseIndex).toBeGreaterThan(commentSave?.requestIndex ?? Number.POSITIVE_INFINITY);

      const syntheticSegments = journal.flatMap((exchange) => exchange.path.startsWith("/api/")
        ? exchange.path.split("/").filter((segment) => segment.startsWith("chat:"))
        : []);
      expect(syntheticSegments).toEqual([]);

      const nonCancelTopLevelRunIds = journal.filter((exchange) => !(exchange.method === "POST" && exchange.path === cancelPath)
        && typeof exchange.body === "object" && exchange.body !== null && !Array.isArray(exchange.body)
        && "id" in exchange.body && exchange.body.id === runId);
      expect(nonCancelTopLevelRunIds).toEqual([]);

      const issueLiveRuns = journal.filter((exchange) => /^\/api\/issues\/[^/]+\/live-runs$/.test(exchange.path));
      expect(issueLiveRuns.every((exchange) => exchange.method === "GET" && exchange.path === liveRunsPath)).toBe(true);
      const issuedRunResponses = journal.filter((exchange) => hasRunId(exchange.body) && exchange.path !== cancelPath);
      expect(issuedRunResponses.length).toBeGreaterThan(0);
      for (const exchange of issuedRunResponses) {
        expect(exchange.method).toBe("GET");
        expect(exchange.path).toBe(liveRunsPath);
        expect(exchange.status).toBe(200);
        expect(exchange.responseIndex).toBeGreaterThan(exchange.requestIndex);
        expect(exchange.requestIndex).toBeGreaterThan(commentSave?.responseIndex ?? Number.POSITIVE_INFINITY);
      }

      const cancelRequests = journal.filter((exchange) => /^\/api\/heartbeat-runs\/[^/]+\/cancel$/.test(exchange.path));
      expect(cancelRequests).toHaveLength(1);
      expect(cancelRequests[0]).toMatchObject({ method: "POST", path: cancelPath });
      expect(cancelRequests[0]?.requestIndex).toBeGreaterThan(Math.min(...issuedRunResponses.map((exchange) => exchange.responseIndex ?? Number.POSITIVE_INFINITY)));
      expect(cancelRequests[0]?.status).toBe(200);
      expect(cancelRequests[0]?.body).toMatchObject({ id: runId, status: "cancelled" });
    };

    assertDraftStopProtocol(exchanges);
    const savedComment = exchanges.find((exchange) => exchange.method === "POST" && exchange.path === commentPath && exchange.status === 200)!;
    const runResponse = exchanges.find((exchange) => exchange.method === "GET" && exchange.path === liveRunsPath && hasRunId(exchange.body))!;
    const rejectControlProbe = (name: string, probe: ApiExchange) => {
      expect(() => assertDraftStopProtocol([...exchanges, probe]), name).toThrow();
    };
    rejectControlProbe("reject an early top-level active-run object with the target ID despite later valid GET and cancel", {
      requestIndex: savedComment.responseIndex! - 2,
      responseIndex: savedComment.responseIndex! - 1,
      method: "GET",
      path: `/api/issues/${CHAT_ISSUE.id}/active-run`,
      rawPath: `/api/issues/${CHAT_ISSUE.id}/active-run`,
      status: 200,
      body: { id: runId },
    });
    rejectControlProbe("reject an early GET that returns the run, despite later valid GET and cancel", {
      requestIndex: savedComment.responseIndex! - 2,
      responseIndex: savedComment.responseIndex! - 1,
      method: "GET",
      path: liveRunsPath,
      rawPath: liveRunsPath,
      status: 200,
      body: [{ id: runId }],
    });
    rejectControlProbe("reject a POST that returns the run, despite later valid GET and cancel", {
      requestIndex: savedComment.responseIndex! + 0.25,
      responseIndex: savedComment.responseIndex! + 0.5,
      method: "POST",
      path: liveRunsPath,
      rawPath: liveRunsPath,
      status: 200,
      body: [{ id: runId }],
    });
    const twoGetJournal = exchanges.map((exchange) => ({
      ...exchange,
      requestIndex: exchange.requestIndex * 3,
      responseIndex: exchange.responseIndex === undefined ? undefined : exchange.responseIndex * 3,
    }));
    twoGetJournal.push({
      ...runResponse,
      requestIndex: runResponse.responseIndex! * 3 + 1,
      responseIndex: runResponse.responseIndex! * 3 + 2,
    });
    assertDraftStopProtocol(twoGetJournal);
    const issuingGets = twoGetJournal.filter((exchange) => exchange.method === "GET"
      && exchange.path === liveRunsPath && hasRunId(exchange.body));
    expect(issuingGets.length).toBeGreaterThanOrEqual(2);
    expect(() => assertDraftStopProtocol(twoGetJournal.map((exchange) => exchange.method === "GET"
      && exchange.path === liveRunsPath && hasRunId(exchange.body)
      ? { ...exchange, body: [{ id: "run-other", note: runId }] }
      : exchange)), "reject when every issuing GET puts the target only in an unrelated field").toThrow();
    rejectControlProbe("reject a raw synthetic ID for another agent", {
      requestIndex: runResponse.requestIndex - 2,
      method: "GET",
      path: "/api/issues/chat:other/comments",
      rawPath: "/api/issues/chat:other/comments",
    });
    rejectControlProbe("reject an encoded synthetic ID for another agent", {
      requestIndex: runResponse.requestIndex - 2,
      method: "GET",
      path: decodeURIComponent("/api/issues/chat%3Aother/comments"),
      rawPath: "/api/issues/chat%3Aother/comments",
    });
    rejectControlProbe("reject a different issue ID", {
      requestIndex: runResponse.requestIndex - 2,
      method: "GET",
      path: "/api/issues/33333333-3333-4333-8333-333333333333/live-runs",
      rawPath: "/api/issues/33333333-3333-4333-8333-333333333333/live-runs",
    });
    rejectControlProbe("reject a repeated cancellation", {
      requestIndex: exchanges.find((exchange) => exchange.path === cancelPath)!.requestIndex + 0.25,
      method: "POST",
      path: cancelPath,
      rawPath: cancelPath,
      status: 200,
      body: { id: runId, status: "cancelled" },
    });
    const successfulCancel = exchanges.find((exchange) => exchange.path === cancelPath)!;
    expect(() => assertDraftStopProtocol(exchanges.map((exchange) => exchange === successfulCancel
      ? { ...exchange, path: "/api/heartbeat-runs/run-other/cancel", rawPath: "/api/heartbeat-runs/run-other/cancel", body: { id: "run-other", status: "cancelled" } }
      : exchange)), "reject cancellation of another run").toThrow();
  });
});

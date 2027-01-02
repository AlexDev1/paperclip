import { describe, expect, it } from "vitest";
import type { ExecutionWorkspace, Issue, Project } from "@paperclipai/shared";
import { buildOverview, type Grouping } from "./roadmap-overview";
import { graphLevels, interval, legacyPlan, planMembership, progress, workspaceFor, workspaceIndex } from "./roadmap";

function task(id: string, deps: string[] = [], extra: Partial<Issue> = {}) {
  return { id, status: "todo", blockedBy: deps.map((id) => ({ id })), ...extra } as Issue;
}

describe("project roadmap", () => {
  it("layers only visible blocking edges, tolerates repeated edges and isolates cycles", () => {
    const a = task("a", ["hidden"], { parentId: "b" });
    const b = task("b", ["a", "a"]);
    const c = task("c", ["a", "b"]);
    const x = task("x", ["y"]);
    const y = task("y", ["x"]);
    const result = graphLevels([b, a, c, x, y]);
    expect(result.levels).toEqual([[a], [b], [c], [x, y]]);
    expect(result.outgoing.get("a")).toEqual(["b", "c"]);
    expect(result.hasCycle).toBe(true);
    expect(graphLevels([c]).levels).toEqual([[c]]);
  });

  it("handles a large reversed chain without recursive traversal", () => {
    let reads = 0;
    const chain = Array.from({ length: 2500 }, (_, i) => ({
      ...task(String(i), [String(i - 1)]),
      get id() { reads++; return String(i); },
    }));
    expect(graphLevels(chain.reverse()).levels).toHaveLength(chain.length);
    expect(reads).toBeLessThanOrEqual(6 * chain.length);
  });

  it("keeps draft r3 separate from accepted r2 and counts shared tasks once", () => {
    const rows = ["r1", "r2"].map((id, i) => ({
      acceptedPlanRevisionId: id, acceptedPlanRevisionNumber: i + 1,
      childIssueIds: ["a", id], status: "completed" as const,
    }));
    expect(planMembership(rows, "r3").size).toBe(0);
    expect([...planMembership(rows, "r2").keys()]).toEqual(["a", "r2"]);
    expect(planMembership(rows, null).size).toBe(3);
    expect(legacyPlan(task("old", [], { description: "before <plan> Scope </plan>" }))).toBe("Scope");
    expect(progress([task("a", [], { status: "done" }), task("b"), task("c", [], { status: "cancelled" })]))
      .toEqual({ done: 1, total: 2, percent: 50, cancelled: 1 });
    expect(progress([]).percent).toBeNull();
  });

  it("never substitutes a configured base for the branch or exposes hidden paths", () => {
    const project = { id: "p", companyId: "c", workspaces: [
      { id: "main", projectId: "p", companyId: "c", repoRef: "develop", cwd: "/hidden" },
    ] } as Project;
    const ws = { id: "copy", companyId: "c", projectId: "p", branchName: null, baseRef: "main", cwd: "/hidden" } as ExecutionWorkspace;
    const index = workspaceIndex(project, [ws, { ...ws, id: "other", companyId: "other" }], true);
    expect(index.size).toBe(2);
    expect(index.get("main")).toMatchObject({ branch: null, path: null, base: "develop" });
    expect(index.get("copy")).toMatchObject({ branch: null, path: null, base: "main" });
    expect(workspaceFor(task("a", [], { executionWorkspaceId: "missing", projectWorkspaceId: "main" }), index)).toBeUndefined();
  });

  it("does not turn an unknown start or finish into a made-up interval", () => {
    expect(interval(task("a"), 10)).toBeNull();
    const startedAt = new Date(2);
    expect(interval(task("b", [], { startedAt, status: "done" }), 10)).toBeNull();
    expect(interval(task("c", [], { startedAt }), 10)).toEqual({ start: 2, end: 10 });
    expect(interval(task("d", [], { startedAt, completedAt: new Date(1) }), 10)).toBeNull();
  });
});

describe("roadmap overview", () => {
  function group(rows: Issue[], by: Grouping = "dependencies", plans: string[] = []) {
    return buildOverview(rows, by, new Map(rows.map(t => [t.id, t])), new Set(plans), new Map());
  }

  it("connects forks in both directions, ranks distinct direct dependents and keeps closed bridges out", () => {
    const rows = [
      task("b", ["a", "a", "hidden"], { status: "blocked" }),
      task("c", ["a", "done"]), task("a", ["done"], { status: "in_review" }),
      task("d", ["done"]), task("done", [], { status: "done" }),
      task("cancelled", ["a"], { status: "cancelled" }),
      task("isolated", [], { blockedBy: [{ locked: true }] as unknown as Issue["blockedBy"] }),
      task("loop1", ["loop2"]), task("loop2", ["loop1"]),
    ];
    const result = group(rows);
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0].primary.id).toBe("a");
    expect(result.groups[0].closed.map(t => t.id)).toEqual(["done"]);
    expect(result.blockers[0]).toMatchObject({ task: { id: "a" }, count: 2 });
    expect(result.singles.map(t => t.id).sort()).toEqual(["d", "isolated"]);
    expect(result.closed).toHaveLength(2);
    expect(result.groups.map(g => g.id)).toEqual(group([...rows].reverse()).groups.map(g => g.id));
    expect(result.groups.flatMap(g => g.tasks)).toHaveLength(5);
    expect(group([task("x", ["x"])]).blockers).toEqual([]);
  });

  it("groups by the nearest visible plan, parent tree, workspace or executing agent without dropping unknowns", () => {
    const rows = [
      task("parent", [], { status: "done" }), task("plan", [], { parentId: "parent" }),
      task("a", [], { parentId: "plan", assigneeAgentId: "assigned",
        activeRun: { agentId: "performer", status: "running" } as Issue["activeRun"] }),
      task("b", [], { parentId: "missing", executionWorkspaceId: "hidden" }),
    ];
    const plans = group(rows, "plans", ["parent", "plan"]);
    expect(plans.groups.find(g => g.id === "plan")?.tasks.map(t => t.id)).toEqual(["plan", "a"]);
    expect(plans.groups.find(g => g.id === "none")?.tasks[0].id).toBe("b");
    const parent = group(rows, "parents").groups.find(g => g.id === "parent")!;
    expect(parent.tasks).toHaveLength(2);
    expect(parent.closed).toHaveLength(1);
    expect(group(rows, "agents").groups.map(g => g.id)).toContain("agent-performer");
    expect(group(rows, "workspaces").groups.map(g => g.id)).toEqual(["none"]);
    const loop = [task("z", [], { parentId: "y" }), task("y", [], { parentId: "z" })];
    expect(group(loop, "parents").groups).toHaveLength(1);
  });

  it("keeps a project with 403 roots compact and bounds reads even for a deep parent chain", () => {
    let reads = 0;
    const rows = Array.from({ length: 587 }, (_, i) => ({
      ...task(String(i), i < 403 ? [] : [String(i - 1)], { status: i < 395 ? "done" : "todo" }),
      get parentId() {
        if (++reads > 10 * 587) throw new Error("repeated ancestor walk");
        return i < 586 ? String(i + 1) : null;
      },
    }));
    const result = group(rows);
    expect(result.groups).toHaveLength(1);
    expect(result.singles).toHaveLength(7);
    expect(result.closed).toHaveLength(395);
    expect(group(rows, "parents").groups).toHaveLength(1);
    expect(group(rows, "plans", ["586"]).groups[0].tasks).toHaveLength(192);
  });
});

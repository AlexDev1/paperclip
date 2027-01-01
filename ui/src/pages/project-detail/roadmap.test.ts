import { describe, expect, it } from "vitest";
import type { ExecutionWorkspace, Issue, Project } from "@paperclipai/shared";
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

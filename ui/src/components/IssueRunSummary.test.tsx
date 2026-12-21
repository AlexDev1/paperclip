import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { canShowFailureSummary, IssueRunSummary } from "./IssueRunSummary";

vi.mock("@/lib/router", async () => await import("react-router-dom"));

describe("IssueRunSummary", () => {
  it("does not prioritize a failure over a pause or a known or unknown blocker", () => {
    expect(canShowFailureSummary(true, { complete: true, roots: [] })).toBe(false);
    expect(canShowFailureSummary(false, undefined)).toBe(false);
    expect(canShowFailureSummary(false, { complete: false, roots: [] })).toBe(false);
    expect(canShowFailureSummary(false, { complete: true, roots: [{}] })).toBe(false);
    expect(canShowFailureSummary(false, { complete: true, roots: [] })).toBe(true);
  });
  it("distinguishes a pending wake from a running or queued run", () => {
    const pending = renderToStaticMarkup(<MemoryRouter><IssueRunSummary runs={[]} wakePending /></MemoryRouter>);
    expect(pending).toContain("Wake requested · waiting for execution");
    const active = renderToStaticMarkup(<MemoryRouter><IssueRunSummary wakePending runs={[
      { id: "run", agentId: "agent", agentName: "Dev", status: "running", startedAt: "2026-12-20T00:00:00Z" },
    ]} /></MemoryRouter>);
    expect(active).toContain("Dev · Running");
    expect(active).not.toContain("Wake requested");
  });

  it("distinguishes a running agent from a queued agent and links both runs", () => {
    const html = renderToStaticMarkup(<MemoryRouter><IssueRunSummary runs={[
      { id: "run-1", agentId: "agent-1", agentName: "Dev", status: "running", startedAt: "2026-12-20T00:00:00Z" },
      { id: "run-2", agentId: "agent-2", agentName: "Lead", status: "queued", startedAt: null },
    ]} /></MemoryRouter>);
    expect(html).toContain("2 active runs");
    expect(html).toContain('href="/agents/agent-1/runs/run-1"');
    expect(html).toContain("Dev · Running");
    expect(html).toContain('href="/agents/agent-2/runs/run-2"');
    expect(html).toContain("Lead · Queued");
  });
});

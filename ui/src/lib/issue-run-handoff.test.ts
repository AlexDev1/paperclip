import { describe, expect, it } from "vitest";
import { issueRunHandoffLabel } from "./issue-run-handoff";

describe("issue run handoff", () => {
  it.each(["issue_reassigned", "issue_assignee_changed"])("describes %s neutrally", (code) => {
    expect(issueRunHandoffLabel("cancelled", code)).toBe("Assignee changed");
  });

  it("does not describe manual cancellations or other statuses as handoffs", () => {
    expect(issueRunHandoffLabel("cancelled", null)).toBeNull();
    expect(issueRunHandoffLabel("cancelled", "manual_stop")).toBeNull();
    expect(issueRunHandoffLabel("failed", "issue_reassigned")).toBeNull();
  });
});

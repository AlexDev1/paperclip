import type { Issue, IssueStatus, IssueTreeControlPreview } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { waitForStoppedRuns } from "@/lib/wait-for-stopped-runs";

export type Action = "pause" | "resume" | IssueStatus;
export type Operation = {
  task: Issue;
  preview?: IssueTreeControlPreview;
  holdId?: string;
  skip?: string;
};

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Could not verify the operation. Refresh and try again.";
}

export async function reviewSelection(tasks: Issue[], action: Action) {
  const result: Operation[] = [];
  if (action !== "pause" && action !== "resume") {
    return tasks.map((task): Operation => ({ task, skip: task.status === action ? "Already in this status" : undefined }));
  }
  // Only explicitly selected pause roots can be released. Releasing an ancestor's
  // hold from a child could also resume its siblings.
  const covered = new Set<string>();
  for (const task of tasks) {
    if (action === "pause" && covered.has(task.id)) continue;
    const { activePauseHold: hold } = await issuesApi.getTreeControlState(task.id);
    if (action === "resume" && !hold?.isRoot) {
      result.push({ task, skip: hold ? "Paused by a parent. Resume from the parent." : "No pause to release" });
      continue;
    }
    if (action === "pause" && hold) {
      result.push({ task, skip: "Already paused" });
      continue;
    }
    const preview = await issuesApi.previewTreeControl(task.id, { mode: action });
    const root = preview.issues.find(t => t.id === task.id);
    if (!root || preview.companyId !== task.companyId || preview.rootIssueId !== task.id || preview.mode !== action) {
      throw new Error("Unexpected task scope. Refresh the roadmap.");
    }
    if (action === "pause" && root.skipped) {
      result.push({ task, skip: root.skipReason ?? "Unavailable" });
      continue;
    }
    for (const member of preview.issues) if (member.id !== task.id) covered.add(member.id);
    result.push({ task, preview, holdId: hold?.holdId });
  }
  if (action !== "pause") return result;
  // A child can arrive before its parent in the project list.
  const roots = result.filter(op => !covered.has(op.task.id));
  if (!roots.length && tasks.length) throw new Error("Overlapping task trees. Check parent links and retry.");
  return roots;
}

export async function applyOperation(op: Operation, action: Action) {
  const { task, preview, holdId } = op;
  if (op.skip) return op.skip;
  if (action !== "pause" && action !== "resume") {
    const current = await issuesApi.get(task.id);
    if (current.companyId !== task.companyId || current.projectId !== task.projectId ||
        current.status !== task.status || current.statusVersion !== task.statusVersion) {
      throw new Error("Task changed. Refresh and review the new status.");
    }
    const changed = await issuesApi.update(task.id, {
      status: action,
      ...(task.status === "backlog" && action === "todo" ? { expectedStatusVersion: task.statusVersion } : {}),
    });
    return "Status · " + changed.status.replaceAll("_", " ");
  }
  if (!preview) throw new Error("Review the affected tasks first.");
  const expectedScope = {
    issueIds: preview.issues.map(t => t.id),
    activeRunIds: preview.activeRuns.map(run => run.id),
  };
  if (action === "resume") {
    if (!holdId) throw new Error("No active pause to release.");
    const released = await issuesApi.releaseTreeHold(task.id, holdId, { expectedScope, metadata: { wakeAgents: false } });
    return released.wakeFailures?.length
      ? "Pause released. Could not restart " + released.wakeFailures.length + " tasks. " + released.wakeFailures[0]!.message
      : "Pause released";
  }
  const created = await issuesApi.createTreeHold(task.id, {
    mode: "pause", expectedScope, releasePolicy: { strategy: "manual" },
  });
  try {
    await waitForStoppedRuns(created.preview.activeRuns.map(run => run.id));
    return "Paused";
  } catch (error) {
    throw new Error("Pause applied. " + errorText(error));
  }
}

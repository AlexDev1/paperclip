import { createHash } from "node:crypto";

export function communicationPolicyFingerprint(scopeRevisions: ReadonlyArray<string | number | null>) {
  return createHash("sha256").update(JSON.stringify(scopeRevisions)).digest("hex");
}

export function issueSourceRevision(issue: {
  title: string; description: string | null; priority: string; projectId: string | null;
}) {
  return createHash("sha256").update(JSON.stringify([issue.title, issue.description, issue.priority, issue.projectId])).digest("hex");
}

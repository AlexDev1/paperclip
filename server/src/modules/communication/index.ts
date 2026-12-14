import type { Db } from "@paperclipai/db";
import { documentService } from "../../services/documents.js";
import { persistActivity } from "../../services/activity-log.js";
import { createPostgresCommunicationStore, findCommunicationExecutionBinding } from "./adapters/postgres.js";
import { createCommunicationRevisionCommands } from "./application/revisions.js";

export { CommunicationFailure, type CommunicationActor, type PolicyScope } from "./domain/revisions.js";

export { linkCommunicationHandoff } from "./adapters/postgres.js";
export { isPlanningRequestAllowed } from "./domain/planning-request.js";
export { issueSourceRevision } from "./application/planning-identities.js";
export { communicationInstructions, issueCommunicationDecision } from "./domain/planning.js";

export function createCommunication(db: Db) {
  return createCommunicationRevisionCommands(createPostgresCommunicationStore(db, async (tx, activity) => {
    await persistActivity(tx as unknown as Db, activity);
  }, async (tx, contract, body) => {
    const transactionDb = tx as unknown as Db;
    const author = contract.actor;
    const result = await documentService(transactionDb).upsertIssueDocument({
      issueId: contract.issueId, key: "plan", format: "markdown", body,
      baseRevisionId: contract.planRevisionId, changeSummary: "Communication contract",
      createdByAgentId: author.type === "agent" ? author.id : null,
      createdByUserId: author.type === "user" ? author.id : null,
      createdByRunId: contract.authorRunId,
      lockedDocumentStrategy: "conflict",
    });
    await persistActivity(transactionDb, {
      companyId: contract.companyId, actorType: author.type, actorId: author.id, runId: contract.authorRunId,
      action: result.created ? "issue.document_created" : "issue.document_updated",
      entityType: "issue", entityId: contract.issueId, issueId: contract.issueId,
      details: { key: "plan", documentId: result.document.id, revisionNumber: result.document.latestRevisionNumber },
    });
    return result.document.latestRevisionId;
  }));
}

export async function hasCommunicationExecutionAuthority(
  db: Db, input: Parameters<typeof findCommunicationExecutionBinding>[1],
) {
  const binding = await findCommunicationExecutionBinding(db, input);
  if (!binding) return false;
  const effective = await createCommunication(db).resolvePolicy(input.companyId, {
    projectId: binding.issue.projectId, role: binding.role,
  });
  return effective.policy.mode === "enforce" && effective.policyRevision === input.effectivePolicyRevision;
}

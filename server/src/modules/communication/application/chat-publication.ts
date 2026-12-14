import type { CommunicationPolicyV1, CommunicationTaskPreferences } from "@paperclipai/shared";
import { decideCommunicationPublication, removeExternalCommunicationLinks, summarizeCommunicationPublication } from "../domain/publication.js";
import { CommunicationFailure } from "../domain/revisions.js";
import { reportSubject, type ReportSubmission, type ReportSubject } from "./reports.js";

type Issue = Parameters<typeof reportSubject>[0] & {
  title: string; projectId: string | null; communicationPreferences: CommunicationTaskPreferences | null;
};
type Agent = { id: string; runId: string };

export function createCommunicationChatPublication(dependencies: {
  resolvePolicy(issue: Issue, agentId: string): Promise<CommunicationPolicyV1>;
  hasFinalReport(subject: ReportSubject, runId: string): Promise<boolean>;
  submit(subject: ReportSubject, actor: Agent & { type: "agent" }, key: string, input: ReportSubmission): Promise<unknown>;
}) {
  return async (
    issue: Issue, actor: Agent, source: { responseId: string; text: string; draft?: boolean },
    projectSafeText: (text: string) => string,
  ) => {
    const { text } = source;
    const policy = await dependencies.resolvePolicy(issue, actor.id);
    if (policy.mode === "off") return text;
    const decision = decideCommunicationPublication(text, policy, issue.communicationPreferences);
    if (policy.mode === "observe") return text;

    // Never give the channel a URL whose audience cannot be verified here.
    if (!decision.html) return removeExternalCommunicationLinks(text) || "Обновление доступно в Paperclip.";
    const safeText = projectSafeText(text.slice(0, 1_000_000));
    if (source.draft) return summarizeCommunicationPublication(safeText, false);
    const subject = reportSubject(issue);
    if (await dependencies.hasFinalReport(subject, actor.runId)) return summarizeCommunicationPublication(safeText, true);
    const logicalResponseId = `chat-response-${source.responseId}`;
    const chunks = (text.match(/[\s\S]{1,40000}/gu) ?? []).slice(0, 100).flatMap((part, index) =>
      /\S/u.test(part) ? [{ blocks: [{ blockId: `part-${index + 1}`, type: "paragraph" as const, text: part }] }] : []);
    if (!chunks.length) return summarizeCommunicationPublication(safeText, false);
    try {
      await dependencies.submit(subject, { type: "agent", ...actor }, logicalResponseId, {
        logicalResponseId, baseRevision: 0, contractRevision: null, kind: "final",
        payload: {
          version: 1, title: Array.from(issue.title).slice(0, 500).join("").trim() || "Отчёт по задаче",
          status: "Ответ подготовлен", summary: summarizeCommunicationPublication(safeText, false), chunks,
        },
      });
      return summarizeCommunicationPublication(safeText, true);
    } catch (error) {
      if (!(error instanceof CommunicationFailure)) throw error;
      return summarizeCommunicationPublication(safeText, false);
    }
  };
}

import {
  applyCommunicationTaskPreferences, decideCommunication, measureCommunicationResponse, normalizeCommunicationText,
  type CommunicationPolicyV1, type CommunicationTaskPreferences,
} from "@paperclipai/shared";

export function decideCommunicationPublication(
  text: string, policy: CommunicationPolicyV1, preferences: CommunicationTaskPreferences | null,
) {
  const normalized = normalizeCommunicationText(text);
  const sections = normalized.split(/^\s{0,3}#{1,6}\s+/mu).map((section) => ({
    text: section, substantive: /\S/u.test(section),
  }));
  const { sections: count } = measureCommunicationResponse(sections);
  return applyCommunicationTaskPreferences(decideCommunication({
    chars: measureCommunicationResponse([{ text: normalized, substantive: true }]).chars,
    sections: count, multiComponent: false, dependency: false, uncertainty: false,
    verification: false, transition: false, risk: "normal", floor: "simple", comparison: "none",
    askVisual: false, askHtml: false,
  }, policy), preferences);
}

export function removeExternalCommunicationLinks(text: string): string {
  return text
    .replace(/!?\[([^\]\r\n]*)\]\([^\r\n]*?\)/gu, "$1")
    .replace(/^\s{0,3}\[[^\]\r\n]+\]:[^\r\n]*$/gmu, "")
    .replace(/<[^<>\r\n]+>/gu, "")
    .replace(/(?:\b(?:https?|file):\/\/|www\.|(?:^|(?<=[\s("'`]))\/\/)[^\s<>`"']+/gimu, "")
    .replace(/(?:^|(?<=[\s("'`]))\/(?:[\w-]+\/)?(?:api|issues|conversations|agents|companies|assets|attachments)\/[^\s<>`"']+/gimu, "")
    .trim();
}

export function summarizeCommunicationPublication(text: string, reportAvailable: boolean): string {
  const visible = removeExternalCommunicationLinks(text)
    .replace(/```[^]*?```/gu, "")
    .split("\n").map((line) => line.replace(/^[\s#>*+-]+/u, "").trim()).filter(Boolean);
  const risk = visible.find((line) => /(?:блокер|риск|ограничение|blocker|risk|limitation)/iu.test(line));
  const outcome = visible.find((line) => line !== risk && /[\p{L}\p{N}]/u.test(line));
  const sentence = (line: string, limit: number) => {
    const fragment = line.split(/(?<=[.!?])\s+/u)[0] ?? "";
    return Array.from(fragment).slice(0, limit).join("").replace(/[.!?…]+$/u, "") + ".";
  };
  return [
    sentence(outcome ?? "Подготовлен развёрнутый ответ", 350),
    ...(risk ? [sentence(risk, 220)] : []),
    reportAvailable
      ? "Ограничение: для просмотра HTML-отчёта нужны права на задачу в Paperclip."
      : "Ограничение: полный ответ можно запросить в Paperclip.",
  ].join(" ");
}

import {
  clarityRuProfile, communicationLevels, communicationModes, complexityFactors, decideCommunication,
  type CommunicationFacts, type CommunicationPolicyV1, type WorkContractV1,
} from "@paperclipai/shared";

export function restrictPolicy(parent: CommunicationPolicyV1, child: CommunicationPolicyV1): CommunicationPolicyV1 {
  return {
    ...parent,
    mode: communicationModes[Math.max(communicationModes.indexOf(parent.mode), communicationModes.indexOf(child.mode))]!,
    styleTarget: Math.max(parent.styleTarget, child.styleTarget),
    visualFrom: communicationLevels[Math.min(communicationLevels.indexOf(parent.visualFrom), communicationLevels.indexOf(child.visualFrom))]!,
    htmlChars: Math.min(parent.htmlChars, child.htmlChars),
    htmlSections: Math.min(parent.htmlSections, child.htmlSections),
    maxRepairAttempts: Math.min(parent.maxRepairAttempts, child.maxRepairAttempts),
  };
}

export function issueCommunicationDecision(
  _priority: string,
  policy: CommunicationPolicyV1,
  facts?: CommunicationFacts,
) {
  const floor = facts ? "simple" : "high";
  const input: CommunicationFacts = {
    multiComponent: false, dependency: false, uncertainty: false, verification: false, transition: false,
    risk: "normal", comparison: "none", chars: 0, sections: 0, askVisual: false, askHtml: false,
    ...facts,
    floor: communicationLevels[Math.max(communicationLevels.indexOf(floor), communicationLevels.indexOf(facts?.floor ?? "simple"))]!,
  };
  return {
    ...decideCommunication(input, policy),
    factors: complexityFactors.filter((factor) => input[factor]),
    risk: input.risk,
    floor: input.floor,
    phaseFloor: input.phaseFloor,
    provisional: !facts,
  };
}

export function communicationInstructions(companyScope: boolean) {
  return companyScope
    ? "Пиши ясно на языке пользователя. Перед работой с задачей проверь её правила, актуальную ревизию и допуск."
    : clarityRuProfile.instructions;
}

const sectionStart = "<!-- paperclip-communication:begin ";
const sectionEnd = "<!-- paperclip-communication:end -->";

export function renderContractPlan(contract: WorkContractV1, previous: string, hash: (body: string) => string) {
  const safe = (value: string) => value.replace(/[<>]/g, (char) => char === "<" ? "&lt;" : "&gt;");
  const list = (items: readonly string[]) => items.map((item) => `- ${safe(item)}`).join("\n");
  const body = [
    "## Цель", safe(contract.objective), "## Ограничения", list(contract.constraints),
    "## Шаги", list(contract.steps.map((step) => `${step.id} · ${step.owner} · ${step.action} · ${step.target}\n  Ожидаемый результат — ${step.expected}\n  Зависимости — ${step.dependsOn.join(", ") || "нет"}\n  При сбое — ${step.onFailure}`)),
    "## Критерии", list(contract.criteria.map((criterion) => `${criterion.id} · ${criterion.step} · ${criterion.check}\n  Подтверждение — ${criterion.proof}`)),
    "## Возврат", safe(contract.rollback), "## Термины", list(contract.terms),
  ].join("\n\n");
  const section = `${sectionStart}${hash(body)} -->\n${body}\n${sectionEnd}`;
  const start = previous.indexOf(sectionStart);
  const end = previous.indexOf(sectionEnd);
  if (start === -1 && end === -1) return previous ? `${previous}\n\n${section}` : section;
  if (start === -1 || end < start || previous.indexOf(sectionStart, start + 1) !== -1 || previous.indexOf(sectionEnd, end + 1) !== -1) return null;
  const headerEnd = previous.indexOf(" -->\n", start);
  if (headerEnd === -1 || headerEnd >= end || previous[end - 1] !== "\n") return null;
  const oldBody = previous.slice(headerEnd + " -->\n".length, end - 1);
  if (hash(oldBody) !== previous.slice(start + sectionStart.length, headerEnd)) return null;
  return previous.slice(0, start) + section + previous.slice(end + sectionEnd.length);
}

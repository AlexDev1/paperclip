import {
  communicationLevels, complexityFactors, decideCommunication,
  type CommunicationFacts, type CommunicationPolicyV1,
} from "@paperclipai/shared";

export function restrictPolicy(parent: CommunicationPolicyV1, child: CommunicationPolicyV1): CommunicationPolicyV1 {
  return {
    ...parent,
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

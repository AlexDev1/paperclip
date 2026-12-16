import { z } from "zod";

export const communicationLevels = ["simple", "medium", "high", "critical"] as const;
export const communicationModes = ["off", "observe", "enforce"] as const;
export const complexityFactors = [
  "multiComponent", "dependency", "uncertainty", "verification", "transition",
] as const;

export const communicationPolicyV1Schema = z.strictObject({
  version: z.literal(1),
  mode: z.enum(communicationModes),
  language: z.literal("ru"),
  styleTarget: z.number().min(0).max(1),
  visualFrom: z.enum(communicationLevels),
  htmlChars: z.number().int().min(1).max(256 * 1024),
  htmlSections: z.number().int().min(1).max(100),
  templateVersion: z.literal(1),
  maxRepairAttempts: z.number().int().min(0).max(1),
});

export type CommunicationPolicyV1 = z.infer<typeof communicationPolicyV1Schema>;
export type CommunicationLevel = (typeof communicationLevels)[number];

const presentationPreferences = {
  askVisual: z.boolean().default(false),
  askHtml: z.boolean().default(false),
};
export const communicationTaskPreferencesSchema = z.discriminatedUnion("format", [
  z.strictObject({ ...presentationPreferences, format: z.literal("automatic") }),
  z.strictObject({ ...presentationPreferences, format: z.literal("text"), reason: z.string().trim().min(1).max(500) }),
]);
export type CommunicationTaskPreferences = z.infer<typeof communicationTaskPreferencesSchema>;

export function applyCommunicationTaskPreferences<T extends Pick<ReturnType<typeof decideCommunication>, "visual" | "chart" | "html">>(
  decision: T, preferences: CommunicationTaskPreferences | null | undefined,
) {
  if (!preferences) return decision;
  if (preferences.format === "text") {
    return { ...decision, visual: false, chart: false, html: false, presentationException: { format: "text" as const, reason: preferences.reason } };
  }
  return { ...decision, visual: decision.visual || preferences.askVisual, html: decision.html || preferences.askHtml };
}

export const defaultCommunicationPolicy: Readonly<CommunicationPolicyV1> = Object.freeze({
  version: 1,
  mode: "off",
  language: "ru",
  styleTarget: 0.8,
  visualFrom: "high",
  htmlChars: 3500,
  htmlSections: 5,
  templateVersion: 1,
  maxRepairAttempts: 1,
});

const countSchema = z.number().int().nonnegative();

export const communicationFactsSchema = z.strictObject({
  multiComponent: z.boolean(),
  dependency: z.boolean(),
  uncertainty: z.boolean(),
  verification: z.boolean(),
  transition: z.boolean(),
  risk: z.enum(["normal", "high", "critical"]),
  floor: z.enum(communicationLevels),
  phaseFloor: z.enum(communicationLevels).optional(),
  comparison: z.enum(["numeric", "none"]),
  chars: countSchema,
  sections: countSchema,
  askVisual: z.boolean(),
  askHtml: z.boolean(),
});

export type CommunicationFacts = z.infer<typeof communicationFactsSchema>;

export function normalizeCommunicationText(text: string): string {
  return text.replace(/\r\n?/g, "\n").normalize("NFC");
}

export function countCommunicationCodePoints(text: string): number {
  let length = 0;
  for (const _ of text) length++;
  return length;
}

export function measureCommunicationResponse(
  sections: readonly { text: string; substantive: boolean }[],
): { chars: number; sections: number } {
  const content = sections.map(({ text }) => normalizeCommunicationText(text));
  return {
    chars: countCommunicationCodePoints(content.join("\n")),
    sections: sections.filter(({ substantive }, index) => substantive && /\S/u.test(content[index]!)).length,
  };
}

export function decideCommunication(
  input: CommunicationFacts,
  policy: Pick<CommunicationPolicyV1, "visualFrom" | "htmlChars" | "htmlSections"> = defaultCommunicationPolicy,
) {
  const facts = communicationFactsSchema.parse(input);
  const factors = complexityFactors.filter((factor) => facts[factor]);
  const score = factors.length;
  const scoreRank = score >= 3 ? 2 : score > 0 ? 1 : 0;
  const riskRank = facts.risk === "critical" ? 3 : facts.risk === "high" ? 2 : 0;
  const rank = Math.max(
    scoreRank, riskRank, communicationLevels.indexOf(facts.floor),
    communicationLevels.indexOf(facts.phaseFloor ?? "simple"),
  );
  const visual = rank >= communicationLevels.indexOf(policy.visualFrom) || facts.askVisual;
  return {
    level: communicationLevels[rank]!,
    score,
    visual,
    chart: visual && facts.comparison === "numeric",
    html: facts.askHtml || facts.chars >= policy.htmlChars || facts.sections >= policy.htmlSections,
  };
}

import { z } from "zod";
import { normalizeCommunicationText } from "./policy.js";

const term = z.string().trim().min(1).max(160);
const word = /[\p{L}\p{N}]+(?:[-’'][\p{L}\p{N}]+)*/gu;
const normalizeTerm = (value: string) =>
  normalizeCommunicationText(value).toLocaleLowerCase("ru").trim().replace(/\s+/gu, " ");

export const communicationDictionarySchema = z.array(z.strictObject({
  canonical: term,
  aliases: z.array(term).max(50),
  forbiddenReplacements: z.array(term).max(50),
  definition: z.string().trim().min(1).max(2000),
  locale: z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u),
})).max(200).superRefine((entries, context) => {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const register = (value: string, path: (string | number)[]) => {
      const key = `${entry.locale.toLowerCase()}:${normalizeTerm(value)}`;
      if (seen.has(key)) {
        context.addIssue({ code: "custom", path: [index, ...path], message: "Duplicate or ambiguous term" });
      }
      seen.add(key);
    };
    register(entry.canonical, ["canonical"]);
    entry.aliases.forEach((value, item) => register(value, ["aliases", item]));
    entry.forbiddenReplacements.forEach((value, item) => register(value, ["forbiddenReplacements", item]));
  });
});

export type CommunicationDictionary = z.infer<typeof communicationDictionarySchema>;
export type ClarityFragment = {
  kind: "step" | "explanation" | "code" | "log" | "formula" | "quote" | "identifier" | "url";
  text: string;
};

const sentences = new Intl.Segmenter("ru", { granularity: "sentence" });
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function measureClarity(
  fragments: readonly ClarityFragment[],
  dictionary: CommunicationDictionary = [],
  locale = "ru",
  target = 0.8,
) {
  let sentenceCount = 0;
  let withinLimit = 0;
  const longSentences: { fragment: number; words: number; limit: number }[] = [];
  const terms: { fragment: number; word: string; canonical: string; forbidden: boolean }[] = [];
  const replacements = dictionary.filter((entry) => entry.locale.toLowerCase() === locale.toLowerCase())
    .flatMap((entry) => [
      ...entry.aliases.map((word) => ({ word, canonical: entry.canonical, forbidden: false })),
      ...entry.forbiddenReplacements.map((word) => ({ word, canonical: entry.canonical, forbidden: true })),
    ]).map((entry) => ({
      ...entry,
      pattern: new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegex(normalizeTerm(entry.word))}(?![\\p{L}\\p{N}_-])`, "u"),
    }));

  fragments.forEach(({ kind, text }, fragment) => {
    if (kind !== "step" && kind !== "explanation") return;
    const prose = normalizeCommunicationText(text)
      .replace(/^```[^\n]*\n[\s\S]*?(?:^\s*```[^\n]*$|(?![\s\S]))/gmu, " ")
      .replace(/^\s*>.*$/gmu, " ")
      .replace(/`[^`\n]*`|https?:\/\/[^\s<>]+/gu, " ")
      .replace(/\b(?:[A-Z][A-Z0-9]+-\d+|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\b/gu, " ");
    const limit = kind === "step" ? 20 : 25;
    for (const { segment } of sentences.segment(prose)) {
      const words = segment.match(word)?.length ?? 0;
      if (words === 0) continue;
      sentenceCount++;
      if (words <= limit) withinLimit++;
      else longSentences.push({ fragment, words, limit });
    }
    const comparison = normalizeTerm(prose);
    for (const { pattern, ...entry } of replacements) {
      if (pattern.test(comparison)) terms.push({ fragment, ...entry });
    }
  });

  const ratio = sentenceCount === 0 ? null : withinLimit / sentenceCount;
  return {
    sentenceCount,
    withinLimit,
    sentenceLengthRatio: ratio,
    meetsSentenceLengthTarget: ratio === null ? null : ratio >= target,
    longSentences,
    terms,
  };
}

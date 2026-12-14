import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { communicationDictionarySchema, measureClarity } from "./clarity-metrics.js";
import { workContractV1Schema } from "./contract.js";
import { clarityRuProfile } from "./instructions-profile.js";
import { complexityFactors, decideCommunication, defaultCommunicationPolicy, measureCommunicationResponse, type CommunicationFacts } from "./policy.js";
import { communicationReportV1Schema, MAX_COMMUNICATION_REPORT_CHUNK_BYTES, type CommunicationReportV1 } from "./report.js";

const prototypePath = "./__fixtures__/policy.mjs";
const prototype: { decide: (facts: CommunicationFacts) => ReturnType<typeof decideCommunication> } =
  await import(/* @vite-ignore */ prototypePath);
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8"));
const facts: CommunicationFacts = {
  multiComponent: false,
  dependency: false,
  uncertainty: false,
  verification: false,
  transition: false,
  risk: "normal",
  floor: "simple",
  comparison: "none",
  askVisual: false,
  askHtml: false,
  chars: 3499,
  sections: 4,
};

describe("communication policy", () => {
  it("matches the reference decision for all 32 sets of complexity factors", () => {
    for (let mask = 0; mask < 32; mask++) {
      const input = { ...facts };
      complexityFactors.forEach((factor, index) => { input[factor] = Boolean(mask & (1 << index)); });
      expect(decideCommunication(input)).toEqual(prototype.decide(input));
    }
  });

  it("honors risk, floors, numeric comparison and explicit requests", () => {
    expect(defaultCommunicationPolicy.mode).toBe("off");
    expect(decideCommunication({ ...facts, phaseFloor: "critical" })).toMatchObject({ level: "critical", visual: true });
    expect(decideCommunication({ ...facts, risk: "high", comparison: "numeric" })).toMatchObject({
      level: "high", chart: true, html: false,
    });
    expect(decideCommunication({ ...facts, floor: "critical", comparison: "none" }).chart).toBe(false);
    expect(decideCommunication({ ...facts, askVisual: true }).visual).toBe(true);
    expect(decideCommunication({ ...facts, askHtml: true }).html).toBe(true);
    expect(() => decideCommunication({ ...facts, chars: -1 })).toThrow();
  });

  it("counts normalized code points and useful nonempty sections at inclusive boundaries", () => {
    expect(measureCommunicationResponse([
      { text: "е\u0308\r\n😀", substantive: true },
      { text: "\r", substantive: true },
      { text: "code", substantive: false },
    ])).toEqual({ chars: 10, sections: 1 });
    expect(decideCommunication(facts).html).toBe(false);
    expect(decideCommunication({ ...facts, chars: 3500 }).html).toBe(true);
    expect(decideCommunication({ ...facts, sections: 5 }).html).toBe(true);
  });
});

describe("work contract", () => {
  it("accepts the approved example and rejects invalid execution graphs", () => {
    const example = workContractV1Schema.parse(fixture("contract.example.json"));
    const first = example.steps[0]!;
    const invalid = [
      { ...example, steps: [first, first] },
      { ...example, steps: [{ ...first, dependsOn: ["Z99"] }, ...example.steps.slice(1)] },
      { ...example, steps: [{ ...first, dependsOn: [first.id] }, ...example.steps.slice(1)] },
      { ...example, steps: [{ ...first, dependsOn: [example.steps[1]!.id] }, { ...example.steps[1]!, dependsOn: [first.id] }, ...example.steps.slice(2)] },
      { ...example, steps: [...example.steps, { ...first, id: "Z99" }] },
      { ...example, criteria: [{ ...example.criteria[0]!, step: "Z99" }] },
      { ...example, rollback: " \n" },
    ];
    invalid.forEach((input) => expect(workContractV1Schema.safeParse(input).success).toBe(false));
  });
});

describe("clarity profile", () => {
  it("hashes the exact UTF-8 profile", () => {
    expect(createHash("sha256").update(clarityRuProfile.instructions).digest("hex")).toBe(clarityRuProfile.instructionsHash);
  });

  const entry = { canonical: "Задача", aliases: ["тикет"], definition: "Карточка задания", locale: "ru", forbiddenReplacements: ["таска"] };

  it("rejects duplicates, inverse aliases, and ambiguous alternatives after normalization", () => {
    expect(communicationDictionarySchema.safeParse([entry]).success).toBe(true);
    for (const extra of [
      { ...entry, canonical: " тикет ", aliases: ["ЗАДАЧА"] },
      { ...entry, canonical: "Сообщение", aliases: ["ТИКЕТ"] },
      { ...entry, canonical: "задача" },
    ]) {
      expect(communicationDictionarySchema.safeParse([entry, extra]).success).toBe(false);
    }
  });

  it("uses separate limits, excludes non-prose, and reports permitted and forbidden substitutions", () => {
    const words = (length: number) => "Слово ".repeat(length).trim() + ".";
    const result = measureClarity([
      { kind: "step", text: words(20) },
      { kind: "step", text: words(21) },
      { kind: "explanation", text: words(25) },
      { kind: "explanation", text: "Проверим тикет и таска. DEMO-14 https://example.org/тикет `таска`" },
      { kind: "explanation", text: "Проверим результат.\n\n```text\nтикет таска\n```\n> таска" },
      { kind: "log", text: words(30) + " тикет" },
    ], [entry]);
    expect(result).toMatchObject({
      sentenceCount: 5,
      withinLimit: 4,
      sentenceLengthRatio: 0.8,
      meetsSentenceLengthTarget: true,
      longSentences: [{ fragment: 1, words: 21, limit: 20 }],
      terms: [
        { fragment: 3, word: "тикет", canonical: "Задача", forbidden: false },
        { fragment: 3, word: "таска", canonical: "Задача", forbidden: true },
      ],
    });
  });
});

describe("structured reports", () => {
  const demo = fixture("example.json") as {
    version: 1;
    title: string;
    status: string;
    summary: string;
    flow: { owner: string; title: string; result: string }[];
    caption: string;
    stop: string;
    chart: { title: string; unit: string; source: string; conclusion: string; rows: { label: string; value: number }[] };
    sections: { title: string; body: string }[];
    evidence: string[];
    next: string;
  };
  const payload: CommunicationReportV1 = {
    version: demo.version,
    title: demo.title,
    status: demo.status,
    summary: demo.summary,
    chunks: [{
      blocks: [
        {
          blockId: "flow", type: "graph", caption: demo.caption, alt: demo.stop,
          nodes: demo.flow.map(({ owner, title, result }, index) => ({ id: `step${index}`, label: title, owner, state: result })),
          edges: demo.flow.slice(1).map((_, index) => ({ from: `step${index}`, to: `step${index + 1}` })),
        },
        {
          blockId: "estimate", type: "series", metric: demo.chart.title, unit: demo.chart.unit, period: demo.status,
          kind: "estimate", presentation: "bar", method: demo.chart.source, points: demo.chart.rows,
          sourceRef: { kind: "internal", resource: "issue", id: "DEMO-14" }, conclusion: demo.chart.conclusion,
        },
        ...demo.evidence.map((text, index) => ({
          blockId: `evidence${index}`, type: "evidence" as const, text, status: "unverified" as const,
        })),
        { blockId: "next", type: "paragraph", text: demo.next },
      ],
    }, ...demo.sections.map(({ title, body }, index) => ({
      heading: title,
      blocks: [{ blockId: `section${index}`, type: "paragraph" as const, text: body }],
    }))],
  };

  it("preserves demonstration content in typed blocks", () => {
    expect(communicationReportV1Schema.parse(payload)).toEqual(payload);
  });

  it("rejects unknown keys, duplicate IDs, invalid graphs, unproven evidence, and oversized payloads", () => {
    const graph = payload.chunks[0]!.blocks[0]!;
    const rejects = [
      { ...payload, html: "<script>" },
      { ...payload, chunks: [...payload.chunks, payload.chunks[0]] },
      { ...payload, chunks: Array.from({ length: 101 }, () => payload.chunks[0]) },
      { ...payload, chunks: [{ blocks: [{ ...graph, edges: [{ from: "step0", to: "unknown" }] }] }] },
      { ...payload, chunks: [{ blocks: [{ blockId: "evidence", type: "evidence", text: "OK", status: "verified" }] }] },
      { ...payload, chunks: [{ blocks: [{ blockId: "source", type: "source", label: "source", sourceRef: { kind: "https", url: "https://user@example.org" } }] }] },
      { ...payload, chunks: [{ blocks: [{ blockId: "oversize", type: "paragraph", text: "я".repeat(MAX_COMMUNICATION_REPORT_CHUNK_BYTES / 2) }] }] },
    ];
    rejects.forEach((input) => expect(communicationReportV1Schema.safeParse(input).success).toBe(false));
  });
});

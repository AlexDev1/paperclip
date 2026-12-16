import { communicationReportV1Schema, type CommunicationReportBlock, type CommunicationReportV1 } from "@paperclipai/shared";

import { CommunicationFailure } from "./revisions.js";

type Source = Extract<CommunicationReportBlock, { type: "source" }>["sourceRef"];
type Kind = "plan" | "progress" | "final";
const labels = { plan: "План", progress: "Ход работы", final: "Итоговый отчёт" };
const escape = (value: string) => value.replace(/[&<>"']/gu, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]!);
const markdown = (value: string) => escape(value).replace(/[\\`*_{}\[\]()#+!|~\-]/gu, "\\$&");
const paragraphs = (lines: string[]) => lines.filter(Boolean).map((line) => `<p>${escape(line)}</p>`).join("");
const list = (lines: string[]) => `<ol>${lines.map((line) => `<li>${escape(line)}</li>`).join("")}</ol>`;

export const reportTemplateVersion = 1;

export function reportForAudience(report: CommunicationReportV1, redact: (value: string) => string, issueId: string | null) {
  function sanitize(value: unknown, key?: string): unknown {
    if (key === "sourceRef") {
      const source = value as Source;
      if (source.kind === "internal" && source.resource === "issue" && source.id === issueId) return source;
      if (source.kind === "internal" || redact(source.url) !== source.url) {
        return { kind: "internal", resource: "issue", id: "restricted" };
      }
      const url = new URL(source.url);
      url.search = "";
      url.hash = "";
      return { kind: "https", url: url.href };
    }
    if (typeof value === "string") return key === "assetId" ? "restricted" : redact(value);
    if (Array.isArray(value)) return value.map((item) => sanitize(item));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([field, entry]) => {
        if (["blockId", "id", "from", "to"].includes(field) && typeof entry === "string") {
          if (redact(entry) !== entry) throw new CommunicationFailure("invalid_contract", "Report identifiers contain sensitive data");
          return [field, entry];
        }
        return [field, sanitize(entry, field)];
      }));
    }
    return value;
  }
  return communicationReportV1Schema.parse(sanitize(report));
}

function sourceText(source?: Source) {
  if (!source) return "";
  if (source.kind === "https") return source.url;
  return source.id === "restricted" ? "Внутренняя ссылка ограничена правами доступа." : `Исходная задача · ${source.id}`;
}

function sourceLink(source?: Source) {
  if (!source) return "";
  if (source.kind === "https") return `<p><a href="${escape(source.url)}" rel="noreferrer noopener">${escape(source.url)}</a></p>`;
  if (source.resource === "issue" && source.id !== "restricted") return `<p><a href="/issues/${escape(source.id)}">Исходная задача</a></p>`;
  return paragraphs([sourceText(source)]);
}

function blockText(block: CommunicationReportBlock): string[] {
  switch (block.type) {
    case "paragraph": return [block.text];
    case "steps": return block.items.map((item, index) => `${index + 1}. ${item}`);
    case "code": return [block.text];
    case "source": return [block.label, sourceText(block.sourceRef)];
    case "decision": return [`Решение. ${block.text}`, ...(block.alternatives ?? []).map((item) => `Вариант. ${item}`)];
    case "risk": return [`Риск. ${block.text}`, ...(block.rollback ? [`Откат. ${block.rollback}`] : [])];
    case "evidence": return [`${block.status === "verified" ? "Проверено" : "Ожидает проверки"}. ${block.text}`, sourceText(block.sourceRef)];
    case "attachment": return [block.label, "Вложение доступно в исходной задаче."];
    case "graph": {
      const names = new Map(block.nodes.map((node) => [node.id, node.label]));
      return [block.caption, block.alt, ...block.nodes.map((node) => `${node.label} · ${node.owner} · ${node.state}`),
        ...block.edges.map((edge) => `${names.get(edge.from)} → ${names.get(edge.to)}${edge.condition ? ` · ${edge.condition}` : ""}`)];
    }
    case "series": return [`${block.metric} · ${block.unit} · ${block.period} · ${block.kind === "fact" ? "Факт" : "Оценка"}`,
      ...block.points.map(({ label, value }) => `${label} · ${value ?? "нет данных"}`), sourceText(block.sourceRef), block.method, block.conclusion];
  }
}

export function reportMarkdown(report: CommunicationReportV1, kind: Kind, exception?: string) {
  const parts = [`# ${markdown(report.title)}`, markdown(`${labels[kind]} · ${report.status}`), markdown(report.summary)];
  if (exception) parts.push(markdown(`Текстовый формат по запросу. ${exception}`));
  report.chunks.forEach((chunk, index) => {
    parts.push(`## ${markdown(chunk.heading ?? `Раздел ${index + 1}`)}`);
    for (const block of chunk.blocks) {
      if (block.type !== "code") {
        parts.push(blockText(block).filter(Boolean).map(markdown).join("\n\n"));
        continue;
      }
      let longest = 2;
      for (const [run] of block.text.matchAll(/~+/gu)) longest = Math.max(longest, run.length);
      const fence = "~".repeat(longest + 1);
      parts.push(`${fence}${block.language ?? ""}\n${block.text}\n${fence}`);
    }
  });
  return parts.join("\n\n") + "\n";
}

function graph(block: Extract<CommunicationReportBlock, { type: "graph" }>, print: boolean) {
  const levels = new Map([[block.nodes[0].id, 0]]);
  for (let level = 0; level < block.nodes.length; level++) {
    for (const { from, to } of block.edges) {
      if (levels.get(from) === level && !levels.has(to)) levels.set(to, level + 1);
    }
  }
  const positions = new Map<string, { x: number; y: number; n: number }>();
  for (let level = 0; level < block.nodes.length; level++) {
    const row = block.nodes.filter(({ id }) => (levels.get(id) ?? 0) === level);
    row.forEach((node, i) => positions.set(node.id, {
      x: (i + 1) * 560 / (row.length + 1), y: 26 + level * 58, n: block.nodes.indexOf(node) + 1,
    }));
  }
  const marker = `${print ? "print-" : ""}arrow-${block.blockId}`;
  const edges = block.edges.map(({ from, to }) => {
    const a = positions.get(from)!;
    const b = positions.get(to)!;
    const path = a === b ? `M ${a.x + 11} ${a.y - 8} c 35 -28 35 28 0 16` : `M ${a.x} ${a.y} L ${b.x} ${b.y}`;
    return `<path d="${path}" marker-end="url(#${marker})"/>`;
  }).join("");
  const nodes = [...positions.values()].map(({ x, y, n }) =>
    `<circle cx="${x}" cy="${y}" r="14"/><text x="${x}" y="${y + 4}" text-anchor="middle">${n}</text>`).join("");
  return `<figure><figcaption>${escape(block.caption)}</figcaption><svg role="img" aria-label="${escape(block.alt)}" viewBox="0 0 560 ${52 + Math.max(...levels.values()) * 58}">
    <defs><marker id="${marker}" refX="18" refY="4" markerWidth="8" markerHeight="8" overflow="visible" orient="auto"><path class="arrow" d="M 0 0 L 7 4 L 0 8 Z"/></marker></defs>
    ${edges}${nodes}</svg>${paragraphs([block.alt])}${list(blockText(block).slice(2))}</figure>`;
}

function chart(block: Extract<CommunicationReportBlock, { type: "series" }>) {
  const values = block.points.flatMap(({ value }) => value === null ? [] : [value]);
  const scale = Math.max(1, ...values.map(Math.abs));
  const upper = Math.max(0, ...values.map((value) => value / scale));
  const lower = Math.min(0, ...values.map((value) => value / scale));
  const y = (value: number) => 15 + (upper - value / scale) / ((upper - lower) || 1) * 150;
  const spacing = 500 / block.points.length;
  const baseline = y(0);
  let previous: { x: number; y: number } | null = null;
  const marks = block.points.map(({ value }, index) => {
    if (value === null) {
      previous = null;
      return "";
    }
    const point = { x: 30 + (index + 0.5) * spacing, y: y(value) };
    const line = previous ? `<path d="M ${previous.x} ${previous.y} L ${point.x} ${point.y}"/>` : "";
    previous = point;
    return block.presentation === "bar"
      ? `<rect x="${point.x - spacing * 0.3}" y="${Math.min(point.y, baseline)}" width="${spacing * 0.6}" height="${Math.max(1, Math.abs(point.y - baseline))}"/>`
      : `${line}<circle cx="${point.x}" cy="${point.y}" r="3"/>`;
  }).join("");
  const [caption, ...details] = blockText(block);
  return `<figure><figcaption>${escape(caption)}</figcaption><svg role="img" aria-label="${escape(caption)}" viewBox="0 0 560 185">
    <path class="zero" d="M 27 ${baseline} H 535"/><text x="12" y="${baseline + 4}">0</text>${marks}</svg>
    <table><thead><tr><th>Период</th><th>${escape(block.unit)}</th></tr></thead><tbody>
    ${block.points.map(({ label, value }) => `<tr><td>${escape(label)}</td><td>${value ?? "нет данных"}</td></tr>`).join("")}
    </tbody></table>${sourceLink(block.sourceRef)}${paragraphs(details.slice(block.points.length + 1))}</figure>`;
}

function renderBlock(block: CommunicationReportBlock, print = false) {
  switch (block.type) {
    case "graph": return graph(block, print);
    case "series": return chart(block);
    case "steps": return list(block.items);
    case "source": return paragraphs([block.label]) + sourceLink(block.sourceRef);
    case "evidence": return paragraphs(blockText(block).slice(0, 1)) + sourceLink(block.sourceRef);
    case "code": return `<pre><code${block.language ? ` data-language="${escape(block.language)}"` : ""}>${escape(block.text)}</code></pre>`;
    default: return paragraphs(blockText(block));
  }
}

export function renderCommunicationReport(
  report: CommunicationReportV1,
  kind: Kind,
  revision?: { number: number; createdAt: Date },
) {
  const start = performance.now();
  const checked = report;
  const expected = new Set(checked.chunks.flatMap((chunk) => chunk.blocks.map(({ blockId }) => blockId)));
  const encoder = new TextEncoder();
  let size = 0;
  function bounded(html: string) {
    size += encoder.encode(html).byteLength;
    if (size > 64 * 1024 * 1024 || performance.now() - start > 5_000) throw new Error("Report render limit exceeded");
    return html;
  }
  const sections = checked.chunks.map((chunk, index) => {
    const heading = escape(chunk.heading ?? `Раздел ${index + 1}`);
    const blocks = chunk.blocks.map((block) =>
      bounded(`<div data-block-id="${escape(block.blockId)}">${renderBlock(block)}</div>`)).join("");
    if (blocks.length < 2_000) return `<section id="section-${index + 1}"><h2>${heading}</h2>${blocks}</section>`;
    // A closed details element can hide layout boxes even under print CSS.
    // Render the same blocks outside it for print, with distinct SVG IDs.
    const printed = chunk.blocks.map((block) => bounded(renderBlock(block, true))).join("");
    return `<section id="section-${index + 1}"><details open><summary><h2>${heading}</h2></summary>${blocks}</details>
      <div class="print-section"><h2>${heading}</h2>${printed}</div></section>`;
  });
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
  <title>${escape(checked.title)}</title><style>
  *{box-sizing:border-box}body{margin:auto;max-width:60rem;padding:clamp(1rem,4vw,3rem);font:1rem/1.55 system-ui,sans-serif;color:#192235;background:#fff}
  h1,h2{line-height:1.2}nav,section{border-top:1px solid #aab6c8;padding:.8rem 0}p,li{overflow-wrap:anywhere;white-space:pre-wrap}
  pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f0f3f7;padding:1rem}figure{margin:1rem 0}figcaption{font-weight:700}
  svg{display:block;width:100%;max-width:40rem;height:auto}svg path{stroke:#315c80;fill:none;stroke-width:2}svg .arrow,svg rect{fill:#315c80}
  svg circle{fill:#ddebfa;stroke:#315c80}svg text{fill:#192235;font:12px system-ui}svg .zero{stroke:#657486;stroke-dasharray:4 3}
  th,td{padding:.25rem .65rem;text-align:left;border-bottom:1px solid #aab6c8;overflow-wrap:anywhere}table{width:100%;table-layout:fixed}
  summary{cursor:pointer}summary h2{display:inline}.print-section{display:none}
  @media print{body{max-width:none;padding:0}nav,details{display:none}.print-section{display:block}h2{break-after:avoid}}</style></head><body><header>
  <p>${labels[kind]} · ${escape(checked.status)}</p>
  ${revision ? `<p>Версия ${revision.number} · <time datetime="${revision.createdAt.toISOString()}">${revision.createdAt.toISOString()}</time></p>` : ""}<h1>${escape(checked.title)}</h1>${paragraphs([checked.summary])}</header>
  <nav aria-label="Оглавление"><ol>${checked.chunks.map((chunk, index) =>
    `<li><a href="#section-${index + 1}">${escape(chunk.heading ?? `Раздел ${index + 1}`)}</a></li>`).join("")}</ol></nav>
  <main>${sections.join("")}</main></body></html>`;
  const emitted = [...html.matchAll(/ data-block-id="([A-Za-z0-9_-]+)"/gu)].map((match) => match[1]);
  if (emitted.length !== expected.size || emitted.some((id) => !expected.delete(id)) || expected.size) throw new Error("Rendered report block IDs do not match input");
  return html;
}

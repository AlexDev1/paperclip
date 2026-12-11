#!/usr/bin/env node
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { open, readFile, rename, mkdir, rm, realpath, link } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const CREATE_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 1000;
const MARKER_KEY = "beads.import";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let activeApiKeyForRedaction;

function redactSecret(value, apiKey) {
  if (typeof value === "string") return apiKey ? value.split(apiKey).join("[REDACTED]") : value;
  if (Array.isArray(value)) return value.map((entry) => redactSecret(entry, apiKey));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      redactSecret(key, apiKey),
      redactSecret(entry, apiKey),
    ]));
  }
  return value;
}

export function safeJson(value, apiKey) {
  return JSON.stringify(redactSecret(value, apiKey));
}

export function resolveApiKey(options, { env = process.env, stdinText } = {}) {
  const apiKey = options.apiKeyStdin ? String(stdinText ?? "").replace(/(?:\r?\n)+$/, "") : env.PAPERCLIP_API_KEY;
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new Error(options.apiKeyStdin ? "PAPERCLIP_API_KEY stdin input is empty" : "PAPERCLIP_API_KEY is required");
  }
  return apiKey;
}

export function helpText() {
  return `Usage: node scripts/import-beads.mjs --repo PATH (--project UUID | --create-project NAME --company UUID --workspace-ref REF) --api-base URL --source-key KEY --state PATH [options]

Required:
  --repo PATH         Beads checkout (read-only source)
  --project UUID      Existing Paperclip project UUID (existing-project mode)
  --create-project NAME  Create or resume a marked Paperclip project
  --company UUID      Company for project provisioning
  --workspace-ref REF Local Git branch to configure as workspace ref
  --api-base URL      Paperclip API base URL, for example http://127.0.0.1:3100
  --source-key KEY    Stable, explicit identity for this source repository
  --state PATH        Durable JSON progress file, outside the Beads checkout

Options:
  --snapshot PATH     Read this existing, immutable Beads JSONL export instead of running bd
  --visibility VALUE  Project visibility: private (default) or open
  --api-key-stdin     Read PAPERCLIP_API_KEY from stdin instead of the environment
  --apply             Write changes; without it, run a read-only preview
  --help              Show this help

Authentication: set PAPERCLIP_API_KEY to a Paperclip Board API key.
The CLI verifies GET /api/cli-auth/me and the selected project before either preview or writes.
Without --snapshot, an --apply run stores a verified immutable snapshot beside --state and reuses it on retries.
Known viewer memberships are rejected. Other Board key or company permission limits can still reject a write.
When --snapshot is omitted, bd runs with --readonly; export IDs are compared with an unfiltered
bd list --all --limit 0 --json --skip-labels result before any Paperclip request.
The active bd where --json database path must resolve inside the selected checkout's .beads directory.
`;
}

export function parseArgs(args) {
  const values = {};
  let apply = false;
  let apiKeyStdin = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--apply") { apply = true; continue; }
    if (arg === "--api-key-stdin") { apiKeyStdin = true; continue; }
    if (["--repo", "--project", "--create-project", "--company", "--workspace-ref", "--visibility", "--api-base", "--source-key", "--state", "--snapshot"].includes(arg)) {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      if (values[arg.slice(2)]) throw new Error(`${arg} was provided more than once`);
      values[arg.slice(2)] = value;
      i += 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  for (const name of ["repo", "api-base", "source-key", "state"]) {
    if (!values[name]) throw new Error(`Missing required option --${name}`);
  }
  const createMode = Boolean(values["create-project"]);
  if (createMode && values.project) throw new Error("--project and --create-project are mutually exclusive");
  if (createMode) {
    if (!values.company || !values["workspace-ref"]) throw new Error("--create-project requires --company UUID and --workspace-ref REF");
    if (!UUID_RE.test(values.company)) throw new Error("--company must be a full Paperclip company UUID");
    if (!values["create-project"].trim()) throw new Error("--create-project NAME must not be empty");
    if (!values["workspace-ref"].trim()) throw new Error("--workspace-ref REF must not be empty");
  } else if (values.company || values["workspace-ref"] || values.visibility) {
    throw new Error("--company, --workspace-ref, and --visibility require --create-project");
  } else if (!values.project) {
    throw new Error("Choose either --project UUID or --create-project NAME");
  }
  if (values.project && !UUID_RE.test(values.project)) throw new Error("--project must be a full Paperclip project UUID");
  const visibility = values.visibility ?? "private";
  if (visibility !== "private" && visibility !== "open") throw new Error("--visibility must be private or open");
  if (values["source-key"].length > 120 || /[\x00-\x20]/.test(values["source-key"])) {
    throw new Error("--source-key must be 1–120 non-whitespace characters");
  }
  let apiUrl;
  try { apiUrl = new URL(values["api-base"]); } catch { throw new Error("--api-base must be an absolute URL"); }
  if (!['http:', 'https:'].includes(apiUrl.protocol)) throw new Error("--api-base must use HTTP or HTTPS");
  if (apiUrl.username || apiUrl.password) throw new Error("Credentials are not allowed in --api-base");
  if (apiUrl.search || apiUrl.hash) throw new Error("--api-base must not include a query or fragment");
  return {
    repo: resolve(values.repo), project: values.project, apiBase: apiUrl.href.replace(/\/$/, ""),
    sourceKey: values["source-key"], state: resolve(values.state), snapshot: values.snapshot ? resolve(values.snapshot) : undefined, apply,
    createProject: values["create-project"], company: values.company, workspaceRef: values["workspace-ref"], visibility, apiKeyStdin,
  };
}

function requireRecord(value, line) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`JSONL line ${line} must be an object`);
  const id = value.id ?? value.issue_id;
  if (typeof id !== "string" || !id.trim()) throw new Error(`JSONL line ${line} has no Beads ID`);
  if (typeof value.title !== "string" || !value.title.trim()) throw new Error(`JSONL line ${line} (${id}) has no title`);
  return { ...value, id: id.trim() };
}

export function parseExport(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("Beads JSONL export is empty");
  const rows = [];
  const ids = new Set();
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(raw); } catch (error) {
      throw new Error(`Invalid JSONL line ${index + 1}: ${error.message}`);
    }
    const row = requireRecord(parsed, index + 1);
    if (ids.has(row.id)) throw new Error(`Duplicate Beads ID in JSONL: ${row.id}`);
    ids.add(row.id);
    rows.push(row);
  }
  if (rows.length === 0) throw new Error("Beads JSONL export contains no tasks");
  return rows;
}

function idsFromList(text) {
  const data = JSON.parse(text);
  const rows = Array.isArray(data) ? data : data?.issues;
  if (!Array.isArray(rows)) throw new Error("bd list returned an unexpected JSON shape");
  return rows.map((row) => row?.id ?? row?.issue_id).filter((id) => typeof id === "string").sort();
}

function childEnvironment({ git = false } = {}) {
  const env = { ...process.env };
  delete env.PAPERCLIP_API_KEY;
  if (git) {
    delete env.GIT_DIR;
    delete env.GIT_COMMON_DIR;
    delete env.GIT_WORK_TREE;
  }
  return env;
}

function runBd(repo, args) {
  const result = spawnSync("bd", ["--readonly", "-C", repo, ...args], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024, env: childEnvironment() });
  if (result.error && result.status == null) throw new Error(`Could not run bd: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`bd ${args[0]} failed (${result.status}): ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

function runGit(repo, args) {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1024 * 1024, env: childEnvironment({ git: true }) });
  if (result.error && result.status == null) throw new Error(`Could not run git: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed (${result.status}): ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

export async function verifyProvisionCheckout(repo, ref) {
  const repoPath = await realpath(repo);
  const gitRoot = await realpath(runGit(repoPath, ["rev-parse", "--show-toplevel"]));
  if (gitRoot !== repoPath) throw new Error(`--repo must be the Git checkout root (${repoPath}); git reports ${gitRoot}`);
  if (!ref) throw new Error("--workspace-ref must name a local branch");
  runGit(repoPath, ["check-ref-format", `refs/heads/${ref}`]);
  let branch;
  try { branch = runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]); }
  catch { throw new Error("Workspace checkout has detached HEAD; switch to the requested local branch before provisioning."); }
  if (branch !== ref) throw new Error(`Workspace checkout is on ${branch}; requested --workspace-ref ${ref}. Switch branches explicitly before provisioning.`);
  runGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${ref}^{commit}`]);
  return { cwd: repoPath, ref };
}

export async function verifyBeadsLocation(repo, runBdImpl = runBd) {
  const repoPath = await realpath(repo);
  const expectedBeadsPath = await realpath(join(repoPath, ".beads"));
  let location;
  try { location = JSON.parse(runBdImpl(repoPath, ["where", "--json"])); }
  catch (error) { throw new Error(`Could not verify active Beads database: ${error.message}`); }
  if (!location || typeof location !== "object" || typeof location.path !== "string" || typeof location.database_path !== "string") {
    throw new Error("bd where returned an unexpected JSON shape; expected path and database_path");
  }
  const reportedRoot = await realpath(resolve(repoPath, location.path));
  const reportedDatabase = await realpath(resolve(repoPath, location.database_path));
  const databaseRelative = relative(expectedBeadsPath, reportedDatabase);
  if (reportedRoot !== expectedBeadsPath || databaseRelative === ".." || databaseRelative.startsWith(`..${sep}`) || databaseRelative.startsWith(sep)) {
    throw new Error(`Active Beads database does not belong to selected checkout (${repoPath}); expected ${expectedBeadsPath}`);
  }
  return { repoPath, beadsPath: expectedBeadsPath, databasePath: reportedDatabase };
}

export async function readBeadsSnapshot(repo, runBdImpl = runBd) {
  const location = await verifyBeadsLocation(repo, runBdImpl);
  const exportText = runBdImpl(location.repoPath, ["export"]);
  const rows = parseExport(exportText);
  const listArgs = ["list", "--all", "--limit", "0", "--json", "--skip-labels", "--no-pager", "--include-gates"];
  const listText = runBdImpl(location.repoPath, listArgs);
  const exportedIds = rows.map((row) => row.id).sort();
  const listedIds = idsFromList(listText);
  if (new Set(listedIds).size !== listedIds.length) throw new Error("bd list returned duplicate IDs");
  if (JSON.stringify(exportedIds) !== JSON.stringify(listedIds)) {
    const exported = new Set(exportedIds);
    const listed = new Set(listedIds);
    const missingFromList = exportedIds.filter((id) => !listed.has(id));
    const missingFromExport = listedIds.filter((id) => !exported.has(id));
    throw new Error(`bd export/list ID mismatch (export missing from list: ${missingFromList.slice(0, 8).join(",") || "none"}; list missing from export: ${missingFromExport.slice(0, 8).join(",") || "none"})`);
  }
  return { text: exportText, rows, sourceKind: "bd-export", databasePath: location.databasePath };
}

function stableUuid(value) {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sourceMarker(sourceKey, issueId) {
  const marker = `${sourceKey}:${issueId}`;
  if (Buffer.byteLength(marker, "utf8") > 256) throw new Error(`Source marker is too long for Beads ID ${issueId}`);
  return marker;
}

function descriptionMarker(projectId, sourceKey, issueId) {
  const digest = createHash("sha256").update(`${projectId}\0${sourceKey}\0${issueId}`).digest("hex");
  return `<!-- paperclip-beads-import:v1:${digest} -->`;
}

function projectProvisionMarker(companyId, sourceKey) {
  const digest = createHash("sha256").update(`${companyId}\0${sourceKey}`).digest("hex");
  return `<!-- paperclip-beads-project:v1:${digest} -->`;
}

function escapeReservedMarkerLines(description) {
  return String(description ?? "").split(/\r?\n/).map((line) =>
    /^\s*<!-- paperclip-beads-import:v1:[a-f0-9]{64} -->\s*$/.test(line) ? line.replaceAll("<", "&lt;").replaceAll(">", "&gt;") : line,
  ).join("\n");
}

function statusMapping(row) {
  const source = String(row.status ?? "open").toLowerCase();
  if (source === "closed") return { status: "done", note: null };
  if (source === "open" || source === "todo") return { status: "todo", note: null };
  if (source === "blocked") {
    const reason = row.blocked_reason ?? row.unblock_reason;
    return { status: "todo", blockedAfterRelations: true, note: typeof reason === "string" && reason.trim() ? `Source blocked reason: ${reason}` : "Source status was blocked; import will promote only if a mapped unresolved blocker is available." };
  }
  if (source === "in_progress" || source === "in-progress") {
    return { status: "todo", note: "Source status was in_progress; imported as todo because no agent is assigned." };
  }
  if (source === "deferred" || source === "backlog") return { status: "backlog", note: source === "deferred" ? "Source status was deferred." : null };
  if (source === "cancelled" || source === "canceled") return { status: "cancelled", note: null };
  if (source === "done") return { status: "done", note: null };
  return { status: "todo", note: `Unmapped source status: ${source}.` };
}

function priorityMapping(priority) {
  const value = priority === null || priority === undefined || priority === "" ? "unknown" : typeof priority === "string" ? priority.trim().toLowerCase() : Number(priority);
  const table = { 0: "critical", 1: "high", 2: "medium", 3: "low", 4: "low", critical: "critical", urgent: "critical", high: "high", medium: "medium", normal: "medium", low: "low" };
  return { priority: table[value] ?? "medium", note: value === 4 ? "Source priority P4 is stored as low." : table[value] ? null : `Unmapped source priority: ${String(priority)}.` };
}

function relationRecords(row) {
  if (!Array.isArray(row.dependencies)) return [];
  return row.dependencies.filter((entry) => entry && typeof entry === "object");
}
function relationType(rel) { return String(rel.type ?? rel.dependency_type ?? "").toLowerCase(); }
function relationTarget(rel) { return rel.depends_on_id ?? rel.issue_id ?? rel.id ?? rel.target_id ?? rel.target; }
function parentSourceId(row) { return row.parent_id ?? row.parentId ?? (typeof row.parent === "string" ? row.parent : row.parent?.id); }

function sourceParents(records) {
  const parents = new Map();
  for (const row of records) {
    for (const rel of relationRecords(row)) {
      if (relationType(rel) !== "parent-child") continue;
      const child = rel.issue_id ?? rel.issueId ?? row.id;
      const parent = rel.depends_on_id ?? rel.dependsOnId ?? rel.parent_id ?? rel.parentId;
      if (typeof child !== "string" || typeof parent !== "string" || child === parent) continue;
      if (!parents.has(child)) parents.set(child, parent);
      else if (parents.get(child) !== parent) parents.set(child, null);
    }
  }
  return parents;
}

function safeLabelKey(label) {
  const clean = String(label).toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return clean ? `beads.label.${clean}`.slice(0, 64) : null;
}

function createPayload(row, options, labelIdsByName = {}) {
  const status = statusMapping(row);
  const priority = priorityMapping(row.priority);
  const labels = Array.isArray(row.labels) ? row.labels.map((label) => typeof label === "string" ? label : label?.name).filter((label) => typeof label === "string" && label) : [];
  const kvLabels = { [MARKER_KEY]: sourceMarker(options.sourceKey, row.id) };
  const unrepresentedLabels = [];
  for (const label of labels) {
    const key = safeLabelKey(label);
    if (key && !kvLabels[key] && Object.keys(kvLabels).length < 64) kvLabels[key] = "true";
    else unrepresentedLabels.push(label);
  }
  const sourceType = row.issue_type ?? row.type;
  const metadata = [
    `Beads ID: ${row.id}`,
    `Beads status: ${row.status ?? "open"}`,
    ...(sourceType ? [`Beads type: ${sourceType}`] : []),
    ...(row.closed_reason || row.close_reason ? [`Beads close reason: ${row.closed_reason ?? row.close_reason}`] : []),
    ...(row.assignee ? [`Beads assignee: ${typeof row.assignee === "string" ? row.assignee : JSON.stringify(row.assignee)}`] : []),
    ...(Array.isArray(row.dependencies) && row.dependencies.length ? row.dependencies.map((rel) => `Beads dependency: ${JSON.stringify({ type: rel?.type ?? rel?.dependency_type, issue_id: rel?.issue_id, depends_on_id: rel?.depends_on_id, id: rel?.id })}`) : []),
    ...(parentSourceId(row) ? [`Beads parent: ${String(parentSourceId(row))}`] : []),
    ...(status.note ? [status.note] : []),
    ...(priority.note ? [priority.note] : []),
    ...(labels.length ? [`Beads labels: ${labels.join(", ")}`] : []),
  ];
  const preparedDescription = escapeReservedMarkerLines([row.description ?? "", metadata.length ? `\n\n---\n${metadata.join("\n")}` : ""].join("").trim());
  const description = [preparedDescription, descriptionMarker(options.project, options.sourceKey, row.id)].filter(Boolean).join("\n\n");
  return {
    projectId: options.project,
    title: row.title.trim(),
    description: description || null,
    status: status.status,
    priority: priority.priority,
    allowDuplicate: true,
    idempotencyKey: stableUuid(`beads-import:create:${options.project}:${options.sourceKey}:${row.id}`),
    kvLabels,
    labelIds: [...new Set(labels.map((label) => labelIdsByName[label]).filter(Boolean))],
  };
}

function commentBody(comment) {
  const body = comment.text ?? comment.body ?? comment.content ?? "";
  if (typeof body !== "string" || !body.trim()) return null;
  const author = comment.author ?? comment.author_name ?? comment.created_by;
  const created = comment.created_at ?? comment.createdAt;
  const prefix = [
    "Imported from Beads",
    ...(author ? [`Original author: ${typeof author === "string" ? author : JSON.stringify(author)}`] : []),
    ...(created ? [`Original time: ${created}`] : []),
  ].join("; ");
  return `${prefix}\n\n${body}`;
}

async function responseJson(response, method, path, apiKey) {
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!response.ok) throw new Error(`${method} ${path} returned HTTP ${response.status}: ${safeJson(typeof body === "string" ? body : body, apiKey)}`);
  return body;
}

function issueRows(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.issues)) return body.issues;
  if (Array.isArray(body?.items)) return body.items;
  throw new Error("Paperclip issue-list response had an unexpected shape");
}

async function runRequest(ctx, method, path, body, extraHeaders = {}) {
  const init = { method, headers: { authorization: `Bearer ${ctx.apiKey}`, accept: "application/json" } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  Object.assign(init.headers, extraHeaders);
  const response = await apiFetch(ctx, path, init);
  return responseJson(response, method, path, ctx.apiKey);
}

async function apiFetch(ctx, path, init) {
  const url = new URL(path, `${ctx.apiBase}/`);
  const allowedOrigin = ctx.apiOrigin ?? new URL(ctx.apiBase).origin;
  if (url.origin !== allowedOrigin) throw new Error(`Refusing authenticated request outside selected API origin ${allowedOrigin}`);
  const response = await ctx.fetchImpl(url, { ...init, redirect: "manual" });
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    throw new Error(`Paperclip API redirect refused for ${url.pathname}; credentials are restricted to ${allowedOrigin}`);
  }
  return response;
}

async function listProjectIssues(ctx, companyId, projectId) {
  if (ctx.projectIssues) return ctx.projectIssues;
  const rows = [];
  let offset = 0;
  const offsets = new Set([0]);
  const seenIds = new Set();
  for (;;) {
    const query = new URLSearchParams({ projectId, includeArchived: "true", limit: String(PAGE_SIZE), offset: String(offset), sortField: "id", sortDir: "asc" });
    const path = `/api/companies/${encodeURIComponent(companyId)}/issues?${query}`;
    const response = await apiFetch(ctx, path, {
      headers: { authorization: `Bearer ${ctx.apiKey}`, accept: "application/json" },
    });
    const data = await responseJson(response, "GET", path, ctx.apiKey);
    const page = issueRows(data);
    for (const issue of page) {
      if (!issue?.id || seenIds.has(issue.id)) throw new Error("Paperclip project pagination repeated or omitted an issue ID; refusing an incomplete marker scan");
      if (issue.companyId !== companyId || issue.projectId !== projectId) {
        throw new Error(`Paperclip project list returned issue ${issue.id} outside the selected company and project; refusing an incomplete marker scan`);
      }
      seenIds.add(issue.id);
    }
    rows.push(...page);
    const hasMoreHeader = response.headers.get("x-paperclip-has-more");
    if (hasMoreHeader !== "true" && hasMoreHeader !== "false") throw new Error("Paperclip did not provide a valid X-Paperclip-Has-More header; refusing an incomplete marker scan");
    const hasMore = hasMoreHeader === "true";
    if (!hasMore) break;
    const nextOffset = Number(response.headers.get("x-paperclip-next-offset"));
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || offsets.has(nextOffset)) throw new Error("Paperclip issue-list pagination returned a missing, repeated, or regressing next offset");
    offset = nextOffset;
    offsets.add(offset);
  }
  for (let index = 0; index < rows.length; index += 1) {
    const listed = rows[index];
    // Older API projections may omit the truncation flag. Hydrate those too so
    // an absent description marker never means an incomplete identity scan.
    const listedDescriptionComplete = (typeof listed.description === "string" || listed.description === null) && listed.descriptionTruncated === false;
    if (listedDescriptionComplete) continue;
    const detail = await directIssue(ctx, listed.id);
    if (detail?.id !== listed.id || detail.companyId !== companyId || detail.projectId !== projectId) {
      throw new Error(`Paperclip could not verify full issue ${listed.id} in the selected company and project; refusing an incomplete marker scan`);
    }
    if (!Object.hasOwn(detail, "description") || (typeof detail.description !== "string" && detail.description !== null) || detail.descriptionTruncated === true) {
      throw new Error(`Paperclip returned a truncated full issue ${listed.id}; refusing an incomplete marker scan`);
    }
    rows[index] = detail;
  }
  ctx.projectIssues = rows;
  return rows;
}

function hasExactMarker(issue, labelMarker, textMarker) {
  return issue?.kvLabels?.[MARKER_KEY] === labelMarker || issue?.labels?.[MARKER_KEY] === labelMarker || issue?.description?.split(/\r?\n/).includes(textMarker);
}

async function ensureTaskMatch(ctx, issue, marker, projectId, sourceId, companyId) {
  if (!issue || issue.projectId !== projectId) throw new Error(`Imported Beads ID ${sourceId} project mismatch; refusing to change task`);
  const textMarker = descriptionMarker(projectId, ctx.sourceKey, sourceId);
  const markerLines = typeof issue.description === "string" ? issue.description.split(/\r?\n/).filter((line) => /^<!-- paperclip-beads-import:v1:[a-f0-9]{64} -->$/.test(line)) : [];
  if (markerLines.length > 1) throw new Error(`Imported Beads ID ${sourceId} has multiple reserved marker lines; refusing ambiguous mapping`);
  if (hasExactMarker(issue, marker, textMarker)) return issue;
  const listMatch = (await listProjectIssues(ctx, companyId, projectId)).find((candidate) => candidate.id === issue.id && hasExactMarker(candidate, marker, textMarker));
  if (!listMatch) throw new Error(`Imported Beads ID ${sourceId} exact marker is not visible by direct GET or project list; refusing to change task`);
  return issue;
}

function isAgentAssigned(issue) {
  return Boolean(issue.assigneeAgentId ?? issue.assignee?.agentId);
}

async function validateIdentityAndTarget(ctx, options, state) {
  const identity = await runRequest(ctx, "GET", "/api/cli-auth/me");
  if (!identity?.userId || !Array.isArray(identity.companyIds)) throw new Error("Paperclip credential is not a Board user credential (GET /api/cli-auth/me failed identity checks)");
  const project = await runRequest(ctx, "GET", `/api/projects/${encodeURIComponent(options.project)}`);
  if (project?.id !== options.project || typeof project.companyId !== "string") throw new Error("Selected Paperclip project could not be verified by full UUID");
  const memberships = Array.isArray(identity.memberships) ? identity.memberships : [];
  const companyMembership = memberships.find((membership) => membership.companyId === project.companyId && membership.status === "active");
  if (companyMembership?.membershipRole === "viewer" && identity.isInstanceAdmin !== true) throw new Error(`Board user ${identity.userId} has viewer access to company ${project.companyId}; this importer requires write access`);
  const hasCompanyAccess = identity.isInstanceAdmin === true || identity.companyIds.includes(project.companyId) || Boolean(companyMembership);
  if (!hasCompanyAccess) throw new Error(`Board identity ${identity.userId} does not have confirmed access to project company ${project.companyId}`);
  if (state.identity?.userId && state.identity.userId !== identity.userId) throw new Error(`Resume refused: Board user changed from ${state.identity.userId} to ${identity.userId}; comment authorship must remain stable`);
  if (state.projectId && state.projectId !== project.id) throw new Error("Resume refused: target project changed");
  return { identity, project };
}

function assertBoardCompanyAccess(identity, companyId, state = {}) {
  if (!identity?.userId || !Array.isArray(identity.companyIds)) throw new Error("Paperclip credential is not a Board user credential (GET /api/cli-auth/me failed identity checks)");
  const memberships = Array.isArray(identity.memberships) ? identity.memberships : [];
  const companyMembership = memberships.find((membership) => membership.companyId === companyId && membership.status === "active");
  if (companyMembership?.membershipRole === "viewer" && identity.isInstanceAdmin !== true) throw new Error(`Board user ${identity.userId} has viewer access to company ${companyId}; provisioning requires write access`);
  if (!(identity.isInstanceAdmin === true || identity.companyIds.includes(companyId) || companyMembership)) throw new Error(`Board identity ${identity.userId} does not have confirmed access to company ${companyId}`);
  if (state.identity?.userId && state.identity.userId !== identity.userId) throw new Error(`Resume refused: Board user changed from ${state.identity.userId} to ${identity.userId}`);
  return identity;
}

function projectProvisionSettings(options, checkout) {
  const marker = projectProvisionMarker(options.company, options.sourceKey);
  const workspace = {
    name: "Primary",
    sourceType: "local_path",
    cwd: checkout.cwd,
    repoRef: checkout.ref,
    defaultRef: checkout.ref,
    isPrimary: true,
  };
  const project = {
    name: options.createProject.trim(),
    description: marker,
    visibility: options.visibility ?? "private",
    workspace,
  };
  const fingerprint = snapshotHash(JSON.stringify({ companyId: options.company, sourceKey: options.sourceKey, apiOrigin: new URL(options.apiBase).origin, ...project }));
  return { marker, workspace, project, fingerprint, idempotencyKey: stableUuid(`beads-project:${options.company}:${options.sourceKey}`) };
}

function projectMarkerLines(project) {
  return typeof project?.description === "string" ? project.description.split(/\r?\n/).filter((line) => /^<!-- paperclip-beads-project:v1:[a-f0-9]{64} -->$/.test(line)) : [];
}

async function listCompanyProjects(ctx, companyId) {
  const path = `/api/companies/${encodeURIComponent(companyId)}/projects?includeArchived=true`;
  const response = await apiFetch(ctx, path, { headers: { authorization: `Bearer ${ctx.apiKey}`, accept: "application/json" } });
  const body = await responseJson(response, "GET", path, ctx.apiKey);
  if (!Array.isArray(body)) throw new Error("Paperclip company project list is not a complete array; provisioning requires the installed atomic-project contract");
  const projects = [];
  for (const row of body) {
    if (!row || typeof row.id !== "string" || row.companyId !== companyId || typeof row.name !== "string") {
      throw new Error("Paperclip company project list contains an unverifiable project identity; refusing provisioning");
    }
    const completeDescription = (typeof row.description === "string" || row.description === null) && row.descriptionTruncated !== true;
    if (completeDescription) projects.push(row);
    else {
      const full = await runRequest(ctx, "GET", `/api/projects/${encodeURIComponent(row.id)}`);
      if (full?.id !== row.id || full.companyId !== companyId || typeof full.name !== "string" || !Object.hasOwn(full, "description") || (typeof full.description !== "string" && full.description !== null) || full.descriptionTruncated === true) {
        throw new Error(`Could not verify full project ${row.id}; refusing an incomplete marker scan`);
      }
      projects.push(full);
    }
  }
  return projects;
}

function projectProvisionConflict(report, field, expected, actual, reason) {
  report.conflicts.push({ field, expected, actual, reason });
}

async function verifyProvisionedProject(ctx, projectId, settings, report, expectedWorkspaceId) {
  const project = await runRequest(ctx, "GET", `/api/projects/${encodeURIComponent(projectId)}`);
  const lines = projectMarkerLines(project);
  if (project?.id !== projectId || project.companyId !== ctx.companyId || !Object.hasOwn(project, "description") || typeof project.description !== "string" || lines.length !== 1 || lines[0] !== settings.marker) {
    projectProvisionConflict(report, "projectIdentity", { id: projectId, companyId: ctx.companyId, marker: settings.marker }, { id: project?.id, companyId: project?.companyId, markerLines: lines }, "project identity or marker could not be verified");
    return null;
  }
  if (project.name !== settings.project.name) projectProvisionConflict(report, "project.name", settings.project.name, project.name, "marked project name changed; preserved manual settings");
  if (project.visibility !== settings.project.visibility) projectProvisionConflict(report, "project.visibility", settings.project.visibility, project.visibility, "marked project visibility changed; preserved manual settings");
  if (project.archivedAt != null) projectProvisionConflict(report, "project.archivedAt", null, project.archivedAt, "marked project is archived; refusing task import");
  const workspaces = await runRequest(ctx, "GET", `/api/projects/${encodeURIComponent(projectId)}/workspaces`);
  if (!Array.isArray(workspaces)) throw new Error("Paperclip workspace endpoint returned an unexpected shape; refusing issue import");
  const expected = settings.workspace;
  const exact = workspaces.length === 1 && UUID_RE.test(workspaces[0]?.id ?? "")
    && workspaces[0]?.companyId === ctx.companyId && workspaces[0]?.projectId === projectId
    && workspaces[0]?.isPrimary === true
    && workspaces[0].name === expected.name && workspaces[0].sourceType === expected.sourceType
    && workspaces[0].cwd === expected.cwd && workspaces[0].repoRef === expected.repoRef
    && workspaces[0].defaultRef === expected.defaultRef
    && workspaces[0].repoUrl == null && workspaces[0].remoteProvider == null && workspaces[0].remoteWorkspaceRef == null;
  if (!exact) projectProvisionConflict(report, "project.workspaces", [expected], workspaces, "workspace count or settings changed; preserved manual settings");
  if (expectedWorkspaceId && workspaces[0]?.id !== expectedWorkspaceId) projectProvisionConflict(report, "project.workspaceId", expectedWorkspaceId, workspaces[0]?.id, "primary workspace UUID changed since the provisioning journal was saved");
  if (report.conflicts.length) return null;
  return { project, workspace: workspaces[0] };
}

export async function runProvision(options, dependencies = {}) {
  const rows = parseExport(options.snapshotText);
  const placeholderProjectId = stableUuid(`beads-project-preview:${options.company}:${options.sourceKey}`);
  for (const row of rows) createPayload(row, { ...options, project: placeholderProjectId }, {});
  const apiOrigin = new URL(options.apiBase).origin;
  const hash = snapshotHash(options.snapshotText);
  const settings = projectProvisionSettings(options, dependencies.checkout ?? { cwd: options.repo, ref: options.workspaceRef });
  let state = dependencies.state ? structuredClone(dependencies.state) : undefined;
  if (state) {
    if (state.apiOrigin !== apiOrigin || !state.identity?.userId) throw new Error("Resume refused: provisioning state API origin or Board identity is missing/changed");
    if (state.sourceKey !== options.sourceKey || state.companyId !== options.company || state.snapshotHash !== hash) throw new Error("Resume refused: provisioning source, company, or snapshot changed");
    if (!state.provisioning || state.provisioning.fingerprint !== settings.fingerprint || state.provisioning.idempotencyKey !== settings.idempotencyKey || state.provisioning.marker !== settings.marker) {
      throw new Error("Resume refused: provisioning settings or stable project identity changed");
    }
  } else {
    state = { version: 1, sourceKey: options.sourceKey, companyId: options.company, snapshotHash: hash, issues: {}, comments: {}, relations: {} };
  }
  const apiKey = dependencies.apiKey;
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new Error("PAPERCLIP_API_KEY is required");
  const ctx = { apiBase: options.apiBase, apiOrigin, apiKey, fetchImpl: dependencies.fetchImpl ?? fetch, saveState: dependencies.saveState, companyId: options.company };
  const identity = assertBoardCompanyAccess(await runRequest(ctx, "GET", "/api/cli-auth/me"), options.company, state);
  const company = await runRequest(ctx, "GET", `/api/companies/${encodeURIComponent(options.company)}`);
  if (company?.id !== options.company) throw new Error("Selected Paperclip company could not be verified by full UUID");
  const listed = await listCompanyProjects(ctx, options.company);
  const marked = listed.filter((project) => projectMarkerLines(project).includes(settings.marker));
  const namesakes = listed.filter((project) => project.name.trim().toLocaleLowerCase() === settings.project.name.toLocaleLowerCase());
  const report = {
    mode: options.apply ? "apply" : "dry-run",
    companyId: options.company,
    companyName: company.name,
    sourceKey: options.sourceKey,
    snapshotHash: hash,
    sourceCount: rows.length,
    sourceRecords: rows.map((row) => ({ id: row.id, title: row.title, type: row.issue_type ?? row.type ?? null, status: row.status ?? "open", dependencies: Array.isArray(row.dependencies) ? row.dependencies.length : 0, comments: Array.isArray(row.comments) ? row.comments.length : 0 })),
    desired: { project: { name: settings.project.name, visibility: settings.project.visibility }, workspace: settings.workspace },
    projectId: null,
    workspaceId: null,
    action: "create-preview",
    conflicts: [],
    errors: [],
  };
  if (marked.length > 1 || marked.some((project) => projectMarkerLines(project).length !== 1)) {
    projectProvisionConflict(report, "project.marker", settings.marker, marked.map((project) => ({ id: project.id, markerLines: projectMarkerLines(project) })), "multiple or ambiguous stable project markers found");
    return { report, state, projectId: null };
  }
  if (marked.length === 0 && namesakes.length > 0) {
    projectProvisionConflict(report, "project.name", settings.project.name, namesakes.map(({ id, name, visibility }) => ({ id, name, visibility })), "same-name project exists without this source marker; refusing adoption or creation");
    return { report, state, projectId: null };
  }
  if (marked.length === 1 && namesakes.some((project) => project.id !== marked[0].id)) {
    projectProvisionConflict(report, "project.name", settings.project.name, namesakes.map(({ id, name }) => ({ id, name })), "another same-name project exists beside the marked project");
    return { report, state, projectId: null };
  }
  let confirmed;
  if (marked.length === 1) {
    const savedProjectId = state.projectId ?? state.provisioning?.projectId;
    if (savedProjectId && savedProjectId !== marked[0].id) {
      projectProvisionConflict(report, "projectId", savedProjectId, marked[0].id, "state UUID and stable marker identify different projects");
      return { report, state, projectId: null };
    }
    confirmed = await verifyProvisionedProject(ctx, marked[0].id, settings, report, state.provisioning?.workspaceId);
    if (!confirmed) return { report, state, projectId: null };
    report.action = state.provisioning?.status === "intent" ? "recovered" : "adopted-by-marker";
  }
  const savedProjectId = state.projectId ?? state.provisioning?.projectId;
  if (savedProjectId && !marked.some((project) => project.id === savedProjectId)) {
    confirmed = await verifyProvisionedProject(ctx, savedProjectId, settings, report, state.provisioning?.workspaceId);
    if (!confirmed) return { report, state, projectId: null };
    report.action = "recovered-by-state-uuid";
  }
  if (!confirmed && !options.apply) return { report, state, projectId: null };
  if (!confirmed) {
    if (!dependencies.saveState) throw new Error("Project provisioning requires a durable state writer before POST");
    state.apiOrigin = apiOrigin;
    state.identity = { userId: identity.userId };
  const recoveringIntent = ["intent", "created-response"].includes(state.provisioning?.status);
    state.provisioning ??= { companyId: options.company, sourceKey: options.sourceKey, marker: settings.marker, idempotencyKey: settings.idempotencyKey, fingerprint: settings.fingerprint, status: "intent", intentAt: new Date().toISOString() };
    await persist(ctx, state);
    try {
      const created = await runRequest(ctx, "POST", `/api/companies/${encodeURIComponent(options.company)}/projects`, {
        ...settings.project,
        idempotencyKey: settings.idempotencyKey,
      }, recoveringIntent ? { "X-Paperclip-Receipt-Only": "true" } : {});
      if (!created?.id || !UUID_RE.test(created.id)) throw new Error("Project create response did not include a full project UUID");
      state.provisioning.projectId = created.id;
      state.provisioning.status = "created-response";
      await persist(ctx, state);
      confirmed = await verifyProvisionedProject(ctx, created.id, settings, report, state.provisioning?.workspaceId);
      if (!confirmed) return { report, state, projectId: null };
      report.action = recoveringIntent ? "recovered-by-receipt" : "created";
    } catch (error) {
      report.errors.push({ field: "project.create", message: error.message });
      return { report, state, projectId: null };
    }
  }
  if (!state.provisioning) state.provisioning = { companyId: options.company, sourceKey: options.sourceKey, marker: settings.marker, idempotencyKey: settings.idempotencyKey, fingerprint: settings.fingerprint, status: "done", intentAt: null };
  state.provisioning.status = "done";
  state.provisioning.projectId = confirmed.project.id;
  state.provisioning.workspaceId = confirmed.workspace.id;
  state.identity ??= { userId: identity.userId };
  state.apiOrigin = apiOrigin;
  state.projectId = confirmed.project.id;
  state.companyId = options.company;
  state.snapshotHash = hash;
  state.sourceKey = options.sourceKey;
  state.issues ??= {};
  state.comments ??= {};
  state.relations ??= {};
  if (options.apply) await persist(ctx, state);
  report.projectId = confirmed.project.id;
  report.workspaceId = confirmed.workspace.id;
  if (!options.apply) report.action = "existing-marked-project";
  return { report, state, projectId: confirmed.project.id };
}

function snapshotHash(text) { return createHash("sha256").update(text).digest("hex"); }

function verifyState(state, options, companyId, hash) {
  if (!state) return { version: 1, sourceKey: options.sourceKey, projectId: options.project, companyId, snapshotHash: hash, issues: {}, comments: {}, relations: {} };
  if (state.version !== 1 || !state.issues || typeof state.issues !== "object") throw new Error("Progress state has an unsupported or malformed format");
  for (const [key, expected] of [["sourceKey", options.sourceKey], ["projectId", options.project], ["companyId", companyId], ["snapshotHash", hash]]) {
    if (state[key] !== expected) throw new Error(`Resume refused: state ${key} is missing or does not match this import`);
  }
  state.sourceKey = options.sourceKey;
  state.projectId = options.project;
  state.companyId = companyId;
  state.snapshotHash = hash;
  state.issues ??= {};
  state.comments ??= {};
  state.relations ??= {};
  return state;
}

async function persist(ctx, state) {
  if (ctx.saveState) await ctx.saveState(structuredClone(state));
}

async function directIssue(ctx, issueId) {
  return runRequest(ctx, "GET", `/api/issues/${encodeURIComponent(issueId)}`);
}

async function materialize(ctx, row, options, state, companyId, report) {
  const marker = sourceMarker(options.sourceKey, row.id);
  const visibleMarker = descriptionMarker(options.project, options.sourceKey, row.id);
  const saved = state.issues[row.id] ?? (state.issues[row.id] = {});
  if (saved.issueId) {
    const boundElsewhere = Object.entries(state.issues).find(([sourceId, known]) => sourceId !== row.id && known.issueId === saved.issueId)?.[0];
    if (boundElsewhere) throw new Error(`Paperclip task ${saved.issueId} is already bound to Beads ID ${boundElsewhere}; refusing a many-to-one mapping`);
    const issue = await directIssue(ctx, saved.issueId);
    return ensureTaskMatch(ctx, issue, marker, options.project, row.id, companyId);
  }
  const matches = (await listProjectIssues(ctx, companyId, options.project)).filter((issue) => hasExactMarker(issue, marker, visibleMarker));
  if (matches.length > 1) throw new Error(`Multiple Paperclip tasks have the exact source marker for ${row.id}`);
  if (matches.length === 1) {
    const existingSourceId = Object.entries(state.issues).find(([sourceId, known]) => sourceId !== row.id && known.issueId === matches[0].id)?.[0];
    if (existingSourceId) throw new Error(`Paperclip task ${matches[0].id} is already bound to Beads ID ${existingSourceId}; refusing a many-to-one mapping`);
    const direct = await directIssue(ctx, matches[0].id);
    await ensureTaskMatch(ctx, direct, marker, options.project, row.id, companyId);
    saved.issueId = direct.id;
    saved.createdByMarkerLookupAt = new Date().toISOString();
    await persist(ctx, state);
    return direct;
  }
  if (saved.createIntentAt) {
    const age = Date.now() - Date.parse(saved.createIntentAt);
    if (!Number.isFinite(age) || age > CREATE_KEY_TTL_MS) {
      throw new Error(`Expired create intent for ${row.id} has no exact marker; refusing a potentially duplicate POST`);
    }
  }
  const payload = createPayload(row, options, ctx.labelIdsByName);
  if (saved.createIdempotencyKey && saved.createIdempotencyKey !== payload.idempotencyKey) throw new Error(`Saved create idempotency key changed for ${row.id}; refusing retry`);
  saved.createIntentAt ??= new Date().toISOString();
  saved.createIdempotencyKey ??= payload.idempotencyKey;
  saved.createMarker = marker;
  saved.statusBaselineAtCreate ??= payload.status;
  await persist(ctx, state);
  const created = await runRequest(ctx, "POST", `/api/companies/${encodeURIComponent(companyId)}/issues`, payload);
  if (!created?.id) throw new Error(`Create response for ${row.id} did not include an issue UUID`);
  const confirmed = await directIssue(ctx, created.id);
  await ensureTaskMatch(ctx, confirmed, marker, options.project, row.id, companyId);
  const existingSourceId = Object.entries(state.issues).find(([sourceId, known]) => sourceId !== row.id && known.issueId === confirmed.id)?.[0];
  if (existingSourceId) throw new Error(`Paperclip task ${confirmed.id} is already bound to Beads ID ${existingSourceId}; refusing a many-to-one mapping`);
  saved.issueId = confirmed.id;
  saved.createdAt = new Date().toISOString();
  saved.parentBaselineAtCreate = confirmed.parentId ?? null;
  await persist(ctx, state);
  report.created += 1;
  ctx.projectIssues?.push(confirmed);
  return confirmed;
}

function normalizeBlockedBy(issue) {
  const edges = issue?.blockedByIssueIds ?? issue?.blockedBy ?? [];
  return edges.map((item) => typeof item === "string" ? item : item?.id ?? item?.issueId).filter((id) => typeof id === "string").sort();
}

function desiredBlockers(row, idMap, report, sourceKey) {
  const ids = [];
  for (const rel of relationRecords(row)) {
    if (relationType(rel) === "parent-child") continue;
    if (relationType(rel) !== "blocks") {
      report.fallbacks.push({ id: row.id, field: "dependency", value: relationType(rel) || "unknown", reason: "unsupported dependency type" });
      continue;
    }
    const target = relationTarget(rel);
    if (typeof target !== "string" || !target) continue;
    if (!idMap.has(target)) {
      report.fallbacks.push({ id: row.id, field: "dependency", value: target, reason: "dependency is outside the snapshot" });
      continue;
    }
    ids.push(idMap.get(target));
  }
  return [...new Set(ids)].sort();
}

function previewFallbacks(records, idMap, report, labelIdsByName = {}) {
  const parents = sourceParents(records);
  for (const row of records) {
    const status = statusMapping(row);
    const priority = priorityMapping(row.priority);
    const type = row.issue_type ?? row.type;
    if (type) report.fallbacks.push({ id: row.id, field: "type", value: String(type), reason: "Paperclip issue create has no matching Beads type field; preserved in description" });
    if (status.note) report.fallbacks.push({ id: row.id, field: "status", value: String(row.status ?? "open"), reason: status.note });
    if (priority.note) report.fallbacks.push({ id: row.id, field: "priority", value: String(row.priority), reason: priority.note });
    if (row.assignee) report.fallbacks.push({ id: row.id, field: "assignee", value: typeof row.assignee === "string" ? row.assignee : JSON.stringify(row.assignee), reason: "Source identity is recorded in description; agents are never assigned by this importer" });
    const sourceLabels = Array.isArray(row.labels) ? row.labels.map((label) => typeof label === "string" ? label : label?.name).filter((label) => typeof label === "string" && label) : [];
    const unmatchedLabels = sourceLabels.filter((label) => !labelIdsByName[label]);
    if (unmatchedLabels.length) report.fallbacks.push({ id: row.id, field: "labels", value: unmatchedLabels.join(", "), reason: "No existing Paperclip label UUID matched these names; exact names are retained in description" });
    const parent = parentSourceId(row) ?? parents.get(row.id);
    if (parents.get(row.id) === null) report.fallbacks.push({ id: row.id, field: "parent", value: "multiple parent-child edges", reason: "ambiguous Beads hierarchy; no Paperclip parent was written" });
    if (parent && !idMap.has(parent)) report.fallbacks.push({ id: row.id, field: "parent", value: String(parent), reason: "parent is outside this snapshot and cannot be linked" });
    for (const rel of relationRecords(row)) {
      const target = relationTarget(rel);
      if (relationType(rel) === "parent-child") continue;
      if (relationType(rel) !== "blocks") report.fallbacks.push({ id: row.id, field: "dependency", value: relationType(rel) || "unknown", reason: "unsupported dependency type; retained in description and snapshot" });
      else if (typeof target === "string" && !idMap.has(target)) report.fallbacks.push({ id: row.id, field: "dependency", value: target, reason: "dependency is outside this snapshot and cannot be linked" });
    }
  }
}

function relationsEqual(a, b) { return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort()); }

async function applyParent(ctx, row, issue, targetParentId, state, report) {
  const key = `${row.id}:parent`;
  const saved = state.relations[key];
  const live = await directIssue(ctx, issue.id);
  const current = live.parentId ?? null;
  if (current === targetParentId) { if (saved) { saved.status = "done"; await persist(ctx, state); } return; }
  if (saved?.status === "done") {
    report.conflicts.push({ id: row.id, field: "parentId", expected: targetParentId, current, reason: "parent changed after the import write; preserved manual relation" });
    return;
  }
  if (saved && current !== saved.baseline) {
    report.conflicts.push({ id: row.id, field: "parentId", expected: targetParentId, current, reason: "manual relation change since import intent" });
    return;
  }
  const issueState = state.issues[row.id] ?? {};
  const knownBaseline = Object.hasOwn(issueState, "parentBaselineAtCreate") ? issueState.parentBaselineAtCreate : null;
  if (!saved && current !== knownBaseline) {
    report.conflicts.push({ id: row.id, field: "parentId", expected: targetParentId, current, reason: "parent was already set or changed after creation; preserved" });
    return;
  }
  if (!saved) state.relations[key] = { baseline: knownBaseline, desired: targetParentId, status: "intent", intentAt: new Date().toISOString() };
  await persist(ctx, state);
  await runRequest(ctx, "PATCH", `/api/issues/${encodeURIComponent(issue.id)}`, { parentId: targetParentId });
  const after = await directIssue(ctx, issue.id);
  if ((after.parentId ?? null) !== targetParentId) {
    report.conflicts.push({ id: row.id, field: "parentId", expected: targetParentId, current: after.parentId ?? null, reason: "Paperclip did not confirm relation write" });
    return;
  }
  state.relations[key].status = "done";
  await persist(ctx, state);
}

async function applyDependencies(ctx, row, issue, desired, state, report) {
  if (desired.length === 0) return;
  const key = `${row.id}:blockedBy`;
  const path = `/api/issues/${encodeURIComponent(issue.id)}`;
  const before = await directIssue(ctx, issue.id);
  const current = normalizeBlockedBy(before);
  const saved = state.relations[key];
  const expected = saved ? [...new Set([...saved.baseline, ...saved.desired])].sort() : current;
  if (saved && relationsEqual(current, expected)) { saved.status = "done"; await persist(ctx, state); return; }
  if (saved && (saved.status === "done" || !relationsEqual(current, saved.baseline))) {
    report.conflicts.push({ id: row.id, field: "blockedBy", expected, current, reason: saved.status === "done" ? "dependencies changed after the import write; preserved manual relations" : "manual dependency change since import intent" });
    return;
  }
  const missing = desired.filter((id) => !current.includes(id));
  if (!missing.length) { if (saved) saved.status = "done"; return; }
  if (!saved) state.relations[key] = { baseline: current, desired, status: "intent", intentAt: new Date().toISOString() };
  else if (!relationsEqual(saved.desired, desired)) {
    report.conflicts.push({ id: row.id, field: "blockedBy", expected: saved.desired, current: desired, reason: "source dependency set changed from the saved intent" });
    return;
  }
  await persist(ctx, state);
  await runRequest(ctx, "PATCH", path, { blockedByIssueIds: [...new Set([...current, ...missing])] });
  const after = normalizeBlockedBy(await directIssue(ctx, issue.id));
  if (!desired.every((id) => after.includes(id))) {
    report.conflicts.push({ id: row.id, field: "blockedBy", expected: desired, current: after, reason: "Paperclip did not confirm relation write" });
    return;
  }
  if (!relationsEqual(after, [...new Set([...state.relations[key].baseline, ...desired])])) {
    report.conflicts.push({ id: row.id, field: "blockedBy", expected: [...new Set([...state.relations[key].baseline, ...desired])], current: after, reason: "additional relation appeared during import; preserved" });
    return;
  }
  state.relations[key].status = "done";
  await persist(ctx, state);
}

async function maybePromoteBlocked(ctx, row, issue, desiredBlockers, state, report) {
  if (String(row.status ?? "").toLowerCase() !== "blocked") return;
  const unblockReason = typeof row.unblock_reason === "string" ? row.unblock_reason.trim().slice(0, 2000) : "";
  let descriptor = desiredBlockers.length === 0 && unblockReason ? { owner: "board", action: unblockReason } : null;
  if (desiredBlockers.length === 0 && !descriptor) {
    report.fallbacks.push({ id: row.id, field: "status", value: "blocked", reason: "no mapped blocker or meaningful unblock reason; retained as todo" });
    return;
  }
  const current = await directIssue(ctx, issue.id);
  if (desiredBlockers.length > 0) {
    const linked = normalizeBlockedBy(current);
    if (!desiredBlockers.every((id) => linked.includes(id))) {
      if (!unblockReason) {
        report.fallbacks.push({ id: row.id, field: "status", value: "blocked", reason: "mapped blocker relations were not confirmed; retained as todo" });
        return;
      }
      descriptor = { owner: "board", action: unblockReason };
    } else {
      const blockerRows = await Promise.all(desiredBlockers.map((id) => directIssue(ctx, id)));
      const unresolved = blockerRows.filter((blocker) => blocker.status !== "done" && blocker.status !== "cancelled");
      if (unresolved.length === 0) {
        if (!unblockReason) {
          report.fallbacks.push({ id: row.id, field: "status", value: "blocked", reason: "no mapped unresolved blocker; retained as todo" });
          return;
        }
        descriptor = { owner: "board", action: unblockReason };
      }
    }
  }
  const key = `${row.id}:blockedStatus`;
  const saved = state.relations[key];
  if (current.status === "blocked") {
    if (descriptor && JSON.stringify(current.unblockDescriptor ?? null) !== JSON.stringify(descriptor)) {
      report.conflicts.push({ id: row.id, field: "unblockDescriptor", expected: descriptor, current: current.unblockDescriptor ?? null, reason: "unblock descriptor changed after the import write; preserved manual value" });
      return;
    }
    if (saved) { saved.status = "done"; await persist(ctx, state); }
    return;
  }
  if (saved?.status === "done") {
    report.conflicts.push({ id: row.id, field: "status", expected: "blocked", current: current.status, reason: "status changed after the import write; preserved manual value" });
    return;
  }
  if (saved?.status === "intent" && current.status !== saved.baseline) {
    report.conflicts.push({ id: row.id, field: "status", expected: saved.baseline, current: current.status, reason: "status changed after promotion intent; preserved manual value" });
    return;
  }
  const createStatusBaseline = state.issues[row.id]?.statusBaselineAtCreate ?? "todo";
  if (!saved && current.status !== createStatusBaseline) {
    report.conflicts.push({ id: row.id, field: "status", expected: createStatusBaseline, current: current.status, reason: "status changed after task creation; preserved manual value" });
    return;
  }
  if (current.status !== "todo" && current.status !== "backlog") {
    report.conflicts.push({ id: row.id, field: "status", expected: "blocked", current: current.status, reason: "status was changed after issue creation; preserved manual value" });
    return;
  }
  if (descriptor && current.unblockDescriptor != null) {
    report.conflicts.push({ id: row.id, field: "unblockDescriptor", expected: null, current: current.unblockDescriptor, reason: "unblock descriptor was set after issue creation; preserved manual value" });
    return;
  }
  const intent = state.relations[key] ??= { baseline: createStatusBaseline, desired: "blocked", status: "intent", intentAt: new Date().toISOString(), ...(descriptor ? { descriptor, descriptorBaseline: current.unblockDescriptor ?? null } : {}) };
  if (descriptor && (JSON.stringify(intent.descriptor) !== JSON.stringify(descriptor) || JSON.stringify(intent.descriptorBaseline) !== JSON.stringify(current.unblockDescriptor ?? null))) {
    report.conflicts.push({ id: row.id, field: "unblockDescriptor", expected: intent.descriptor, current: current.unblockDescriptor ?? null, reason: "unblock descriptor changed after promotion intent; preserved manual value" });
    return;
  }
  await persist(ctx, state);
  await runRequest(ctx, "PATCH", `/api/issues/${encodeURIComponent(issue.id)}`, { status: "blocked", ...(descriptor ? { unblockDescriptor: descriptor } : {}) });
  const after = await directIssue(ctx, issue.id);
  if (after.status !== "blocked" || (descriptor && JSON.stringify(after.unblockDescriptor ?? null) !== JSON.stringify(descriptor))) {
    report.conflicts.push({ id: row.id, field: "status", expected: "blocked", current: after.status, reason: "Paperclip did not confirm blocked status" });
    return;
  }
  state.relations[key].status = "done";
  await persist(ctx, state);
}

async function applyComments(ctx, row, issue, state, report) {
  if (!Array.isArray(row.comments)) return;
  for (let index = 0; index < row.comments.length; index += 1) {
    const comment = row.comments[index];
    if (!comment || typeof comment !== "object") continue;
    const body = commentBody(comment);
    if (!body) continue;
    const sourceId = String(comment.id ?? index);
    const key = `${row.id}:${sourceId}`;
    const requestId = state.comments[key]?.clientRequestId ?? stableUuid(`beads-import:comment:${ctx.projectId}:${ctx.sourceKey}:${row.id}:${sourceId}`);
    state.comments[key] ??= { clientRequestId: requestId, status: "intent", intentAt: new Date().toISOString() };
    await persist(ctx, state);
    try {
      await runRequest(ctx, "POST", `/api/issues/${encodeURIComponent(issue.id)}/comments`, { clientRequestId: requestId, body });
      state.comments[key].status = "done";
      await persist(ctx, state);
    } catch (error) {
      report.errors.push({ id: row.id, field: "comment", sourceCommentId: sourceId, message: error.message });
    }
  }
}

export async function runImport(options, dependencies = {}) {
  const text = options.snapshotText;
  const records = parseExport(text);
  const hash = snapshotHash(text);
  const apiOrigin = new URL(options.apiBase).origin;
  if (dependencies.state && dependencies.state.apiOrigin !== apiOrigin) throw new Error("Resume refused: progress state API origin is missing or changed");
  if (dependencies.state && !dependencies.state.identity?.userId) throw new Error("Resume refused: progress state has no saved Board user identity");
  const apiKey = dependencies.apiKey;
  if (typeof apiKey !== "string" || !apiKey.trim()) throw new Error("PAPERCLIP_API_KEY is required");
  const ctx = {
    apiBase: options.apiBase,
    apiKey,
    fetchImpl: dependencies.fetchImpl ?? fetch,
    saveState: dependencies.saveState,
    projectId: options.project,
    sourceKey: options.sourceKey,
  };
  const checked = await validateIdentityAndTarget(ctx, options, dependencies.state ?? {});
  const state = verifyState(dependencies.state, options, checked.project.companyId, hash);
  state.apiOrigin = apiOrigin;
  const reportFallbacks = [];
  try {
    const labelsBody = await runRequest(ctx, "GET", `/api/companies/${encodeURIComponent(checked.project.companyId)}/labels`);
    const labels = Array.isArray(labelsBody) ? labelsBody : labelsBody?.labels;
    if (!Array.isArray(labels)) throw new Error("Paperclip labels response had an unexpected shape");
    ctx.labelIdsByName = Object.fromEntries(labels.filter((label) => typeof label?.name === "string" && UUID_RE.test(label.id ?? "")).map((label) => [label.name, label.id]));
  } catch (error) {
    ctx.labelIdsByName = {};
    reportFallbacks.push({ field: "labels", reason: `Could not read existing native labels (${error.message}); preserving names in task description` });
  }
  const report = {
    mode: options.apply ? "apply" : "dry-run",
    projectId: options.project,
    companyId: checked.project.companyId,
    sourceKey: options.sourceKey,
    sourceCount: records.length,
    snapshotHash: hash,
    sourceKind: options.sourceKind ?? (options.snapshot ? "snapshot" : "bd-export"),
    created: 0,
    adopted: 0,
    skippedAssigned: [],
    mappings: records.map((row) => {
    const mapped = createPayload(row, options, ctx.labelIdsByName);
      return { id: row.id, title: row.title, status: mapped.status, priority: mapped.priority, nativeLabelCount: mapped.labelIds.length, hasComments: Array.isArray(row.comments) && row.comments.length > 0 };
    }),
    fallbacks: reportFallbacks,
    conflicts: [],
    errors: [],
  };
  const sourceIds = new Set(records.map((row) => row.id));
  previewFallbacks(records, new Map([...sourceIds].map((id) => [id, id])), report, ctx.labelIdsByName);
  if (!options.apply) return { report, state };

  state.identity ??= { userId: checked.identity.userId };
  await persist(ctx, state);
  const imported = new Map();
  const bySourceId = new Map(records.map((row) => [row.id, row]));
  for (const row of records) {
    try {
      const issue = await materialize(ctx, row, options, state, checked.project.companyId, report);
      imported.set(row.id, issue);
      if (isAgentAssigned(issue)) report.skippedAssigned.push(row.id);
    } catch (error) {
      report.errors.push({ id: row.id, field: "create", message: error.message });
    }
  }
  const idMap = new Map([...imported].map(([sourceId, issue]) => [sourceId, issue.id]));
  const parents = sourceParents(records);
  for (const row of records) {
    const issue = imported.get(row.id);
    if (!issue || isAgentAssigned(issue)) continue;
    const parent = parentSourceId(row) ?? parents.get(row.id);
    if (parent) {
      const parentIssue = imported.get(parent);
      if (!parentIssue) report.fallbacks.push({ id: row.id, field: "parent", value: String(parent), reason: "parent is outside the usable snapshot mapping" });
      else {
        try { await applyParent(ctx, row, issue, parentIssue.id, state, report); }
        catch (error) { report.errors.push({ id: row.id, field: "parent", message: error.message }); }
      }
    }
    const blockers = desiredBlockers(row, idMap, report, options.sourceKey);
    try { await applyDependencies(ctx, row, issue, blockers, state, report); }
    catch (error) { report.errors.push({ id: row.id, field: "dependencies", message: error.message }); }
    try { await maybePromoteBlocked(ctx, row, issue, blockers, state, report); }
    catch (error) { report.errors.push({ id: row.id, field: "status", message: error.message }); }
    await applyComments(ctx, row, issue, state, report);
  }
  report.mappingCount = Object.keys(state.issues).filter((id) => Boolean(state.issues[id].issueId)).length;
  report.skippedAssigned = [...new Set(report.skippedAssigned)];
  return { report, state };
}

async function loadState(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw new Error(`Could not read progress state: ${error.message}`); }
}

async function saveStateAtomic(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try { await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8"); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temp, path);
}

async function saveSnapshotOnce(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  try { await link(temp, path); }
  catch (error) {
    await rm(temp, { force: true });
    if (error.code === "EEXIST") throw new Error(`Immutable snapshot already exists at ${path}; refusing to overwrite it`);
    throw error;
  }
  await rm(temp, { force: true });
}

async function canonicalPath(candidate) {
  let probe = resolve(candidate);
  const suffix = [];
  for (;;) {
    try { return resolve(await realpath(probe), ...suffix); }
    catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      const parent = dirname(probe);
      if (parent === probe) throw error;
      suffix.unshift(probe.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      probe = parent;
    }
  }
}

async function acquireLock(path) {
  const lockPath = `${path}.lock`;
  await mkdir(dirname(lockPath), { recursive: true });
  let handle;
  try { handle = await open(lockPath, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error(`Another importer holds ${lockPath}; verify its owner has stopped before removing the lock`);
    throw error;
  }
  await handle.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
  await handle.close();
  return async () => rm(lockPath, { force: true });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { process.stdout.write(helpText()); return; }
  options.repo = await realpath(options.repo);
  const canonicalState = await canonicalPath(options.state);
  const stateRelativeToRepo = relative(options.repo, canonicalState);
  if (stateRelativeToRepo === "" || (!stateRelativeToRepo.startsWith(`..${sep}`) && stateRelativeToRepo !== "..")) {
    throw new Error("--state must be outside the Beads checkout so the source remains read-only");
  }
  const checkout = options.createProject ? await verifyProvisionCheckout(options.repo, options.workspaceRef) : undefined;
  const apiKey = resolveApiKey(options, { stdinText: options.apiKeyStdin ? readFileSync(0, "utf8") : undefined });
  activeApiKeyForRedaction = apiKey;
  const unlock = options.apply ? await acquireLock(options.state) : async () => {};
  try {
    const state = await loadState(options.state);
    let source;
    let snapshotPath = options.snapshot;
    if (options.snapshot) {
      source = { text: await readFile(options.snapshot, "utf8"), sourceKind: "snapshot" };
    } else if (options.apply) {
      snapshotPath = `${options.state}.snapshot.jsonl`;
      try {
        source = { text: await readFile(snapshotPath, "utf8"), sourceKind: "persisted-snapshot" };
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (state) throw new Error("Progress state exists but its immutable Beads snapshot is missing; pass the original --snapshot PATH");
        const exported = await readBeadsSnapshot(options.repo);
        await saveSnapshotOnce(snapshotPath, exported.text);
        source = { text: exported.text, sourceKind: "bd-export-saved" };
      }
    } else {
      source = await readBeadsSnapshot(options.repo);
    }
    const dependencies = {
      apiKey,
      state,
      saveState: options.apply ? (next) => saveStateAtomic(options.state, next) : undefined,
    };
    let report;
    if (options.createProject) {
      const provisioned = await runProvision({ ...options, snapshotText: source.text }, { ...dependencies, checkout });
      report = provisioned.report;
      if (provisioned.projectId) {
        const imported = await runImport({ ...options, project: provisioned.projectId, snapshotText: source.text, sourceKind: source.sourceKind }, {
          ...dependencies,
          state: provisioned.state,
        });
        report = { ...report, import: imported.report };
      }
    } else {
      const result = await runImport({ ...options, snapshotText: source.text, sourceKind: source.sourceKind }, dependencies);
      report = result.report;
    }
    report.snapshotHash = snapshotHash(source.text);
    if (snapshotPath) report.snapshotPath = snapshotPath;
    process.stdout.write(`${safeJson(report, apiKey)}\n`);
    const importReport = report.import;
    if (report.conflicts.length || report.errors.length || importReport?.conflicts.length || importReport?.errors.length) process.exitCode = 2;
  } finally {
    await unlock();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${safeJson({ error: error.message }, activeApiKeyForRedaction)}\n`);
    process.exitCode = 1;
  });
}

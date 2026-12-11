import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { helpText, parseArgs, parseExport, readBeadsSnapshot, resolveApiKey, runImport, runProvision, safeJson, verifyProvisionCheckout } from "./import-beads.mjs";

const projectId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const baseOptions = {
  repo: "/tmp/beads-source",
  project: projectId,
  apiBase: "http://paperclip.test",
  sourceKey: "practika-life",
  snapshot: "fixture.jsonl",
  state: "/tmp/import-beads-state.json",
};

function issue(id, values = {}) {
  return {
    id,
    title: "Repeated title",
    description: "Source description",
    status: "open",
    priority: 2,
    issue_type: "task",
    labels: ["keep-me"],
    comments: [],
    dependencies: [],
    ...values,
  };
}

function fakeApi({ existing = [], existingProjects = [], loseFirstCreateResponse = false, loseFirstProjectResponse = false, failFirstProjectBeforeCreate = false, hideCreatedProjectFromList = false, dependencyFailure = null, identity, apiKey = "test-key", errorResponse, truncateDescriptions = false, omitListDescription = false, detailTransform } = {}) {
  const seen = { requests: [], issues: [...existing], projects: [...existingProjects], comments: [], dependencies: [], workspaces: new Map() };
  let created = 0;
  let lost = false;
  let dependencyFailed = false;
  let projectCreated = 0;
  let projectLost = false;
  let projectFailedBeforeCreate = false;
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    seen.requests.push({ method, path: url.pathname, query: url.search, body, headers: new Headers(init.headers) });
    assert.equal(init.redirect, "manual", "authenticated API calls must never follow redirects");
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${apiKey}`);
    const response = (status, data, headers = {}) => new Response(status === 204 ? null : JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
    if (errorResponse?.path === url.pathname) return response(errorResponse.status, errorResponse.body);
    if (url.pathname === "/api/cli-auth/me") return response(200, identity ?? { userId: "user-1", companyIds: [companyId], memberships: [] });
    if (url.pathname === `/api/companies/${companyId}`) return response(200, { id: companyId, name: "Axon" });
    if (url.pathname === `/api/companies/${companyId}/projects` && method === "GET") return response(200, hideCreatedProjectFromList ? seen.projects.filter((project) => existingProjects.includes(project)) : seen.projects);
    if (url.pathname === `/api/companies/${companyId}/projects` && method === "POST") {
      projectCreated += 1;
      const prior = seen.projects.find((project) => project.idempotencyKey === body.idempotencyKey);
      const receiptOnly = new Headers(init.headers).get("x-paperclip-receipt-only") === "true";
      if (receiptOnly) return prior ? response(200, prior) : response(204, null);
      if (failFirstProjectBeforeCreate && !projectFailedBeforeCreate) {
        projectFailedBeforeCreate = true;
        throw new Error("simulated failure before project create was accepted");
      }
      if (prior) return response(200, prior);
      const createdProject = {
        id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(projectCreated).padStart(12, "0")}`,
        companyId,
        name: body.name,
        description: body.description,
        visibility: body.visibility,
        idempotencyKey: body.idempotencyKey,
      };
      const createdWorkspace = { ...body.workspace, id: `cccccccc-cccc-4ccc-8ccc-${String(projectCreated).padStart(12, "0")}`, projectId: createdProject.id, companyId };
      seen.projects.push(createdProject);
      seen.workspaces.set(createdProject.id, [createdWorkspace]);
      if (loseFirstProjectResponse && !projectLost) { projectLost = true; throw new Error("simulated lost project create response"); }
      return response(201, createdProject);
    }
    const targetProjectMatch = /^\/api\/projects\/([^/]+)(?:\/(workspaces))?$/.exec(url.pathname);
    if (targetProjectMatch && method === "GET") {
      const targetProject = seen.projects.find((project) => project.id === targetProjectMatch[1]);
      if (targetProjectMatch[2] === "workspaces") return response(targetProject ? 200 : 404, targetProject ? (seen.workspaces.get(targetProject.id) ?? []) : { error: "missing" });
      if (targetProject) return response(200, targetProject);
      if (targetProjectMatch[1] === projectId) return response(200, { id: projectId, companyId, name: "Pilot", visibility: "open" });
      return response(404, { error: "missing" });
    }
    if (url.pathname === `/api/companies/${companyId}/labels`) return response(200, [{ id: "33333333-3333-4333-8333-333333333333", name: "keep-me" }]);
    if (url.pathname === `/api/companies/${companyId}/issues` && method === "GET") {
      const projectFilter = url.searchParams.get("projectId");
      const matches = seen.issues.filter((row) => !projectFilter || row.projectId === projectFilter);
      const listed = matches.map((row) => {
        const projection = truncateDescriptions ? {
          ...row,
          description: typeof row.description === "string" ? row.description.slice(0, 1200) : row.description,
          descriptionTruncated: typeof row.description === "string" && row.description.length > 1200,
        } : { ...row };
        if (omitListDescription) {
          delete projection.description;
          projection.descriptionTruncated = false;
        }
        return projection;
      });
      return response(200, listed, { "x-paperclip-has-more": "false" });
    }
    if (url.pathname === `/api/companies/${companyId}/issues` && method === "POST") {
      created += 1;
      const row = {
        id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(created).padStart(12, "0")}`,
        projectId,
        companyId,
        status: body.status,
        title: body.title,
        description: body.description,
        assigneeAgentId: null,
        assigneeUserId: null,
        parentId: body.parentId ?? null,
        kvLabels: body.kvLabels,
        labelIds: body.labelIds,
        unblockDescriptor: null,
      };
      seen.issues.push(row);
      if (loseFirstCreateResponse && !lost) {
        lost = true;
        throw new Error("simulated connection loss after server accepted request");
      }
      return response(200, row);
    }
    const match = /^\/api\/issues\/([^/]+)(?:\/(comments|dependencies))?$/.exec(url.pathname);
    if (match && method === "GET") {
      const row = seen.issues.find((candidate) => candidate.id === match[1]);
      const detail = row ? { ...row, blockedBy: (row.blockedByIssueIds ?? []).map((id) => ({ id })) } : null;
      return response(row ? 200 : 404, row ? (detailTransform?.(detail) ?? detail) : { error: "missing" });
    }
    if (match?.[2] === "comments" && method === "POST") {
      const found = seen.comments.find((entry) => entry.issueId === match[1] && entry.body.clientRequestId === body.clientRequestId);
      if (!found) seen.comments.push({ issueId: match[1], body });
      return response(200, found ?? { id: `comment-${seen.comments.length}`, ...body });
    }
    if (match?.[2] === "dependencies" && method === "POST") {
      seen.dependencies.push({ issueId: match[1], body });
      return response(200, { issueId: match[1], blockedBy: body.add ?? [] });
    }
    if (match && method === "PATCH") {
      const row = seen.issues.find((candidate) => candidate.id === match[1]);
      if (Array.isArray(body.blockedByIssueIds) && dependencyFailure === "before" && !dependencyFailed) {
        dependencyFailed = true;
        throw new Error("simulated relation request lost before acceptance");
      }
      if (body.status === "blocked" && !(row.blockedByIssueIds ?? []).length && !body.unblockDescriptor) return response(409, { error: "unresolved blocker or unblockDescriptor required" });
      Object.assign(row, body);
      if (Array.isArray(body.blockedByIssueIds)) seen.dependencies.push({ issueId: match[1], body: { blockedByIssueIds: body.blockedByIssueIds } });
      if (Array.isArray(body.blockedByIssueIds) && dependencyFailure === "after" && !dependencyFailed) {
        dependencyFailed = true;
        throw new Error("simulated relation response lost after acceptance");
      }
      return response(200, row);
    }
    return response(404, { error: `Unexpected request ${method} ${url.pathname}` });
  };
  return { fetchImpl, seen };
}

function marker(id, sourceKey = "practika-life", target = projectId) {
  const digest = createHash("sha256").update(`${target}\0${sourceKey}\0${id}`).digest("hex");
  return `<!-- paperclip-beads-import:v1:${digest} -->`;
}

function provisionOptions(values = {}) {
  return {
    repo: "/repo/alf",
    apiBase: baseOptions.apiBase,
    sourceKey: "alf",
    state: "/tmp/alf-provision-state.json",
    createProject: "ALF",
    company: companyId,
    workspaceRef: "develop",
    visibility: "private",
    snapshotText: `${JSON.stringify(issue("bd-alf-1", { status: "closed", issue_type: "gate" }))}\n`,
    ...values,
  };
}

const alfCheckout = { cwd: "/repo/alf", ref: "develop" };

test("help and apply flags document the snapshot behavior", () => {
  const help = helpText();
  assert.match(help, /--snapshot PATH/);
  assert.match(help, /stores a verified immutable snapshot beside --state and reuses it on retries/i);
  assert.doesNotThrow(() => parseArgs(["--repo", baseOptions.repo, "--project", projectId, "--api-base", "http://x", "--source-key", "s", "--state", "/tmp/state", "--apply"]));
});

test("provision mode requires explicit company and workspace ref and defaults private", () => {
  const args = ["--repo", baseOptions.repo, "--api-base", baseOptions.apiBase, "--source-key", "alf", "--state", baseOptions.state, "--create-project", "ALF", "--company", companyId, "--workspace-ref", "develop", "--api-key-stdin"];
  assert.deepEqual(parseArgs(args), {
    repo: baseOptions.repo,
    project: undefined,
    apiBase: baseOptions.apiBase,
    sourceKey: "alf",
    state: baseOptions.state,
    snapshot: undefined,
    apply: false,
    createProject: "ALF",
    company: companyId,
    workspaceRef: "develop",
    visibility: "private",
    apiKeyStdin: true,
  });
  assert.throws(() => parseArgs([...args, "--project", projectId]), /mutually exclusive/i);
  assert.throws(() => parseArgs(args.map((value) => value === baseOptions.apiBase ? "https://user:secret@paperclip.test" : value)), /credentials.*api-base/i);
});

test("Board key stdin is opt-in, preferred only when requested, and never falls back empty", () => {
  assert.equal(resolveApiKey({ apiKeyStdin: false }, { env: { PAPERCLIP_API_KEY: "env-key" } }), "env-key");
  assert.equal(resolveApiKey({ apiKeyStdin: true }, { env: { PAPERCLIP_API_KEY: "env-key" }, stdinText: "pipe-key\n" }), "pipe-key");
  assert.throws(() => resolveApiKey({ apiKeyStdin: true }, { env: { PAPERCLIP_API_KEY: "env-key" }, stdinText: "\n" }), /stdin.*empty/i);
});

test("serialized diagnostics redact secrets from arbitrary API payloads", () => {
  const key = "board-canary-secret";
  const output = safeJson({ errors: [{ message: `HTTP 403 Authorization: Bearer ${key}` }] }, key);
  assert.equal(output.includes(key), false);
  assert.match(output, /\[REDACTED\]/);
  assert.deepEqual(JSON.parse(safeJson({ metadata: { [key]: "echo" } }, key)), {
    metadata: { "[REDACTED]": "echo" },
  });
});

test("API error bodies cannot echo the Board key into importer reports", async () => {
  const key = "board-canary-secret";
  const api = fakeApi({
    apiKey: key,
    errorResponse: { path: `/api/companies/${companyId}/labels`, status: 403, body: { error: `Authorization: Bearer ${key}` } },
  });
  const result = await runImport({ ...baseOptions, snapshotText: `${JSON.stringify(issue("bd-redact"))}\n` }, { fetchImpl: api.fetchImpl, apiKey: key });
  const serialized = safeJson(result.report, key);
  assert.equal(serialized.includes(key), false);
  assert.match(serialized, /\[REDACTED\]/);
});

test("provision workspace requires the selected local checkout and currently checked out branch", async () => {
  const repo = await mkdtemp(join(tmpdir(), "beads-provision-git-"));
  const git = (args) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    git(["init", "--quiet", "-b", "develop"]);
    git(["-c", "user.name=Import Test", "-c", "user.email=import@example.test", "commit", "--allow-empty", "-m", "fixture"]);
    const checked = await verifyProvisionCheckout(repo, "develop");
    assert.equal(checked.ref, "develop");
    await assert.rejects(verifyProvisionCheckout(repo, "main"), /requested --workspace-ref main/i);
    git(["checkout", "--quiet", "--detach"]);
    await assert.rejects(verifyProvisionCheckout(repo, "develop"), /detached/i);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("provision preview reads company and project list without mutations", async () => {
  const api = fakeApi();
  const result = await runProvision(provisionOptions(), { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout });
  assert.equal(result.projectId, null);
  assert.equal(result.report.action, "create-preview");
  assert.equal(result.report.sourceCount, 1);
  assert.equal(result.report.sourceRecords[0].type, "gate");
  assert.deepEqual(new Set(api.seen.requests.map((request) => request.method)), new Set(["GET"]));
  assert.ok(api.seen.requests.some((request) => request.path === `/api/companies/${companyId}/projects` && request.query.includes("includeArchived=true")));
});

test("invalid source task marker is rejected before any provisioning API request", async () => {
  const api = fakeApi();
  const oversized = issue("x".repeat(300));
  await assert.rejects(runProvision(provisionOptions({ snapshotText: `${JSON.stringify(oversized)}\n` }), {
    fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout,
  }), /source marker is too long/i);
  assert.equal(api.seen.requests.length, 0);
});

test("provision creates one private marked project with one primary workspace and journals identity", async () => {
  const api = fakeApi();
  let persisted;
  const result = await runProvision(provisionOptions({ apply: true }), {
    fetchImpl: api.fetchImpl,
    apiKey: "test-key",
    checkout: alfCheckout,
    saveState: async (state) => { persisted = structuredClone(state); },
  });
  assert.equal(result.report.action, "created");
  assert.equal(result.report.conflicts.length, 0);
  assert.equal(api.seen.projects.length, 1);
  assert.equal(result.state.projectId, result.projectId);
  assert.equal(result.state.identity.userId, "user-1");
  assert.equal(result.state.provisioning.status, "done");
  assert.equal(persisted.provisioning.status, "done");
  assert.equal(api.seen.workspaces.get(result.projectId).length, 1);
  assert.deepEqual(api.seen.workspaces.get(result.projectId)[0], {
    name: "Primary", sourceType: "local_path", cwd: "/repo/alf", repoRef: "develop", defaultRef: "develop", isPrimary: true,
    id: api.seen.workspaces.get(result.projectId)[0].id, projectId: result.projectId, companyId,
  });
  assert.equal(api.seen.projects[0].visibility, "private");
  assert.ok(api.seen.requests.some((request) => request.method === "POST" && request.path === `/api/companies/${companyId}/projects` && request.body.workspace.isPrimary));
});

test("lost project create response resumes by stable marker without a duplicate POST", async () => {
  const api = fakeApi({ loseFirstProjectResponse: true });
  const options = provisionOptions({ apply: true });
  const saveState = async () => {};
  const first = await runProvision(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout, saveState });
  assert.equal(first.report.errors.length, 1);
  assert.equal(first.state.provisioning.status, "intent");
  assert.equal(api.seen.projects.length, 1);
  const second = await runProvision(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout, state: first.state, saveState });
  assert.equal(second.report.errors.length, 0);
  assert.equal(second.report.action, "recovered");
  assert.equal(second.projectId, api.seen.projects[0].id);
  assert.equal(api.seen.projects.length, 1);
  assert.equal(api.seen.requests.filter((request) => request.method === "POST").length, 1);
});

test("lost project response hidden from lists resumes through receipt-only POST", async () => {
  const api = fakeApi({ loseFirstProjectResponse: true, hideCreatedProjectFromList: true });
  const options = provisionOptions({ apply: true });
  const saveState = async () => {};
  const first = await runProvision(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout, saveState });
  assert.equal(first.report.errors.length, 1);
  assert.equal(first.state.provisioning.status, "intent");
  assert.equal(api.seen.projects.length, 1);
  const second = await runProvision(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout, state: first.state, saveState });
  assert.equal(second.report.errors.length, 0);
  assert.equal(second.report.action, "recovered-by-receipt");
  assert.equal(second.projectId, api.seen.projects[0].id);
  assert.equal(api.seen.projects.length, 1);
  const posts = api.seen.requests.filter((request) => request.method === "POST");
  assert.equal(posts.length, 2);
  assert.equal(posts[0].headers.get("x-paperclip-receipt-only"), null);
  assert.equal(posts[1].headers.get("x-paperclip-receipt-only"), "true");
});

test("provision intent with no accepted create receipt fails closed without a normal retry", async () => {
  const api = fakeApi({ failFirstProjectBeforeCreate: true });
  const options = provisionOptions({ apply: true });
  const saveState = async () => {};
  const first = await runProvision(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout, saveState });
  assert.equal(first.state.provisioning.status, "intent");
  const second = await runProvision(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout, state: first.state, saveState });
  assert.equal(second.report.errors.length, 1);
  assert.match(second.report.errors[0].message, /full project UUID/i);
  assert.equal(api.seen.projects.length, 0);
  const posts = api.seen.requests.filter((request) => request.method === "POST");
  assert.equal(posts.length, 2);
  assert.equal(posts[0].headers.get("x-paperclip-receipt-only"), null);
  assert.equal(posts[1].headers.get("x-paperclip-receipt-only"), "true");
});

test("provision resume rejects changed config and reports manual project settings drift", async () => {
  const api = fakeApi();
  const options = provisionOptions({ apply: true });
  const first = await runProvision(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout, saveState: async () => {} });
  await assert.rejects(runProvision(provisionOptions({ apply: true, workspaceRef: "main" }), {
    fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: { cwd: "/repo/alf", ref: "main" }, state: first.state, saveState: async () => {},
  }), /settings or stable project identity changed/);
  api.seen.workspaces.get(first.projectId)[0].repoRef = "manual-branch";
  const repeated = await runProvision(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", checkout: alfCheckout, state: first.state, saveState: async () => {} });
  assert.ok(repeated.report.conflicts.some((conflict) => conflict.field === "project.workspaces"));
  assert.equal(api.seen.requests.filter((request) => request.method === "POST").length, 1);
});

test("malformed JSONL and duplicate Beads IDs fail before any Paperclip request", async () => {
  assert.throws(() => parseExport(`${JSON.stringify(issue("bd-a"))}\n{bad json}\n`), /line 2/i);
  assert.throws(() => parseExport(`${JSON.stringify(issue("bd-a"))}\n${JSON.stringify(issue("bd-a"))}\n`), /duplicate.*bd-a/i);
  const api = fakeApi();
  await assert.rejects(runImport({ ...baseOptions, snapshotText: `${JSON.stringify(issue("bd-a"))}\n{bad json}\n` }, {
    fetchImpl: api.fetchImpl,
    apiKey: "test-key",
  }));
  assert.equal(api.seen.requests.length, 0);
});

test("redirected bd database fails closed before export or list", async () => {
  const root = await mkdtemp(join(tmpdir(), "beads-import-root-"));
  const redirected = await mkdtemp(join(tmpdir(), "beads-import-redirect-"));
  try {
    await mkdir(join(root, ".beads"));
    await mkdir(join(redirected, ".beads", "embeddeddolt"), { recursive: true });
    const commands = [];
    const fakeBd = (_repo, args) => {
      commands.push(args[0]);
      if (args[0] === "where") return JSON.stringify({ path: join(redirected, ".beads"), database_path: join(redirected, ".beads", "embeddeddolt") });
      throw new Error(`unexpected bd ${args[0]}`);
    };
    await assert.rejects(readBeadsSnapshot(root, fakeBd), /does not belong to selected checkout/);
    assert.deepEqual(commands, ["where"]);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(redirected, { recursive: true, force: true });
  }
});

test("Beads export/list completeness always includes closed gate records", async () => {
  const repo = await mkdtemp(join(tmpdir(), "beads-import-gates-"));
  try {
    await mkdir(join(repo, ".beads", "embeddeddolt"), { recursive: true });
    const rows = Array.from({ length: 10 }, (_, index) => issue(`bd-gate-${index}`, {
      status: "closed",
      issue_type: index < 2 ? "gate" : "task",
    }));
    const calls = [];
    const fakeBd = (_repo, args) => {
      calls.push(args);
      if (args[0] === "where") return JSON.stringify({ path: join(repo, ".beads"), database_path: join(repo, ".beads", "embeddeddolt") });
      if (args[0] === "export") return `${rows.map(JSON.stringify).join("\n")}\n`;
      if (args[0] === "list") {
        const visible = args.includes("--include-gates") ? rows : rows.slice(2);
        return JSON.stringify(visible.map(({ id }) => ({ id })));
      }
      throw new Error(`unexpected bd ${args[0]}`);
    };
    const snapshot = await readBeadsSnapshot(repo, fakeBd);
    assert.equal(snapshot.rows.length, 10);
    assert.equal(snapshot.rows.filter((row) => row.issue_type === "gate").length, 2);
    assert.ok(calls.some((args) => args[0] === "list" && args.includes("--include-gates")));
    const ordinaryCalls = [];
    const ordinaryRows = rows.slice(2, 4);
    const ordinaryBd = (_repo, args) => {
      ordinaryCalls.push(args);
      if (args[0] === "where") return JSON.stringify({ path: join(repo, ".beads"), database_path: join(repo, ".beads", "embeddeddolt") });
      if (args[0] === "export") return `${ordinaryRows.map(JSON.stringify).join("\n")}\n`;
      if (args[0] === "list") return JSON.stringify(ordinaryRows.map(({ id }) => ({ id })));
      throw new Error(`unexpected bd ${args[0]}`);
    };
    await readBeadsSnapshot(repo, ordinaryBd);
    assert.ok(ordinaryCalls.some((args) => args.includes("--include-gates")));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("dry run verifies the Board identity and target, then makes no mutation", async () => {
  const api = fakeApi();
  const result = await runImport({ ...baseOptions, snapshotText: `${JSON.stringify(issue("bd-a"))}\n` }, {
    fetchImpl: api.fetchImpl,
    apiKey: "test-key",
  });
  assert.equal(result.report.mode, "dry-run");
  assert.equal(result.report.sourceCount, 1);
  assert.ok(api.seen.requests.some((request) => request.path === "/api/cli-auth/me"));
  assert.ok(api.seen.requests.some((request) => request.path === `/api/projects/${projectId}`));
  assert.equal(api.seen.requests.some((request) => ["POST", "PATCH", "PUT", "DELETE"].includes(request.method)), false);
});

test("duplicate titles remain separate and comments/dependencies resume with stable identity", async () => {
  const rows = [
    issue("bd-parent", { description: `Source description\n${marker("bd-child")}`, comments: [{ id: "c-1", text: "original comment", author: "alice", created_at: "2024-01-02T03:04:05Z" }] }),
    issue("bd-child", { dependencies: [
      { issue_id: "bd-child", depends_on_id: "bd-parent", type: "parent-child" },
      { issue_id: "bd-child", depends_on_id: "bd-parent", type: "blocks" },
    ] }),
  ];
  const api = fakeApi();
  const options = { ...baseOptions, snapshotText: `${rows.map(JSON.stringify).join("\n")}\n`, apply: true };
  const first = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  assert.equal(Object.keys(first.state.issues).length, 2);
  assert.notEqual(first.state.issues["bd-parent"].issueId, first.state.issues["bd-child"].issueId);
  assert.equal(api.seen.issues.length, 2);
  assert.deepEqual(api.seen.issues.map((created) => created.labelIds), [["33333333-3333-4333-8333-333333333333"], ["33333333-3333-4333-8333-333333333333"]]);
  const parentTask = api.seen.issues.find((created) => created.id === first.state.issues["bd-parent"].issueId);
  const childTask = api.seen.issues.find((created) => created.id === first.state.issues["bd-child"].issueId);
  assert.equal(parentTask.parentId, null);
  assert.equal(childTask.parentId, parentTask.id);
  assert.ok(parentTask.description.includes("&lt;!-- paperclip-beads-import:v1:"));
  assert.equal(parentTask.description.split(/\r?\n/).filter((line) => /^<!-- paperclip-beads-import:v1:[a-f0-9]{64} -->$/.test(line)).length, 1);
  assert.equal(api.seen.comments.length, 1);
  assert.match(api.seen.comments[0].body.body, /alice/);
  assert.match(api.seen.comments[0].body.body, /2024-01-02/);
  assert.match(api.seen.comments[0].body.clientRequestId, /^[0-9a-f-]{36}$/i);
  assert.equal(api.seen.dependencies.length, 1);
  assert.deepEqual(api.seen.dependencies[0].body.blockedByIssueIds, [first.state.issues["bd-parent"].issueId]);

  const second = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", state: first.state });
  assert.equal(api.seen.issues.length, 2);
  assert.equal(api.seen.comments.length, 1);
  assert.equal(api.seen.dependencies.length, 1);
  assert.equal(second.report.conflicts.length, 0);
});

test("a lost create response is reconciled by exact marker on restart", async () => {
  const api = fakeApi({ loseFirstCreateResponse: true });
  const options = { ...baseOptions, snapshotText: `${JSON.stringify(issue("bd-a"))}\n`, apply: true };
  const first = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  assert.equal(first.report.errors.length, 1);
  assert.ok(first.state.issues["bd-a"].createIntentAt);
  const second = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", state: first.state });
  assert.equal(second.report.errors.length, 0);
  assert.equal(api.seen.issues.length, 1);
  assert.ok(second.state.issues["bd-a"].issueId);
});

test("no-state recovery hydrates truncated issue descriptions before exact marker matching", async () => {
  const sourceId = "bd-long-description";
  const imported = {
    id: "99999999-9999-4999-8999-999999999999",
    projectId,
    companyId,
    title: "Already imported with long description",
    status: "todo",
    description: `${"Operator notes. ".repeat(100)}\n${marker(sourceId)}`,
    kvLabels: {},
  };
  const api = fakeApi({ existing: [imported], truncateDescriptions: true });
  const result = await runImport({ ...baseOptions, snapshotText: `${JSON.stringify(issue(sourceId))}\n`, apply: true }, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  assert.equal(result.report.created, 0);
  assert.equal(result.report.errors.length, 0);
  assert.equal(result.state.issues[sourceId].issueId, imported.id);
  assert.ok(api.seen.requests.some((request) => request.method === "GET" && request.path === `/api/issues/${imported.id}`));
  assert.equal(api.seen.requests.some((request) => request.method === "POST"), false);
});

test("truncated list rows fail closed when the full detail identity does not match", async () => {
  const imported = {
    id: "99999999-9999-4999-8999-999999999999",
    projectId,
    companyId,
    title: "Long imported task",
    status: "todo",
    description: `${"Operator notes. ".repeat(100)}\n${marker("bd-long-mismatch")}`,
    kvLabels: {},
  };
  const api = fakeApi({
    existing: [imported],
    truncateDescriptions: true,
    detailTransform: (detail) => ({ ...detail, projectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
  });
  const result = await runImport({ ...baseOptions, snapshotText: `${JSON.stringify(issue("bd-long-mismatch"))}\n`, apply: true }, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  assert.equal(result.report.created, 0);
  assert.ok(result.report.errors.some((error) => /full issue .* selected company and project/.test(error.message)));
  assert.equal(api.seen.requests.some((request) => request.method === "POST"), false);
});

test("a 200 detail without an explicit description fails closed even when list says untruncated", async () => {
  const imported = {
    id: "99999999-9999-4999-8999-999999999999",
    projectId,
    companyId,
    title: "Malformed response task",
    status: "todo",
    description: marker("bd-malformed-description"),
    kvLabels: {},
  };
  const api = fakeApi({
    existing: [imported],
    omitListDescription: true,
    detailTransform: (detail) => { delete detail.description; return detail; },
  });
  const result = await runImport({ ...baseOptions, snapshotText: `${JSON.stringify(issue("bd-malformed-description"))}\n`, apply: true }, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  assert.equal(result.report.created, 0);
  assert.ok(result.report.errors.some((error) => /truncated full issue .* incomplete marker scan/.test(error.message)));
  assert.equal(api.seen.requests.some((request) => request.method === "POST"), false);
});

test("multiple reserved markers in a target task are rejected without creating a many-to-one mapping", async () => {
  const ids = ["bd-one", "bd-two"];
  const existing = [{ id: "99999999-9999-4999-8999-999999999999", projectId, companyId, title: "ambiguous", status: "todo", description: `${marker(ids[0])}\n${marker(ids[1])}`, kvLabels: {} }];
  const api = fakeApi({ existing });
  const rows = ids.map((id) => issue(id));
  const result = await runImport({ ...baseOptions, snapshotText: `${rows.map(JSON.stringify).join("\n")}\n`, apply: true }, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  assert.equal(api.seen.requests.some((request) => request.method === "POST"), false);
  assert.equal(result.report.errors.filter((error) => /multiple reserved marker lines/.test(error.message)).length, 2);
  assert.equal(Object.values(result.state.issues).filter((entry) => entry.issueId).length, 0);
});

test("viewer membership is rejected before writes", async () => {
  const api = fakeApi({ identity: { userId: "viewer", companyIds: [companyId], memberships: [{ companyId, status: "active", membershipRole: "viewer" }] } });
  await assert.rejects(runImport({ ...baseOptions, snapshotText: `${JSON.stringify(issue("bd-viewer"))}\n`, apply: true }, { fetchImpl: api.fetchImpl, apiKey: "test-key" }), /viewer access/);
  assert.equal(api.seen.requests.some((request) => ["POST", "PATCH"].includes(request.method)), false);
});

test("a blocked task is created as todo, promoted after its blocker is linked, and manual status survives resume", async () => {
  const rows = [
    issue("bd-blocker", { status: "open" }),
    issue("bd-blocked", { status: "blocked", dependencies: [{ issue_id: "bd-blocked", depends_on_id: "bd-blocker", type: "blocks" }] }),
  ];
  const api = fakeApi();
  const options = { ...baseOptions, snapshotText: `${rows.map(JSON.stringify).join("\n")}\n`, apply: true };
  const first = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  const blockedId = first.state.issues["bd-blocked"].issueId;
  const blockedTask = api.seen.issues.find((item) => item.id === blockedId);
  const create = api.seen.requests.find((request) => request.method === "POST" && request.body.title === "Repeated title" && request.body.kvLabels?.["beads.import"] === "practika-life:bd-blocked");
  assert.equal(create.body.status, "todo");
  assert.equal(blockedTask.status, "blocked");
  const statusPatch = api.seen.requests.find((request) => request.method === "PATCH" && request.path.endsWith(blockedId) && request.body.status === "blocked");
  assert.deepEqual(Object.keys(statusPatch.body), ["status"]);

  blockedTask.status = "todo";
  const patchesBefore = api.seen.requests.filter((request) => request.method === "PATCH" && request.path.endsWith(blockedId)).length;
  const second = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", state: first.state });
  assert.equal(blockedTask.status, "todo");
  assert.ok(second.report.conflicts.some((conflict) => conflict.id === "bd-blocked" && conflict.field === "status"));
  assert.equal(api.seen.requests.filter((request) => request.method === "PATCH" && request.path.endsWith(blockedId)).length, patchesBefore);
});

test("first blocked-status intent uses task creation status as its baseline", async () => {
  const rows = [
    issue("bd-blocked-first", { status: "blocked", dependencies: [{ issue_id: "bd-blocked-first", depends_on_id: "bd-blocker-first", type: "blocks" }] }),
    issue("bd-blocker-first", { status: "open" }),
  ];
  const api = fakeApi({ loseFirstCreateResponse: true });
  const options = { ...baseOptions, snapshotText: `${rows.map(JSON.stringify).join("\n")}\n`, apply: true };
  const first = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  assert.equal(first.report.errors.length, 1);
  const abandonedIssue = api.seen.issues[0];
  assert.equal(first.state.issues["bd-blocked-first"].statusBaselineAtCreate, "todo");
  abandonedIssue.status = "backlog";
  const second = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", state: first.state });
  assert.equal(abandonedIssue.status, "backlog");
  assert.ok(second.report.conflicts.some((conflict) => conflict.id === "bd-blocked-first" && conflict.field === "status"));
});

test("an explicit unblock reason uses Paperclip's Board descriptor; absent reason retains todo", async () => {
  const withReason = issue("bd-blocked-reason", { status: "blocked", unblock_reason: "Choose an owner before starting." });
  const api = fakeApi();
  const result = await runImport({ ...baseOptions, snapshotText: `${JSON.stringify(withReason)}\n`, apply: true }, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
  const mapped = api.seen.issues[0];
  const patch = api.seen.requests.find((request) => request.method === "PATCH" && request.path.endsWith(mapped.id));
  assert.equal(mapped.status, "blocked");
  assert.deepEqual(patch.body, { status: "blocked", unblockDescriptor: { owner: "board", action: "Choose an owner before starting." } });
  assert.equal(result.report.errors.length, 0);

  const withoutReason = issue("bd-blocked-no-reason", { status: "blocked" });
  const fallbackApi = fakeApi();
  const fallback = await runImport({ ...baseOptions, snapshotText: `${JSON.stringify(withoutReason)}\n`, apply: true }, { fetchImpl: fallbackApi.fetchImpl, apiKey: "test-key" });
  assert.equal(fallbackApi.seen.issues[0].status, "todo");
  assert.equal(fallbackApi.seen.requests.some((request) => request.method === "PATCH" && request.body.status === "blocked"), false);
  assert.ok(fallback.report.fallbacks.some((entry) => entry.id === "bd-blocked-no-reason" && /no mapped blocker or meaningful unblock reason/.test(entry.reason)));
});

test("dependency intents retry before and after server acceptance", async (t) => {
  for (const failure of ["before", "after"]) await t.test(failure, async () => {
    const rows = [issue("bd-blocker"), issue("bd-blocked", { dependencies: [{ issue_id: "bd-blocked", depends_on_id: "bd-blocker", type: "blocks" }] })];
    const api = fakeApi({ dependencyFailure: failure });
    const options = { ...baseOptions, snapshotText: `${rows.map(JSON.stringify).join("\n")}\n`, apply: true };
    const first = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key" });
    assert.equal(first.report.errors.length, 1);
    const second = await runImport(options, { fetchImpl: api.fetchImpl, apiKey: "test-key", state: first.state });
    assert.equal(second.report.errors.length, 0);
    assert.equal(api.seen.dependencies.length, 1);
    assert.deepEqual(api.seen.dependencies[0].body.blockedByIssueIds, [first.state.issues["bd-blocker"].issueId]);
  });
});

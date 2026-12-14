import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, heartbeatRuns, issueThreadInteractions, communicationDeliveryOutbox, communicationPolicies, communicationReports, companies, createDb,
  documentRevisions, documents, issueDocuments, issues, projects, workContractHeads, workContracts, type Db,
} from "@paperclipai/db";
import { applyCommunicationTaskPreferences, defaultCommunicationPolicy, workContractV1Schema, type CommunicationFacts } from "@paperclipai/shared";
import { createCommunication, hasCommunicationExecutionAuthority, isPlanningRequestAllowed, issueCommunicationDecision, issueSourceRevision, linkCommunicationHandoff } from "../modules/communication/index.js";
import { deleteCompany } from "../services/company-deletion.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const fixtureUrl = new URL("../../../packages/shared/src/communication/__fixtures__/contract.example.json", import.meta.url);
const body = workContractV1Schema.parse(JSON.parse(readFileSync(fixtureUrl, "utf8")));
const actor = { type: "user", id: "communication-test-user" } as const;
const facts: CommunicationFacts = {
  multiComponent: true, dependency: true, uncertainty: true, verification: false, transition: false,
  risk: "normal", floor: "simple", comparison: "none", askVisual: false, askHtml: false, chars: 0, sections: 0,
};

it("uses task complexity facts rather than issue priority", () => {
  const simple = { ...facts, multiComponent: false, dependency: false, uncertainty: false };
  expect(issueCommunicationDecision("high", defaultCommunicationPolicy, simple)).toMatchObject({ level: "simple" });
  expect(issueCommunicationDecision("critical", defaultCommunicationPolicy, simple)).toMatchObject({ level: "simple" });
  expect(issueCommunicationDecision("low", defaultCommunicationPolicy)).toMatchObject({ level: "high" });
});

it("uses presentation preferences without changing task complexity", () => {
  const decision = issueCommunicationDecision("high", defaultCommunicationPolicy);
  const requested = { askVisual: true, askHtml: true };
  expect(applyCommunicationTaskPreferences({ ...decision, visual: false }, { ...requested, format: "automatic" }))
    .toMatchObject({ level: "high", visual: true, html: true });
  expect(applyCommunicationTaskPreferences(decision, { ...requested, format: "text", reason: "Текст для рассылки" }))
    .toMatchObject({ level: "high", visual: false, chart: false, html: false, presentationException: { reason: "Текст для рассылки" } });
});

describe("communication storage on migrated PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-communication-");
    db = createDb(database.connectionString);
  }, 90_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function createCompany() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: "Communication", issuePrefix: `CM${id.slice(0, 6)}` });
    return id;
  }

  async function createIssueWithPlan(companyId: string) {
    const issueId = randomUUID();
    const documentId = randomUUID();
    const planRevisionId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Communication fixture" });
    await db.insert(documents).values({ id: documentId, companyId, latestBody: "Plan", latestRevisionId: planRevisionId });
    await db.insert(documentRevisions).values({ id: planRevisionId, companyId, documentId, revisionNumber: 1, body: "Plan" });
    await db.insert(issueDocuments).values({ companyId, issueId, documentId, key: "plan" });
    return { issueId, planRevisionId };
  }

  it("applies the expansion over a populated schema and preserves the existing issue", async () => {
    const companyId = await createCompany();
    const { issueId } = await createIssueWithPlan(companyId);
    const migration = readFileSync(new URL(
      "../../../packages/db/src/migrations/0521_quick_carlie_cooper.sql", import.meta.url,
    ), "utf8");

    await db.transaction(async (tx) => {
      // The generated migration only adds these tables. Remove them in the
      // disposable database to recreate the previous schema with existing data.
      await tx.execute(sql`drop table communication_delivery_outbox, communication_reports,
        work_contract_heads, work_contracts, communication_policies`);
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) await tx.execute(sql.raw(statement));
      }
      const [issue] = await tx.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
      expect(issue?.id).toBe(issueId);
      expect(await tx.select().from(communicationPolicies).where(eq(communicationPolicies.companyId, companyId)))
        .toEqual([]);
    });
  });

  it("stores a board user's presentation exception only in the issue's company", async () => {
    const companyId = await createCompany();
    const foreignId = await createCompany();
    const { issueId } = await createIssueWithPlan(companyId);
    const service = createCommunication(db);
    const preferences = { format: "text", reason: "Только текст", askVisual: false, askHtml: false } as const;
    const input = { companyId, issueId, userId: actor.id, preferences };
    await expect(service.saveTaskPreferences({ ...input, companyId: foreignId })).rejects.toMatchObject({ code: "subject_not_found" });
    await service.saveTaskPreferences(input);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue?.communicationPreferences).toEqual(preferences);
    const [entry] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityId, issueId)));
    expect(entry).toMatchObject({ actorId: actor.id, action: "communication.preferences_updated", details: { preferences } });
    await service.saveTaskPreferences({ ...input, preferences: null });
    const [reset] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(reset?.communicationPreferences).toBeNull();
  });

  it("starts off, rejects a foreign project and logs one revision for concurrent writers", async () => {
    const companyId = await createCompany();
    const foreignId = await createCompany();
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId: foreignId, name: "Foreign" });
    const communication = createCommunication(db);
    expect(await communication.readCompanyPolicy(companyId)).toMatchObject({ revision: 0, policy: { mode: "off" } });
    const input = {
      companyId,
      scope: { type: "company", id: companyId } as const,
      baseRevision: 0,
      policy: { ...defaultCommunicationPolicy, mode: "observe" } as const,
      dictionary: [],
      actor,
    };
    await expect(communication.savePolicy({ ...input, scope: { type: "project", id: projectId } }))
      .rejects.toMatchObject({ code: "subject_not_found" });

    const results = await Promise.allSettled([communication.savePolicy(input), communication.savePolicy(input)]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "revision_conflict" } });
    expect(await communication.readCompanyPolicy(companyId)).toMatchObject({ revision: 1, policy: { mode: "observe" } });
    expect(await communication.readCompanyPolicy(foreignId)).toMatchObject({ revision: 0, policy: { mode: "off" } });
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.action, "communication_policy.revised"),
    ))).toHaveLength(1);
  });

  it("changes the head atomically, distinguishes retries and confines contracts to their company and plan", async () => {
    const companyId = await createCompany();
    const foreignId = await createCompany();
    const current = await createIssueWithPlan(companyId);
    const foreign = await createIssueWithPlan(foreignId);
    const communication = createCommunication(db);
    const input = {
      companyId, ...current, sourceRevision: "source-v1", policyRevision: 0, baseRevision: 0, actor,
      authorRunId: null, handoffInteractionId: null, idempotencyKey: "contract-1", body, facts,
    };
    await expect(communication.saveContract({ ...input, companyId: foreignId }))
      .rejects.toMatchObject({ code: "subject_not_found" });
    await expect(communication.saveContract({ ...input, planRevisionId: foreign.planRevisionId }))
      .rejects.toMatchObject({ code: "revision_conflict" });
    const initial = await communication.saveContract(input);
    expect(initial).toMatchObject({ revision: 1, decision: { level: "high" } });
    expect(await communication.saveContract(input)).toEqual(initial);
    await expect(communication.saveContract({ ...input, sourceRevision: "changed" }))
      .rejects.toMatchObject({ code: "key_reused" });
    await expect(communication.saveContract({ ...input, idempotencyKey: "stale" }))
      .rejects.toMatchObject({ code: "revision_conflict" });
    expect(await communication.saveContract({ ...input, baseRevision: 1, idempotencyKey: "contract-2" }))
      .toMatchObject({ revision: 2 });
    expect(await communication.readContract(companyId, current.issueId)).toMatchObject({ revision: 2 });
    expect(await communication.readContract(foreignId, current.issueId)).toBeNull();
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.action, "work_contract.revised"),
    ))).toHaveLength(2);
  });

  it("publishes a plan and binds a human-approved handoff to the current execution run", async () => {
    const companyId = await createCompany();
    const current = await createIssueWithPlan(companyId);
    const [agent] = await db.insert(agents).values({
      companyId, name: "Planner", role: "engineer", adapterType: "codex_local",
    }).returning();
    const [planning] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent!.id, scopeKind: "issue", issueId: current.issueId, status: "running",
    }).returning();
    const [issue] = await db.update(issues).set({
      assigneeAgentId: agent!.id, checkoutRunId: planning!.id, executionRunId: planning!.id, status: "in_progress",
    }).where(eq(issues.id, current.issueId)).returning();
    const service = createCommunication(db);
    await service.savePolicy({ companyId, scope: { type: "company", id: companyId }, baseRevision: 0, actor, dictionary: [], policy: { ...defaultCommunicationPolicy, mode: "enforce" } });
    const effective = await service.resolvePolicy(companyId, { role: agent!.role });
    const input = {
      companyId, ...current, sourceRevision: issueSourceRevision(issue!), policyRevision: 1, baseRevision: 0,
      actor: { type: "agent" as const, id: agent!.id }, authorRunId: planning!.id, handoffInteractionId: null,
      idempotencyKey: "contract-planning", body, facts, publishPlan: true, effectivePolicyRevision: effective.policyRevision,
    };
    const published = await service.saveContract(input);
    expect(published.planRevisionId).not.toBe(current.planRevisionId);
    expect(await service.saveContract(input)).toEqual(published);
    const [plan] = await db.select().from(documents).where(eq(documents.latestRevisionId, published.planRevisionId!));
    expect(plan?.latestBody).toMatch(/^Plan\n\n<!-- paperclip-communication:begin/);

    const [handoff] = await db.insert(issueThreadInteractions).values({
      issueId: issue!.id, companyId, kind: "request_confirmation", status: "accepted",
      sourceRunId: planning!.id, resolvedByUserId: actor.id,
      result: { version: 1, outcome: "accepted" },
      payload: {
        version: 1, prompt: "Approve plan", implementationHandoff: { assigneeAgentId: agent!.id, projectId: null },
        target: { type: "issue_document", issueId: issue!.id, key: "plan", documentId: plan!.id,
          revisionId: published.planRevisionId!, revisionNumber: plan!.latestRevisionNumber },
      },
    }).returning();
    await linkCommunicationHandoff(db, {
      companyId, issueId: issue!.id, planRevisionId: published.planRevisionId!,
      sourceRunId: planning!.id, interactionId: handoff!.id,
    });
    const [execution] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent!.id, scopeKind: "issue", issueId: issue!.id, status: "running",
    }).returning();
    const binding = {
      companyId, issueId: issue!.id, agentId: agent!.id, runId: execution!.id,
      interactionId: handoff!.id, planRevisionId: published.planRevisionId!,
      policyRevision: 1, sourceRevision: input.sourceRevision, effectivePolicyRevision: effective.policyRevision,
    };
    await expect(hasCommunicationExecutionAuthority(db, binding)).resolves.toBe(false);
    await db.update(issues).set({ checkoutRunId: execution!.id, executionRunId: execution!.id }).where(eq(issues.id, issue!.id));
    await expect(hasCommunicationExecutionAuthority(db, binding)).resolves.toBe(true);
    await expect(hasCommunicationExecutionAuthority(db, { ...binding, companyId: randomUUID() })).resolves.toBe(false);
    await db.update(documents).set({ latestRevisionId: current.planRevisionId }).where(eq(documents.id, plan!.id));
    await expect(hasCommunicationExecutionAuthority(db, binding)).resolves.toBe(false);
    await db.update(documents).set({ latestRevisionId: published.planRevisionId }).where(eq(documents.id, plan!.id));
    await service.savePolicy({
      companyId, scope: { type: "role", id: agent!.role }, baseRevision: 0, actor,
      dictionary: [], policy: { ...defaultCommunicationPolicy, mode: "observe" },
    });
    await expect(service.resolvePolicy(companyId, { role: agent!.role })).resolves.toMatchObject({ policy: { mode: "enforce" } });
    await expect(hasCommunicationExecutionAuthority(db, binding)).resolves.toBe(false);
  });

  it("permits only the planning writes on the signed issue", () => {
    const issueId = randomUUID();
    const base = `/api/issues/${issueId}`;
    expect(isPlanningRequestAllowed(issueId, "GET", base, null)).toBe(true);
    expect(isPlanningRequestAllowed(issueId, "PUT", `${base}/documents/plan`, null)).toBe(true);
    expect(isPlanningRequestAllowed(issueId, "PUT", `${base}/communication/contract`, null)).toBe(true);
    expect(isPlanningRequestAllowed(issueId, "POST", `${base}/interactions`, {
      kind: "request_confirmation", payload: { implementationHandoff: { assigneeAgentId: randomUUID() } },
    })).toBe(true);
    expect(isPlanningRequestAllowed(issueId, "POST", `${base}/interactions`, { kind: "request_confirmation" })).toBe(false);
    expect(isPlanningRequestAllowed(issueId, "PATCH", base, null)).toBe(false);
    expect(isPlanningRequestAllowed(issueId, "PUT", `/api/issues/${randomUUID()}/documents/plan`, null)).toBe(false);
  });

  it("rejects foreign outbox reports and deletes the company's communication data only", async () => {
    const companyId = await createCompany();
    const foreignId = await createCompany();
    const current = await createIssueWithPlan(companyId);
    const communication = createCommunication(db);
    for (const id of [companyId, foreignId]) {
      await communication.savePolicy({
        companyId: id, scope: { type: "company", id }, actor, baseRevision: 0,
        policy: defaultCommunicationPolicy, dictionary: [],
      });
    }
    await communication.saveContract({
      companyId, ...current, sourceRevision: "source-v1", policyRevision: 1, baseRevision: 0, actor,
      authorRunId: null, handoffInteractionId: null, idempotencyKey: "plan", body, facts,
    });
    const [report] = await db.insert(communicationReports).values({
      companyId, subjectKind: "issue", subjectId: current.issueId, audienceHash: "audience",
      logicalResponseId: "response", revision: 1, kind: "plan", templateVersion: 1, contentHash: "hash",
      idempotencyKey: "report", summaryText: "Summary",
      inputChunksJson: {
        version: 1, title: "Title", status: "Ready", summary: "Summary",
        chunks: [{ blocks: [{ type: "paragraph", blockId: "body", text: "Body" }] }],
      },
    }).returning();
    const delivery = { reportId: report!.id, channel: "board", recipientScope: "issue", dedupKey: "report-1" };
    await expect(db.insert(communicationDeliveryOutbox).values({ ...delivery, companyId: foreignId }))
      .rejects.toThrow();
    await db.insert(communicationDeliveryOutbox).values({ ...delivery, companyId });
    expect(await deleteCompany(db, companyId)).toMatchObject({ id: companyId });
    expect(await db.select().from(communicationDeliveryOutbox).where(eq(communicationDeliveryOutbox.companyId, companyId))).toEqual([]);
    expect(await db.select().from(communicationReports).where(eq(communicationReports.companyId, companyId))).toEqual([]);
    expect(await db.select().from(workContractHeads).where(eq(workContractHeads.companyId, companyId))).toEqual([]);
    expect(await db.select().from(workContracts).where(eq(workContracts.companyId, companyId))).toEqual([]);
    expect(await db.select().from(communicationPolicies).where(eq(communicationPolicies.companyId, companyId))).toEqual([]);
    expect(await communication.readCompanyPolicy(foreignId)).toMatchObject({ revision: 1 });
  });
});

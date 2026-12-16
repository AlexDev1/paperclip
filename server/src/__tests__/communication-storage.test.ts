import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, communicationDeliveryOutbox, communicationPolicies, communicationReports, companies, createDb,
  documentRevisions, documents, issueDocuments, issues, projects, type Db,
} from "@paperclipai/db";
import { applyCommunicationTaskPreferences, defaultCommunicationPolicy, type CommunicationFacts } from "@paperclipai/shared";
import { createCommunication, issueCommunicationDecision } from "../modules/communication/index.js";
import { deleteCompany } from "../services/company-deletion.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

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
      "../../../packages/db/src/migrations/0521_foamy_lockheed.sql", import.meta.url,
    ), "utf8");

    await db.transaction(async (tx) => {
      // The generated migration only adds these tables. Remove them in the
      // disposable database to recreate the previous schema with existing data.
      await tx.execute(sql`drop table communication_delivery_outbox, communication_reports,
        communication_policies`);
      await tx.execute(sql`alter table issues drop column communication_preferences`);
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

  it("keeps observe passive under stricter project and role policies", async () => {
    const companyId = await createCompany();
    const [project] = await db.insert(projects).values({ companyId, name: "Project" }).returning();
    const communication = createCommunication(db);
    const policy = { ...defaultCommunicationPolicy, mode: "enforce" } as const;
    const input = { companyId, baseRevision: 0, actor, dictionary: [] };
    await communication.savePolicy({ ...input, scope: { type: "project", id: project.id }, policy });
    await communication.savePolicy({ ...input, scope: { type: "role", id: "engineer" }, policy });
    const resolve = () => communication.resolvePolicy(companyId, { projectId: project.id, role: "engineer" });
    expect(await resolve()).toMatchObject({ policy: { mode: "off" }, inheritance: { project: null, role: null } });
    await communication.savePolicy({ ...input, scope: { type: "company", id: companyId },
      policy: { ...policy, mode: "observe" } });
    expect(await resolve()).toMatchObject({ policy: { mode: "observe" }, inheritance: { project: 1, role: 1 } });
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
    expect(await db.select().from(communicationPolicies).where(eq(communicationPolicies.companyId, companyId))).toEqual([]);
    expect(await communication.readCompanyPolicy(foreignId)).toMatchObject({ revision: 1 });
  });
});

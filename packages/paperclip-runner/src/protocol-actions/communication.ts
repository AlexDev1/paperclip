const activeModes = ["standard", "ask", "planning"] as const;
const reportModes = ["standard", "ask"] as const;
const objectValue = { type: "object", additionalProperties: true } as const;
const retryKey = { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,128}$", description: "Caller-stable retry key." } as const;
const revision = { type: "integer", minimum: 0, maximum: 2147483646 } as const;
const reportId = { type: "string", description: "Report ID returned by submit_report.", minLength: 36, maxLength: 36 } as const;

function action<Id extends `communication.${string}`>(
  id: Id,
  order: number,
  title: string,
  description: string,
  schema: { readonly properties: Readonly<Record<string, unknown>>; readonly required: readonly string[] },
  input: Readonly<Record<string, unknown>>,
  write = false,
  modes: typeof activeModes | typeof reportModes = activeModes,
) {
  const sideEffectClass = write ? "task_write" as const : "read" as const;
  const idempotency = write ? "required" as const : "none" as const;
  const { idempotencyKey: key, ...scenarioInput } = input;
  const { idempotencyKey: _retryKeyProperty, ...scenarioProperties } = schema.properties;
  const scenarioCall = {
    operationId: id, input: scenarioInput, ...(typeof key === "string" ? { idempotencyKey: key } : {}),
  };
  const inputSchema = { type: "object", ...schema, additionalProperties: false } as const;
  return {
    id,
    canonical: {
      operationId: id, surfaces: ["live", "scenario"], placement: "always_agent_tool", optionalGroup: null,
      requiredClaims: [], taskModes: modes, sideEffectClass, idempotency, disabledByDefault: false,
      realBindingStatus: "live_codex", realServiceBinding: "run_bound_communication",
      prpEvidence: "Run-bound task operation and its tool-result event.", prpBindingStatus: "bound",
      legacyAliases: [],
    },
    documentation: { title, description, note: null },
    examples: { call: { operationId: id, input }, scenarioCall, success: { ok: true, operationId: id, result: {} } },
    live: { order, descriptor: {
      schema: "paperclip.semantic-tool.v1", operationId: id, version: 1, title, description,
      exposure: "always", requiredClaims: [], allowedModes: modes, inputSchema, outputSchema: objectValue,
    } },
    scenario: {
      order,
      successExample: {
        schema: "paperclip.capability.tool-result.v1", ok: true, operationId: id,
        operationResultId: "example-result", value: {}, commandResult: null, authorization: {},
      },
      descriptor: {
        operationId: id, version: 1, title, description,
        inputSchema: { ...inputSchema, properties: scenarioProperties, required: schema.required.filter((name) => name !== "idempotencyKey") },
        outputSchema: objectValue, disposition: "always_agent_tool", optionalGroup: null,
        requiredClaims: [], taskModes: modes, sideEffectClass, idempotency, redaction: [],
        mockCommandMapping: { kind: "mock_extension", extension: id },
      },
    },
  } as const;
}

export const communicationReadAction = action("communication.read", 210, "Read communication policy",
  "Read the active task or conversation policy, current contract, plan revision and available reports.",
  { properties: {}, required: [] }, {});

export const communicationSubmitPlanAction = action("communication.submitPlan", 211, "Publish work contract",
  "Publish the active task's structured contract and plan. Follow the existing implementation handoff when approval is required.",
  { properties: { idempotencyKey: retryKey, baseContractRevision: revision,
    basePlanRevisionId: { type: ["string", "null"] },
    contract: { ...objectValue, description: "Work contract v1 with version, objective, constraints, steps, criteria, rollback and terms. Each step has id, owner, action, target, dependsOn, expected and onFailure. Each criterion has id, step, check and proof." },
    facts: { ...objectValue, description: "Include booleans multiComponent, dependency, uncertainty, verification, transition, askVisual and askHtml. Include risk, floor, comparison, chars and sections. phaseFloor is optional." },
  }, required: ["idempotencyKey", "baseContractRevision", "basePlanRevisionId", "contract", "facts"] },
  { idempotencyKey: "plan-v1", baseContractRevision: 0, basePlanRevisionId: null, contract: {
    version: 1, objective: "Verify the task", constraints: [], terms: [], rollback: "No changes are needed.",
    steps: [{ id: "S1", owner: "Agent", action: "VERIFY", target: "Task behavior", dependsOn: [],
      expected: "The scenario passes", onFailure: "STOP" }],
    criteria: [{ id: "C1", step: "S1", check: "Run the focused test", proof: "Test result" }],
  }, facts: {
    multiComponent: false, dependency: false, uncertainty: false, verification: false, transition: false,
    risk: "normal", floor: "simple", comparison: "none", chars: 140, sections: 1, askVisual: false, askHtml: false,
  } }, true);

export const communicationSubmitReportAction = action("communication.submitReport", 212, "Submit a structured report",
  "Queue an active-task report for HTML rendering from typed content blocks. Raw HTML is rejected.",
  { properties: {
    idempotencyKey: retryKey, logicalResponseId: { type: "string", minLength: 1, maxLength: 128 },
    baseRevision: revision, contractRevision: { type: ["integer", "null"], minimum: 1 },
    kind: { type: "string", enum: ["plan", "progress", "final"] },
    payload: {
      type: "object", additionalProperties: false, required: ["version", "title", "status", "summary", "chunks"],
      properties: { version: { const: 1 }, title: { type: "string" }, status: { type: "string" }, summary: { type: "string" },
        chunks: { type: "array", minItems: 1, maxItems: 100, items: {
          type: "object", additionalProperties: false, required: ["blocks"],
          properties: { heading: { type: "string" }, blocks: { type: "array", minItems: 1, maxItems: 256, items: {
            ...objectValue, required: ["blockId", "type"],
            properties: { blockId: { type: "string" }, type: { enum: [
              "paragraph", "steps", "code", "source", "decision", "risk", "evidence", "graph", "series", "attachment",
            ] } },
          } } },
        } },
      },
    },
  }, required: ["idempotencyKey", "logicalResponseId", "baseRevision", "contractRevision", "kind", "payload"] },
  { idempotencyKey: "final-v1", logicalResponseId: "final", baseRevision: 0, contractRevision: null, kind: "final",
    payload: { version: 1, title: "Result", status: "Complete", summary: "Checks passed.",
      chunks: [{ blocks: [{ blockId: "checks", type: "paragraph", text: "Relevant tests passed." }] }] } }, true, reportModes);

export const communicationReportStatusAction = action("communication.reportStatus", 213, "Read report status",
  "Read the status and links of a report on the active task or conversation.",
  { properties: { reportId }, required: ["reportId"] }, { reportId: "00000000-0000-4000-8000-000000000001" });

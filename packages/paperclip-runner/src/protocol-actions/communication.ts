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
  "Read the active task or conversation presentation policy and available reports.",
  { properties: {}, required: [] }, {});

export const communicationSubmitReportAction = action("communication.submitReport", 212, "Submit a structured report",
  "Queue an active-task report for HTML rendering from typed content blocks. Raw HTML is rejected.",
  { properties: {
    idempotencyKey: retryKey, logicalResponseId: { type: "string", minLength: 1, maxLength: 128 },
    baseRevision: revision,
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
  }, required: ["idempotencyKey", "logicalResponseId", "baseRevision", "kind", "payload"] },
  { idempotencyKey: "final-v1", logicalResponseId: "final", baseRevision: 0, kind: "final",
    payload: { version: 1, title: "Result", status: "Complete", summary: "Checks passed.",
      chunks: [{ blocks: [{ blockId: "checks", type: "paragraph", text: "Relevant tests passed." }] }] } }, true, reportModes);

export const communicationReportStatusAction = action("communication.reportStatus", 213, "Read report status",
  "Read the status and links of a report on the active task or conversation.",
  { properties: { reportId }, required: ["reportId"] }, { reportId: "00000000-0000-4000-8000-000000000001" });

import { randomUUID } from "node:crypto";
import type { Response } from "express";
import { communicationDictionarySchema, communicationPolicyV1Schema } from "@paperclipai/shared";
import { z } from "zod";
import { CommunicationFailure } from "../modules/communication/index.js";

export const communicationScopeSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("company"), id: z.string().guid() }),
  z.strictObject({ type: z.literal("project"), id: z.string().guid() }),
  z.strictObject({ type: z.literal("role"), id: z.string().min(1).max(50) }),
]);

export const communicationPolicyWriteSchema = z.strictObject({
  policy: communicationPolicyV1Schema,
  dictionary: communicationDictionarySchema.default([]),
  scope: communicationScopeSchema.optional(),
});

const statusByCode = {
  policy_denied: 403, subject_not_found: 404, revision_conflict: 409, key_reused: 409,
  payload_too_large: 413, invalid_contract: 422, missing_visual: 422, rate_limited: 429, renderer_unavailable: 503,
};

export function communicationError(res: Response, error: unknown) {
  if (error instanceof z.ZodError) {
    res.status(422).json({
      code: "invalid_contract", message: "Invalid communication input", fieldPath: error.issues[0]?.path.join("."),
      retryable: false, correlationId: randomUUID(),
    });
    return;
  }
  if (!(error instanceof CommunicationFailure)) throw error;
  const status = statusByCode[error.code];
  res.status(status).json({
    code: error.code, message: error.message, retryable: status >= 500 || status === 429,
    correlationId: randomUUID(),
  });
}

export function communicationRevisionHeader(value: string | undefined) {
  const revision = value?.match(/^"(0|[1-9][0-9]{0,9})"$/)?.[1];
  if (!revision || Number(revision) >= 2_147_483_647) {
    throw new CommunicationFailure("invalid_contract", 'If-Match must contain a quoted revision, such as "0"');
  }
  return Number(revision);
}

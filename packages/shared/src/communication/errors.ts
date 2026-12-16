import { z } from "zod";

export const communicationErrorStatus = {
  policy_denied: 403,
  subject_not_found: 404,
  revision_conflict: 409,
  key_reused: 409,
  payload_too_large: 413,
  invalid_contract: 422,
  missing_visual: 422,
  rate_limited: 429,
  renderer_unavailable: 503,
} as const;

export const communicationErrorCodeSchema = z.enum([
  "policy_denied", "subject_not_found", "revision_conflict", "key_reused", "payload_too_large",
  "invalid_contract", "missing_visual", "rate_limited", "renderer_unavailable",
]);

export const communicationErrorSchema = z.strictObject({
  code: communicationErrorCodeSchema,
  message: z.string(),
  fieldPath: z.string().optional(),
  retryable: z.boolean(),
  correlationId: z.string().min(1),
});

export type CommunicationErrorCode = z.infer<typeof communicationErrorCodeSchema>;

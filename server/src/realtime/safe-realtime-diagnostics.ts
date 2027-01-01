const diagnosticCategories = {
  live_events_ws: [
    "upgrade_rejection_failed",
    "session_revalidation_failed",
    "session_verification_failed",
    "session_upgrade_verification_failed",
    "task_toast_eligibility_failed",
    "event_authorization_failed",
    "client_socket_error",
    "upgrade_socket_error",
    "upgrade_authorization_failed",
  ],
  activity_toast_identity: [
    "steered_comment_identity_lookup_failed",
    "task_toast_identifier_lookup_failed",
    "notification_content_redaction_failed",
  ],
} as const;

type RealtimeDiagnosticHandler = keyof typeof diagnosticCategories;
type RealtimeDiagnosticCategory<Handler extends RealtimeDiagnosticHandler> =
  (typeof diagnosticCategories)[Handler][number];

export function safeRealtimeDiagnostics<Handler extends RealtimeDiagnosticHandler>(
  handler: Handler,
  diagnosticCategory: RealtimeDiagnosticCategory<Handler>,
  context?: { companyId?: string; issueId?: string },
) {
  return {
    handler,
    diagnosticCategory,
    ...(context?.companyId ? { companyId: context.companyId } : {}),
    ...(context?.issueId ? { issueId: context.issueId } : {}),
  };
}

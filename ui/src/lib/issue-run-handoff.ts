/** A run cancellation caused by reassignment does not identify the new assignee. */
export function issueRunHandoffLabel(status: string, errorCode: string | null | undefined): string | null {
  return status === "cancelled" && (errorCode === "issue_reassigned" || errorCode === "issue_assignee_changed")
    ? "Assignee changed"
    : null;
}

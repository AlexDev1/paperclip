/** The signed planning token authorizes only these HTTP actions in addition to
 * the ordinary company, issue and run checks on the destination routes. */
export function isPlanningRequestAllowed(
  issueId: string, method: string, path: string, body: unknown,
) {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return path.startsWith("/api/");
  }
  const issuePath = `/api/issues/${issueId}`;
  if (method === "PUT") {
    return path === `${issuePath}/documents/plan` || path === `${issuePath}/communication/contract`;
  }
  if (method !== "POST" || path !== `${issuePath}/interactions` || typeof body !== "object" || !body) return false;
  const interaction = body as { kind?: unknown; payload?: { implementationHandoff?: unknown } };
  return interaction.kind === "request_confirmation" && Boolean(interaction.payload?.implementationHandoff);
}

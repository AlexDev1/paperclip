import type { RequestHandler } from "express";

const TASK_EDIT_FIELDS = new Set(["title", "description", "comment", "commentClientRequestId"]);
const TEXT_COMMENT_FIELDS = new Set(["body", "clientRequestId"]);

function hasOnlyFields(body: unknown, fields: Set<string>) {
  return Boolean(
    body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.keys(body).every((key) => fields.has(key)),
  );
}

/** Applies only to the browser aliases registered on issue mutation routes. */
export function browserIssueMutationGuard(): RequestHandler {
  return (req, res, next) => {
    const path = req.path.toLowerCase();
    if (!path.startsWith("/browser/")) {
      next();
      return;
    }

    if (
      req.actor.type !== "board" ||
      !["session", "cloud_tenant"].includes(req.actor.source ?? "") ||
      !req.actor.userId
    ) {
      res.status(403).json({ error: "Browser session required" });
      return;
    }

    if (Object.keys(req.query).length > 0) {
      res.status(403).json({ error: "Browser mutation query parameters are not allowed" });
      return;
    }

    if (req.method === "PATCH" && path.startsWith("/browser/issues/")) {
      if (!hasOnlyFields(req.body, TASK_EDIT_FIELDS)) {
        res.status(400).json({ error: "Browser task edits accept title, description, and plain text comments only" });
        return;
      }
      res.locals.browserIssueMutation = true;
      next();
      return;
    }

    if (req.method === "POST" && /^\/browser\/issues\/[^/]+\/comments$/i.test(req.path)) {
      if (!hasOnlyFields(req.body, TEXT_COMMENT_FIELDS) || typeof req.body.body !== "string") {
        res.status(400).json({ error: "Browser comments accept plain text only" });
        return;
      }
      res.locals.browserIssueMutation = true;
      next();
      return;
    }

    res.status(403).json({ error: "Browser mutation route is not available" });
  };
}

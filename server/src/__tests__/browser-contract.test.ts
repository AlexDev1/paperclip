import { describe, expect, it, vi } from "vitest";
import express, { Router } from "express";
import request from "supertest";
import type { Db } from "@paperclipai/db";
import { browserHealthRoutes } from "../routes/health.js";
import { authRoutes } from "../routes/auth.js";
import { browserIssueMutationGuard } from "../middleware/browser-issue-contract.js";

vi.mock("../services/board-auth.js", () => ({
  boardAuthService: () => ({
    resolveBoardAccess: async () => ({
      user: { id: "user-1", email: "user@example.com", name: "User" },
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
    }),
  }),
}));

const emptyDb = {} as Db;

describe("browser-only health contract", () => {
  it("returns only readiness and deployment mode", async () => {
    const app = express();
    app.use("/api/browser", browserHealthRoutes({ deploymentMode: "authenticated" }));

    const response = await request(app).get("/api/browser/health");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: expect.stringMatching(/^(ok|starting)$/), deploymentMode: "authenticated" });
  });

  it("rejects query parameters and non-GET methods", async () => {
    const app = express();
    app.use("/api/browser", browserHealthRoutes({ deploymentMode: "authenticated" }));

    await request(app).get("/api/browser/health?detail=1").expect(403);
    await request(app).head("/api/browser/health").expect(403);
  });
});

describe("browser UI capability contract", () => {
  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api/auth", authRoutes(emptyDb));
    return app;
  }

  it("returns current membership for an authenticated browser session", async () => {
    const response = await request(appFor({
      type: "board", userId: "user-1", source: "session", companyIds: ["company-1"], isInstanceAdmin: false,
    })).get("/api/auth/ui-capabilities");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      user: { id: "user-1", email: "user@example.com", name: "User" },
      userId: "user-1",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "owner", status: "active" }],
      source: "session",
      keyId: null,
    });
  });

  it.each(["board_key", "local_implicit"] as const)("refuses %s machine or implicit authentication", async (source) => {
    await request(appFor({
      type: "board", userId: "user-1", source, companyIds: ["company-1"], isInstanceAdmin: true,
    })).get("/api/auth/ui-capabilities").expect(403);
  });
});

describe("browser issue mutation route guard", () => {
  function appFor(source: "session" | "board_key") {
    const app = express();
    const api = Router();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "user-1", source, companyIds: ["company-1"] };
      next();
    });
    const write = (_req: express.Request, res: express.Response) => res.status(204).end();
    api.patch(["/issues/:id", "/browser/issues/:id"], browserIssueMutationGuard(), write);
    api.post(["/issues/:id/comments", "/browser/issues/:id/comments"], browserIssueMutationGuard(), write);
    app.use("/api", api);
    return app;
  }

  it.each([
    ["PATCH", "/api/browser/issues/one", { title: "Allowed" }],
    ["PATCH", "/api/BROWSER/issues/one", { title: "Allowed" }],
    ["POST", "/api/browser/issues/one/comments", { body: "Allowed" }],
    ["POST", "/api/BROWSER/issues/one/comments", { body: "Allowed" }],
  ] as const)("accepts session writes for router match %s %s", async (method, path, body) => {
    const app = appFor("session");
    await (method === "PATCH" ? request(app).patch(path) : request(app).post(path)).send(body).expect(204);
  });

  it.each([
    ["PATCH", "/api/browser/issues/one", { title: "Not allowed" }],
    ["PATCH", "/api/BROWSER/issues/one", { title: "Not allowed" }],
    ["POST", "/api/browser/issues/one/comments", { body: "Not allowed" }],
    ["POST", "/api/BROWSER/issues/one/comments", { body: "Not allowed" }],
  ] as const)("rejects machine auth for router match %s %s", async (method, path, body) => {
    const app = appFor("board_key");
    await (method === "PATCH" ? request(app).patch(path) : request(app).post(path)).send(body).expect(403);
  });
});

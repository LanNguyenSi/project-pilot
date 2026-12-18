import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { csrfProtection } from "../src/middleware/csrf.js";

/**
 * MUTATION COVERAGE — csrf.ts has two guards:
 *
 *   Guard A (safe-method bypass): `if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next()`
 *   Guard B (header check):       `if (requested !== "XMLHttpRequest") return c.json({...}, 403)`
 *
 * Mutation A — remove the safe-method bypass:
 *   → GET/HEAD tests that expect 200 now receive 403. "GET bypasses" test kills it.
 *
 * Mutation B — remove or weaken the header check (e.g. change !== to ===, or delete the guard):
 *   → POST-without-header tests that expect 403 now receive 200. "POST without header" test kills it.
 */
function makeApp() {
  const app = new Hono();
  app.use("*", csrfProtection);
  app.get("/resource", (c) => c.json({ ok: true }));
  app.on("HEAD", "/resource", (c) => c.body(null));
  app.post("/resource", (c) => c.json({ ok: true }));
  app.put("/resource", (c) => c.json({ ok: true }));
  app.delete("/resource", (c) => c.json({ ok: true }));
  return app;
}

const app = makeApp();

describe("csrfProtection — safe methods bypass (Guard A)", () => {
  it("GET bypasses CSRF check, no header needed → 200", async () => {
    const res = await app.request("/resource", { method: "GET" });
    expect(res.status).toBe(200);
  });

  it("HEAD bypasses CSRF check, no header needed → 200", async () => {
    const res = await app.request("/resource", { method: "HEAD" });
    // HEAD returns no body; status should still be 200
    expect(res.status).toBe(200);
  });

  it("GET with X-Requested-With present still passes (header is optional for safe methods) → 200", async () => {
    const res = await app.request("/resource", {
      method: "GET",
      headers: { "x-requested-with": "XMLHttpRequest" },
    });
    expect(res.status).toBe(200);
  });
});

describe("csrfProtection — unsafe methods without correct header (Guard B enforcement)", () => {
  it("POST without X-Requested-With → 403 with error:csrf_failed", async () => {
    const res = await app.request("/resource", { method: "POST" });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("csrf_failed");
    expect(body.message).toMatch(/X-Requested-With/i);
  });

  it("PUT without X-Requested-With → 403", async () => {
    const res = await app.request("/resource", { method: "PUT" });
    expect(res.status).toBe(403);
  });

  it("DELETE without X-Requested-With → 403", async () => {
    const res = await app.request("/resource", { method: "DELETE" });
    expect(res.status).toBe(403);
  });

  it("POST with wrong X-Requested-With value ('fetch') → 403 (exact match required)", async () => {
    const res = await app.request("/resource", {
      method: "POST",
      headers: { "x-requested-with": "fetch" },
    });
    expect(res.status).toBe(403);
  });

  it("POST with empty X-Requested-With → 403", async () => {
    const res = await app.request("/resource", {
      method: "POST",
      headers: { "x-requested-with": "" },
    });
    expect(res.status).toBe(403);
  });

  it("POST with XMLHttpRequest in wrong case → 403 (case-sensitive match)", async () => {
    const res = await app.request("/resource", {
      method: "POST",
      headers: { "x-requested-with": "xmlhttprequest" },
    });
    expect(res.status).toBe(403);
  });
});

describe("csrfProtection — unsafe methods with correct header (Guard B: allow through)", () => {
  it("POST with X-Requested-With: XMLHttpRequest → passes to next handler (200)", async () => {
    const res = await app.request("/resource", {
      method: "POST",
      headers: { "x-requested-with": "XMLHttpRequest" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
  });

  it("PUT with X-Requested-With: XMLHttpRequest → passes to next handler (200)", async () => {
    const res = await app.request("/resource", {
      method: "PUT",
      headers: { "x-requested-with": "XMLHttpRequest" },
    });
    expect(res.status).toBe(200);
  });

  it("DELETE with X-Requested-With: XMLHttpRequest → passes to next handler (200)", async () => {
    const res = await app.request("/resource", {
      method: "DELETE",
      headers: { "x-requested-with": "XMLHttpRequest" },
    });
    expect(res.status).toBe(200);
  });
});

/**
 * CSRF is applied to POST /api/auth/sessions/revoke-others only by the prefix
 * registration `app.use("/api/auth/*", csrfProtection)` in app.ts (the only
 * CSRF registration whose path covers /api/auth/*). The unit tests above test
 * the middleware against a toy app, so none of them can see that registration
 * being deleted; auth-routes.test.ts drives the bare `auth` route with
 * requireAuth mocked and no CSRF middleware mounted at all. This block drives
 * the real `app` so removing that one line turns these tests red.
 *
 * It reuses the mock set that makes the real app importable under test
 * (config, prisma, services/auth, rate-limit) exactly as body-limit.test.ts
 * does. The CSRF middleware and requireAuth are NOT mocked: requireAuth runs
 * for real and is fed an unexpired session through prisma.session.findUnique.
 */
vi.mock("../src/middleware/rate-limit.js", () => ({
  rateLimit: () => (_c: unknown, next: () => Promise<void>) => next(),
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), count: vi.fn() },
    session: { create: vi.fn(), deleteMany: vi.fn(), findUnique: vi.fn() },
    passwordReset: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    serviceCredential: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    DATABASE_URL: "postgresql://test",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    BACKEND_URL: "http://localhost:3001",
    PORT: 3001,
    PROJECT_FORGE_URL: "https://forge.test",
    AGENT_TASKS_URL: "https://agent-tasks.test",
    DEPLOY_PANEL_URL: "https://deploy-panel.test",
    ALLOW_FIRST_PASSWORD_ACCOUNT: false,
  },
  hasGitHubOAuthConfigured: false,
}));

vi.mock("../src/services/auth.js", () => ({
  registerUser: vi.fn(),
  loginUser: vi.fn(),
  generateSessionToken: vi.fn(),
  hashToken: vi.fn((t: string) => `hash_${t}`),
  hashPassword: vi.fn(),
  AuthError: class AuthError extends Error {
    code = "x";
  },
}));

import { app as realApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";

const mockSession = prisma.session as unknown as {
  findUnique: ReturnType<typeof vi.fn>;
  deleteMany: ReturnType<typeof vi.fn>;
};

const REVOKE_OTHERS = "/api/auth/sessions/revoke-others";
const SESSION_COOKIE = "session=sometoken";

describe("revoke-others is CSRF-protected through the real app (app.ts /api/auth/* registration)", () => {
  beforeEach(() => {
    mockSession.findUnique.mockReset();
    mockSession.deleteMany.mockReset();
    // An unexpired session, so requireAuth passes: the 403 below can only come
    // from CSRF, and the 200 case proves the path and session are valid.
    mockSession.findUnique.mockResolvedValue({
      id: "sess-current",
      userId: "u1",
      expiresAt: new Date(Date.now() + 60_000),
      user: { id: "u1", email: "u1@example.com", name: null },
    });
  });

  it("valid session, no X-Requested-With → 403 csrf_failed and no session is deleted", async () => {
    const res = await realApp.request(REVOKE_OTHERS, {
      method: "POST",
      headers: { Cookie: SESSION_COOKIE },
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("csrf_failed");
    expect(mockSession.deleteMany).not.toHaveBeenCalled();
  });

  it("same request with X-Requested-With: XMLHttpRequest → 200 { ok: true, revoked }", async () => {
    // Two deleteMany calls: expired cleanup then live revoke; `revoked` is the
    // count returned by the second call.
    mockSession.deleteMany
      .mockResolvedValueOnce({ count: 5 })
      .mockResolvedValueOnce({ count: 2 });
    const res = await realApp.request(REVOKE_OTHERS, {
      method: "POST",
      headers: { Cookie: SESSION_COOKIE, "x-requested-with": "XMLHttpRequest" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revoked: 2 });
    expect(mockSession.deleteMany).toHaveBeenCalledTimes(2);
  });
});

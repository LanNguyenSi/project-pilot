import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The REAL limiter runs here (unlike auth-routes.test.ts, which mocks it away);
// only the database, config and auth service are mocked.
vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    user: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), count: vi.fn() },
    session: { create: vi.fn(), deleteMany: vi.fn(), count: vi.fn() },
    passwordReset: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(async (ops: any[]) => ops),
  },
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    FRONTEND_URL: "http://localhost:3000",
    BACKEND_URL: "http://localhost:3001",
    ALLOW_FIRST_PASSWORD_ACCOUNT: false,
  },
  hasGitHubOAuthConfigured: false,
}));

vi.mock("../src/services/auth.js", () => ({
  registerUser: vi.fn(),
  loginUser: vi.fn(),
  generateSessionToken: vi.fn().mockReturnValue("cafebabecafebabecafebabecafebabecafebabecafebabecafebabecafebabe"),
  hashToken: vi.fn().mockImplementation((t: string) => `hash_${t}`),
  hashPassword: vi.fn().mockResolvedValue("$2b$12$fakehash"),
  AuthError: class AuthError extends Error {},
  RegistrationClosedError: class RegistrationClosedError extends Error {},
}));

vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: vi.fn(async (_c: any, next: any) => next()),
}));

import { auth } from "../src/routes/auth.js";
import { loginUser } from "../src/services/auth.js";
import { resetRateLimitStoreForTests, rateLimitStoreSizeForTests } from "../src/middleware/rate-limit.js";
import { knownDeviceCookieName, makeKnownDeviceValue, resetLoginFailureStoreForTests } from "../src/middleware/login-failure-lock.js";

const mockLoginUser = vi.mocked(loginUser);

const VICTIM = "victim@example.com";
const ATTACKER_IP = "198.51.100.10";
const OWNER_IP = "198.51.100.20";

function postFrom(ip: string, path: string, body: unknown, extraHeaders: Record<string, string> = {}) {
  return auth.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip, ...extraHeaders },
    body: JSON.stringify(body),
  });
}

describe("login and forgot-password count the identity bucket per email and client IP", () => {
  beforeEach(() => {
    resetRateLimitStoreForTests();
    resetLoginFailureStoreForTests();
    mockLoginUser.mockReset();
    mockLoginUser.mockRejectedValue(new Error("Invalid credentials"));
  });
  afterEach(() => {
    resetRateLimitStoreForTests();
    resetLoginFailureStoreForTests();
  });

  it("login: ten attempts for the victim's email from one address do not lock the victim out from another", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await postFrom(ATTACKER_IP, "/login", { email: VICTIM, password: "wrong-guess" });
      expect(res.status).toBe(401);
    }
    // The 11th from the attacker's address is limited.
    const limited = await postFrom(ATTACKER_IP, "/login", { email: VICTIM, password: "wrong-guess" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);

    // The account owner, from another address, still gets a normal answer from
    // the limiter's buckets. Ten failures also reach the per-email failure
    // lock, which a returning device passes with its known-device cookie (the
    // lock itself is covered in login-failure-lock.test.ts).
    mockLoginUser.mockResolvedValue({ id: "u1", email: VICTIM, name: "Victim" });
    const owner = await postFrom(OWNER_IP, "/login", { email: VICTIM, password: "right-password" }, {
      cookie: `${knownDeviceCookieName(VICTIM)}=${makeKnownDeviceValue(VICTIM)}`,
    });
    expect(owner.status).toBe(200);
  });

  it("login: a request without a usable email is limited by the IP bucket alone", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await auth.request("/login", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ATTACKER_IP },
        body: "{not json",
      });
      expect(res.status).toBe(400);
    }
    const res = await auth.request("/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ATTACKER_IP },
      body: "{not json",
    });
    expect(res.status).toBe(429);
    // Another address is unaffected.
    const other = await auth.request("/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": OWNER_IP },
      body: "{not json",
    });
    expect(other.status).toBe(400);
  });

  it("forgot-password: three requests for the victim's email from one address do not block another address", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await postFrom(ATTACKER_IP, "/forgot-password", { email: VICTIM });
      expect(res.status).toBe(200);
    }
    const limited = await postFrom(ATTACKER_IP, "/forgot-password", { email: VICTIM });
    expect(limited.status).toBe(429);

    const owner = await postFrom(OWNER_IP, "/forgot-password", { email: VICTIM });
    expect(owner.status).toBe(200);
    // Let the deferred issuance steps settle before the test ends.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  });

  it("forgot-password: emails differing only in case and surrounding space share one identity bucket", async () => {
    for (const email of ["a@example.com", "A@Example.com ", " a@EXAMPLE.com"]) {
      // Surrounding space fails the route's own email check (400) after the
      // limiter ran; only the limiter's bucket count matters here.
      const res = await postFrom(ATTACKER_IP, "/forgot-password", { email });
      expect(res.status).not.toBe(429);
    }
    // One IP bucket plus one identity bucket: normalisation happens before hashing.
    expect(rateLimitStoreSizeForTests()).toBe(2);
    // Let the deferred issuance steps settle before the test ends.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  });
});

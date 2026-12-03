import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";

// Neutralize rate limiting — it has its own test suite; here it would cause
// flaky 429s across repeated requests within the same in-memory store window.
vi.mock("../src/middleware/rate-limit.js", () => ({
  rateLimit: () => (_c: any, next: any) => next(),
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    user: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), count: vi.fn() },
    session: { create: vi.fn(), deleteMany: vi.fn(), count: vi.fn() },
    passwordReset: {
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
    },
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

// Mock the auth service to control token generation and hashing deterministically
// so we can assert exact DB call arguments without dealing with random values.
vi.mock("../src/services/auth.js", () => ({
  registerUser: vi.fn(),
  loginUser: vi.fn(),
  generateSessionToken: vi.fn().mockReturnValue("cafebabecafebabecafebabecafebabecafebabecafebabecafebabecafebabe"),
  hashToken: vi.fn().mockImplementation((t: string) => `hash_${t}`),
  hashPassword: vi.fn().mockResolvedValue("$2b$12$fakehashfakehashfakehashfakehashfakehashfakehash"),
  AuthError: class AuthError extends Error {
    code: string;
    constructor(msg: string, code: string) {
      super(msg);
      this.code = code;
    }
  },
  RegistrationClosedError: class RegistrationClosedError extends Error {
    code = "registration_closed";
  },
}));

// Mock requireAuth to a no-op so GET /me does not hit prisma.session
vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: vi.fn(async (c: any, next: any) => {
    c.set?.("userId", "mock-user-id");
    await next();
  }),
}));

import { prisma } from "../src/lib/prisma.js";
import {
  registerUser,
  loginUser,
  hashPassword,
  RegistrationClosedError,
} from "../src/services/auth.js";
import { auth } from "../src/routes/auth.js";
import { requireAuth } from "../src/middleware/auth.js";
import { PasswordPoolBusyError } from "../src/lib/password-pool/index.js";
import { config } from "../src/config/index.js";

// --- Typed mock refs ---

const mockPrismaUser = prisma.user as unknown as {
  findUnique: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
};
const mockPrismaSession = prisma.session as unknown as {
  create: ReturnType<typeof vi.fn>;
  deleteMany: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
};
const mockPasswordReset = (prisma as any).passwordReset as {
  findFirst: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  updateMany: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};
const mockTransaction = (prisma as any).$transaction as ReturnType<typeof vi.fn>;

const mockRegisterUser = vi.mocked(registerUser);
const mockLoginUser = vi.mocked(loginUser);
const mockHashPassword = vi.mocked(hashPassword);

// Fixed session token returned by the mocked generateSessionToken
const FIXED_TOKEN = "cafebabecafebabecafebabecafebabecafebabecafebabecafebabecafebabe";
const FIXED_TOKEN_HASH = `hash_${FIXED_TOKEN}`;

// --- Helpers ---

function postJson(path: string, body: unknown, cookieHeader?: string) {
  return auth.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    body: JSON.stringify(body),
  });
}

// ---

const mutableConfig = config as unknown as { ALLOW_FIRST_PASSWORD_ACCOUNT: boolean };

const CLOSED_BODY = {
  error: "registration_closed",
  message: "Password registration is closed. Sign in with GitHub.",
};

describe("POST /auth/register", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Bootstrap open and an empty User table unless a test says otherwise.
    mutableConfig.ALLOW_FIRST_PASSWORD_ACCOUNT = true;
    mockPrismaUser.count.mockResolvedValue(0);
  });

  it("bootstrap: returns 201 with {user}, sets an HttpOnly session cookie, and creates a session", async () => {
    mockRegisterUser.mockResolvedValue({
      id: "u1",
      email: "test@test.com",
      name: null,
      createdAt: new Date(),
    });
    mockPrismaSession.create.mockResolvedValue({});

    const res = await postJson("/register", {
      email: "test@test.com",
      password: "password123",
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { user: object };
    expect(body).toHaveProperty("user");

    const cookies = res.headers.getSetCookie?.() ?? [res.headers.get("Set-Cookie") ?? ""];
    const sessionCookie = cookies.find((c) => c.startsWith("session="));
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toMatch(/HttpOnly/i);
    // CSRF-relevant: the session cookie must be SameSite=Strict.
    expect(sessionCookie).toMatch(/SameSite=Strict/i);

    expect(mockPrismaSession.create).toHaveBeenCalledOnce();
    expect(mockPrismaSession.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tokenHash: FIXED_TOKEN_HASH, userId: "u1" }),
      }),
    );
  });

  it("refuses with 403 registration_closed when the bootstrap flag is off, without touching the database", async () => {
    mutableConfig.ALLOW_FIRST_PASSWORD_ACCOUNT = false;

    const res = await postJson("/register", {
      email: "test@test.com",
      password: "password123",
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(CLOSED_BODY);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(mockPrismaUser.count).not.toHaveBeenCalled();
    expect(mockRegisterUser).not.toHaveBeenCalled();
    expect(mockPrismaSession.create).not.toHaveBeenCalled();
  });

  it("refuses with 403 registration_closed when the flag is on but a user already exists", async () => {
    mockPrismaUser.count.mockResolvedValue(1);

    const res = await postJson("/register", {
      email: "test@test.com",
      password: "password123",
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(CLOSED_BODY);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(mockRegisterUser).not.toHaveBeenCalled();
    expect(mockPrismaSession.create).not.toHaveBeenCalled();
  });

  it("maps a registration lost inside the transaction to the identical 403 body, with no cookie and no session", async () => {
    // The middleware saw an empty table; the service finds a user once it holds the lock.
    mockRegisterUser.mockRejectedValue(new RegistrationClosedError());

    const res = await postJson("/register", { email: "test@test.com", password: "password123" });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(CLOSED_BODY);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(mockPrismaSession.create).not.toHaveBeenCalled();
  });

  it("keeps 400 registration_failed for an ordinary failure that is not the closed error", async () => {
    mockRegisterUser.mockRejectedValue(Object.assign(new Error("dup"), { code: "registration_failed" }));

    const res = await postJson("/register", { email: "test@test.com", password: "password123" });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("registration_failed");
  });

  it("answers the same 403 body whether or not the email already has an account", async () => {
    mutableConfig.ALLOW_FIRST_PASSWORD_ACCOUNT = false;
    mockPrismaUser.findUnique.mockResolvedValue({ id: "taken", email: "taken@test.com" });
    const taken = await postJson("/register", { email: "taken@test.com", password: "password123" });
    mockPrismaUser.findUnique.mockResolvedValue(null);
    const free = await postJson("/register", { email: "free@test.com", password: "password123" });

    expect(taken.status).toBe(403);
    expect(free.status).toBe(403);
    expect(await taken.json()).toEqual(await free.json());
    expect(mockPrismaUser.findUnique).not.toHaveBeenCalled();
  });

  it("refuses before validating the body, so an invalid body gets 403 too", async () => {
    mutableConfig.ALLOW_FIRST_PASSWORD_ACCOUNT = false;
    const res = await postJson("/register", { password: "x" });
    expect(res.status).toBe(403);
  });

  it("returns 400 registration_failed when the service rejects the bootstrap account", async () => {
    mockRegisterUser.mockRejectedValue(new Error("boom"));
    const res = await postJson("/register", { email: "test@test.com", password: "password123" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("registration_failed");
    expect(mockPrismaSession.create).not.toHaveBeenCalled();
  });

  it("returns 400 when the password is too short (zod min 8)", async () => {
    const res = await postJson("/register", {
      email: "test@test.com",
      password: "short",
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 when the email is missing", async () => {
    const res = await postJson("/register", { password: "password123" });
    expect(res.status).toBe(400);
  });
});

describe("POST /auth/login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 200 and sets a session cookie on success", async () => {
    mockLoginUser.mockResolvedValue({ id: "u1", email: "test@test.com", name: "Test" });
    mockPrismaSession.create.mockResolvedValue({});

    const res = await postJson("/login", {
      email: "test@test.com",
      password: "password123",
    });

    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie?.() ?? [res.headers.get("Set-Cookie") ?? ""];
    const sessionCookie = cookies.find((c) => c.startsWith("session="));
    expect(sessionCookie).toBeDefined();
    // CSRF-relevant: the session cookie must be SameSite=Strict.
    expect(sessionCookie).toMatch(/SameSite=Strict/i);
  });

  it("returns 401 with error=invalid_credentials when the service throws", async () => {
    mockLoginUser.mockRejectedValue(new Error("Invalid credentials"));

    const res = await postJson("/login", {
      email: "test@test.com",
      password: "wrong",
    });

    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_credentials");
  });
});

describe("POST /auth/logout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes the session and clears the cookie when a session cookie is present", async () => {
    mockPrismaSession.deleteMany.mockResolvedValue({ count: 1 });

    const res = await postJson("/logout", {}, `session=${FIXED_TOKEN}`);

    expect(res.status).toBe(200);
    // hashToken is called with the cookie value, then deleteMany is called with the hash
    expect(mockPrismaSession.deleteMany).toHaveBeenCalledWith({
      where: { tokenHash: FIXED_TOKEN_HASH },
    });
    // Cookie is cleared
    const cookies = res.headers.getSetCookie?.() ?? [res.headers.get("Set-Cookie") ?? ""];
    const sessionCookie = cookies.find((c) => c.startsWith("session="));
    expect(sessionCookie).toMatch(/session=;|session=\s*;|Max-Age=0/i);
  });

  it("returns 200 without calling deleteMany when no session cookie is present", async () => {
    const res = await postJson("/logout", {});

    expect(res.status).toBe(200);
    expect(mockPrismaSession.deleteMany).not.toHaveBeenCalled();
  });
});

const mockRequireAuth = vi.mocked(requireAuth);
const deny = async (c: any) => c.json({ error: "unauthorized", message: "Not authenticated" }, 401);

describe("GET /auth/sessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 401 and counts nothing without a valid session", async () => {
    mockRequireAuth.mockImplementationOnce(deny as any);
    const res = await auth.request("/sessions");
    expect(res.status).toBe(401);
    expect(mockPrismaSession.count).not.toHaveBeenCalled();
  });

  it("counts only unexpired sessions of the signed-in user", async () => {
    mockPrismaSession.count.mockResolvedValue(3);
    const before = Date.now();
    const res = await auth.request("/sessions", { headers: { Cookie: `session=${FIXED_TOKEN}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ active: 3, current: true });
    const where = mockPrismaSession.count.mock.calls[0][0].where;
    expect(where.userId).toBe("mock-user-id");
    expect(where.expiresAt.gt).toBeInstanceOf(Date);
    expect(where.expiresAt.gt.getTime()).toBeGreaterThanOrEqual(before);
    expect(where.expiresAt.gt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});

describe("POST /auth/sessions/revoke-others", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 401 and deletes nothing without a valid session", async () => {
    mockRequireAuth.mockImplementationOnce(deny as any);
    const res = await postJson("/sessions/revoke-others", {}, `session=${FIXED_TOKEN}`);
    expect(res.status).toBe(401);
    expect(mockPrismaSession.deleteMany).not.toHaveBeenCalled();
  });

  it("deletes only other sessions of the same user; reports only the unexpired ones removed", async () => {
    mockPrismaSession.deleteMany.mockResolvedValueOnce({ count: 5 }).mockResolvedValueOnce({ count: 2 });
    const res = await postJson("/sessions/revoke-others", {}, `session=${FIXED_TOKEN}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revoked: 2 });
    expect(mockPrismaSession.deleteMany).toHaveBeenCalledTimes(2);
    const [expiredCall, liveCall] = mockPrismaSession.deleteMany.mock.calls.map((c) => c[0].where);
    expect(expiredCall.userId).toBe("mock-user-id");
    expect(expiredCall.tokenHash).toEqual({ not: FIXED_TOKEN_HASH });
    expect(expiredCall.expiresAt.lte).toBeInstanceOf(Date);
    expect(liveCall.userId).toBe("mock-user-id");
    expect(liveCall.tokenHash).toEqual({ not: FIXED_TOKEN_HASH });
    expect(liveCall.expiresAt.gt).toBeInstanceOf(Date);
    expect(liveCall.expiresAt.gt).toBe(expiredCall.expiresAt.lte);
  });

  it("keeps the session cookie (no Set-Cookie)", async () => {
    mockPrismaSession.deleteMany.mockResolvedValue({ count: 0 });
    const res = await postJson("/sessions/revoke-others", {}, `session=${FIXED_TOKEN}`);
    expect(await res.json()).toEqual({ ok: true, revoked: 0 });
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});

describe("POST /auth/forgot-password", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The handler defers every database call out of the request path, so tests
  // must flush the scheduled issuance step (a setImmediate plus its await
  // chain) before asserting on prisma calls. No fake timers here: they would
  // fake setImmediate too and the flush would never run it.
  const flushScheduled = async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  };

  it("unknown email: the deferred issuance step runs after the response and creates no token (enumeration-safe)", async () => {
    mockPrismaUser.findUnique.mockResolvedValue(null);

    const res = await postJson("/forgot-password", { email: "nobody@test.com" });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
    // The lookup is not part of the request path.
    expect(mockPrismaUser.findUnique).not.toHaveBeenCalled();

    await flushScheduled();

    // The issuance step ran for the unknown email too (same work as known),
    // found no account, so no token state changed.
    expect(mockPrismaUser.findUnique).toHaveBeenCalledWith({ where: { email: "nobody@test.com" } });
    expect(mockPasswordReset.updateMany).not.toHaveBeenCalled();
    expect(mockPasswordReset.create).not.toHaveBeenCalled();
  });

  it("responds before touching the database: no prisma call has happened when the response resolves", async () => {
    const userId = "u1";
    mockPrismaUser.findUnique.mockResolvedValue({ id: userId, email: "known@test.com" });
    mockPasswordReset.updateMany.mockResolvedValue({ count: 0 });
    mockPasswordReset.create.mockResolvedValue({});

    const res = await postJson("/forgot-password", { email: "known@test.com" });
    expect(res.status).toBe(200);
    await res.json();

    // Response first: the response is fully produced before any DB call, so
    // known and unknown emails pay the same zero DB calls inside the request.
    expect(mockPrismaUser.findUnique).not.toHaveBeenCalled();
    expect(mockPasswordReset.updateMany).not.toHaveBeenCalled();
    expect(mockPasswordReset.create).not.toHaveBeenCalled();

    await flushScheduled();

    // The scheduled work then runs: lookup, invalidation, creation.
    expect(mockPrismaUser.findUnique).toHaveBeenCalledOnce();
    expect(mockPasswordReset.create).toHaveBeenCalledOnce();
  });

  it("known email: after flushing, invalidates prior tokens and creates a new reset token with expiresAt ~1 hour out", async () => {
    const userId = "u1";
    mockPrismaUser.findUnique.mockResolvedValue({ id: userId, email: "known@test.com" });
    mockPasswordReset.updateMany.mockResolvedValue({ count: 0 });
    mockPasswordReset.create.mockResolvedValue({});

    const before = Date.now();
    const res = await postJson("/forgot-password", { email: "known@test.com" });
    expect(res.status).toBe(200);
    await flushScheduled();
    const after = Date.now();

    // Prior tokens must be invalidated
    expect(mockPasswordReset.updateMany).toHaveBeenCalledWith({
      where: { userId, usedAt: null },
      data: { usedAt: expect.any(Date) },
    });

    // New reset token created
    expect(mockPasswordReset.create).toHaveBeenCalledOnce();
    const createArg = mockPasswordReset.create.mock.calls[0][0] as {
      data: { tokenHash: string; userId: string; expiresAt: Date };
    };
    expect(createArg.data.userId).toBe(userId);
    expect(createArg.data.tokenHash).toBe(FIXED_TOKEN_HASH);

    // expiresAt should be approximately 1 hour from the time of the request
    const { expiresAt } = createArg.data;
    expect(expiresAt.getTime()).toBeGreaterThan(before + 59 * 60 * 1000);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(after + 61 * 60 * 1000);
  });

  it("an error inside the deferred issuance step is caught and logged, and does not change the response", async () => {
    mockPrismaUser.findUnique.mockRejectedValue(new Error("db down"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const res = await postJson("/forgot-password", { email: "known@test.com" });

      expect(res.status).toBe(200);
      expect(((await res.json()) as { ok: boolean }).ok).toBe(true);

      await flushScheduled();

      // The failure is logged through the existing logger (console.error) and
      // never surfaces in the response nor as an unhandled rejection.
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][1]).toBe("Error");
      expect(mockPasswordReset.create).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("the logged failure never contains the submitted email, only the error name and a Prisma code", async () => {
    const email = "secret.person@test.com";
    const err = Object.assign(new Error(`Invalid invocation: findUnique({ where: { email: "${email}" } })`), {
      name: "PrismaClientKnownRequestError",
      code: "P2024",
    });
    mockPrismaUser.findUnique.mockRejectedValue(err);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await postJson("/forgot-password", { email });
      await flushScheduled();

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = errorSpy.mock.calls[0];
      expect(logged).toContain("PrismaClientKnownRequestError");
      expect(logged).toContain("P2024");
      for (const arg of logged) {
        expect(typeof arg === "string" ? arg : JSON.stringify(arg)).not.toContain(email);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("POST /auth/reset-password", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("success: updates password, marks token used, kills all sessions via $transaction", async () => {
    const resetRow = {
      id: "reset1",
      userId: "u1",
      tokenHash: "hash_valid-token",
      usedAt: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    mockPasswordReset.findFirst.mockResolvedValue(resetRow);
    // The route reads the updated user's email from the transaction result.
    mockPrismaUser.update.mockResolvedValue({ id: "u1", email: "u1@example.com" });
    mockPasswordReset.update.mockResolvedValue({});
    mockPrismaSession.deleteMany.mockResolvedValue({ count: 3 });
    mockTransaction.mockImplementationOnce(async (ops: unknown[]) => Promise.all(ops));

    const res = await postJson("/reset-password", {
      token: "valid-token",
      password: "newpassword123",
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);

    // $transaction must have been called exactly once
    expect(mockTransaction).toHaveBeenCalledOnce();

    // All three ops are dispatched inside the transaction
    expect(mockPrismaUser.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { passwordHash: "$2b$12$fakehashfakehashfakehashfakehashfakehashfakehash" },
    });
    expect(mockPasswordReset.update).toHaveBeenCalledWith({
      where: { id: "reset1" },
      data: { usedAt: expect.any(Date) },
    });
    expect(mockPrismaSession.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1" } });
  });

  it("success: findFirst where-clause includes usedAt:null and expiresAt.gt for valid token path", async () => {
    const resetRow = {
      id: "reset1",
      userId: "u1",
      tokenHash: "hash_valid-token",
      usedAt: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    mockPasswordReset.findFirst.mockResolvedValue(resetRow);
    mockPrismaUser.update.mockResolvedValue({});
    mockPasswordReset.update.mockResolvedValue({});
    mockPrismaSession.deleteMany.mockResolvedValue({ count: 0 });

    await postJson("/reset-password", { token: "valid-token", password: "newpassword123" });

    const findArg = mockPasswordReset.findFirst.mock.calls[0][0] as {
      where: { tokenHash: string; usedAt: null; expiresAt: { gt: Date } };
    };
    expect(findArg.where.usedAt).toBeNull();
    expect(findArg.where.expiresAt).toBeDefined();
    expect(findArg.where.expiresAt.gt).toBeInstanceOf(Date);
    // Value, not just type: the gt bound must be ~now. A `new Date(0)` mutation
    // would keep the key present (passing a type-only check) yet disable expiry.
    expect(Math.abs(findArg.where.expiresAt.gt.getTime() - Date.now())).toBeLessThan(5000);
  });

  it("invalid/expired/used token: returns 400 invalid_token and runs NO transaction or user update", async () => {
    mockPasswordReset.findFirst.mockResolvedValue(null);

    const res = await postJson("/reset-password", {
      token: "expired-token",
      password: "newpassword123",
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("invalid_token");

    // No mutation must occur on invalid token
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockPrismaUser.update).not.toHaveBeenCalled();
  });

  it("invalid token: findFirst where-clause still includes usedAt:null and expiresAt.gt (filter integrity)", async () => {
    mockPasswordReset.findFirst.mockResolvedValue(null);

    await postJson("/reset-password", {
      token: "expired-token",
      password: "newpassword123",
    });

    // The handler must always apply both guards so a used/expired token cannot slip through.
    const findArg = mockPasswordReset.findFirst.mock.calls[0][0] as {
      where: { tokenHash: string; usedAt: null; expiresAt: { gt: Date } };
    };
    expect(findArg.where.usedAt).toBeNull();
    expect(findArg.where.expiresAt).toBeDefined();
    expect(findArg.where.expiresAt.gt).toBeInstanceOf(Date);
    // Value, not just type: the gt bound must be ~now. A `new Date(0)` mutation
    // would keep the key present (passing a type-only check) yet disable expiry.
    expect(Math.abs(findArg.where.expiresAt.gt.getTime() - Date.now())).toBeLessThan(5000);
  });

  it("timing-safety: hashPassword is called even when the token is invalid", async () => {
    // The route uses Promise.all([findFirst, hashPassword(...)]) to ensure the
    // password hash cost is paid regardless of token validity, preventing a
    // timing side-channel that would reveal whether a token exists.
    mockPasswordReset.findFirst.mockResolvedValue(null);

    await postJson("/reset-password", {
      token: "invalid-token",
      password: "newpassword123",
    });

    // hashPassword must be called on the invalid-token path
    expect(mockHashPassword).toHaveBeenCalledWith("newpassword123");
  });
});

// The password worker pool rejects at once when every worker is busy and the
// bounded queue is full; the routes answer that with one identical 503.
const BUSY_BODY = {
  error: "auth_busy",
  message: "Too many password checks. Please try again shortly.",
};

describe("password pool overload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("login: busy pool answers 503 auth_busy with Retry-After: 1, byte-identical for a known and an unknown email", async () => {
    mockLoginUser.mockRejectedValue(new PasswordPoolBusyError());

    const known = await postJson("/login", { email: "known@test.com", password: "password123" });
    const unknown = await postJson("/login", { email: "nobody@test.com", password: "password123" });

    const knownBody = await known.json();
    const unknownBody = await unknown.json();
    for (const res of [known, unknown]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("1");
    }
    expect(knownBody).toEqual(BUSY_BODY);
    expect(unknownBody).toEqual(knownBody);
  });

  it("login: a busy rejection is not a failed password, so eleven in a row never trip the failed-login lock", async () => {
    // The lock counts ten failures per email; if a busy rejection were
    // counted like a wrong password, one of these eleven would answer 429.
    mockLoginUser.mockRejectedValue(new PasswordPoolBusyError());
    for (let i = 0; i < 11; i++) {
      const res = await postJson("/login", { email: "locked@test.com", password: "password123" });
      expect([res.status, (await res.json() as { error: string }).error]).toEqual([503, "auth_busy"]);
    }
  });

  it("register: busy pool answers the same 503 body instead of 400 registration_failed", async () => {
    mutableConfig.ALLOW_FIRST_PASSWORD_ACCOUNT = true;
    mockPrismaUser.count.mockResolvedValue(0);
    mockRegisterUser.mockRejectedValue(new PasswordPoolBusyError());

    const res = await postJson("/register", { email: "test@test.com", password: "password123" });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(BUSY_BODY);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(mockPrismaSession.create).not.toHaveBeenCalled();
  });

  it("reset-password: busy pool answers the same 503 with a valid token, and still dispatches the lookup next to the hash", async () => {
    mockPasswordReset.findFirst.mockResolvedValue({ id: "reset1", userId: "u1" });
    mockHashPassword.mockRejectedValue(new PasswordPoolBusyError());

    const res = await postJson("/reset-password", {
      token: "valid-token",
      password: "newpassword123",
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(BUSY_BODY);
    expect(res.headers.get("Retry-After")).toBe("1");
    // The hash is dispatched together with the token lookup, so a busy pool
    // does not turn the endpoint into a token-validity oracle.
    expect(mockPasswordReset.findFirst).toHaveBeenCalledOnce();
    expect(mockHashPassword).toHaveBeenCalledWith("newpassword123");
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockPrismaUser.update).not.toHaveBeenCalled();
  });

  it("reset-password: busy pool answers the same 503 for an invalid token (no 400, so the answer cannot probe tokens)", async () => {
    mockPasswordReset.findFirst.mockResolvedValue(null);
    mockHashPassword.mockRejectedValue(new PasswordPoolBusyError());

    const res = await postJson("/reset-password", {
      token: "expired-token",
      password: "newpassword123",
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(BUSY_BODY);
  });

  it("all three endpoints answer the one shared 503 body and header", async () => {
    mockLoginUser.mockRejectedValue(new PasswordPoolBusyError());
    const login = await postJson("/login", { email: "known@test.com", password: "password123" });

    mutableConfig.ALLOW_FIRST_PASSWORD_ACCOUNT = true;
    mockPrismaUser.count.mockResolvedValue(0);
    mockRegisterUser.mockRejectedValue(new PasswordPoolBusyError());
    const register = await postJson("/register", { email: "test@test.com", password: "password123" });

    mockPasswordReset.findFirst.mockResolvedValue(null);
    mockHashPassword.mockRejectedValue(new PasswordPoolBusyError());
    const reset = await postJson("/reset-password", { token: "t", password: "newpassword123" });

    const answers = await Promise.all(
      [login, register, reset].map(async (res) => [res.status, res.headers.get("Retry-After"), await res.json()]),
    );
    for (const [status, retryAfter, body] of answers) {
      expect(status).toBe(503);
      expect(retryAfter).toBe("1");
      expect(body).toEqual(BUSY_BODY);
    }
  });
});

// Only a busy pool is the route's 503. A plain failure of the token lookup or
// of the hash is a server error: the route rethrows, so the mounted app's
// onError answers its generic 500 with no Retry-After and no auth_busy body.
// A fresh parent Hono with app.ts's generic onError branch stands in for the
// mounted app.
describe("POST /auth/reset-password unexpected errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const parent = new Hono();
  parent.onError((_err, c) => c.json({ error: "Internal server error" }, 500));
  parent.route("/auth", auth);

  function postReset(body: unknown) {
    return parent.request("/auth/reset-password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("token lookup rejects with a plain Error: generic 500 from onError, not 503 auth_busy", async () => {
    mockPasswordReset.findFirst.mockRejectedValue(new Error("prisma down"));
    mockHashPassword.mockResolvedValue("$2b$12$fakehashfakehashfakehashfakehashfakehashfakehash");

    const res = await postReset({ token: "t", password: "newpassword123" });

    expect(res.status).toBe(500);
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(await res.json()).toEqual({ error: "Internal server error" });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("the hash rejects with a plain Error: generic 500 from onError, not 503 auth_busy", async () => {
    mockPasswordReset.findFirst.mockResolvedValue({ id: "reset1", userId: "u1" });
    mockHashPassword.mockRejectedValue(new Error("worker exploded"));

    const res = await postReset({ token: "t", password: "newpassword123" });

    expect(res.status).toBe(500);
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(await res.json()).toEqual({ error: "Internal server error" });
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockPrismaUser.update).not.toHaveBeenCalled();
  });
});

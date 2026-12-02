import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The REAL limiter and the REAL failure lock run here; only the database, the
// config and the auth service are mocked. Every request uses its own client
// address unless a test says otherwise, so the per-address buckets never
// interfere with what the per-email lock does.
vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    user: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn(), update: vi.fn(), count: vi.fn() },
    session: { create: vi.fn(), deleteMany: vi.fn(), count: vi.fn() },
    passwordReset: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(async (ops: any[]) => Promise.all(ops)),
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

import { createHash } from "node:crypto";
import { auth } from "../src/routes/auth.js";
import { config } from "../src/config/index.js";
import { prisma } from "../src/lib/prisma.js";
import { loginUser } from "../src/services/auth.js";
import { resetRateLimitStoreForTests } from "../src/middleware/rate-limit.js";
import {
  FAILURE_LIMIT,
  FAILURE_WINDOW_MS,
  IN_FLIGHT_RETRY_SECONDS,
  beginLoginAttempt,
  KNOWN_DEVICE_TTL_MS,
  LOCK_BASE_MS,
  LOCK_CAP_MS,
  knownDeviceCookieName,
  loginFailureStoreSizeForTests,
  loginLockRetryAfter,
  makeKnownDeviceValue,
  clearLoginFailures,
  recordLoginFailure,
  recordLoginSuccess,
  resetLoginFailureStoreForTests,
  setLoginFailureMaxEntriesForTests,
  sweepLoginFailures,
  verifyKnownDeviceValue,
} from "../src/middleware/login-failure-lock.js";

const mockLoginUser = vi.mocked(loginUser);
const mockTransaction = prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
const mockUserUpdate = prisma.user.update as unknown as ReturnType<typeof vi.fn>;
const mockResetFind = prisma.passwordReset.findFirst as unknown as ReturnType<typeof vi.fn>;

const VICTIM = "victim@example.com";
const OTHER = "other@example.com";
const T0 = new Date("2030-01-01T00:00:00Z").getTime();

let ipCounter = 0;
function freshIp(): string {
  ipCounter++;
  return `203.0.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}

function login(email: string, password: string, opts: { ip?: string; cookie?: string } = {}) {
  return auth.request("/login", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": opts.ip ?? freshIp(),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
    },
    body: JSON.stringify({ email, password }),
  });
}

async function failMany(email: string, n: number, opts: { cookie?: string } = {}) {
  for (let i = 0; i < n; i++) {
    const res = await login(email, "wrong-guess", opts);
    expect(res.status).toBe(401);
  }
}

/** The known-device cookie a successful login set, as a request Cookie header value. */
function deviceCookieFrom(res: Response, email: string): string {
  const name = knownDeviceCookieName(email);
  const set = (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith(`${name}=`));
  expect(set).toBeDefined();
  return set!.split(";")[0]!;
}

describe("per-email failed-login lock", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    resetRateLimitStoreForTests();
    resetLoginFailureStoreForTests();
    mockLoginUser.mockReset();
    mockLoginUser.mockRejectedValue(new Error("Invalid credentials"));
  });
  afterEach(() => {
    vi.useRealTimers();
    resetRateLimitStoreForTests();
    resetLoginFailureStoreForTests();
  });

  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("failures from rotating addresses reach the lock and the next request is refused before any password check", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    expect(mockLoginUser).toHaveBeenCalledTimes(FAILURE_LIMIT);

    const locked = await login(VICTIM, "wrong-guess");
    expect(locked.status).toBe(429);
    expect(locked.headers.get("Retry-After")).toBe(String(LOCK_BASE_MS / 1000));
    expect(await locked.json()).toEqual({ error: "rate_limited", message: "Too many requests. Please try again later." });
    // The lock answers before the password is checked.
    expect(mockLoginUser).toHaveBeenCalledTimes(FAILURE_LIMIT);
  });

  it("one failure fewer than the limit does not lock", async () => {
    await failMany(VICTIM, FAILURE_LIMIT - 1);
    const res = await login(VICTIM, "wrong-guess");
    expect(res.status).toBe(401);
  });

  it("a success before the limit resets the counter", async () => {
    await failMany(VICTIM, FAILURE_LIMIT - 1);
    mockLoginUser.mockResolvedValueOnce({ id: "u1", email: VICTIM, name: "Victim" });
    expect((await login(VICTIM, "right-password")).status).toBe(200);

    // Another limit-minus-one failures: 2 * (limit - 1) in total, still no lock.
    await failMany(VICTIM, FAILURE_LIMIT - 1);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(401);
    // That was the limit-th failure since the success: now locked.
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);
  });

  it("a locked email without a cookie gets 429 with Retry-After even for the right password, and the lock ends by itself", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    mockLoginUser.mockResolvedValue({ id: "u1", email: VICTIM, name: "Victim" });

    const locked = await login(VICTIM, "right-password");
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(locked.headers.get("Set-Cookie")).toBeNull();

    advance(LOCK_BASE_MS + 1);
    expect((await login(VICTIM, "right-password")).status).toBe(200);
  });

  it("the lock follows the normalised email: letter case does not dodge it", async () => {
    await failMany("Victim@Example.com", FAILURE_LIMIT);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);
  });

  it("a locked email does not lock another email", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    expect((await login(OTHER, "wrong-guess")).status).toBe(401);
  });

  it("a locked email with a valid known-device cookie can log in, and the lock stays for everyone else", async () => {
    mockLoginUser.mockResolvedValueOnce({ id: "u1", email: VICTIM, name: "Victim" });
    const first = await login(VICTIM, "right-password");
    expect(first.status).toBe(200);
    const cookie = deviceCookieFrom(first, VICTIM);

    // A stranger locks the email from many addresses.
    await failMany(VICTIM, FAILURE_LIMIT);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);

    // The returning device passes the lock check and is judged by its password.
    mockLoginUser.mockResolvedValue({ id: "u1", email: VICTIM, name: "Victim" });
    expect((await login(VICTIM, "right-password", { cookie })).status).toBe(200);

    // Its success did not end the lock for the attacker.
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);
  });

  it("a known-device cookie does not make a wrong password pass", async () => {
    mockLoginUser.mockResolvedValueOnce({ id: "u1", email: VICTIM, name: "Victim" });
    const cookie = deviceCookieFrom(await login(VICTIM, "right-password"), VICTIM);
    await failMany(VICTIM, FAILURE_LIMIT);
    const res = await login(VICTIM, "wrong-guess", { cookie });
    expect(res.status).toBe(401);
  });

  it("a forged cookie does not exempt", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    const name = knownDeviceCookieName(VICTIM);
    const good = makeKnownDeviceValue(VICTIM);
    const [expiry, sig] = good.split(".") as [string, string];
    const tamperedSig = `${expiry}.${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`;
    const longerExpiry = `${Number(expiry) + 1}.${sig}`;
    for (const value of [tamperedSig, longerExpiry, "forged", `${expiry}.`, ".abc", `${expiry}`, ""]) {
      const res = await login(VICTIM, "right-password", { cookie: `${name}=${value}` });
      expect(res.status).toBe(429);
    }
  });

  it("an expired cookie does not exempt", async () => {
    const issued = makeKnownDeviceValue(VICTIM, Date.now() - KNOWN_DEVICE_TTL_MS - 1000);
    await failMany(VICTIM, FAILURE_LIMIT);
    const res = await login(VICTIM, "right-password", { cookie: `${knownDeviceCookieName(VICTIM)}=${issued}` });
    expect(res.status).toBe(429);
  });

  it("a cookie issued for another email does not exempt, under either cookie name", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    const otherValue = makeKnownDeviceValue(OTHER);
    // Under the other email's own name it is simply not looked at for the victim.
    const underOwnName = await login(VICTIM, "right-password", { cookie: `${knownDeviceCookieName(OTHER)}=${otherValue}` });
    expect(underOwnName.status).toBe(429);
    // Moved under the victim's cookie name its signature no longer matches.
    const underVictimName = await login(VICTIM, "right-password", { cookie: `${knownDeviceCookieName(VICTIM)}=${otherValue}` });
    expect(underVictimName.status).toBe(429);
  });

  it("a completed password reset ends the lock", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);

    mockResetFind.mockResolvedValueOnce({ id: "r1", userId: "u1" });
    mockUserUpdate.mockResolvedValueOnce({ id: "u1", email: VICTIM });
    const reset = await auth.request("/reset-password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
      body: JSON.stringify({ token: "reset-token", password: "a-new-password" }),
    });
    expect(reset.status).toBe(200);
    expect(mockTransaction).toHaveBeenCalled();

    mockLoginUser.mockResolvedValue({ id: "u1", email: VICTIM, name: "Victim" });
    expect((await login(VICTIM, "a-new-password")).status).toBe(200);
  });

  it("a reset for an account without an email completes and leaves other locks alone", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    mockResetFind.mockResolvedValueOnce({ id: "r1", userId: "u2" });
    mockUserUpdate.mockResolvedValueOnce({ id: "u2", email: null });
    const reset = await auth.request("/reset-password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
      body: JSON.stringify({ token: "reset-token", password: "a-new-password" }),
    });
    expect(reset.status).toBe(200);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);
  });

  it("a reset that finds no valid token leaves the lock in place", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    mockResetFind.mockResolvedValueOnce(null);
    const reset = await auth.request("/reset-password", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
      body: JSON.stringify({ token: "bad-token", password: "a-new-password" }),
    });
    expect(reset.status).toBe(400);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);
  });

  it("an unknown email takes the same path: same statuses, same lock, same Retry-After", async () => {
    // loginUser rejects for an unknown email and for a wrong password alike.
    const unknown = "nobody@example.com";
    const statuses: number[] = [];
    for (const email of [VICTIM, unknown]) {
      const seen: number[] = [];
      for (let i = 0; i < FAILURE_LIMIT; i++) seen.push((await login(email, "wrong-guess")).status);
      const locked = await login(email, "wrong-guess");
      seen.push(locked.status);
      expect(locked.headers.get("Retry-After")).toBe(String(LOCK_BASE_MS / 1000));
      statuses.push(...seen);
    }
    expect(statuses.slice(0, FAILURE_LIMIT + 1)).toEqual(statuses.slice(FAILURE_LIMIT + 1));
    expect(statuses.slice(0, FAILURE_LIMIT)).toEqual(Array(FAILURE_LIMIT).fill(401));
    expect(statuses[FAILURE_LIMIT]).toBe(429);
  });

  it("the failure count restarts when the window has passed", async () => {
    await failMany(VICTIM, FAILURE_LIMIT - 1);
    advance(FAILURE_WINDOW_MS + 1);
    await failMany(VICTIM, FAILURE_LIMIT - 1);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(401);
  });

  it("after a lock the count starts a fresh window at the first failure, which outlives the remembered lock length", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    // Just inside the remembered window after the lock ended: five failures.
    advance(LOCK_BASE_MS + FAILURE_WINDOW_MS - 60_000);
    await failMany(VICTIM, FAILURE_LIMIT / 2);
    // Past the lock's own memory, but inside the window those five opened.
    advance(2 * 60_000);
    await failMany(VICTIM, FAILURE_LIMIT / 2 - 1);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(401);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);
  });

  it("the lock grows with each repeated lock and stops at the cap", async () => {
    const seen: number[] = [];
    for (let round = 0; round < 6; round++) {
      await failMany(VICTIM, FAILURE_LIMIT);
      const locked = await login(VICTIM, "wrong-guess");
      expect(locked.status).toBe(429);
      const retry = Number(locked.headers.get("Retry-After"));
      seen.push(retry);
      advance(retry * 1000 + 1);
    }
    expect(seen).toEqual([60, 120, 240, 480, LOCK_CAP_MS / 1000, LOCK_CAP_MS / 1000]);
  });

  it("the lock length is forgotten after a quiet window, and a success while unlocked forgets it too", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    advance(LOCK_BASE_MS + FAILURE_WINDOW_MS + 1);
    await failMany(VICTIM, FAILURE_LIMIT);
    const again = await login(VICTIM, "wrong-guess");
    expect(Number(again.headers.get("Retry-After"))).toBe(LOCK_BASE_MS / 1000);

    // Second lock now over; a success clears the level, the next lock is short again.
    advance(LOCK_BASE_MS * 2 + 1);
    mockLoginUser.mockResolvedValueOnce({ id: "u1", email: VICTIM, name: "Victim" });
    expect((await login(VICTIM, "right-password")).status).toBe(200);
    await failMany(VICTIM, FAILURE_LIMIT);
    const third = await login(VICTIM, "wrong-guess");
    expect(Number(third.headers.get("Retry-After"))).toBe(LOCK_BASE_MS / 1000);
  });

  it("failures of a known device count toward the lock, but none are counted while it is in force", async () => {
    mockLoginUser.mockResolvedValueOnce({ id: "u1", email: VICTIM, name: "Victim" });
    const cookie = deviceCookieFrom(await login(VICTIM, "right-password"), VICTIM);

    await failMany(VICTIM, FAILURE_LIMIT, { cookie });
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);

    // Failures from the exempt device during the lock do not lengthen it.
    await failMany(VICTIM, FAILURE_LIMIT * 3, { cookie });
    advance(LOCK_BASE_MS + 1);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(401);
  });

  it("a successful login sets the known-device cookie with the session cookie's flags", async () => {
    mockLoginUser.mockResolvedValueOnce({ id: "u1", email: VICTIM, name: "Victim" });
    const res = await login(VICTIM, "right-password");
    const set = (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith(`${knownDeviceCookieName(VICTIM)}=`))!;
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Strict/i);
    expect(set).toMatch(/Path=\//);
    expect(set).toMatch(new RegExp(`Max-Age=${Math.floor(KNOWN_DEVICE_TTL_MS / 1000)}`));
    // The value verifies for the victim and for nobody else.
    const value = decodeURIComponent(set.split(";")[0]!.split("=")[1]!);
    expect(verifyKnownDeviceValue(VICTIM, value)).toBe(true);
    expect(verifyKnownDeviceValue(" Victim@Example.com ", value)).toBe(true);
    expect(verifyKnownDeviceValue(OTHER, value)).toBe(false);
  });

  it("a failed login sets no known-device cookie", async () => {
    const res = await login(VICTIM, "wrong-guess");
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("parallel guesses cannot pass the limit: at most FAILURE_LIMIT password checks run, however many requests arrive at once", async () => {
    // The password check takes a while (bcrypt), so every request of the burst
    // reaches the lock check before the first failure is recorded.
    mockLoginUser.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      throw new Error("Invalid credentials");
    });
    const burst = 50;
    const results = await Promise.all(Array.from({ length: burst }, () => login(VICTIM, "wrong-guess")));

    expect(mockLoginUser).toHaveBeenCalledTimes(FAILURE_LIMIT);
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(FAILURE_LIMIT);
    expect(statuses.filter((s) => s === 429)).toHaveLength(burst - FAILURE_LIMIT);
    // Requests refused only because of the reservations ask for a short wait.
    const refused = results.find((r) => r.status === 429)!;
    expect(refused.headers.get("Retry-After")).toBe(String(IN_FLIGHT_RETRY_SECONDS));

    // The admitted failures were all recorded: the email is now properly locked.
    const after = await login(VICTIM, "wrong-guess");
    expect(after.status).toBe(429);
    expect(after.headers.get("Retry-After")).toBe(String(LOCK_BASE_MS / 1000));
    expect(mockLoginUser).toHaveBeenCalledTimes(FAILURE_LIMIT);
  });

  it("parallel guesses for an unknown email are bounded the same way", async () => {
    mockLoginUser.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      throw new Error("Invalid credentials");
    });
    await Promise.all(Array.from({ length: 30 }, () => login("nobody@example.com", "wrong-guess")));
    expect(mockLoginUser).toHaveBeenCalledTimes(FAILURE_LIMIT);
  });

  it("slots are released when a check ends: parallel successes and sequential failures do not leak reservations", async () => {
    mockLoginUser.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { id: "u1", email: VICTIM, name: "Victim" };
    });
    const ok = await Promise.all(Array.from({ length: 6 }, () => login(VICTIM, "right-password")));
    expect(ok.map((r) => r.status)).toEqual(Array(6).fill(200));

    // Nothing is left in flight and nothing was counted: a full FAILURE_LIMIT
    // of failures is still needed to lock.
    mockLoginUser.mockReset();
    mockLoginUser.mockRejectedValue(new Error("Invalid credentials"));
    await failMany(VICTIM, FAILURE_LIMIT - 1);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(401);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(429);
  });

  it("a check that throws unexpectedly still releases its slot", async () => {
    // A failing loginUser is the normal failure path; here the session insert
    // fails after a correct password, which ends the request through the
    // second catch block.
    mockLoginUser.mockResolvedValue({ id: "u1", email: VICTIM, name: "Victim" });
    const sessionCreate = prisma.session.create as unknown as ReturnType<typeof vi.fn>;
    sessionCreate.mockRejectedValueOnce(new Error("db down"));
    expect((await login(VICTIM, "right-password")).status).toBe(401);
    mockLoginUser.mockRejectedValue(new Error("Invalid credentials"));
    await failMany(VICTIM, FAILURE_LIMIT - 1);
    expect((await login(VICTIM, "wrong-guess")).status).toBe(401);
  });

  it("an early success does not drop the reservation of a check that is still running", async () => {
    // One slow wrong-password check is in flight when a fast, correct login on
    // the same email finishes and releases its own slot.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    mockLoginUser.mockImplementation(async (_email: string, password: string) => {
      if (password === "slow") {
        await gate;
        throw new Error("Invalid credentials");
      }
      if (password === "right-password") return { id: "u1", email: VICTIM, name: "Victim" };
      throw new Error("Invalid credentials");
    });
    const slow = login(VICTIM, "slow");
    await new Promise((r) => setTimeout(r, 15));
    expect((await login(VICTIM, "right-password")).status).toBe(200);

    // The slow check still holds a slot: only FAILURE_LIMIT - 1 more checks fit.
    for (let i = 0; i < FAILURE_LIMIT - 1; i++) {
      expect((await login(VICTIM, "wrong-guess")).status).toBe(401);
    }
    const refused = await login(VICTIM, "wrong-guess");
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe(String(IN_FLIGHT_RETRY_SECONDS));

    openGate();
    expect((await slow).status).toBe(401);
    // Its failure was the tenth: the lock is now in force.
    const locked = await login(VICTIM, "wrong-guess");
    expect(locked.status).toBe(429);
    expect(locked.headers.get("Retry-After")).toBe(String(LOCK_BASE_MS / 1000));
  });

  it("known-device requests are not reserved or refused by the reservations (documented exemption)", async () => {
    mockLoginUser.mockResolvedValueOnce({ id: "u1", email: VICTIM, name: "Victim" });
    const cookie = deviceCookieFrom(await login(VICTIM, "right-password"), VICTIM);
    mockLoginUser.mockReset();
    mockLoginUser.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      throw new Error("Invalid credentials");
    });
    const results = await Promise.all(Array.from({ length: 15 }, () => login(VICTIM, "wrong-guess", { cookie })));
    expect(results.map((r) => r.status)).toEqual(Array(15).fill(401));
  });

  it("the remaining lock time is rounded up: a fraction of a second still counts as locked", async () => {
    await failMany(VICTIM, FAILURE_LIMIT);
    advance(LOCK_BASE_MS - 500);
    const res = await login(VICTIM, "wrong-guess");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(loginLockRetryAfter(VICTIM)).toBe(1);
    advance(500);
    expect(loginLockRetryAfter(VICTIM)).toBe(0);
  });

  it("the known-device cookie is Secure in production and not outside it", async () => {
    mockLoginUser.mockResolvedValue({ id: "u1", email: VICTIM, name: "Victim" });
    const mutable = config as unknown as { NODE_ENV: string };
    const find = (res: Response) =>
      (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith(`${knownDeviceCookieName(VICTIM)}=`))!;

    expect(find(await login(VICTIM, "right-password"))).not.toMatch(/;\s*Secure/i);
    mutable.NODE_ENV = "production";
    try {
      expect(find(await login(VICTIM, "right-password"))).toMatch(/;\s*Secure/i);
    } finally {
      mutable.NODE_ENV = "test";
    }
  });

  it("the cookie name is keyed: not derivable from the email alone, stable per email, different per secret", () => {
    const plain = `known_device_${createHash("sha256").update(VICTIM).digest("hex").slice(0, 16)}`;
    const name = knownDeviceCookieName(VICTIM);
    expect(name).toMatch(/^known_device_[0-9a-f]{16}$/);
    expect(name).not.toBe(plain);
    expect(knownDeviceCookieName(" Victim@Example.com ")).toBe(name);
    expect(knownDeviceCookieName(OTHER)).not.toBe(name);

    const mutable = config as unknown as { SESSION_SECRET: string };
    const original = mutable.SESSION_SECRET;
    mutable.SESSION_SECRET = "another-session-secret-of-32-chars!!";
    try {
      expect(knownDeviceCookieName(VICTIM)).not.toBe(name);
    } finally {
      mutable.SESSION_SECRET = original;
    }
  });

  it("the same address still hits the per-address buckets first (their behaviour is unchanged)", async () => {
    const ip = "198.51.100.77";
    for (let i = 0; i < 10; i++) {
      expect((await login(VICTIM, "wrong-guess", { ip })).status).toBe(401);
    }
    // 11th from the same address: the limiter answers, and Retry-After comes from the window.
    const limited = await login(VICTIM, "wrong-guess", { ip });
    expect(limited.status).toBe(429);
  });
});

describe("the failure store is bounded and swept", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    resetLoginFailureStoreForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetLoginFailureStoreForTests();
  });

  it("a new email over the bound evicts the oldest unlocked entry, nobody is refused", () => {
    setLoginFailureMaxEntriesForTests(3);
    for (const e of ["a@x.io", "b@x.io", "c@x.io"]) recordLoginFailure(e);
    expect(loginFailureStoreSizeForTests()).toBe(3);
    recordLoginFailure("d@x.io");
    expect(loginFailureStoreSizeForTests()).toBe(3);
    // d was counted (not refused); a, the oldest, was forgotten: nine more
    // failures of d lock it, nine of a would not.
    for (let i = 0; i < FAILURE_LIMIT - 1; i++) recordLoginFailure("d@x.io");
    expect(loginLockRetryAfter("d@x.io")).toBeGreaterThan(0);
    for (let i = 0; i < FAILURE_LIMIT - 1; i++) recordLoginFailure("a@x.io");
    expect(loginLockRetryAfter("a@x.io")).toBe(0);
  });

  it("a flood of new emails evicts counters before it evicts a lock", () => {
    setLoginFailureMaxEntriesForTests(3);
    for (let i = 0; i < FAILURE_LIMIT; i++) recordLoginFailure("victim@x.io");
    expect(loginLockRetryAfter("victim@x.io")).toBeGreaterThan(0);
    for (let i = 0; i < 20; i++) recordLoginFailure(`flood${i}@x.io`);
    expect(loginFailureStoreSizeForTests()).toBe(3);
    expect(loginLockRetryAfter("victim@x.io")).toBeGreaterThan(0);
  });

  it("when every entry is locked the oldest lock goes, and the bound still holds", () => {
    setLoginFailureMaxEntriesForTests(2);
    for (const e of ["a@x.io", "b@x.io"]) for (let i = 0; i < FAILURE_LIMIT; i++) recordLoginFailure(e);
    for (let i = 0; i < FAILURE_LIMIT; i++) recordLoginFailure("c@x.io");
    expect(loginFailureStoreSizeForTests()).toBe(2);
    expect(loginLockRetryAfter("a@x.io")).toBe(0);
    expect(loginLockRetryAfter("c@x.io")).toBeGreaterThan(0);
  });

  it("the sweep drops expired entries and keeps live ones", () => {
    recordLoginFailure("old@x.io");
    for (let i = 0; i < FAILURE_LIMIT; i++) recordLoginFailure("locked@x.io");
    expect(loginFailureStoreSizeForTests()).toBe(2);

    vi.setSystemTime(T0 + FAILURE_WINDOW_MS + 1);
    sweepLoginFailures();
    // old@: window over, gone. locked@: its lock ended but its level is
    // remembered for one more window, so the entry is still there.
    expect(loginFailureStoreSizeForTests()).toBe(1);

    vi.setSystemTime(T0 + LOCK_BASE_MS + FAILURE_WINDOW_MS + 1);
    sweepLoginFailures();
    expect(loginFailureStoreSizeForTests()).toBe(0);
  });

  it("an idle reservation leaves no entry behind, and releasing twice is harmless", () => {
    const attempt = beginLoginAttempt("a@x.io");
    expect(attempt.allowed).toBe(true);
    expect(loginFailureStoreSizeForTests()).toBe(1);
    if (attempt.allowed) {
      attempt.release();
      attempt.release();
    }
    expect(loginFailureStoreSizeForTests()).toBe(0);
  });

  it("the entry stays until the last running check is released", () => {
    const first = beginLoginAttempt("a@x.io");
    const second = beginLoginAttempt("a@x.io");
    if (first.allowed) first.release();
    expect(loginFailureStoreSizeForTests()).toBe(1);
    // The second check still holds a slot: nine more are admitted, not ten.
    const more = Array.from({ length: FAILURE_LIMIT }, () => beginLoginAttempt("a@x.io"));
    expect(more.filter((r) => r.allowed)).toHaveLength(FAILURE_LIMIT - 1);
    if (second.allowed) second.release();
    for (const r of more) if (r.allowed) r.release();
    expect(loginFailureStoreSizeForTests()).toBe(0);
  });

  it("a success or a reset forgets the counters but keeps the reservations of checks still running", () => {
    for (const forgetIt of [(e: string) => recordLoginSuccess(e), (e: string) => clearLoginFailures(e)]) {
      resetLoginFailureStoreForTests();
      const running = Array.from({ length: 3 }, () => beginLoginAttempt("a@x.io"));
      expect(running.every((r) => r.allowed)).toBe(true);
      forgetIt("a@x.io");
      // Three checks are still running, so only seven more are admitted.
      const more = Array.from({ length: FAILURE_LIMIT }, () => beginLoginAttempt("a@x.io"));
      expect(more.filter((r) => r.allowed)).toHaveLength(FAILURE_LIMIT - 3);
    }
  });

  it("a reservation whose entry was evicted and replaced releases without touching the replacement", () => {
    setLoginFailureMaxEntriesForTests(1);
    const first = beginLoginAttempt("a@x.io");
    // Another email evicts a's entry; a new check for a then creates a fresh one.
    recordLoginFailure("b@x.io");
    const second = beginLoginAttempt("a@x.io");
    expect(first.allowed && second.allowed).toBe(true);
    if (first.allowed) first.release();
    // The stale release left the replacement (and its reservation) alone.
    expect(loginFailureStoreSizeForTests()).toBe(1);
    const rest = Array.from({ length: FAILURE_LIMIT }, () => beginLoginAttempt("a@x.io"));
    expect(rest.filter((r) => r.allowed)).toHaveLength(FAILURE_LIMIT - 1);
  });

  it("an entry that expired but was not swept yet is treated as absent", () => {
    for (let i = 0; i < FAILURE_LIMIT; i++) recordLoginFailure("locked@x.io");
    vi.setSystemTime(T0 + LOCK_BASE_MS + FAILURE_WINDOW_MS + 1);
    expect(loginLockRetryAfter("locked@x.io")).toBe(0);
    // And the next failure starts from level zero again.
    for (let i = 0; i < FAILURE_LIMIT; i++) recordLoginFailure("locked@x.io");
    expect(loginLockRetryAfter("locked@x.io")).toBe(LOCK_BASE_MS / 1000);
  });
});

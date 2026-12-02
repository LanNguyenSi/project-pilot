import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { Hono } from "hono";
import {
  rateLimit,
  MAX_RATE_LIMIT_ENTRIES,
  resetRateLimitStoreForTests,
  setRateLimitMaxEntriesForTests,
  rateLimitStoreSizeForTests,
  identityBucketKey,
} from "../src/middleware/rate-limit.js";
import { userKey } from "../src/middleware/rate-limit-keys.js";

function makeApp(opts: Parameters<typeof rateLimit>[0]) {
  const app = new Hono();
  app.post("/login", rateLimit(opts), (c) => c.json({ ok: true }));
  return app;
}

// One limiter instance registered on several paths, so a test can tell
// whether the bucket keys are per path or shared across paths.
function makeMultiPathApp(opts: Parameters<typeof rateLimit>[0], paths: string[]) {
  const app = new Hono();
  const mw = rateLimit(opts);
  for (const path of paths) app.post(path, mw, (c) => c.json({ ok: true }));
  return app;
}

async function post(
  app: Hono,
  headers: Record<string, string>,
  body: unknown = {},
  path = "/login",
) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("rateLimit", () => {
  it("cannot be bypassed by spoofing the leftmost X-Forwarded-For hop", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000 });
    // Same trusted proxy hop (rightmost), attacker rotates the spoofable leftmost value.
    const proxy = "203.0.113.9";

    const r1 = await post(app, { "x-forwarded-for": `1.1.1.1, ${proxy}` });
    const r2 = await post(app, { "x-forwarded-for": `2.2.2.2, ${proxy}` });
    const r3 = await post(app, { "x-forwarded-for": `3.3.3.3, ${proxy}` });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429); // bucket keyed on the rightmost (trusted) hop
  });

  it("keeps separate buckets per real client (rightmost) hop", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000 });

    await post(app, { "x-forwarded-for": "1.1.1.1, 198.51.100.1" });
    await post(app, { "x-forwarded-for": "1.1.1.1, 198.51.100.1" });
    // Different real client: must not be limited by the first client's usage.
    const other = await post(app, { "x-forwarded-for": "1.1.1.1, 198.51.100.2" });

    expect(other.status).toBe(200);
  });

  it("also limits per submitted email across rotating IPs", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator: async (c) => {
      try {
        const body = (await c.req.json()) as { email?: unknown };
        return typeof body.email === "string" ? `email:${body.email.toLowerCase()}` : undefined;
      } catch {
        return undefined;
      }
    } });

    const email = { email: "victim@example.com" };
    // Each request from a distinct real client hop, but targeting the same account.
    const a = await post(app, { "x-forwarded-for": "10.0.0.1" }, email);
    const b = await post(app, { "x-forwarded-for": "10.0.0.2" }, email);
    const c = await post(app, { "x-forwarded-for": "10.0.0.3" }, email);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(c.status).toBe(429); // account-scoped bucket trips despite IP rotation
  });

  it("with bucket set, one client-IP bucket is shared across paths", async () => {
    // No keyGenerator: only the IP bucket can produce the 429, so a 429 on
    // the third path proves the bucket name replaced the path in the IP key.
    const app = makeMultiPathApp({ max: 2, windowMs: 60_000, bucket: "fixed-bucket" }, ["/a", "/b", "/c"]);
    const ip = { "x-forwarded-for": "192.0.2.11" };

    expect((await post(app, ip, {}, "/a")).status).toBe(200);
    expect((await post(app, ip, {}, "/b")).status).toBe(200);
    expect((await post(app, ip, {}, "/c")).status).toBe(429);
  });

  it("with bucket set, one identity bucket is shared across paths", async () => {
    // A fresh address per call: no IP bucket can fill up, so only the
    // identity bucket can produce the 429 across three different paths.
    const app = makeMultiPathApp(
      { max: 2, windowMs: 60_000, keyGenerator: () => "user:bucketed", bucket: "fixed-bucket" },
      ["/a", "/b", "/c"],
    );

    expect((await post(app, { "x-forwarded-for": "192.0.2.21" }, {}, "/a")).status).toBe(200);
    expect((await post(app, { "x-forwarded-for": "192.0.2.22" }, {}, "/b")).status).toBe(200);
    expect((await post(app, { "x-forwarded-for": "192.0.2.23" }, {}, "/c")).status).toBe(429);
  });

  it("with bucket set, two different identities keep separate buckets", async () => {
    const app = makeMultiPathApp(
      { max: 2, windowMs: 60_000, keyGenerator: (c) => (c.req.header("x-identity") ?? undefined), bucket: "fixed-bucket" },
      ["/a"],
    );
    const who = (n: number, name: string) => ({
      "x-forwarded-for": `192.0.2.${100 + n}`,
      "x-identity": name,
    });

    expect((await post(app, who(1, "user:one"), {}, "/a")).status).toBe(200);
    expect((await post(app, who(2, "user:one"), {}, "/a")).status).toBe(200);
    expect((await post(app, who(3, "user:one"), {}, "/a")).status).toBe(429);
    // A different identity on the same path and bucket: untouched quota.
    expect((await post(app, who(4, "user:other"), {}, "/a")).status).toBe(200);
  });

  it("without bucket, the keys stay per path: one identity on three paths is not shared", async () => {
    // Same identity, three different paths, fresh addresses: with the bucket
    // option wrongly applied by default the third call would be 429 here.
    const app = makeMultiPathApp(
      { max: 2, windowMs: 60_000, keyGenerator: () => "user:perpath" },
      ["/a", "/b", "/c"],
    );

    expect((await post(app, { "x-forwarded-for": "192.0.2.31" }, {}, "/a")).status).toBe(200);
    expect((await post(app, { "x-forwarded-for": "192.0.2.32" }, {}, "/b")).status).toBe(200);
    expect((await post(app, { "x-forwarded-for": "192.0.2.33" }, {}, "/c")).status).toBe(200);

    // And repeating one and the same path still trips: the path really is
    // present in both default keys, which stay byte-identical to before.
    const ip = { "x-forwarded-for": "192.0.2.34" };
    expect((await post(app, ip, {}, "/a")).status).toBe(200); // id bucket for /a now at 2
    expect((await post(app, ip, {}, "/a")).status).toBe(429); // 3rd hit: id bucket for /a breached
  });
});

describe("userKey", () => {
  it("builds the per-user bucket key from the user id requireAuth put in the context", () => {
    const c = { get: (k: string) => (k === "userId" ? "u-42" : undefined) } as unknown as
      Parameters<typeof userKey>[0];
    expect(userKey(c)).toBe("user:u-42");
  });
});

// Same extraction the auth routes use for their email identity.
function emailIdentity(c: Parameters<NonNullable<Parameters<typeof rateLimit>[0]["keyGenerator"]>>[0]) {
  return (async () => {
    try {
      const body = (await c.req.json()) as { email?: unknown };
      return typeof body.email === "string" ? `email:${body.email.toLowerCase().trim()}` : undefined;
    } catch {
      return undefined;
    }
  })();
}

describe("rateLimit identityPerClientIp", () => {
  beforeEach(() => resetRateLimitStoreForTests());
  afterEach(() => resetRateLimitStoreForTests());

  const victim = { email: "victim@example.com" };
  const fromIp = (ip: string) => ({ "x-forwarded-for": ip });

  it("the same email from another IP is not limited by the first IP's use", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator: emailIdentity, identityPerClientIp: true });

    expect((await post(app, fromIp("198.51.100.1"), victim)).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.1"), victim)).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.1"), victim)).status).toBe(429);
    // The attacker's address is used up; the owner's address is untouched.
    expect((await post(app, fromIp("198.51.100.2"), victim)).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.2"), victim)).status).toBe(200);
  });

  it("the same email from the same IP: the third request is 429 with Retry-After", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator: emailIdentity, identityPerClientIp: true });

    await post(app, fromIp("198.51.100.3"), victim);
    await post(app, fromIp("198.51.100.3"), victim);
    const third = await post(app, fromIp("198.51.100.3"), victim);

    expect(third.status).toBe(429);
    expect(Number(third.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  it("another email from an exhausted IP is 429 from the IP bucket, the identity bucket is not consulted", async () => {
    const keyGenerator = vi.fn(emailIdentity);
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator, identityPerClientIp: true });

    await post(app, fromIp("198.51.100.4"), victim);
    await post(app, fromIp("198.51.100.4"), victim);
    expect(keyGenerator).toHaveBeenCalledTimes(2);

    const other = await post(app, fromIp("198.51.100.4"), { email: "other@example.com" });
    expect(other.status).toBe(429);
    expect(keyGenerator).toHaveBeenCalledTimes(2);
  });

  it("another email from a fresh IP has its own quota", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator: emailIdentity, identityPerClientIp: true });

    await post(app, fromIp("198.51.100.5"), victim);
    await post(app, fromIp("198.51.100.5"), victim);
    expect((await post(app, fromIp("198.51.100.6"), { email: "other@example.com" })).status).toBe(200);
  });

  it("with no identity (no body), only the IP bucket applies", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator: emailIdentity, identityPerClientIp: true });
    const noBody = (ip: string) =>
      app.request("/login", { method: "POST", headers: fromIp(ip) });

    expect((await noBody("198.51.100.7")).status).toBe(200);
    expect((await noBody("198.51.100.7")).status).toBe(200);
    expect((await noBody("198.51.100.7")).status).toBe(429);
    expect((await noBody("198.51.100.8")).status).toBe(200);
    // No identity bucket was created for the keyless requests: 2 IP buckets only.
    expect(rateLimitStoreSizeForTests()).toBe(2);
  });

  it("with a malformed JSON body, only the IP bucket applies", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator: emailIdentity, identityPerClientIp: true });
    const bad = (ip: string) =>
      app.request("/login", {
        method: "POST",
        headers: { "content-type": "application/json", ...fromIp(ip) },
        body: "{not json",
      });

    expect((await bad("198.51.100.9")).status).toBe(200);
    expect((await bad("198.51.100.9")).status).toBe(200);
    expect((await bad("198.51.100.9")).status).toBe(429);
    expect(rateLimitStoreSizeForTests()).toBe(1);
  });

  it("without the option the identity bucket stays global across IPs", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator: emailIdentity });

    expect((await post(app, fromIp("198.51.100.11"), victim)).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.12"), victim)).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.13"), victim)).status).toBe(429);
  });

  it("explicit identityPerClientIp: false behaves like the option being absent", async () => {
    const app = makeApp({ max: 2, windowMs: 60_000, keyGenerator: emailIdentity, identityPerClientIp: false });

    expect((await post(app, fromIp("198.51.100.14"), victim)).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.15"), victim)).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.16"), victim)).status).toBe(429);
  });

  it("a userKey-style identity without the option stays global across IPs and paths of its bucket", async () => {
    const app = makeMultiPathApp(
      { max: 2, windowMs: 60_000, keyGenerator: () => "user:u-1", bucket: "per-user-bucket" },
      ["/a", "/b"],
    );

    expect((await post(app, fromIp("198.51.100.21"), {}, "/a")).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.22"), {}, "/b")).status).toBe(200);
    expect((await post(app, fromIp("198.51.100.23"), {}, "/a")).status).toBe(429);
  });
});

describe("rateLimit bucket name", () => {
  it("rejects an empty or blank bucket name when the limiter is built", () => {
    expect(() => rateLimit({ max: 1, windowMs: 1000, bucket: "" })).toThrow(/bucket/);
    expect(() => rateLimit({ max: 1, windowMs: 1000, bucket: "   " })).toThrow(/bucket/);
  });

  it("accepts a named bucket and an absent bucket", () => {
    expect(() => rateLimit({ max: 1, windowMs: 1000, bucket: "named" })).not.toThrow();
    expect(() => rateLimit({ max: 1, windowMs: 1000 })).not.toThrow();
  });
});

describe("rateLimit store bound", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    resetRateLimitStoreForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetRateLimitStoreForTests();
  });

  const ipHeader = (n: number) => ({ "x-forwarded-for": `203.0.113.${n}` });

  it("inserting bound+1 distinct keys leaves the size at the bound and drops the oldest", async () => {
    setRateLimitMaxEntriesForTests(3);
    const app = makeApp({ max: 1, windowMs: 60_000 });

    for (const n of [1, 2, 3, 4]) expect((await post(app, ipHeader(n))).status).toBe(200);
    expect(rateLimitStoreSizeForTests()).toBe(3);

    // Newest key is still remembered (second hit with max 1 is limited).
    expect((await post(app, ipHeader(4))).status).toBe(429);
    // The oldest key was evicted: it starts a fresh window instead of being limited.
    expect((await post(app, ipHeader(1))).status).toBe(200);
    expect(rateLimitStoreSizeForTests()).toBe(3);
  });

  it("drops expired entries before it evicts a live one", async () => {
    setRateLimitMaxEntriesForTests(3);
    const app = new Hono();
    app.post("/long", rateLimit({ max: 1, windowMs: 60_000 }), (c) => c.json({ ok: true }));
    app.post("/short", rateLimit({ max: 1, windowMs: 10_000 }), (c) => c.json({ ok: true }));

    // Insertion order: long A (oldest, live), short B (expires first), long C.
    expect((await post(app, ipHeader(1), {}, "/long")).status).toBe(200);
    expect((await post(app, ipHeader(2), {}, "/short")).status).toBe(200);
    expect((await post(app, ipHeader(3), {}, "/long")).status).toBe(200);
    expect(rateLimitStoreSizeForTests()).toBe(3);

    vi.advanceTimersByTime(11_000);
    // Store is full; the new key must displace the expired entry B, not the oldest live A.
    expect((await post(app, ipHeader(4), {}, "/long")).status).toBe(200);
    expect(rateLimitStoreSizeForTests()).toBe(3);

    expect((await post(app, ipHeader(1), {}, "/long")).status).toBe(429); // A survived
    expect((await post(app, ipHeader(3), {}, "/long")).status).toBe(429); // C survived
  });

  it("a renewed key moves to the end of the eviction order", async () => {
    setRateLimitMaxEntriesForTests(3);
    const app = new Hono();
    app.post("/long", rateLimit({ max: 1, windowMs: 60_000 }), (c) => c.json({ ok: true }));
    app.post("/short", rateLimit({ max: 1, windowMs: 10_000 }), (c) => c.json({ ok: true }));

    // Insertion order: short A, long B, long C.
    expect((await post(app, ipHeader(1), {}, "/short")).status).toBe(200);
    expect((await post(app, ipHeader(2), {}, "/long")).status).toBe(200);
    expect((await post(app, ipHeader(3), {}, "/long")).status).toBe(200);

    vi.advanceTimersByTime(11_000); // A expired, B and C live
    // Renewing A starts a new window: A is now the newest entry (order B, C, A).
    expect((await post(app, ipHeader(1), {}, "/short")).status).toBe(200);
    expect(rateLimitStoreSizeForTests()).toBe(3);

    // Full store, nothing expired: the oldest by window start (B) goes, not A.
    expect((await post(app, ipHeader(4), {}, "/long")).status).toBe(200);
    expect(rateLimitStoreSizeForTests()).toBe(3);

    expect((await post(app, ipHeader(1), {}, "/short")).status).toBe(429); // renewed A survived
    expect((await post(app, ipHeader(2), {}, "/long")).status).toBe(200); // B was evicted
  });

  it("a key renewed while the store is below the bound moves to the end of the eviction order", async () => {
    setRateLimitMaxEntriesForTests(3);
    const app = new Hono();
    app.post("/long", rateLimit({ max: 1, windowMs: 60_000 }), (c) => c.json({ ok: true }));
    app.post("/short", rateLimit({ max: 1, windowMs: 10_000 }), (c) => c.json({ ok: true }));

    // Insertion order: short A, long B (two entries, bound 3).
    expect((await post(app, ipHeader(1), {}, "/short")).status).toBe(200);
    expect((await post(app, ipHeader(2), {}, "/long")).status).toBe(200);
    vi.advanceTimersByTime(11_000); // A expired, B live
    // Renew A while there is still room: A must now sit after B.
    expect((await post(app, ipHeader(1), {}, "/short")).status).toBe(200);
    expect((await post(app, ipHeader(3), {}, "/long")).status).toBe(200); // store full
    expect((await post(app, ipHeader(4), {}, "/long")).status).toBe(200); // evicts the oldest
    expect(rateLimitStoreSizeForTests()).toBe(3);

    expect((await post(app, ipHeader(1), {}, "/short")).status).toBe(429); // renewed A survived
    expect((await post(app, ipHeader(2), {}, "/long")).status).toBe(200); // B was evicted
  });

  it("an entry whose window ends exactly now is live for eviction, as it is for hit()", async () => {
    setRateLimitMaxEntriesForTests(3);
    const app = new Hono();
    app.post("/long", rateLimit({ max: 1, windowMs: 60_000 }), (c) => c.json({ ok: true }));
    app.post("/short", rateLimit({ max: 1, windowMs: 10_000 }), (c) => c.json({ ok: true }));

    // Insertion order: long B (oldest), short A, long C.
    expect((await post(app, ipHeader(2), {}, "/long")).status).toBe(200);
    expect((await post(app, ipHeader(1), {}, "/short")).status).toBe(200);
    expect((await post(app, ipHeader(3), {}, "/long")).status).toBe(200);

    vi.advanceTimersByTime(10_000); // A's resetAt == now: not yet expired
    // Full store: A is live, so the oldest (B) is evicted, not A.
    expect((await post(app, ipHeader(4), {}, "/long")).status).toBe(200);
    expect(rateLimitStoreSizeForTests()).toBe(3);

    expect((await post(app, ipHeader(1), {}, "/short")).status).toBe(429); // A still counted
    expect((await post(app, ipHeader(2), {}, "/long")).status).toBe(200); // B was evicted
  });

  it("never exceeds the bound across three times the bound of inserts", async () => {
    const bound = 5;
    setRateLimitMaxEntriesForTests(bound);
    const app = makeApp({ max: 1, windowMs: 60_000 });

    for (let n = 1; n <= bound * 3; n++) {
      expect((await post(app, ipHeader(n))).status).toBe(200);
      expect(rateLimitStoreSizeForTests()).toBeLessThanOrEqual(bound);
    }
    expect(rateLimitStoreSizeForTests()).toBe(bound);
  });

  it("the production bound applies when no test bound is set", async () => {
    expect(MAX_RATE_LIMIT_ENTRIES).toBe(10_000);
    const app = makeApp({ max: 1, windowMs: 60_000 });

    for (let n = 0; n <= MAX_RATE_LIMIT_ENTRIES; n++) {
      await app.request("/login", {
        method: "POST",
        headers: { "x-forwarded-for": `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}` },
      });
    }
    expect(rateLimitStoreSizeForTests()).toBe(MAX_RATE_LIMIT_ENTRIES);
  });

  it("resetRateLimitStoreForTests restores the production bound and empties the store", async () => {
    setRateLimitMaxEntriesForTests(1);
    const app = makeApp({ max: 1, windowMs: 60_000 });
    await post(app, ipHeader(1));
    resetRateLimitStoreForTests();
    expect(rateLimitStoreSizeForTests()).toBe(0);

    await post(app, ipHeader(1));
    await post(app, ipHeader(2));
    expect(rateLimitStoreSizeForTests()).toBe(2);
  });
});

describe("identityBucketKey", () => {
  it("has the exact format: a 64-character hex hash, then the client IP and scope when per-IP", () => {
    expect(identityBucketKey("email:a@b.c", "203.0.113.1", "/login", true)).toMatch(
      /^id:[0-9a-f]{64}\|ip:203\.0\.113\.1:\/login$/,
    );
    expect(identityBucketKey("email:a@b.c", "203.0.113.1", "/x", false)).toMatch(
      /^id:[0-9a-f]{64}:\/x$/,
    );
  });

  it("has a fixed length whatever the size of the identity", () => {
    const huge = `email:${"a".repeat(100 * 1024)}`;
    const small = identityBucketKey("email:a@b.c", "203.0.113.1", "/login", true);
    const big = identityBucketKey(huge, "203.0.113.1", "/login", true);
    expect(big.length).toBe(small.length);
    expect(big.length).toBeLessThan(200);
    expect(identityBucketKey(huge, "203.0.113.1", "/login", false).length).toBeLessThan(200);
  });

  it("differs per identity, per client IP (when per-IP) and per scope", () => {
    const base = identityBucketKey("email:a@b.c", "203.0.113.1", "/login", true);
    expect(identityBucketKey("email:x@b.c", "203.0.113.1", "/login", true)).not.toBe(base);
    expect(identityBucketKey("email:a@b.c", "203.0.113.2", "/login", true)).not.toBe(base);
    expect(identityBucketKey("email:a@b.c", "203.0.113.1", "/other", true)).not.toBe(base);
    expect(identityBucketKey("email:a@b.c", "203.0.113.1", "/login", false)).not.toBe(base);
  });
});

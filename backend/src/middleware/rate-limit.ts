import type { Context, MiddlewareHandler } from "hono";
import { createHash } from "node:crypto";
import { getConnInfo } from "@hono/node-server/conninfo";

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

// In-memory store. NOTE: counters are per-process only. In a multi-instance
// deployment each process keeps its own buckets, so effective limits scale with
// the number of instances. Move to a shared backend (e.g. Redis) if scaled out.
const store = new Map<string, RateLimitEntry>();

/**
 * Hard upper bound on the number of buckets the store holds. When a new key
 * would exceed it, expired entries are dropped first and then the oldest
 * entries by window start (Map insertion order) are evicted until there is
 * room.
 *
 * Effect of a flood: one address can create up to max+1 keys per limited
 * route per window by varying the submitted email, so a few hundred addresses
 * (cheap over IPv6 prefixes) can fill the store. Limits then hold for the
 * most recent keys only. Nobody is refused because the map is full: refusing
 * new keys would let a flood lock every new client out, and ignoring them
 * would switch limiting off for new clients. The identity part of a key is a
 * fixed-length hash, so the store's memory is bounded by the entry count
 * times a fixed key size, whatever size of email was submitted.
 */
export const MAX_RATE_LIMIT_ENTRIES = 10_000;
let maxEntries = MAX_RATE_LIMIT_ENTRIES;

/** Test hook: lower (or restore) the entry bound without editing the constant. */
export function setRateLimitMaxEntriesForTests(n: number): void {
  maxEntries = n;
}

/** Test hook: empty the store and restore the production bound. */
export function resetRateLimitStoreForTests(): void {
  store.clear();
  maxEntries = MAX_RATE_LIMIT_ENTRIES;
}

/**
 * Build the identity bucket key. The identity (a submitted email, up to the
 * body size cap) is hashed so every key has a fixed length.
 */
export function identityBucketKey(
  extra: string,
  ip: string,
  scope: string,
  perClientIp: boolean,
): string {
  const id = createHash("sha256").update(extra).digest("hex");
  return perClientIp ? `id:${id}|ip:${ip}:${scope}` : `id:${id}:${scope}`;
}

/** Test hook: current number of buckets in the store. */
export function rateLimitStoreSizeForTests(): number {
  return store.size;
}

// Cleanup stale entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of store) {
    if (entry.resetAt < now) store.delete(key);
  }
}, 5 * 60 * 1000);

/**
 * Resolve the client IP for rate-limiting.
 *
 * We assume deployment behind a single trusted reverse proxy (Traefik), which
 * appends the real client IP as the LAST entry of X-Forwarded-For. Trusting the
 * leftmost value would let any client spoof its identity by sending its own
 * X-Forwarded-For header, defeating the limiter entirely. When the header is
 * absent we fall back to the real TCP socket address.
 */
function clientIp(c: Context): string {
  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const last = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .pop();
    if (last) return last;
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

// Make room for one new key: drop every expired entry, then evict the oldest
// entries by insertion order while the store is still at the bound.
function makeRoom(now: number): void {
  if (store.size < maxEntries) return;
  for (const [k, e] of store) {
    if (e.resetAt < now) store.delete(k);
  }
  while (store.size >= maxEntries) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

function hit(key: string, max: number, windowMs: number): { limited: boolean; resetAt: number } {
  const now = Date.now();
  let entry = store.get(key);
  if (!entry || entry.resetAt < now) {
    // A renewed key is deleted and re-inserted so the insertion order follows
    // the start of the current window, which is what eviction relies on.
    if (entry) store.delete(key);
    else makeRoom(now);
    entry = { count: 0, resetAt: now + windowMs };
    store.set(key, entry);
  }
  entry.count++;
  return { limited: entry.count > max, resetAt: entry.resetAt };
}

export function rateLimit(opts: {
  max: number;
  windowMs: number;
  /**
   * Optional extra identity (e.g. the submitted email) to limit on in addition
   * to the client IP. Returning undefined skips the secondary bucket. Lets an
   * account be protected against distributed brute-force from many IPs.
   */
  keyGenerator?: (c: Context) => string | undefined | Promise<string | undefined>;
  /**
   * Make the identity bucket per (identity, client IP) instead of per
   * identity alone. Without it, anyone who knows an identity (a submitted
   * email) can exhaust that identity's global bucket from their own address
   * and lock the real owner out. With it, a request from another address
   * counts in its own bucket, so an attacker can only exhaust the bucket of
   * their own address.
   *
   * Known residuals, accepted: this bucket then adds little beyond the IP
   * bucket (the IP bucket counts every request the identity bucket counts for
   * that address), so a guess spread over many source addresses is capped
   * only per address; and the limiter counts requests, not failures, so it
   * cannot tell a wrong password from a right one.
   */
  identityPerClientIp?: boolean;
  /**
   * Optional fixed bucket name that replaces the request path in BOTH bucket
   * keys. When set, every request sharing the name shares one IP bucket and
   * one identity bucket whatever path or path spelling it uses (e.g. one
   * limit per user across all team ids of a parameterised route). When
   * absent, both keys keep carrying the request path.
   */
  bucket?: string;
}): MiddlewareHandler {
  // An empty name would pin every route that passes it to one shared key.
  if (opts.bucket !== undefined && opts.bucket.trim() === "") {
    throw new Error("rateLimit: bucket must be a non-empty name");
  }
  return async (c, next) => {
    const ip = clientIp(c);
    const now = Date.now();
    // With a bucket name the keys are pinned to it; without one they stay
    // per path, exactly as before the option existed.
    const scope = opts.bucket ?? c.req.path;

    // Always limit by client IP + path (or the route's fixed bucket).
    let { limited, resetAt } = hit(`ip:${ip}:${scope}`, opts.max, opts.windowMs);

    // Defense in depth: also limit by an app-supplied identity (e.g. email) so a
    // single account cannot be brute-forced from a rotating set of source IPs.
    // With identityPerClientIp the identity bucket is per (identity, IP) instead:
    // see the option for what that gives up.
    if (!limited && opts.keyGenerator) {
      const extra = await opts.keyGenerator(c);
      if (extra) {
        const idKey = identityBucketKey(extra, ip, scope, opts.identityPerClientIp === true);
        const res = hit(idKey, opts.max, opts.windowMs);
        limited = res.limited;
        if (res.resetAt > resetAt) resetAt = res.resetAt;
      }
    }

    if (limited) {
      const retryAfter = Math.ceil((resetAt - now) / 1000);
      c.header("Retry-After", String(retryAfter));
      return c.json(
        { error: "rate_limited", message: "Too many requests. Please try again later." },
        429,
      );
    }

    await next();
  };
}

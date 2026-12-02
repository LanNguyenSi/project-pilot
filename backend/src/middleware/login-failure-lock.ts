import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config/index.js";

/**
 * Per-email failed-login lock, independent of the client address.
 *
 * The request limiter in `rate-limit.ts` counts requests per client address
 * (and per email AND address for login), so a password guess spread over many
 * source addresses is capped only per address. This module adds the missing
 * counter: failed password checks per submitted email, whatever address they
 * come from.
 *
 * Rule: FAILURE_LIMIT failures within FAILURE_WINDOW_MS lock that email's
 * login for LOCK_BASE_MS. Each further lock that follows without a clean
 * success in between doubles the duration up to LOCK_CAP_MS. A success while
 * the email is not locked, or a completed password reset, forgets the email.
 * While locked, a request answers 429 with Retry-After before any password is
 * checked, for every email alike, so the answer says nothing about whether the
 * account exists.
 *
 * Concurrency: a check-then-record scheme would let a burst of parallel
 * guesses all pass the lock check while the first ones are still inside the
 * (slow) password hash. beginLoginAttempt therefore reserves a slot before the
 * password is checked: failures + checks in flight >= FAILURE_LIMIT counts as
 * locked, so at most FAILURE_LIMIT password checks per email are ever admitted
 * between two lock decisions, however many requests arrive at once. A request
 * refused only because of the reservations gets 429 with a 1 second
 * Retry-After. Failures are recorded as before when the check ends and the
 * slot is released in a finally block.
 *
 * A failure that lands while the email is already locked is not counted. For a
 * reserved attempt that cannot happen through the reservations alone (the
 * admitted checks can only add up to the limit); it happens when known-device
 * requests (never reserved, never refused by the lock) start the lock while a
 * reserved check is still running. The lock is then already in force, and
 * counting those late failures would let one device lengthen a lock at will,
 * so they are dropped on purpose.
 *
 * A stranger who only knows an email must not be able to lock its owner out
 * for good. A browser that signed in successfully for that email holds a
 * signed known-device cookie (HMAC of the email hash and an expiry, keyed with
 * a subkey derived from SESSION_SECRET, so no new env). A request presenting a
 * valid cookie for the submitted email skips the lock check and still has to
 * pass the password check. Its failures still count toward the counter (a
 * stolen cookie is not a free brute-force channel for others), but are not
 * counted while the email is already locked.
 *
 * Known residuals, accepted:
 * - The counters live in process memory: lost on restart, and per process in a
 *   multi-instance deployment, so effective limits scale with the instance
 *   count.
 * - A device without the cookie (a new device, cleared cookies) stays
 *   lockable for as long as an attack lasts. The lock is capped at
 *   LOCK_CAP_MS and ends by itself, so the owner is delayed, never locked out
 *   for good.
 * - Every failed password check counts, including one that failed for a
 *   non-credential reason (a database error), because the route cannot tell
 *   them apart.
 * - A known-device cookie that is stolen with its browser profile exempts the
 *   thief from the lock until it expires; the password check still applies.
 */

export const FAILURE_LIMIT = 10;
export const FAILURE_WINDOW_MS = 15 * 60_000;
export const LOCK_BASE_MS = 60_000;
export const LOCK_CAP_MS = 15 * 60_000;
export const KNOWN_DEVICE_TTL_MS = 90 * 24 * 60 * 60_000;
/** Retry-After for a request refused only because earlier checks are still running. */
export const IN_FLIGHT_RETRY_SECONDS = 1;

/** Hard upper bound on the number of tracked emails (see makeRoom). */
export const MAX_LOGIN_FAILURE_ENTRIES = 10_000;

interface FailureEntry {
  failures: number;
  /** End of the current counting window; a failure after it restarts the count. */
  windowEnd: number;
  /** Number of locks since the email was last forgotten; drives the doubling. */
  level: number;
  /** Zero (or in the past) when not locked. */
  lockedUntil: number;
  /** The entry is dropped at this time; it also bounds how long `level` is remembered. */
  expiresAt: number;
  /** Password checks admitted by beginLoginAttempt that have not finished yet. */
  inFlight: number;
}

const store = new Map<string, FailureEntry>();
let maxEntries = MAX_LOGIN_FAILURE_ENTRIES;

/** Test hook: lower (or restore) the entry bound without editing the constant. */
export function setLoginFailureMaxEntriesForTests(n: number): void {
  maxEntries = n;
}

/** Test hook: empty the store and restore the production bound. */
export function resetLoginFailureStoreForTests(): void {
  store.clear();
  maxEntries = MAX_LOGIN_FAILURE_ENTRIES;
}

/** Test hook: current number of tracked emails. */
export function loginFailureStoreSizeForTests(): number {
  return store.size;
}

/** Normalised identity: the same lower-cased, trimmed form the limiter uses. */
function normalize(email: string): string {
  return email.toLowerCase().trim();
}

/** Fixed-length key, so the store's memory does not depend on the submitted email's size. */
function emailHash(email: string): string {
  return createHash("sha256").update(normalize(email)).digest("hex");
}

/** Drop every entry that has expired; returns nothing, runs from the timer and from makeRoom. */
export function sweepLoginFailures(now: number = Date.now()): void {
  for (const [key, entry] of store) {
    if (entry.expiresAt <= now) store.delete(key);
  }
}

setInterval(() => sweepLoginFailures(), 5 * 60_000).unref();

// Make room for one new email: drop expired entries, then evict the oldest
// entry that is NOT locked, and only when every entry is locked the oldest
// locked one. A flood of new emails therefore shortens the memory of counters
// first and removes a lock last. Nobody is refused because the store is full.
function makeRoom(now: number): void {
  if (store.size < maxEntries) return;
  sweepLoginFailures(now);
  if (store.size < maxEntries) return;
  for (const [key, entry] of store) {
    if (entry.lockedUntil <= now) {
      store.delete(key);
      if (store.size < maxEntries) return;
    }
  }
  while (store.size >= maxEntries) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

function newEntry(now: number): FailureEntry {
  return { failures: 0, windowEnd: now + FAILURE_WINDOW_MS, level: 0, lockedUntil: 0, expiresAt: now + FAILURE_WINDOW_MS, inFlight: 0 };
}

// Forget the email. An entry that still has checks in flight is reset instead
// of deleted, so their reservations are not lost.
function forget(key: string, now: number): void {
  const entry = store.get(key);
  if (!entry) return;
  if (entry.inFlight > 0) {
    Object.assign(entry, newEntry(now), { inFlight: entry.inFlight });
  } else {
    store.delete(key);
  }
}

function liveEntry(key: string, now: number): FailureEntry | undefined {
  const entry = store.get(key);
  if (entry && entry.expiresAt <= now) {
    store.delete(key);
    return undefined;
  }
  return entry;
}

// Seconds (rounded up, so a fraction of a second left still counts as locked)
// until the entry's lock ends, or 0 when it is not locked.
function lockSeconds(entry: FailureEntry | undefined, now: number): number {
  if (!entry || entry.lockedUntil <= now) return 0;
  return Math.ceil((entry.lockedUntil - now) / 1000);
}

/** Seconds (rounded up) until the email may sign in again, or 0 when it is not locked. */
export function loginLockRetryAfter(email: string, now: number = Date.now()): number {
  return lockSeconds(liveEntry(emailHash(email), now), now);
}

export type LoginAttempt =
  | { allowed: true; release: () => void }
  | { allowed: false; retryAfter: number };

/**
 * Admit one password check for the email, or refuse it with a Retry-After in
 * seconds. Refused while the email is locked, and while the failures counted so
 * far plus the checks still running already reach FAILURE_LIMIT (see the
 * module comment). The caller must call `release` exactly when its check ends,
 * after recording the failure or the success; calling it twice is harmless.
 */
export function beginLoginAttempt(email: string, now: number = Date.now()): LoginAttempt {
  const key = emailHash(email);
  let entry = liveEntry(key, now);
  const locked = lockSeconds(entry, now);
  if (locked > 0) return { allowed: false, retryAfter: locked };
  if (entry) {
    // Failures of a window that has ended no longer count (the same rule
    // recordLoginFailure applies before it counts the next one). Entries are
    // dropped when their window ends, so today this only guards that invariant.
    const counted = entry.windowEnd > now ? entry.failures : 0;
    if (counted + entry.inFlight >= FAILURE_LIMIT) {
      return { allowed: false, retryAfter: IN_FLIGHT_RETRY_SECONDS };
    }
  } else {
    makeRoom(now);
    entry = newEntry(now);
    store.set(key, entry);
  }
  entry.inFlight++;
  const reserved = entry;
  let released = false;
  return {
    allowed: true,
    release() {
      if (released) return;
      released = true;
      // The entry may have been evicted (and even replaced) meanwhile.
      if (store.get(key) !== reserved) return;
      reserved.inFlight--;
      const idle = reserved.inFlight <= 0 && reserved.failures === 0 && reserved.level === 0 && reserved.lockedUntil <= Date.now();
      if (idle) store.delete(key);
    },
  };
}

/** Count one failed password check for the email; may start (or lengthen) a lock. */
export function recordLoginFailure(email: string, now: number = Date.now()): void {
  const key = emailHash(email);
  let entry = liveEntry(key, now);
  // Already locked: the lock is in force, nothing to count. This also keeps a
  // known-device client from escalating the lock while it is in effect, and
  // drops a late failure of a reserved check on purpose (see the module comment).
  if (entry && entry.lockedUntil > now) return;
  if (entry) {
    // Delete and re-insert so Map order follows the last activity, which is
    // what eviction relies on.
    store.delete(key);
  } else {
    makeRoom(now);
    entry = newEntry(now);
  }
  if (entry.windowEnd <= now) {
    entry.failures = 0;
    entry.windowEnd = now + FAILURE_WINDOW_MS;
  }
  entry.failures++;
  if (entry.failures >= FAILURE_LIMIT) {
    entry.level++;
    const duration = Math.min(LOCK_BASE_MS * 2 ** (entry.level - 1), LOCK_CAP_MS);
    entry.lockedUntil = now + duration;
    entry.failures = 0;
    entry.windowEnd = 0;
  }
  // Level survives one more failure window after a lock ends, so an attacker
  // who comes back immediately meets the longer lock.
  entry.expiresAt = Math.max(entry.windowEnd, entry.lockedUntil + FAILURE_WINDOW_MS);
  store.set(key, entry);
}

/**
 * A successful sign-in forgets the email, unless the email is locked right
 * now (a known-device sign-in during an attack must not end the lock for the
 * attacker).
 */
export function recordLoginSuccess(email: string, now: number = Date.now()): void {
  const key = emailHash(email);
  const entry = liveEntry(key, now);
  if (entry && entry.lockedUntil > now) return;
  forget(key, now);
}

/** A completed password reset proves ownership: forget the email, lock included. */
export function clearLoginFailures(email: string, now: number = Date.now()): void {
  forget(emailHash(email), now);
}

// --- known-device cookie -------------------------------------------------

// Subkey derived from SESSION_SECRET with a purpose label, so the HMAC key of
// this cookie is not the raw secret used for the credential encryption key.
function deviceKey(): Buffer {
  return createHmac("sha256", config.SESSION_SECRET).update("project-pilot:login-known-device:v1").digest();
}

export function knownDeviceCookieName(email: string): string {
  // Keyed, so the name does not let anyone who sees a Cookie header test
  // guessed emails against it.
  const tag = createHmac("sha256", deviceKey()).update(`name|${emailHash(email)}`).digest("hex").slice(0, 16);
  return `known_device_${tag}`;
}

function deviceSignature(email: string, expiresAt: number): string {
  return createHmac("sha256", deviceKey()).update(`${emailHash(email)}|${expiresAt}`).digest("base64url");
}

/** Cookie value `<expiry epoch ms>.<signature>`, bound to the email by the signature. */
export function makeKnownDeviceValue(email: string, now: number = Date.now()): string {
  const expiresAt = now + KNOWN_DEVICE_TTL_MS;
  return `${expiresAt}.${deviceSignature(email, expiresAt)}`;
}

/** True only for an unexpired value whose signature matches this email. */
export function verifyKnownDeviceValue(email: string, value: string | undefined, now: number = Date.now()): boolean {
  if (!value) return false;
  const dot = value.indexOf(".");
  if (dot <= 0) return false;
  const expiryText = value.slice(0, dot);
  if (!/^\d{1,16}$/.test(expiryText)) return false;
  const expiresAt = Number(expiryText);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;
  const given = Buffer.from(value.slice(dot + 1));
  const expected = Buffer.from(deviceSignature(email, expiresAt));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Does the request carry a valid known-device cookie for this email? */
export function hasKnownDevice(c: Context, email: string): boolean {
  return verifyKnownDeviceValue(email, getCookie(c, knownDeviceCookieName(email)));
}

/** Set (or refresh) the known-device cookie after a successful sign-in. */
export function setKnownDeviceCookie(c: Context, email: string): void {
  setCookie(c, knownDeviceCookieName(email), makeKnownDeviceValue(email), {
    httpOnly: true,
    secure: config.NODE_ENV === "production",
    sameSite: "Strict",
    path: "/",
    maxAge: Math.floor(KNOWN_DEVICE_TTL_MS / 1000),
  });
}

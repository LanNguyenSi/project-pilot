import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import { config } from "../config/index.js";
import { buildKeyring, type CredentialKeyring } from "./credential-keys.js";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12; // NIST recommended for GCM
const SALT_LENGTH = 16;
const KEY_LENGTH = 32;
const AUTH_TAG_LENGTH = 16;

// Stored formats. Without CREDENTIAL_KEY every value is written in the legacy
// shape `salt:iv:tag:ciphertext` (four hex parts) under a key scrypt derives
// from SESSION_SECRET. With CREDENTIAL_KEY it is `v2:keyId:iv:tag:ciphertext`
// (five parts, the first the literal marker). The two cannot be confused: a
// legacy value has four parts and a hex salt first, a v2 value has five parts.
const V2_MARKER = "v2";

// Upper bound for cached derivations. Every stored credential has its own salt,
// so the cache would otherwise grow with the number of credentials ever read.
export const KEY_CACHE_MAX = 256;

// Derived legacy keys, kept for decrypt only. The cache key is the secret the
// key came from plus the salt, so one salt under another secret is a miss.
// The value is the pending derivation, so concurrent decrypts of one salt
// share a single scrypt run. A Map iterates in insertion order, which makes
// the first key the oldest. Only legacy values derive per salt: a v2 value
// uses the configured key directly and needs no cache.
const keyCache = new Map<string, Promise<Buffer>>();

// scrypt runs on the libuv thread pool, so the event loop keeps serving requests.
function deriveKeyUncached(secret: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, KEY_LENGTH, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

// Only a fingerprint of the secret is part of a cache key, so the secret
// itself is not kept as a map key. Never logged or returned.
let fingerprintMemo: { secret: string; fingerprint: string } | null = null;
function secretFingerprint(secret: string): string {
  if (fingerprintMemo?.secret !== secret) {
    fingerprintMemo = {
      secret,
      fingerprint: createHash("sha256").update(secret).digest("hex").slice(0, 16),
    };
  }
  return fingerprintMemo.fingerprint;
}

function deriveKeyCached(secret: string, salt: Buffer): Promise<Buffer> {
  const cacheKey = `${secretFingerprint(secret)}:${salt.toString("hex")}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;

  const pending = deriveKeyUncached(secret, salt);
  keyCache.set(cacheKey, pending);
  // A failed derivation must not be served to the next caller.
  pending.catch(() => {
    if (keyCache.get(cacheKey) === pending) keyCache.delete(cacheKey);
  });
  while (keyCache.size > KEY_CACHE_MAX) {
    const oldest = keyCache.keys().next().value;
    if (oldest === undefined) break;
    keyCache.delete(oldest);
  }
  return pending;
}

// The keyring is rebuilt only when the configured strings change. They are
// validated at startup by the config layer, so a failure here means a value that
// bypassed it.
let keyringMemo: { current?: string; old?: string; keyring: CredentialKeyring } | null = null;
function keyring(): CredentialKeyring {
  const current = config.CREDENTIAL_KEY;
  const old = config.CREDENTIAL_KEYS_OLD;
  if (!keyringMemo || keyringMemo.current !== current || keyringMemo.old !== old) {
    keyringMemo = { current, old, keyring: buildKeyring(current, old) };
  }
  return keyringMemo.keyring;
}

/** True when CREDENTIAL_KEY is set, so new values are written in the v2 format. */
export function hasCredentialKey(): boolean {
  return keyring().current !== null;
}

/**
 * True when `encoded` is a v2 value under the current CREDENTIAL_KEY. Legacy
 * values, v2 values under another key and anything malformed are not.
 */
export function isUnderCurrentKey(encoded: string): boolean {
  const current = keyring().current;
  if (!current) return false;
  const parts = encoded.split(":");
  return parts.length === 5 && parts[0] === V2_MARKER && parts[1] === current.id;
}

// The marker and the key id are authenticated, so a value cannot be moved to
// another format or key id without the tag check failing.
function v2Aad(keyId: string): Buffer {
  return Buffer.from(`${V2_MARKER}:${keyId}`, "utf8");
}

async function encryptLegacy(plaintext: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  // Fresh salt per write: a cache entry could never be hit again, so skip it.
  const key = await deriveKeyUncached(config.SESSION_SECRET, salt);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);

  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");

  const tag = cipher.getAuthTag();

  // salt:iv:tag:ciphertext
  return `${salt.toString("hex")}:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted}`;
}

function encryptV2(plaintext: string, current: NonNullable<CredentialKeyring["current"]>): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, current.encryptionKey, iv, { authTagLength: AUTH_TAG_LENGTH });
  cipher.setAAD(v2Aad(current.id));

  let encrypted = cipher.update(plaintext, "utf8", "hex");
  encrypted += cipher.final("hex");

  const tag = cipher.getAuthTag();

  // v2:keyId:iv:tag:ciphertext
  return `${V2_MARKER}:${current.id}:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted}`;
}

export async function encrypt(plaintext: string): Promise<string> {
  const current = keyring().current;
  return current ? encryptV2(plaintext, current) : encryptLegacy(plaintext);
}

// Node reads hex up to the first character it does not know and ignores the
// rest, so a part with something appended would otherwise still decrypt, and
// a short part would be read as whatever its leading bytes give. Every part
// of both formats is checked whole before any parsing or key derivation: the
// fixed-length parts at their full length (salt, iv and tag are 16, 12 and
// 16 bytes, the sizes encrypt() writes and has written since the first
// release), the ciphertext whole bytes.
const SALT_HEX = new RegExp(`^[0-9a-fA-F]{${SALT_LENGTH * 2}}$`);
const IV_HEX = new RegExp(`^[0-9a-fA-F]{${IV_LENGTH * 2}}$`);
const TAG_HEX = new RegExp(`^[0-9a-fA-F]{${AUTH_TAG_LENGTH * 2}}$`);
const CIPHERTEXT_HEX = /^(?:[0-9a-fA-F]{2})*$/;

async function decryptLegacy(parts: string[]): Promise<string> {
  const [saltHex, ivHex, tagHex, ciphertext] = parts;
  if (
    !SALT_HEX.test(saltHex!) ||
    !IV_HEX.test(ivHex!) ||
    !TAG_HEX.test(tagHex!) ||
    !CIPHERTEXT_HEX.test(ciphertext!)
  ) {
    throw new Error("Invalid encrypted format");
  }
  const salt = Buffer.from(saltHex!, "hex");
  // Legacy values always read under SESSION_SECRET, whatever CREDENTIAL_KEY is.
  const key = await deriveKeyCached(config.SESSION_SECRET, salt);
  const iv = Buffer.from(ivHex!, "hex");
  const tag = Buffer.from(tagHex!, "hex");

  // authTagLength rejects a shortened tag, which GCM would otherwise accept.
  // Values written by earlier releases carry the full 16-byte tag.
  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  decipher.setAuthTag(tag);

  let decrypted = decipher.update(ciphertext!, "hex", "utf8");
  decrypted += decipher.final("utf8");

  return decrypted;
}

function decryptV2(parts: string[]): string {
  const [, keyId, ivHex, tagHex, ciphertext] = parts;
  if (!IV_HEX.test(ivHex!) || !TAG_HEX.test(tagHex!) || !CIPHERTEXT_HEX.test(ciphertext!)) {
    throw new Error("Invalid encrypted format");
  }
  // The key is chosen by its id alone. A value is never tried against the
  // other keys, which would hide a misconfiguration and let a changed id
  // succeed under a key the value was not written for.
  const key = keyring().byId.get(keyId!);
  if (!key) throw new Error("Unknown credential key id");

  // authTagLength rejects a shortened tag, which GCM would otherwise accept.
  const decipher = createDecipheriv(ALGORITHM, key.encryptionKey, Buffer.from(ivHex!, "hex"), {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAAD(v2Aad(key.id));
  decipher.setAuthTag(Buffer.from(tagHex!, "hex"));

  let decrypted = decipher.update(ciphertext!, "hex", "utf8");
  decrypted += decipher.final("utf8");

  return decrypted;
}

export async function decrypt(encoded: string): Promise<string> {
  const parts = encoded.split(":");
  if (parts.length === 4) return decryptLegacy(parts);
  if (parts.length === 5 && parts[0] === V2_MARKER) return decryptV2(parts);
  throw new Error("Invalid encrypted format");
}

/** Test hook: drop all cached derivations. */
export function clearKeyCache(): void {
  keyCache.clear();
}

/** Test hook: number of cached (or pending) derivations. */
export function keyCacheSize(): number {
  return keyCache.size;
}

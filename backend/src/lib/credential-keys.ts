import { createHmac, hkdfSync } from "node:crypto";

// Parsing of the optional credential keys (CREDENTIAL_KEY, CREDENTIAL_KEYS_OLD).
// Kept apart from crypto.ts because the config layer validates the same values
// at startup, and crypto.ts imports the config: a shared home without that
// import avoids a cycle. Nothing here reads the config or the environment.

export const CREDENTIAL_KEY_BYTES = 32;

const KEY_ID_LABEL = "project-pilot:credential-key-id:v1";
const ENCRYPTION_KEY_LABEL = "project-pilot:credential-encryption:v1";

export type CredentialKeySource = "CREDENTIAL_KEY" | "CREDENTIAL_KEYS_OLD";

export interface CredentialKey {
  /** Non-secret id, stored in the clear in every value written under this key. */
  id: string;
  /** AES-256 key derived from the configured key material. */
  encryptionKey: Buffer;
  source: CredentialKeySource;
  /** True for a key a person could have typed or copied from an example. */
  placeholder: boolean;
}

export interface CredentialKeyring {
  /** The key new values are written under; null when none is configured. */
  current: CredentialKey | null;
  /** Every configured key, the current one included, looked up by id only. */
  byId: Map<string, CredentialKey>;
}

/**
 * Thrown for an unusable key configuration. The message names the variable and
 * the problem, never a key value.
 */
export class CredentialKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialKeyError";
  }
}

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY = /^[A-Za-z0-9+/_-]+={0,2}$/;

function decodeKeyMaterial(raw: string): Buffer | null {
  let decoded: Buffer;
  if (HEX_KEY.test(raw)) {
    decoded = Buffer.from(raw, "hex");
  } else if (BASE64_KEY.test(raw)) {
    decoded = Buffer.from(raw, "base64");
  } else {
    return null;
  }
  return decoded.length === CREDENTIAL_KEY_BYTES ? decoded : null;
}

// Not a plain hash of the key, and only the first 8 bytes of the HMAC. The id
// is stored next to the ciphertext, so it confirms a guessed key to anyone who
// holds a guess (that is why a key must be 32 random bytes, never a passphrase).
// For a random 32-byte key it reveals nothing usable.
function keyId(material: Buffer): string {
  return createHmac("sha256", material).update(KEY_ID_LABEL).digest("hex").slice(0, 16);
}

function encryptionKeyOf(material: Buffer): Buffer {
  return Buffer.from(
    hkdfSync("sha256", material, Buffer.alloc(0), ENCRYPTION_KEY_LABEL, CREDENTIAL_KEY_BYTES),
  );
}

function isPlaceholderMaterial(material: Buffer): boolean {
  return material.every((byte) => byte === material[0]);
}

function toKey(raw: string, source: CredentialKeySource, label: string): CredentialKey {
  const material = decodeKeyMaterial(raw);
  if (!material) {
    throw new CredentialKeyError(
      `${label} is not a valid credential key: expected ${CREDENTIAL_KEY_BYTES} random bytes as base64 or hex (openssl rand -base64 32)`,
    );
  }
  return {
    id: keyId(material),
    encryptionKey: encryptionKeyOf(material),
    source,
    placeholder: isPlaceholderMaterial(material),
  };
}

/**
 * Builds the keyring from the two optional settings. An absent, empty or
 * blank value counts as not set. `oldRaw` is a list separated by commas or
 * whitespace; those keys only decrypt. Throws CredentialKeyError for an invalid
 * key or one configured twice (equal keys have equal ids).
 */
export function buildKeyring(
  currentRaw: string | undefined,
  oldRaw: string | undefined,
): CredentialKeyring {
  const byId = new Map<string, CredentialKey>();
  let current: CredentialKey | null = null;

  const add = (key: CredentialKey, label: string): void => {
    if (byId.has(key.id)) {
      throw new CredentialKeyError(`${label} repeats a key that is already configured`);
    }
    byId.set(key.id, key);
  };

  const currentValue = currentRaw?.trim();
  if (currentValue) {
    current = toKey(currentValue, "CREDENTIAL_KEY", "CREDENTIAL_KEY");
    add(current, "CREDENTIAL_KEY");
  }

  const oldValues = (oldRaw ?? "").split(/[\s,]+/).filter((entry) => entry !== "");
  oldValues.forEach((value, index) => {
    const label = `CREDENTIAL_KEYS_OLD entry ${index + 1}`;
    add(toKey(value, "CREDENTIAL_KEYS_OLD", label), label);
  });

  return { current, byId };
}

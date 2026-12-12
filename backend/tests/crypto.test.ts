import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { scryptSync, createCipheriv, randomBytes, hkdfSync } from "node:crypto";

// Counts and optionally fails the real scrypt so the cache and the sharing of
// pending derivations can be observed.
const scryptControl = vi.hoisted(() => ({ calls: 0, failNext: false }));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    scrypt: ((...args: Parameters<typeof actual.scrypt>) => {
      scryptControl.calls++;
      if (scryptControl.failNext) {
        scryptControl.failNext = false;
        const cb = args[args.length - 1] as (err: Error | null, key?: Buffer) => void;
        setImmediate(() => cb(new Error("scrypt failed")));
        return;
      }
      return (actual.scrypt as (...a: unknown[]) => void)(...args);
    }) as typeof actual.scrypt,
  };
});

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    FRONTEND_URL: "http://localhost:3000",
    BACKEND_URL: "http://localhost:3001",
  },
  hasGitHubOAuthConfigured: false,
}));

import { config } from "../src/config/index.js";
import {
  encrypt,
  decrypt,
  clearKeyCache,
  keyCacheSize,
  KEY_CACHE_MAX,
  hasCredentialKey,
  isUnderCurrentKey,
} from "../src/lib/crypto.js";

// The mocked config is a plain object: the key settings are written per test.
const settings = config as unknown as Record<string, string | undefined>;
const SESSION_SECRET = settings.SESSION_SECRET!;

// 32 random bytes each; KEY_A also as base64 (the same bytes).
const KEY_A = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const KEY_A_BASE64 = "obLD1OX2BxgpOktcbX6PkKGyw9Tl9gcYKTpLXG1+j5A=";
const KEY_B = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const KEY_C = "5566778899aabbccddeeff00112233445566778899aabbccddeeff0011223344";
// Written once with an independent script from KEY_A: pins the v2 layout.
const KEY_A_ID = "fb31e9598b7b6df5";
const V2_FIXTURE_A =
  "v2:fb31e9598b7b6df5:0102030405060708090a0b0c:e75f00a623a8ece538f4d4e266e31c3d:e927f1173a";
const V2_PARTS = V2_FIXTURE_A.split(":");

function useKeys(current?: string, old?: string): void {
  settings.CREDENTIAL_KEY = current;
  settings.CREDENTIAL_KEYS_OLD = old;
}

describe("crypto (AES-256-GCM)", () => {
  describe("round-trip", () => {
    it("decrypts a normal string back to the original", async () => {
      const s = "hello world";
      expect(await decrypt(await encrypt(s))).toBe(s);
    });

    it("decrypts an empty string", async () => {
      const s = "";
      expect(await decrypt(await encrypt(s))).toBe(s);
    });

    it("decrypts a unicode and long string", async () => {
      const s = "こんにちは world! 😀 " + "x".repeat(500);
      expect(await decrypt(await encrypt(s))).toBe(s);
    });
  });

  describe("format", () => {
    it("returns exactly 4 colon-separated parts", async () => {
      const parts = (await encrypt("test")).split(":");
      expect(parts).toHaveLength(4);
    });

    it("salt part is 32 hex chars (16 bytes)", async () => {
      const [salt] = (await encrypt("test")).split(":");
      expect(salt).toHaveLength(32);
      expect(salt).toMatch(/^[0-9a-f]+$/);
    });

    it("iv part is 24 hex chars (12 bytes)", async () => {
      const [, iv] = (await encrypt("test")).split(":");
      expect(iv).toHaveLength(24);
      expect(iv).toMatch(/^[0-9a-f]+$/);
    });

    it("tag and ciphertext parts are valid hex", async () => {
      const [, , tag, ciphertext] = (await encrypt("test data")).split(":");
      expect(tag).toMatch(/^[0-9a-f]+$/);
      expect(ciphertext).toMatch(/^[0-9a-f]+$/);
    });
  });

  describe("non-determinism", () => {
    it("two encryptions of the same input produce different ciphertexts", async () => {
      const s = "same input string";
      const a = await encrypt(s);
      const b = await encrypt(s);
      expect(a).not.toBe(b);
    });

    it("both ciphertexts decrypt back to the original", async () => {
      const s = "same input string";
      const a = await encrypt(s);
      const b = await encrypt(s);
      expect(await decrypt(a)).toBe(s);
      expect(await decrypt(b)).toBe(s);
    });
  });

  describe("guard: invalid format throws", () => {
    it('throws "Invalid encrypted format" for 3-part input', async () => {
      await expect(decrypt("only:three:parts")).rejects.toThrow("Invalid encrypted format");
    });

    it('throws "Invalid encrypted format" for 5-part input (a:b:c:d:e)', async () => {
      await expect(decrypt("a:b:c:d:e")).rejects.toThrow("Invalid encrypted format");
    });

    it('throws "Invalid encrypted format" for input with no colons', async () => {
      await expect(decrypt("noparts")).rejects.toThrow("Invalid encrypted format");
    });
  });

  describe("auth-tag tamper rejection (GCM integrity)", () => {
    // No test here matches the error message: the GCM failure text comes from
    // OpenSSL and its wording changes across versions (Node 22 and Node 26
    // already differ), so an assertion on it would break on a runtime upgrade.
    // Instead each test proves three things without any message text: the
    // untampered value decrypts (so the fixture and key are fine), the
    // tampered value makes decrypt throw (a capture, so a non-throwing
    // decrypt yields err = null and fails the instanceof assert), and the
    // rejection is not decrypt's own malformed-input guard, the only throw
    // before the GCM final (the scrypt mock is never armed in these tests).
    it("rejects when the auth tag segment is tampered", async () => {
      const enc = await encrypt("secret data");
      // Control: the untampered value decrypts, so the failure below can
      // only come from the one byte flipped next.
      expect(await decrypt(enc)).toBe("secret data");
      const parts = enc.split(":");
      // Flip the last byte of the auth tag — any 1-bit change invalidates GCM.
      const tag = parts[2]!;
      const lastByte = tag.slice(-2);
      parts[2] = tag.slice(0, -2) + (lastByte === "ff" ? "00" : "ff");
      const err = await decrypt(parts.join(":")).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      // Well-formed 4-part hex input, so the only pre-cipher guard cannot be
      // the source: the rejection is the GCM integrity failure itself.
      expect((err as Error).message).not.toBe("Invalid encrypted format");
    });

    it("rejects a legacy value whose tag was cut short", async () => {
      // A prefix of the tag is not whole hex at the full tag length, so the
      // format check now refuses it before the tag length check is reached;
      // the pinned authTagLength stays as the backstop behind that check.
      // The untampered value is a control, and the literal fixture below
      // ("decrypts a literal fixture written by the synchronous implementation")
      // proves a full-length tag from the earlier code still reads.
      const enc = await encrypt("secret data");
      expect(await decrypt(enc)).toBe("secret data");
      const parts = enc.split(":");
      parts[2] = parts[2]!.slice(0, 16);
      await expect(decrypt(parts.join(":"))).rejects.toThrow("Invalid encrypted format");
    });

    it("rejects when the ciphertext segment is tampered", async () => {
      // Use a non-empty plaintext so the ciphertext segment is non-empty.
      const enc = await encrypt("secret data that is long enough");
      expect(await decrypt(enc)).toBe("secret data that is long enough");
      const parts = enc.split(":");
      const ct = parts[3]!;
      const lastByte = ct.slice(-2);
      parts[3] = ct.slice(0, -2) + (lastByte === "ff" ? "00" : "ff");
      const err = await decrypt(parts.join(":")).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toBe("Invalid encrypted format");
    });
  });

  describe("compatibility with ciphertexts from the synchronous implementation", () => {
    it("decrypts a value produced with scryptSync and the same format", async () => {
      const salt = randomBytes(16);
      const iv = randomBytes(12);
      const key = scryptSync("test-session-secret-must-be-32chars!!", salt, 32);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = cipher.update("legacy-token", "utf8", "hex") + cipher.final("hex");
      const legacy = [salt, iv, cipher.getAuthTag()].map((b) => b.toString("hex")).join(":") + ":" + body;
      await expect(decrypt(legacy)).resolves.toBe("legacy-token");
    });

    it("decrypts a literal fixture written by the synchronous implementation", async () => {
      // Produced once with scryptSync, salt 00112233445566778899aabbccddeeff, iv
      // aabbccddeeff001122334455 and the test SESSION_SECRET, plaintext "fixed".
      const fixture =
        "00112233445566778899aabbccddeeff:aabbccddeeff001122334455:" +
        "e4f9b9195ec1ca039b65909ef3540e0b:cd5380e410";
      await expect(decrypt(fixture)).resolves.toBe("fixed");
    });
  });

  describe("key cache", () => {
    beforeEach(() => {
      clearKeyCache();
      scryptControl.calls = 0;
      scryptControl.failNext = false;
    });

    it("does not fill the cache on encrypt", async () => {
      await encrypt("a");
      expect(keyCacheSize()).toBe(0);
    });

    it("reuses the derived key for repeated decrypts of one ciphertext", async () => {
      const enc = await encrypt("a");
      scryptControl.calls = 0;
      await decrypt(enc);
      await decrypt(enc);
      expect(scryptControl.calls).toBe(1);
    });

    it("shares one derivation between concurrent decrypts of the same salt", async () => {
      const enc = await encrypt("shared");
      scryptControl.calls = 0;
      const results = await Promise.all([decrypt(enc), decrypt(enc), decrypt(enc)]);
      expect(results).toEqual(["shared", "shared", "shared"]);
      expect(scryptControl.calls).toBe(1);
    });

    it("evicts the oldest entry once the bound is exceeded", async () => {
      const first = await encrypt("first");
      await decrypt(first);
      const fillers = await Promise.all(
        Array.from({ length: KEY_CACHE_MAX }, (_, i) => encrypt(`filler-${i}`)),
      );
      await Promise.all(fillers.map((f) => decrypt(f)));
      expect(keyCacheSize()).toBe(KEY_CACHE_MAX);
      scryptControl.calls = 0;
      await decrypt(first); // evicted, so it derives again
      expect(scryptControl.calls).toBe(1);
      expect(keyCacheSize()).toBe(KEY_CACHE_MAX);
    }, 30_000);

    it("does not cache a rejected derivation", async () => {
      const enc = await encrypt("retry");
      clearKeyCache();
      scryptControl.calls = 0;
      scryptControl.failNext = true;
      await expect(decrypt(enc)).rejects.toThrow("scrypt failed");
      expect(keyCacheSize()).toBe(0);
      await expect(decrypt(enc)).resolves.toBe("retry");
      expect(scryptControl.calls).toBe(2);
    });

    it("a late rejection does not delete a newer derivation of the same salt", async () => {
      const enc = await encrypt("newer");
      clearKeyCache();
      scryptControl.calls = 0;
      scryptControl.failNext = true;
      const failing = decrypt(enc); // rejects on the next tick
      clearKeyCache(); // the failing derivation is no longer the cached entry
      const fresh = decrypt(enc); // inserts a new pending derivation for the same salt
      await expect(failing).rejects.toThrow("scrypt failed");
      expect(keyCacheSize()).toBe(1);
      await expect(fresh).resolves.toBe("newer");
      await expect(decrypt(enc)).resolves.toBe("newer");
      expect(scryptControl.calls).toBe(2);
    });
  });

  describe("CREDENTIAL_KEY: v2 format and key ids", () => {
    beforeEach(() => {
      useKeys(KEY_A);
      settings.SESSION_SECRET = SESSION_SECRET;
    });
    afterEach(() => {
      useKeys(undefined, undefined);
      settings.SESSION_SECRET = SESSION_SECRET;
    });

    it("writes v2 with a non-secret id and round-trips unicode and empty text", async () => {
      for (const text of ["hello", "", "こんにちは 😀 " + "x".repeat(300)]) {
        const enc = await encrypt(text);
        const parts = enc.split(":");
        expect(parts).toHaveLength(5);
        expect(parts[0]).toBe("v2");
        expect(parts[1]).toBe(KEY_A_ID);
        expect(parts[2]).toMatch(/^[0-9a-f]{24}$/);
        expect(parts[3]).toMatch(/^[0-9a-f]{32}$/);
        expect(parts[4]).toMatch(/^[0-9a-f]*$/);
        expect(enc).not.toContain(KEY_A);
        expect(await decrypt(enc)).toBe(text);
      }
    });

    it("two encryptions of one input differ", async () => {
      expect(await encrypt("same")).not.toBe(await encrypt("same"));
    });

    it("reads the pinned v2 fixture", async () => {
      await expect(decrypt(V2_FIXTURE_A)).resolves.toBe("fixed");
    });

    it.each([
      { name: "hex", value: KEY_A },
      { name: "upper-case hex", value: KEY_A.toUpperCase() },
      { name: "base64", value: KEY_A_BASE64 },
      { name: "padded", value: `  ${KEY_A}\n` },
    ])("$name spelling of one key gives the same id and reads the same values", async ({ value }) => {
      useKeys(value);
      expect(await decrypt(V2_FIXTURE_A)).toBe("fixed");
      expect((await encrypt("x")).split(":")[1]).toBe(KEY_A_ID);
    });

    it("another key gets another id", async () => {
      useKeys(KEY_B);
      expect((await encrypt("x")).split(":")[1]).not.toBe(KEY_A_ID);
    });

    // Which format is written: the first two rows are the unchanged default.
    it.each([
      { name: "unset", current: undefined },
      { name: "empty", current: "" },
      { name: "blank", current: "   " },
    ])("CREDENTIAL_KEY $name keeps writing the legacy four-part format", async ({ current }) => {
      useKeys(current);
      expect(hasCredentialKey()).toBe(false);
      expect((await encrypt("x")).split(":")).toHaveLength(4);
    });

    it("an old-format value still reads with the key set", async () => {
      useKeys(undefined);
      const legacy = await encrypt("legacy-value");
      useKeys(KEY_A);
      expect(await decrypt(legacy)).toBe("legacy-value");
    });

    it("a v2 value does not depend on SESSION_SECRET", async () => {
      const enc = await encrypt("tok");
      settings.SESSION_SECRET = "another-session-secret-32-chars-long!!";
      expect(await decrypt(enc)).toBe("tok");
    });

    it.each([
      { name: "a v2 value of the current key", value: V2_FIXTURE_A, expected: true },
      { name: "four parts behind the marker", value: `v2:${KEY_A_ID}:${V2_PARTS[2]}:${V2_PARTS[3]}`, expected: false },
      { name: "six parts", value: `${V2_FIXTURE_A}:00`, expected: false },
      { name: "another marker with the current id", value: V2_FIXTURE_A.replace(/^v2/, "v3"), expected: false },
      { name: "no marker, the current id second", value: V2_FIXTURE_A.replace(/^v2/, "aa"), expected: false },
      { name: "another id", value: V2_FIXTURE_A.replace(KEY_A_ID, "0000000000000000"), expected: false },
    ])("reports $name as under the current key: $expected", ({ value, expected }) => {
      expect(isUnderCurrentKey(value)).toBe(expected);
    });

    it("reports which values lie under the current key", async () => {
      const current = await encrypt("a");
      useKeys(undefined);
      const legacy = await encrypt("b");
      useKeys(KEY_B, KEY_A);
      expect(isUnderCurrentKey(current)).toBe(false);
      expect(isUnderCurrentKey(legacy)).toBe(false);
      expect(isUnderCurrentKey("v2:garbage")).toBe(false);
      useKeys(KEY_A);
      expect(isUnderCurrentKey(current)).toBe(true);
      expect(isUnderCurrentKey(legacy)).toBe(false);
      useKeys(undefined);
      expect(isUnderCurrentKey(current)).toBe(false);
    });
  });

  describe("CREDENTIAL_KEYS_OLD: decrypt only, chosen by id", () => {
    afterEach(() => useKeys(undefined, undefined));

    it.each([
      { name: "comma list", old: `${KEY_C},${KEY_A}` },
      { name: "spaces and newlines", old: `${KEY_C}\n  ${KEY_A} ` },
      { name: "base64 entry", old: `${KEY_C}, ${KEY_A_BASE64}` },
    ])("reads a value of an old key ($name)", async ({ old }) => {
      useKeys(KEY_A);
      const enc = await encrypt("rotated");
      useKeys(KEY_B, old);
      expect(await decrypt(enc)).toBe("rotated");
    });

    it("writes only under the current key, never an old one", async () => {
      useKeys(KEY_B, KEY_A);
      const idB = (await encrypt("x")).split(":")[1];
      useKeys(KEY_B);
      expect(await decrypt(await encrypt("y"))).toBe("y");
      expect(idB).not.toBe(KEY_A_ID);
    });

    it("old keys alone read old values and leave writes in the legacy format", async () => {
      useKeys(KEY_A);
      const enc = await encrypt("kept");
      useKeys(undefined, KEY_A);
      expect(await decrypt(enc)).toBe("kept");
      expect((await encrypt("x")).split(":")).toHaveLength(4);
    });

    it("a value of a key that was removed from the list is unreadable", async () => {
      useKeys(KEY_A);
      const enc = await encrypt("gone");
      useKeys(KEY_B, KEY_C);
      await expect(decrypt(enc)).rejects.toThrow();
    });

    it("the id picks the key: a changed id is not tried against the other keys", async () => {
      useKeys(KEY_A);
      const enc = await encrypt("pinned");
      useKeys(KEY_B);
      const idB = (await encrypt("x")).split(":")[1]!;
      useKeys(KEY_B, KEY_A);
      // Control: the untouched value reads under A.
      expect(await decrypt(enc)).toBe("pinned");
      // Same value claiming key B: B is tried alone, A is not tried after it.
      const parts = enc.split(":");
      parts[1] = idB;
      await expect(decrypt(parts.join(":"))).rejects.toThrow();
    });
  });

  describe("v2 values that must be refused", () => {
    beforeEach(() => useKeys(KEY_A));
    afterEach(() => useKeys(undefined, undefined));

    // Every row starts from a value that reads (control below), then changes
    // one thing.
    const [, ID, IV, TAG, CT] = V2_FIXTURE_A.split(":") as [string, string, string, string, string];
    const flip = (hex: string) => hex.slice(0, -1) + (hex.endsWith("0") ? "1" : "0");
    it.each([
      { name: "unknown key id", value: `v2:0000000000000000:${IV}:${TAG}:${CT}` },
      { name: "empty key id", value: `v2::${IV}:${TAG}:${CT}` },
      { name: "key id with one character changed", value: `v2:${flip(ID)}:${IV}:${TAG}:${CT}` },
      { name: "flipped tag", value: `v2:${ID}:${IV}:${flip(TAG)}:${CT}` },
      { name: "flipped ciphertext", value: `v2:${ID}:${IV}:${TAG}:${flip(CT)}` },
      { name: "flipped iv", value: `v2:${ID}:${flip(IV)}:${TAG}:${CT}` },
      { name: "truncated tag", value: `v2:${ID}:${IV}:${TAG.slice(0, 16)}:${CT}` },
      { name: "short iv", value: `v2:${ID}:${IV.slice(0, 16)}:${TAG}:${CT}` },
      { name: "non-hex ciphertext", value: `v2:${ID}:${IV}:${TAG}:zz` },
      // Node reads hex up to the first bad character and ignores the rest, so
      // each part has to be checked whole.
      { name: "iv with non-hex characters appended", value: `v2:${ID}:${IV}zz:${TAG}:${CT}` },
      { name: "tag with non-hex characters appended", value: `v2:${ID}:${IV}:${TAG}zz:${CT}` },
      { name: "ciphertext with non-hex characters appended", value: `v2:${ID}:${IV}:${TAG}:${CT}zz` },
      { name: "odd-length ciphertext", value: `v2:${ID}:${IV}:${TAG}:${CT}0` },
      { name: "four parts behind the marker", value: `v2:${IV}:${TAG}:${CT}` },
      { name: "six parts", value: `v2:${ID}:${IV}:${TAG}:${CT}:00` },
      { name: "unknown marker", value: `v3:${ID}:${IV}:${TAG}:${CT}` },
      { name: "five parts without marker", value: `${ID}:${ID}:${IV}:${TAG}:${CT}` },
    ])("$name", async ({ value }) => {
      expect(await decrypt(V2_FIXTURE_A)).toBe("fixed");
      await expect(decrypt(value)).rejects.toThrow();
    });

    it("the marker and key id are authenticated: a value sealed without them is refused", async () => {
      // Same key material, same layout, but sealed without the associated data.
      const key = Buffer.from(
        hkdfSync("sha256", Buffer.from(KEY_A, "hex"), Buffer.alloc(0), "project-pilot:credential-encryption:v1", 32),
      );
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      const body = cipher.update("no-aad", "utf8", "hex") + cipher.final("hex");
      const withoutAad = `v2:${KEY_A_ID}:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${body}`;
      await expect(decrypt(withoutAad)).rejects.toThrow();
    });
  });

  describe("legacy values that must be refused", () => {
    // The same pinned fixture as in "decrypts a literal fixture written by
    // the synchronous implementation": salt 32 hex chars (16 bytes), iv 24
    // (12), tag 32 (16), a 5-byte ciphertext, plaintext "fixed". Every row
    // starts from that value, which reads (the control in the test), and
    // changes one part.
    const FIXTURE =
      "00112233445566778899aabbccddeeff:aabbccddeeff001122334455:" +
      "e4f9b9195ec1ca039b65909ef3540e0b:cd5380e410";
    const [SALT, IV, TAG, CT] = FIXTURE.split(":") as [string, string, string, string];
    it.each([
      // Node's hex parser stops at the first character it does not know and
      // silently drops the rest, so an appended part read as if it were
      // whole: each of these values decrypted before the whole-part checks.
      { name: "salt with non-hex characters appended", value: `${SALT}zz:${IV}:${TAG}:${CT}` },
      { name: "iv with non-hex characters appended", value: `${SALT}:${IV}zz:${TAG}:${CT}` },
      { name: "tag with non-hex characters appended", value: `${SALT}:${IV}:${TAG}zz:${CT}` },
      { name: "ciphertext with non-hex characters appended", value: `${SALT}:${IV}:${TAG}:${CT}zz` },
      { name: "odd-length ciphertext", value: `${SALT}:${IV}:${TAG}:${CT}0` },
      { name: "short salt", value: `${SALT.slice(0, 30)}:${IV}:${TAG}:${CT}` },
      { name: "short iv", value: `${SALT}:${IV.slice(0, 22)}:${TAG}:${CT}` },
      { name: "salt with hex characters prepended", value: `ab${SALT}:${IV}:${TAG}:${CT}` },
    ])("$name is refused as Invalid encrypted format", async ({ value }) => {
      expect(await decrypt(FIXTURE)).toBe("fixed");
      await expect(decrypt(value)).rejects.toThrow("Invalid encrypted format");
    });
  });

  describe("legacy key cache is separated by the secret", () => {
    beforeEach(() => {
      clearKeyCache();
      useKeys(undefined);
    });
    afterEach(() => {
      settings.SESSION_SECRET = SESSION_SECRET;
      clearKeyCache();
    });

    it("a salt cached under one secret is not served for another", async () => {
      const enc = await encrypt("secret-bound");
      expect(await decrypt(enc)).toBe("secret-bound"); // cached under the first secret
      settings.SESSION_SECRET = "another-session-secret-32-chars-long!!";
      await expect(decrypt(enc)).rejects.toThrow();
      settings.SESSION_SECRET = SESSION_SECRET;
      expect(await decrypt(enc)).toBe("secret-bound");
    });
  });
});

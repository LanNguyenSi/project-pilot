import { describe, it, expect, vi, beforeEach } from "vitest";
import { scryptSync, createCipheriv, randomBytes } from "node:crypto";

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

import { encrypt, decrypt, clearKeyCache, keyCacheSize, KEY_CACHE_MAX } from "../src/lib/crypto.js";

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
});

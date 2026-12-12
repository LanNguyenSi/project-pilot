// New file: no existing test drives a script under src/scripts. The script is
// run through its entry, main(argv, print), against an in-memory stand-in for
// the one Prisma table it touches; the real database run is a separate check.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import path from "node:path";

const db = vi.hoisted(() => ({
  rows: [] as { id: string; token: string; updatedAt: Date }[],
  findManyCalls: 0,
  failFindMany: null as Error | null,
  // Runs right after a page was read, before the script writes it back.
  afterRead: null as (() => void) | null,
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
  },
  hasGitHubOAuthConfigured: false,
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    $disconnect: vi.fn(async () => {}),
    serviceCredential: {
      findMany: vi.fn(async (args: Record<string, unknown>) => {
        db.findManyCalls++;
        if (db.failFindMany) throw db.failFindMany;
        // The stand-in evaluates only what the script may ask for: a page size,
        // the id order and an optional `id > value` filter. Any other option
        // (a cursor, skip, another filter) is refused, so the script cannot
        // pass a query that real Prisma answers differently. A filter by
        // value is exactly what a deleted row cannot break.
        const { select: _select, orderBy, take, where, ...unknown } = args;
        if (Object.keys(unknown).length > 0) throw new Error(`unsupported findMany option: ${Object.keys(unknown).join(",")}`);
        if (JSON.stringify(orderBy) !== '{"id":"asc"}') throw new Error("unsupported orderBy");
        let after: string | undefined;
        if (where !== undefined) {
          const filter = where as { id?: { gt?: unknown } };
          if (JSON.stringify(Object.keys(where as object)) !== '["id"]' || JSON.stringify(Object.keys(filter.id ?? {})) !== '["gt"]' || typeof filter.id?.gt !== "string") {
            throw new Error("unsupported where");
          }
          after = filter.id.gt;
        }
        const sorted = [...db.rows].sort((a, b) => (a.id < b.id ? -1 : 1));
        const page = sorted
          .filter((r) => after === undefined || r.id > after)
          .slice(0, take as number)
          .map((r) => ({ ...r }));
        db.afterRead?.();
        return page;
      }),
      updateMany: vi.fn(
        async (args: { where: { id: string; token: string }; data: { token: string; updatedAt?: Date } }) => {
          const row = db.rows.find((r) => r.id === args.where.id && r.token === args.where.token);
          if (!row) return { count: 0 };
          row.token = args.data.token;
          // @updatedAt stamps the write unless the caller passes its own value.
          row.updatedAt = args.data.updatedAt ?? new Date();
          return { count: 1 };
        },
      ),
    },
  },
}));

import { config } from "../src/config/index.js";
import { encrypt, decrypt, isUnderCurrentKey } from "../src/lib/crypto.js";
import { main } from "../src/scripts/reencrypt-credentials.js";

const settings = config as unknown as Record<string, string | undefined>;
const KEY_OLD = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const KEY_NEW = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const STAMP = new Date("2026-01-02T03:04:05.000Z");

async function seal(plaintext: string, key: string | undefined): Promise<string> {
  const before = [settings.CREDENTIAL_KEY, settings.CREDENTIAL_KEYS_OLD];
  settings.CREDENTIAL_KEY = key;
  settings.CREDENTIAL_KEYS_OLD = undefined;
  try {
    return await encrypt(plaintext);
  } finally {
    [settings.CREDENTIAL_KEY, settings.CREDENTIAL_KEYS_OLD] = before;
  }
}

async function run(...argv: string[]): Promise<{ code: number; output: string }> {
  const lines: string[] = [];
  const code = await main(argv, (line) => lines.push(line));
  return { code, output: lines.join("\n") };
}

const readable = async (id: string) => decrypt(db.rows.find((r) => r.id === id)!.token);

beforeEach(() => {
  db.rows = [];
  db.findManyCalls = 0;
  db.failFindMany = null;
  db.afterRead = null;
  settings.CREDENTIAL_KEY = KEY_NEW;
  settings.CREDENTIAL_KEYS_OLD = KEY_OLD;
});
afterEach(() => {
  settings.CREDENTIAL_KEY = undefined;
  settings.CREDENTIAL_KEYS_OLD = undefined;
});

async function seedMixed(): Promise<void> {
  db.rows = [
    { id: "a-legacy", token: await seal("legacy-plain", undefined), updatedAt: STAMP },
    { id: "b-old-key", token: await seal("old-key-plain", KEY_OLD), updatedAt: STAMP },
    { id: "c-current", token: await seal("current-plain", KEY_NEW), updatedAt: STAMP },
  ];
}

describe("reencrypt-credentials", () => {
  it("moves every value that is not under the current key and keeps updatedAt", async () => {
    await seedMixed();
    const untouched = db.rows[2]!.token;

    const { code, output } = await run();

    expect(code).toBe(0);
    expect(output).toBe("mode=write total=3 already_current=1 updated=2 skipped_changed=0 unreadable=0");
    for (const row of db.rows) {
      expect(isUnderCurrentKey(row.token)).toBe(true);
      expect(row.updatedAt).toEqual(STAMP);
    }
    expect(db.rows[2]!.token).toBe(untouched);
    expect(await readable("a-legacy")).toBe("legacy-plain");
    expect(await readable("b-old-key")).toBe("old-key-plain");
    expect(await readable("c-current")).toBe("current-plain");
  });

  it("a second run changes nothing", async () => {
    await seedMixed();
    await run();
    const after = db.rows.map((r) => ({ ...r }));

    const { code, output } = await run();

    expect(code).toBe(0);
    expect(output).toBe("mode=write total=3 already_current=3 updated=0 skipped_changed=0 unreadable=0");
    expect(db.rows).toEqual(after);
  });

  it("--dry-run reports what would change and writes nothing", async () => {
    await seedMixed();
    const before = db.rows.map((r) => ({ ...r }));

    const { code, output } = await run("--dry-run");

    expect(code).toBe(0);
    expect(output).toBe("mode=dry-run total=3 already_current=1 would_update=2 skipped_changed=0 unreadable=0");
    expect(db.rows).toEqual(before);
  });

  it.each([
    { name: "write", argv: [] as string[] },
    { name: "dry-run", argv: ["--dry-run"] },
  ])("$name: an unreadable row is counted, left alone, and makes the exit code 1", async ({ argv }) => {
    await seedMixed();
    // Written under a key that is not configured any more.
    db.rows.push({ id: "d-lost", token: await seal("lost", "5566778899aabbccddeeff00112233445566778899aabbccddeeff0011223344"), updatedAt: STAMP });
    db.rows.push({ id: "e-garbage", token: "not-encrypted", updatedAt: STAMP });
    const lost = db.rows[3]!.token;

    const { code, output } = await run(...argv);

    expect(code).toBe(1);
    expect(output).toMatch(/ unreadable=2$/);
    expect(db.rows[3]!.token).toBe(lost);
    expect(db.rows[4]!.token).toBe("not-encrypted");
    // The readable rows are still processed in a write run.
    expect(isUnderCurrentKey(db.rows[0]!.token)).toBe(argv.length === 0);
  });

  // One bad row is enough for exit 1; the exit code does not wait for a second.
  it.each([
    {
      name: "a value under a key that is not configured",
      bad: async () => seal("lost", "5566778899aabbccddeeff00112233445566778899aabbccddeeff0011223344"),
    },
    { name: "a value that is not encrypted at all", bad: async () => "not-encrypted" },
    {
      // Carries the current key id, so it looks current but does not decrypt.
      name: "a damaged value under the current key",
      bad: async () => {
        const parts = (await seal("damaged", KEY_NEW)).split(":");
        const tag = parts[3]!;
        parts[3] = tag.slice(0, -1) + (tag.endsWith("0") ? "1" : "0");
        return parts.join(":");
      },
    },
    {
      // Trailing garbage after the ciphertext part of a legacy value: the
      // hex parser used to stop at the first unknown character and drop the
      // rest, so this row read and was rewritten instead of refused.
      name: "a damaged legacy value",
      bad: async () => {
        const [salt, iv, tag, body] = (await seal("damaged-legacy", undefined)).split(":");
        return `${salt}:${iv}:${tag}:${body}zz`;
      },
    },
  ])("exactly one unreadable row ($name) gives exit 1 and is not counted as current", async ({ bad }) => {
    await seedMixed();
    db.rows.push({ id: "d-bad", token: await bad(), updatedAt: STAMP });
    const token = db.rows[3]!.token;

    const { code, output } = await run();

    expect(code).toBe(1);
    expect(output).toBe("mode=write total=4 already_current=1 updated=2 skipped_changed=0 unreadable=1");
    expect(db.rows[3]!.token).toBe(token);
  });

  it("does not overwrite a credential that was saved after it was read", async () => {
    await seedMixed();
    const saved = await seal("saved-meanwhile", KEY_NEW);
    db.afterRead = () => {
      db.afterRead = null;
      db.rows[0]!.token = saved;
      db.rows[0]!.updatedAt = new Date("2026-06-01T00:00:00.000Z");
    };

    const { code, output } = await run();

    expect(code).toBe(0);
    expect(output).toBe("mode=write total=3 already_current=1 updated=1 skipped_changed=1 unreadable=0");
    expect(db.rows[0]!.token).toBe(saved);
    expect(db.rows[0]!.updatedAt).toEqual(new Date("2026-06-01T00:00:00.000Z"));
  });

  it("covers a table larger than one page", async () => {
    const token = await seal("bulk", KEY_OLD);
    db.rows = Array.from({ length: 230 }, (_, i) => ({ id: `row-${String(i).padStart(4, "0")}`, token, updatedAt: STAMP }));

    const { code, output } = await run();

    expect(code).toBe(0);
    expect(output).toBe("mode=write total=230 already_current=0 updated=230 skipped_changed=0 unreadable=0");
    expect(db.rows.every((r) => isUnderCurrentKey(r.token))).toBe(true);
  });

  it("a row deleted while the run is in progress does not end it early", async () => {
    const token = await seal("bulk", KEY_OLD);
    db.rows = Array.from({ length: 230 }, (_, i) => ({ id: `row-${String(i).padStart(4, "0")}`, token, updatedAt: STAMP }));
    // After the first page was read, its last row disappears (a user removed it).
    db.afterRead = () => {
      db.afterRead = null;
      db.rows = db.rows.filter((r) => r.id !== "row-0099");
    };

    const { code, output } = await run();

    expect(code).toBe(0);
    expect(output).toBe("mode=write total=230 already_current=0 updated=229 skipped_changed=1 unreadable=0");
    expect(db.rows).toHaveLength(229);
    expect(db.rows.every((r) => isUnderCurrentKey(r.token))).toBe(true);
  });

  it("without CREDENTIAL_KEY it refuses before reading anything", async () => {
    await seedMixed();
    settings.CREDENTIAL_KEY = "";

    const { code, output } = await run();

    expect(code).toBe(2);
    expect(output).toMatch(/CREDENTIAL_KEY is not set/);
    expect(db.findManyCalls).toBe(0);
  });

  it("an unknown argument is refused before reading anything", async () => {
    const { code } = await run("--force");
    expect(code).toBe(2);
    expect(db.findManyCalls).toBe(0);
  });

  it("a database failure prints a fixed line without the error text", async () => {
    db.failFindMany = new Error("connect failed for postgresql://pilot:hunter2@db:5432/pilot");

    const { code, output } = await run();

    expect(code).toBe(1);
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("postgresql");
  });

  it("prints counts only: no token, key, key id or row id", async () => {
    await seedMixed();
    const idOfNewKey = (await seal("x", KEY_NEW)).split(":")[1]!;

    const { output } = await run();

    expect(output).toMatch(/^mode=(write|dry-run)( [a-z_]+=\d+)+$/);
    for (const secret of ["legacy-plain", "old-key-plain", "current-plain", KEY_OLD, KEY_NEW, idOfNewKey, "a-legacy"]) {
      expect(output).not.toContain(secret);
    }
  });
});

// The start-up part (the script runs only when it is the entry, and its exit
// code is the process exit code) cannot be reached through main(). The script
// is started as a real process through tsx, so no compiled `dist` is needed, in
// its own process group with a time limit that ends the whole group.
describe("reencrypt-credentials as a process", () => {
  const backendDir = path.resolve(__dirname, "..");
  const script = path.join(backendDir, "src/scripts/reencrypt-credentials.ts");
  const LIMIT_MS = 30_000;

  function start(env: Record<string, string>, args: string[]): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
        cwd: backendDir,
        // Nothing of the test run leaks in: no CREDENTIAL_KEY, no real database.
        env: {
          PATH: process.env.PATH ?? "",
          NODE_ENV: "test",
          DATABASE_URL: "postgresql://nobody:nothing@127.0.0.1:1/none",
          SESSION_SECRET: "test-session-secret-must-be-32chars!!",
          ...env,
        },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // already gone
        }
        reject(new Error("script did not finish in time"));
      }, LIMIT_MS);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // nothing left in the group
        }
        resolve({ code, out });
      });
    });
  }

  it.each([
    { name: "unset", env: {} as Record<string, string> },
    { name: "empty", env: { CREDENTIAL_KEY: "" } },
  ])("CREDENTIAL_KEY $name: exits 2 with the instruction line and touches no database", async ({ env }) => {
    const { code, out } = await start(env, []);

    expect(out).toContain("CREDENTIAL_KEY is not set");
    expect(code).toBe(2);
  }, LIMIT_MS + 5_000);

  it("an unknown argument exits 2 with the usage line", async () => {
    const { code, out } = await start({}, ["--force"]);

    expect(out).toContain("usage: reencrypt-credentials [--dry-run]");
    expect(code).toBe(2);
  }, LIMIT_MS + 5_000);
});

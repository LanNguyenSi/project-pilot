import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The shutdown cleanup wiring (src/server-cleanup.ts), driven with fakes:
// the cleanup must start both the Prisma disconnect and the password pool
// close unconditionally and await both, whatever one of them does, or a
// shutdown can strand workers mid-hash. The behavior is tested on the
// function itself, not on the entrypoint's source text: server.ts is the
// process entrypoint, and its `cleanup: runShutdownCleanup` wiring is the
// only thing left for it to get right.

vi.mock("../src/lib/prisma.js", () => ({
  prisma: { $disconnect: vi.fn() },
}));
vi.mock("../src/lib/password-pool/index.js", () => ({
  closePasswordPool: vi.fn(),
}));

import { prisma } from "../src/lib/prisma.js";
import { closePasswordPool } from "../src/lib/password-pool/index.js";
import { runShutdownCleanup } from "../src/server-cleanup.js";

const mockDisconnect = prisma.$disconnect as ReturnType<typeof vi.fn>;
const mockClosePool = closePasswordPool as ReturnType<typeof vi.fn>;

// Flushes pending microtasks and macrotasks so "still pending" checks below
// are not races.
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("runShutdownCleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("starts both cleanups together and resolves once both are done", async () => {
    let finishDisconnect: () => void;
    const disconnectDone = new Promise<void>((resolve) => {
      finishDisconnect = resolve;
    });
    let finishPool: () => void;
    const poolDone = new Promise<void>((resolve) => {
      finishPool = resolve;
    });
    mockDisconnect.mockReturnValue(disconnectDone);
    mockClosePool.mockReturnValue(poolDone);

    const cleanup = runShutdownCleanup();
    // Both started in the same call, not one after the other resolved.
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    expect(mockClosePool).toHaveBeenCalledTimes(1);

    finishPool!();
    await settle();
    let settled = false;
    void cleanup.then(() => {
      settled = true;
    });
    await settle();
    // One cleanup done, the other still open: not finished yet.
    expect(settled).toBe(false);

    finishDisconnect!();
    await expect(cleanup).resolves.toBeUndefined();
  });

  it("calls closePasswordPool even when prisma.$disconnect rejects, and awaits it before rethrowing", async () => {
    const disconnectError = new Error("disconnect failed");
    mockDisconnect.mockRejectedValue(disconnectError);
    let finishPool: () => void;
    const poolDone = new Promise<void>((resolve) => {
      finishPool = resolve;
    });
    let poolSettled = false;
    mockClosePool.mockReturnValue(poolDone.then(() => {
      poolSettled = true;
    }));

    const cleanup = runShutdownCleanup();
    // The pool close started despite the disconnect already having failed.
    expect(mockClosePool).toHaveBeenCalledTimes(1);

    await settle();
    let settled = false;
    void cleanup.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await settle();
    // Not over just because the disconnect failed: the pool close is awaited.
    expect(settled).toBe(false);
    expect(poolSettled).toBe(false);

    finishPool!();
    // The failure is rethrown (the shutdown handler logs it and exits), but
    // only after the pool close completed.
    await expect(cleanup).rejects.toBe(disconnectError);
    expect(poolSettled).toBe(true);
  });

  it("rethrows the pool's failure when the disconnect succeeds", async () => {
    const poolError = new Error("pool close failed");
    mockDisconnect.mockResolvedValue(undefined);
    mockClosePool.mockRejectedValue(poolError);
    await expect(runShutdownCleanup()).rejects.toBe(poolError);
  });
});

describe("server.ts wiring", () => {
  // The entrypoint cannot be imported in a test (it starts the server), so
  // its one job, handing runShutdownCleanup to the shutdown handler, is
  // pinned on its source text.
  it("passes runShutdownCleanup as the shutdown cleanup", () => {
    const source = readFileSync(join(__dirname, "../src/server.ts"), "utf8");
    expect(source).toMatch(/^import \{ runShutdownCleanup \} from "\.\/server-cleanup\.js";$/m);
    expect(source).toMatch(/^\s*cleanup: runShutdownCleanup,$/m);
  });
});

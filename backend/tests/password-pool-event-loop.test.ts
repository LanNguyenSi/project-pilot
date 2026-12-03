import { afterAll, describe, expect, it, vi } from "vitest";

// AC: while a compare runs on the pool, a timer on the main thread keeps
// firing. The pool gets its own vitest process with one worker, so the
// compare occupies a separate thread for its whole cost-12 run while the
// main thread only ticks.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgresql://test";
  process.env.SESSION_SECRET ??= "test-session-secret-must-be-32chars!!";
  process.env.PASSWORD_HASH_WORKERS = "1";
});

import { compareSync, hashSync } from "bcryptjs";
import { closePasswordPool, compare, hash } from "../src/lib/password-pool/index.js";

afterAll(async () => {
  await closePasswordPool();
});

// Times a 10 ms main-thread heartbeat over one synchronous bcrypt call
// (the baseline) or one pool job (the change under test). A blocked main
// thread delays essentially every tick by the block length, so the median
// stays the robust signal under machine load.
function medianTickDelayMs(body: () => Promise<unknown> | void): Promise<number> {
  return (async () => {
    const delays: number[] = [];
    let last = process.hrtime.bigint();
    const timer = setInterval(() => {
      const now = process.hrtime.bigint();
      delays.push(Number(now - last) / 1e6);
      last = now;
    }, 10);
    try {
      await body();
      // One loop turn so a tick queued by a synchronous block lands before
      // the interval is cleared: while the thread was blocked the timer
      // could not fire, and a sync body would otherwise clear it unseen.
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      clearInterval(timer);
    }
    const sorted = [...delays].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  })();
}

describe("event loop stays free while the pool works", () => {
  it(
    "a cost-12 pool compare keeps the main thread's timer ticking (median tick delay under 50 ms)",
    async () => {
      // Build the stored hash on the pool, not on the main thread, so the
      // measured window contains exactly one bcrypt operation: the compare.
      const stored = await hash("measured-password", 12);

      const started = Date.now();
      let matched = true;
      const median = await medianTickDelayMs(async () => {
        matched = await compare("wrong-password", stored);
      });
      const elapsed = Date.now() - started;

      expect(matched).toBe(false);
      // The window must really contain a cost-12 compare, otherwise the
      // timing statement is vacuous.
      expect(elapsed).toBeGreaterThan(200);
      expect(median).toBeLessThan(50);
    },
    60_000,
  );

  it(
    "control: the same compare done on the main thread delays the same heartbeat past the bound",
    async () => {
      // If this ever stops being late, the first test's timing proves
      // nothing: the machine would be too idle to observe blocking at all.
      const stored = hashSync("baseline-password", 12);
      const median = await medianTickDelayMs(() => {
        compareSync("wrong-password", stored);
      });
      expect(median).toBeGreaterThanOrEqual(50);
    },
    60_000,
  );
});

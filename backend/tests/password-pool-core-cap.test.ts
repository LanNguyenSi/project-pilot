import { afterAll, describe, expect, it, vi } from "vitest";

// The pool's core cap: `Math.min(configured, Math.max(availableParallelism(), 1))`
// in poolLimits(). zod 4 does not validate schema defaults, so the schema
// default of 2 workers passes validation even on a one-core container (prod
// caps the container at `cpus: 1.0`); the cap inside poolLimits is what keeps
// the pool from oversubscribing those cores. Here node:os is mocked (one
// available core) and PASSWORD_HASH_WORKERS is left unset, so the config
// carries its default 2 and the cap is the only thing holding the pool at 1.

const osState = vi.hoisted(() => ({ parallelism: 1 }));

vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgresql://test";
  process.env.SESSION_SECRET ??= "test-session-secret-must-be-32chars!!";
  delete process.env.PASSWORD_HASH_WORKERS;
  delete process.env.PASSWORD_HASH_QUEUE_MAX;
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, availableParallelism: () => osState.parallelism };
});

import {
  closePasswordPool,
  hash,
  poolInternals,
} from "../src/lib/password-pool/index.js";

afterAll(async () => {
  await closePasswordPool();
});

describe("password pool core cap (one available core)", () => {
  it("configured 2 (the schema default) on one core: the second job queues instead of starting a second worker", async () => {
    // Both submits happen in this same tick, while the first hash still runs.
    const a = hash("cap-a", 4);
    const b = hash("cap-b", 4);
    expect(poolInternals.workers.size).toBe(1);
    expect(poolInternals.busyWorkerCount()).toBe(1);
    expect(poolInternals.queue.length).toBe(1);

    // The queued job runs once the worker frees up: the cap delays it, it
    // does not lose it.
    await expect(Promise.all([a, b])).resolves.toHaveLength(2);
  }, 30_000);

  it("the cap never drops below one worker: an os reporting 0 parallelism still runs a job", async () => {
    // Without the Math.max(..., 1) floor the cap would be min(2, 0) = 0:
    // from an empty pool every submit would only queue and nothing would
    // ever run, so this job would hang past the default test timeout.
    for (const managed of [...poolInternals.workers]) {
      await managed.worker.terminate();
    }
    expect(poolInternals.workers.size).toBe(0);
    osState.parallelism = 0;
    expect(await hash("cap-floor", 4)).toMatch(/^\$2[aby]\$/);
    expect(poolInternals.workers.size).toBe(1);
  });
});

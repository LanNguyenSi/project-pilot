import { afterAll, describe, expect, it, vi } from "vitest";

// The pool runs on real worker_threads here: the config is the real one, fed
// through the environment (1 worker, queue bound 2, so the busy and queue
// cases are cheap to reach), and the bcrypt work is real bcryptjs at a cost
// the tests can afford. vi.hoisted runs before the module imports below, so
// the config module loads with these values already in place.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgresql://test";
  process.env.SESSION_SECRET ??= "test-session-secret-must-be-32chars!!";
  process.env.PASSWORD_HASH_WORKERS = "1";
  process.env.PASSWORD_HASH_QUEUE_MAX = "2";
});

import { compareSync, hashSync } from "bcryptjs";
import {
  PasswordPoolBusyError,
  closePasswordPool,
  compare,
  hash,
  poolInternals,
} from "../src/lib/password-pool/index.js";

afterAll(async () => {
  await closePasswordPool();
});

describe("password pool (real workers)", () => {
  it(
    "hash then compare round-trips: true for the right password, false for a wrong one",
    async () => {
      const made = await hash("s3cret-word", 4);
      expect(made).toMatch(/^\$2[aby]\$04\$/);
      expect(await compare("s3cret-word", made)).toBe(true);
      expect(await compare("wrong-word", made)).toBe(false);
    },
    30_000,
  );

  it(
    "format unchanged: a pool hash verifies in plain bcryptjs, a stored bcryptjs hash verifies in the pool",
    async () => {
      const stored = hashSync("stored-password", 12);
      expect(await compare("stored-password", stored)).toBe(true);
      expect(await compare("wrong-password", stored)).toBe(false);

      const madeInPool = await hash("made-in-pool", 4);
      expect(compareSync("made-in-pool", madeInPool)).toBe(true);
      expect(compareSync("nope", madeInPool)).toBe(false);
    },
    30_000,
  );

  it("refuses the submit beyond workers+queue at once, and every queued job still finishes", async () => {
    // 1 worker + 2 queue slots: the next submit is over the bound.
    const a = hash("a", 8);
    const b = hash("b", 8);
    const c = hash("c", 8);
    expect(poolInternals.busyWorkerCount()).toBe(1);
    expect(poolInternals.queue.length).toBe(2);

    const overflow = hash("overflow", 8);
    await expect(overflow).rejects.toBeInstanceOf(PasswordPoolBusyError);
    // The refusal happened at submit time, not after the backlog drained.
    expect(poolInternals.queue.length).toBe(2);

    await expect(Promise.all([a, b, c])).resolves.toHaveLength(3);
  }, 30_000);

  it("a job the worker itself rejects (bcryptjs throws) rejects with that error, and the pool keeps serving", async () => {
    await expect(hash(undefined as unknown as string, 4)).rejects.toThrow(
      /Illegal arguments/,
    );
    expect(await compare("after-bad-job", hashSync("after-bad-job", 4))).toBe(true);
  }, 30_000);

  it(
    "a worker crash rejects its in-flight job, already-queued jobs run on a replacement, and the pool keeps serving",
    async () => {
      const inFlight = hash("crash-me", 12);
      // One job already waiting behind it: nothing else will ever submit, so
      // only a replacement worker can ever run it.
      const queued = hash("queued-behind-crash", 4);
      expect(poolInternals.busyWorkerCount()).toBe(1);
      expect(poolInternals.queue.length).toBe(1);
      // Expectations attached before the kill: the rejections land on the
      // worker's exit event.
      const rejects = expect(inFlight).rejects.toThrow(/worker stopped/);
      const resolves = expect(queued).resolves.toMatch(/^\$2[aby]\$/);
      const [managed] = [...poolInternals.workers];
      managed.worker.terminate();

      await Promise.all([rejects, resolves]);
      expect(poolInternals.workers.size).toBe(1);

      // The pool is back at full size and still serves new work.
      expect(await hash("after-crash", 4)).toMatch(/^\$2[aby]\$/);
    },
    30_000,
  );

  it(
    "a worker-level error event rejects its in-flight job without killing the process, and a later submit runs on a replacement worker",
    async () => {
      const inFlight = hash("error-event", 12);
      expect(poolInternals.busyWorkerCount()).toBe(1);
      const rejects = expect(inFlight).rejects.toThrow(/worker stopped/);
      const [managed] = [...poolInternals.workers];
      // Worker-level failure injected through the pool's own test surface:
      // a real one is emitted by the machinery on the next tick, this fires
      // the same event synchronously. Without the `error` listener Node
      // rethrows it on the main thread and the process dies; with it the
      // pool treats the worker exactly like a crash.
      managed.worker.emit("error", new Error("injected worker-level failure"));
      expect(poolInternals.workers.has(managed)).toBe(false);

      await rejects;
      // End the dead thread for the test suite (a real one died with the
      // event); the pool has already forgotten the worker, so this is not
      // what replaces it.
      await managed.worker.terminate();
      expect(poolInternals.workers.size).toBe(0);

      // A later submit runs on a replacement worker: the pool rebuilds itself.
      expect(await hash("after-error-event", 4)).toMatch(/^\$2[aby]\$/);
      expect(poolInternals.workers.size).toBe(1);
    },
    30_000,
  );

  it("the worker-gone log carries the failure but never the job's password", async () => {
    const secret = "sentinel-password-never-logged";
    const inFlight = hash(secret, 12);
    expect(poolInternals.busyWorkerCount()).toBe(1);
    const rejects = expect(inFlight).rejects.toThrow(/worker stopped/);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const [managed] = [...poolInternals.workers];
    managed.worker.emit("error", new Error("injected logging failure"));

    await rejects;
    await managed.worker.terminate();
    try {
      expect(errorSpy).toHaveBeenCalled();
      const logged = errorSpy.mock.calls
        .map((args) => args.map((arg) => String(arg)).join(" "))
        .join("\n");
      // The failure itself is logged, the job's data is not.
      expect(logged).toContain("injected logging failure");
      expect(logged).not.toContain(secret);
    } finally {
      errorSpy.mockRestore();
    }
  }, 30_000);

  it("close() rejects queued jobs, ends the workers and refuses later submits", async () => {
    const running = hash("running", 12);
    const queued = hash("queued", 12);
    expect(poolInternals.queue.length).toBe(1);

    // Attach the expectation before closing: the queued job rejects
    // synchronously inside closePasswordPool().
    const queuedRejects = expect(queued).rejects.toBeInstanceOf(PasswordPoolBusyError);
    const runningRejects = expect(running).rejects.toThrow(/worker stopped/);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(closePasswordPool()).resolves.toBeUndefined();
      await Promise.all([queuedRejects, runningRejects]);
      // The workers close() terminates are no crash: nothing is logged.
      expect(errorSpy.mock.calls.some((c) => String(c[0]).includes("worker gone"))).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }

    expect(poolInternals.workers.size).toBe(0);
    expect(poolInternals.isClosed()).toBe(true);

    await expect(hash("too-late", 4)).rejects.toBeInstanceOf(PasswordPoolBusyError);
    // Closing again is safe.
    await expect(closePasswordPool()).resolves.toBeUndefined();
  }, 30_000);
});

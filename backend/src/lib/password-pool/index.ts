import { availableParallelism } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { config } from "../../config/index.js";

// bcrypt is pure JavaScript, so a `hash` or `compare` at the login cost
// (12 rounds) blocks whatever thread runs it for hundreds of milliseconds.
// On the main thread that is the whole backend: every other request waits.
// This module runs those calls on a fixed pool of worker_threads instead:
// the algorithm, the cost and the stored hash format are unchanged, only the
// thread they run on moves.
//
// Shape:
// - `PASSWORD_HASH_WORKERS` workers (default 2, at most one per available
//   core) each run one bcrypt call at a time.
// - A FIFO queue holds at most `PASSWORD_HASH_QUEUE_MAX` waiting jobs
//   (default 32). A submit that finds every worker busy and the queue full
//   is rejected at once with `PasswordPoolBusyError` instead of growing the
//   backlog: an overload turns into a fast, bounded 503 rather than unbounded
//   memory or a stalled event loop.
// - Workers are inline (`eval: true`) and load bcryptjs from the path the
//   parent resolved, so the same code runs from `dist/` and under a TS
//   source runner with no build step for the worker.
// - The pool starts on the first job (importing this module spawns nothing)
//   and `closePasswordPool()` ends it: queued jobs reject, workers terminate.

export class PasswordPoolBusyError extends Error {
  readonly code = "auth_busy";
  constructor(message = "Too many password checks in flight, try again shortly.") {
    super(message);
    this.name = "PasswordPoolBusyError";
  }
}

const DEFAULT_WORKERS = 2;
const DEFAULT_QUEUE_MAX = 32;

// Resolved once from this module's own location: in the build this is
// dist/lib/password-pool, under the source runner src/lib/password-pool, and
// both walk up to the same installed bcryptjs. The path (not the module name)
// is what the inline worker script requires.
const BCRYPT_PATH = createRequire(join(__dirname, "index.js")).resolve("bcryptjs");

// The worker body as a string: `eval: true` runs it as CommonJS, where
// require is available without any loader or build step. It never exits on
// its own; only terminate() from the parent ends it.
const WORKER_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const bcrypt = require(workerData.bcryptPath);
parentPort.on("message", (job) => {
  try {
    let result;
    if (job.op === "hash") {
      result = bcrypt.hashSync(job.password, job.rounds);
    } else if (job.op === "compare") {
      result = bcrypt.compareSync(job.password, job.hash);
    } else {
      throw new Error("password worker: unknown op " + String(job.op));
    }
    parentPort.postMessage({ id: job.id, ok: true, result });
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : String(err);
    parentPort.postMessage({ id: job.id, ok: false, message });
  }
});
`;

type Job = {
  id: number;
  op: "hash" | "compare";
  password: string;
  rounds?: number;
  hash?: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type WorkerReply = { id: number; ok: boolean; result?: unknown; message?: string };

type ManagedWorker = {
  worker: Worker;
  // The job this worker is running, undefined while it is idle.
  job: Job | undefined;
};

const workers = new Set<ManagedWorker>();
const queue: Job[] = [];
let closed = false;
let nextJobId = 1;

// Read per submit, not at import: the pool is lazy, tests may replace the
// config mock, and the values only matter when a worker is started or a job
// is refused. A mocked config may omit the keys, so fall back to the same
// defaults the schema carries.
function poolLimits(): { maxWorkers: number; maxQueued: number } {
  const configured = config.PASSWORD_HASH_WORKERS ?? DEFAULT_WORKERS;
  // On a core-limited container (prod sets `cpus: 1.0`) the schema default
  // can exceed the cores the process may use; never oversubscribe those.
  const maxWorkers = Math.min(configured, Math.max(availableParallelism(), 1));
  return { maxWorkers, maxQueued: config.PASSWORD_HASH_QUEUE_MAX ?? DEFAULT_QUEUE_MAX };
}

function finishJob(job: Job, error: Error | undefined, value: unknown): void {
  if (error) job.reject(error);
  else job.resolve(value);
}

function startWorker(): ManagedWorker {
  const managed: ManagedWorker = { job: undefined, worker: undefined as unknown as Worker };
  const worker = new Worker(WORKER_SCRIPT, {
    eval: true,
    workerData: { bcryptPath: BCRYPT_PATH },
  });
  managed.worker = worker;
  workers.add(managed);

  worker.on("message", (reply: WorkerReply) => {
    const job = managed.job;
    // A reply for a job this worker no longer holds (a stale crash/terminate
    // race) is ignored.
    if (!job || job.id !== reply.id) return;
    managed.job = undefined;
    if (reply.ok) finishJob(job, undefined, reply.result);
    else finishJob(job, new Error(reply.message ?? "password worker failed"), undefined);
    takeNextQueued(managed);
  });

  const onGone = (detail: unknown) => {
    const job = managed.job;
    managed.job = undefined;
    workers.delete(managed);
    // Worker-level failures are operator-visible: log the error message (the
    // `error` event) or the exit code (the `exit` event). Only this: the job
    // carries a password and a hash, and neither may ever reach the logs.
    // close() terminates every worker on purpose: that exit is no failure
    // and is not logged, so a logged line always means a crash.
    if (!closed) {
      console.error(
        "[password-pool] worker gone:",
        detail instanceof Error ? detail.message : `exit code ${String(detail)}`,
      );
    }
    if (job) finishJob(job, new Error("password hash worker stopped unexpectedly"), undefined);
    // A crashed worker is replaced on the next submit (the size check there),
    // or right here when jobs are already waiting.
    takeNextQueued(undefined);
  };
  worker.on("error", onGone);
  worker.on("exit", onGone);
  return managed;
}

// Dispatches the oldest queued job to an idle worker, starting one when the
// pool is below its size. `preferred` is the worker that just freed up.
function takeNextQueued(preferred: ManagedWorker | undefined): void {
  if (closed || queue.length === 0) return;
  const idle =
    preferred && workers.has(preferred) && preferred.job === undefined
      ? preferred
      : [...workers].find((managed) => managed.job === undefined);
  if (idle) dispatch(idle, queue.shift()!);
  else if (workers.size < poolLimits().maxWorkers) dispatch(startWorker(), queue.shift()!);
}

function dispatch(managed: ManagedWorker, job: Job): void {
  managed.job = job;
  try {
    managed.worker.postMessage({
      id: job.id,
      op: job.op,
      password: job.password,
      rounds: job.rounds,
      hash: job.hash,
    });
  } catch {
    // The worker died between selection and post: the job never ran, so it
    // fails like the overload case (busy, retryable), not as a hash failure.
    managed.job = undefined;
    workers.delete(managed);
    job.reject(new PasswordPoolBusyError("password hash worker stopped while accepting the job"));
  }
}

function submit(job: Omit<Job, "id">): void {
  if (closed) {
    job.reject(new PasswordPoolBusyError("password hash pool is closed"));
    return;
  }
  const withId: Job = { ...job, id: nextJobId++ };
  const idle = [...workers].find((managed) => managed.job === undefined);
  if (idle) {
    dispatch(idle, withId);
    return;
  }
  if (workers.size < poolLimits().maxWorkers) {
    dispatch(startWorker(), withId);
    return;
  }
  if (queue.length >= poolLimits().maxQueued) {
    job.reject(new PasswordPoolBusyError());
    return;
  }
  queue.push(withId);
}

// Password hashing for the whole backend: `services/auth.ts` calls these
// instead of bcryptjs directly so the cost is paid off the event loop. The
// names, arguments and results match bcryptjs `hash`/`compare` exactly,
// and the hash format is bcryptjs' unchanged `$2b$`/`$2a$` output.

export function hash(password: string, rounds: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    submit({
      op: "hash",
      password,
      rounds,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
  });
}

export function compare(password: string, storedHash: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    submit({
      op: "compare",
      password,
      hash: storedHash,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
  });
}

// Ends the pool (called from the server's shutdown cleanup): jobs still
// queued reject as busy, in-flight jobs reject when their worker is
// terminated, and later submits are refused the same way. A server process
// that is shutting down cannot start a new pool, so closing is terminal;
// calling it twice is safe.
export function closePasswordPool(): Promise<void> {
  closed = true;
  const waiting = queue.splice(0, queue.length);
  for (const job of waiting) {
    job.reject(new PasswordPoolBusyError("password hash pool closed while the job was queued"));
  }
  const endings = [...workers].map((managed) =>
    Promise.resolve(managed.worker.terminate()).catch(() => undefined),
  );
  workers.clear();
  return Promise.all(endings).then(() => undefined);
}

// Live pool state for tests only (crash injection, backlog inspection).
// Production code must not touch it.
export const poolInternals = {
  workers,
  queue,
  isClosed: (): boolean => closed,
  busyWorkerCount: (): number => [...workers].filter((managed) => managed.job !== undefined).length,
};

import { prisma } from "./lib/prisma.js";
import { closePasswordPool } from "./lib/password-pool/index.js";

// The shutdown cleanup wired into server.ts, as its own function so the
// tests can drive it with fakes (server.ts itself is the process entrypoint).
// Both cleanups are started unconditionally (allSettled, not a sequence): a
// Prisma disconnect failure must not leave the password pool's workers alive.
// Both are awaited before any failure is rethrown, so the process has no
// bcrypt work left running when the shutdown handler logs the failure and
// exits.
export async function runShutdownCleanup(): Promise<void> {
  const results = await Promise.allSettled([prisma.$disconnect(), closePasswordPool()]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

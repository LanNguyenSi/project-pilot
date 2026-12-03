import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// server.ts is the process entrypoint (it binds the port and installs the
// signal handlers), so the shutdown wiring is pinned by its source text, the
// way this repo pins the Makefile, the Dockerfile and the compose files:
// the graceful-shutdown handler runs whatever `cleanup` builds, and that
// cleanup must end both the database client and the password worker pool,
// or a shutdown can strand workers mid-hash.

const serverSource = readFileSync(
  join(__dirname, "..", "src", "server.ts"),
  "utf8",
);

describe("server shutdown cleanup", () => {
  it("imports the pool's close", () => {
    expect(serverSource).toMatch(
      /import\s*\{\s*closePasswordPool\s*\}\s*from\s*"\.\/lib\/password-pool\/index\.js"/,
    );
  });

  it("the cleanup calls closePasswordPool() and prisma.$disconnect()", () => {
    const cleanup = serverSource.match(/cleanup:\s*\([^)]*\)\s*=>\s*([^\n]+)\n/);
    expect(cleanup, "the shutdown handler must keep a one-line cleanup arrow").not.toBeNull();
    expect(cleanup![1]).toContain("prisma.$disconnect()");
    expect(cleanup![1]).toContain("closePasswordPool()");
  });
});

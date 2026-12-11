/**
 * GET /api/health proves the schema, not just the connection: SELECT 1 alone
 * answers 200 against a database with no tables, so a deploy whose schema step
 * never ran looks healthy. The route reads the User table (the table every
 * schema creates, the others reference it) after the ping. The answer itself
 * only distinguishes ok from unavailable: the route is public, and naming the
 * failing half in the body tells an anonymous caller whether the database is
 * down or the schema step never ran. The reason (unreachable vs schema
 * missing) goes to the server log as one line, without credentials or the
 * connection URL. The status codes stay 200/503 so the Docker healthcheck,
 * the relay gate and `make deploy` decide exactly as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config/index.js", () => ({
  config: {
    DATABASE_URL: "postgresql://test:test@localhost/test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    PORT: 3001,
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    BACKEND_URL: "http://localhost:3001",
    NODE_ENV: "test",
    PROJECT_FORGE_URL: "http://localhost:3002",
    AGENT_TASKS_URL: "http://localhost:3003",
    DEPLOY_PANEL_URL: "http://localhost:3004",
  },
  hasGitHubOAuthConfigured: false,
}));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: { $queryRaw: vi.fn(), user: { findFirst: vi.fn() } },
}));

import { prisma } from "../src/lib/prisma.js";
import { app } from "../src/app.js";

const ping = prisma.$queryRaw as unknown as ReturnType<typeof vi.fn>;
const findUser = prisma.user.findFirst as unknown as ReturnType<typeof vi.fn>;

const p2021 = Object.assign(new Error("The table `public.User` does not exist"), {
  code: "P2021",
});

function get() {
  return app.request("/api/health");
}

let warnSpy: ReturnType<typeof vi.spyOn>;

/** The logged lines, each flattened to one string. */
function loggedLines(): string[] {
  return warnSpy.mock.calls.map((args: unknown[]) => args.map(String).join(" "));
}

beforeEach(() => {
  ping.mockReset();
  findUser.mockReset();
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe("GET /api/health", () => {
  it("answers 200 with exactly {status:\"ok\"} when the database answers and the table is there", async () => {
    ping.mockResolvedValue([{ "?column?": 1 }]);
    findUser.mockResolvedValue(null);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("proves the schema with a read of the User table only", async () => {
    ping.mockResolvedValue([{ "?column?": 1 }]);
    findUser.mockResolvedValue({ id: "user-a" });
    const res = await get();
    expect(res.status).toBe(200);
    expect(findUser).toHaveBeenCalledTimes(1);
    expect(findUser).toHaveBeenCalledWith({ select: { id: true } });
  });

  it("answers 503 with exactly {status:\"unavailable\"} when the database does not answer, without touching the table", async () => {
    ping.mockRejectedValue(new Error("Can't reach database server"));
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable" });
    expect(findUser).not.toHaveBeenCalled();
  });

  it("logs the unreachable reason as one line", async () => {
    ping.mockRejectedValue(new Error("Can't reach database server"));
    await get();
    const lines = loggedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/unreachable/);
    expect(lines[0]).not.toMatch(/schema/);
    expect(lines[0]).not.toContain("\n");
  });

  it("answers 503 unavailable and logs the schema reason when the table is missing", async () => {
    ping.mockResolvedValue([{ "?column?": 1 }]);
    findUser.mockRejectedValue(p2021);
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable" });
    const lines = loggedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/schema/);
    expect(lines[0]).not.toContain("\n");
  });

  it("keeps a non-P2021 failure on the table at the unreachable reason, not schema", async () => {
    ping.mockResolvedValue([{ "?column?": 1 }]);
    findUser.mockRejectedValue(
      Object.assign(new Error("too many connections"), { code: "P2024" }),
    );
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable" });
    const lines = loggedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/unreachable/);
    expect(lines[0]).not.toMatch(/schema/);
  });

  it("keeps a failure without a Prisma error code at the unreachable reason", async () => {
    ping.mockResolvedValue([{ "?column?": 1 }]);
    findUser.mockRejectedValue(new Error("connection terminated"));
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable" });
    expect(loggedLines()[0]).toMatch(/unreachable/);
  });

  it("names no reason in the body: the two failures answer byte-identical JSON", async () => {
    ping.mockRejectedValue(new Error("down"));
    const unreachable = await get();
    const unreachableBody = await unreachable.text();
    ping.mockResolvedValue([{ "?column?": 1 }]);
    findUser.mockRejectedValue(p2021);
    const schema = await get();
    expect(await schema.text()).toBe(unreachableBody);
  });

  // The secret has to reach each catch on its own: a failing ping returns
  // before the table read, so it never proves anything about the second one.
  it.each([
    { step: "the ping", pingFails: true, code: undefined },
    { step: "the table read (missing table)", pingFails: false, code: "P2021" },
    { step: "the table read (other failure)", pingFails: false, code: "P2024" },
  ])("keeps credentials and the connection URL out of the body and the log when $step fails", async ({ pingFails, code }) => {
    const secret = Object.assign(
      new Error(
        "Can't reach database server at db.internal:5432 (`postgresql://pilot:sup3rs3cret@db.internal:5432/pilot`)",
      ),
      { code },
    );
    if (pingFails) ping.mockRejectedValue(secret);
    else ping.mockResolvedValue([{ "?column?": 1 }]);
    findUser.mockRejectedValue(secret);
    const res = await get();
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/pilot|sup3rs3cret|db\.internal|postgresql/i);
    const lines = loggedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/pilot|sup3rs3cret|db\.internal|postgresql/i);
  });
});

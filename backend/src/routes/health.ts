import { Hono } from "hono";
import { prisma } from "../lib/prisma.js";
import type { AppEnv } from "../types/hono.js";

const health = new Hono<AppEnv>();

health.get("/health", async (c) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    logReason(REASON_UNREACHABLE);
    return c.json({ status: "unavailable" }, 503);
  }

  // SELECT 1 only proves the connection. The User table is the table every
  // schema (prisma db push) creates: the other models reference it, so a
  // database that answers SELECT 1 without it has no schema applied (or an
  // unapplied one), which is a failed deploy, not a healthy service. Prisma
  // reports a missing table as P2021; anything else is treated as a database
  // problem, so a genuine fault never shows up as a missing schema.
  try {
    await prisma.user.findFirst({ select: { id: true } });
  } catch (error) {
    logReason(
      (error as { code?: string }).code === "P2021" ? REASON_SCHEMA_MISSING : REASON_UNREACHABLE,
    );
    return c.json({ status: "unavailable" }, 503);
  }

  return c.json({ status: "ok" });
});

/**
 * The two reasons this route can answer 503. The body deliberately carries
 * neither: the route is public, and "database unreachable" versus "schema
 * missing" tells an anonymous caller which half of the deployment is broken.
 * The reason goes to the server log instead, as exactly one line per failed
 * check.
 */
const REASON_UNREACHABLE = "database unreachable";
const REASON_SCHEMA_MISSING = "database schema missing";

/**
 * One log line per failed health check. Never include the caught error:
 * Prisma messages can carry the connection string, and a connection string
 * carries credentials.
 */
function logReason(reason: string): void {
  console.warn(`[health] ${reason}`);
}

export { health };

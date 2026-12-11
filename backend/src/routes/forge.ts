import { Hono, type Context } from "hono";
import { z } from "zod";
import { config } from "../config/index.js";
import { requireAuth } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { userKey } from "../middleware/rate-limit-keys.js";
import { urlString, zValidate } from "../lib/validate.js";
import { CredentialUnreadableError, getCredential } from "../services/credentials.js";
import {
  extractPreviewTasks,
  linkForgeSnapshotToRepo,
  saveForgeTaskSnapshot,
} from "../services/forge-task-snapshot.js";
import { migrateForgeTasks } from "../services/forge-task-migration.js";
import { isUpstreamTimeout } from "../lib/upstream-timeout.js";
import type { AppEnv } from "../types/hono.js";

const forge = new Hono<AppEnv>();

forge.use("*", requireAuth);

const FORGE_URL = config.PROJECT_FORGE_URL;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FORGE_NOT_CONFIGURED = "Project Forge not configured. Add your API key in Settings.";

/**
 * Shown when project-forge answers 401 to a proxied call, i.e. it refused the
 * user's stored API key. The refusal is about that key, never about the pilot
 * session, so the status is rewritten to 502 and the text names the service and
 * Settings: passing a 401 through would read as "you are signed out" to the
 * pages that redirect on a 401 status.
 */
const FORGE_KEY_REJECTED_MESSAGE =
  "Project Forge rejected your API key. Check the Project Forge key in Settings.";

async function forgeRequest<T>(userId: string, path: string, options?: RequestInit): Promise<{ ok: true; data: T } | { ok: false; error: string; status: number }> {
  const token = await getCredential(userId, "project-forge");
  if (!token) {
    return { ok: false, error: FORGE_NOT_CONFIGURED, status: 400 };
  }

  try {
    const res = await fetch(`${FORGE_URL}${path}`, {
      ...options,
      headers: {
        "X-API-Key": token,
        "Content-Type": "application/json",
        ...options?.headers,
      },
      signal: AbortSignal.timeout(60_000),
    });

    // Parse tolerantly: a non-JSON error body (an HTML 404 from a forge that
    // lacks the route) must keep its real status instead of reading as an outage.
    const body = (await res.json().catch(() => undefined)) as (T & { ok?: boolean; error?: string }) | undefined;

    if (!res.ok || body?.ok === false) {
      return { ok: false, error: (body as any)?.error || `Forge API error: ${res.status}`, status: res.status };
    }
    if (body === undefined) {
      return { ok: false, error: "Project Forge returned an unreadable response", status: 502 };
    }

    return { ok: true, data: body };
  } catch (err) {
    if (isUpstreamTimeout(err)) {
      return { ok: false, error: "Generation timed out. Please try again.", status: 504 };
    }
    return { ok: false, error: "Project Forge unreachable", status: 502 };
  }
}

/**
 * The one place that turns a failed `forgeRequest` into the route's answer. An
 * upstream 401 becomes 502 with `FORGE_KEY_REJECTED_MESSAGE`. Every other status
 * is passed through with the upstream text, including a 403: the key is
 * accepted but forge refused the action, and the frontend redirects to sign-in
 * only on a 401 status, never on the text. The two ai-assist routes handle
 * their own statuses (capabilities needs the real one).
 */
function forgeFailure(c: Context<AppEnv>, result: { error: string; status: number }) {
  if (result.status === 401) return c.json({ error: FORGE_KEY_REJECTED_MESSAGE }, 502);
  return c.json({ error: result.error }, result.status as any);
}

// GET /forge/projects — list created projects
forge.get("/projects", async (c) => {
  const userId = c.get("userId")!;
  const result = await forgeRequest<{ projects: unknown[]; total: number }>(userId, "/api/v1/projects");
  if (!result.ok) return forgeFailure(c, result);
  return c.json(result.data);
});

// DELETE /forge/projects/:id — soft-delete a project
forge.delete("/projects/:id", async (c) => {
  const userId = c.get("userId")!;
  const id = c.req.param("id");
  const result = await forgeRequest<{ ok: boolean }>(userId, `/api/v1/projects?id=${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!result.ok) return forgeFailure(c, result);
  return c.json(result.data);
});

const generateSchema = z.object({
  projectName: z.string().min(1).max(100).regex(/^[a-zA-Z0-9._-]+$/),
  summary: z.string().min(1).max(2000),
  features: z.array(z.string().max(500)).max(20).optional(),
  constraints: z.array(z.string().max(500)).max(20).optional(),
  targetUsers: z.array(z.string().max(500)).max(20).optional(),
});

// 5 per minute per client IP and per signed-in user: generate spends the
// operator's AI quota on project-forge and holds the request for up to 60 s.
const GENERATE_MAX_PER_MINUTE = 5;

// POST /forge/generate — generate preview
// The limiter runs before validation on purpose, like magic-fill below.
forge.post(
  "/generate",
  rateLimit({ max: GENERATE_MAX_PER_MINUTE, windowMs: 60_000, keyGenerator: userKey }),
  zValidate("json", generateSchema),
  async (c) => {
    const userId = c.get("userId")!;
    const body = c.req.valid("json");
    const result = await forgeRequest<{ sessionId: string; preview: unknown }>(userId, "/api/v1/generate", {
      method: "POST",
      body: JSON.stringify(body),
    });

    if (!result.ok) return forgeFailure(c, result);

    // Snapshot the preview tasks so they survive the (stateless) forge session
    // and can later be migrated into agent-tasks by repo. Best-effort: a snapshot
    // failure must not break the generate response the UI depends on.
    try {
      await saveForgeTaskSnapshot(userId, result.data.sessionId, extractPreviewTasks(result.data.preview));
    } catch (err) {
      console.warn(`[forge] failed to snapshot preview tasks for session ${result.data.sessionId}: ${err instanceof Error ? err.message : err}`);
    }

    return c.json(result.data);
  },
);

// GET /forge/preview?sessionId= — get preview data
forge.get("/preview", async (c) => {
  const userId = c.get("userId")!;
  const sessionId = c.req.query("sessionId");
  if (!sessionId || !UUID_RE.test(sessionId)) {
    return c.json({ error: "Missing or invalid sessionId" }, 400);
  }

  const result = await forgeRequest<{ sessionId: string; preview: unknown }>(
    userId,
    `/api/v1/preview?sessionId=${encodeURIComponent(sessionId)}`,
  );
  if (!result.ok) return forgeFailure(c, result);
  return c.json(result.data);
});

const publishSchema = z.object({
  sessionId: z.string().regex(UUID_RE, "Invalid sessionId"),
});

// 5 per minute per client IP and per signed-in user: publish runs project-forge's
// AI publish step and creates a GitHub repo under the operator's quota, up to 60 s.
const PUBLISH_MAX_PER_MINUTE = 5;

// POST /forge/publish — publish a previewed project
// The limiter runs before validation on purpose, like magic-fill below.
forge.post(
  "/publish",
  rateLimit({ max: PUBLISH_MAX_PER_MINUTE, windowMs: 60_000, keyGenerator: userKey }),
  zValidate("json", publishSchema),
  async (c) => {
    const userId = c.get("userId")!;
    const { sessionId } = c.req.valid("json");

    const result = await forgeRequest<{ result: { repoUrl: string; cloneUrl: string; projectName: string } }>(userId, "/api/v1/publish", {
      method: "POST",
      body: JSON.stringify({ sessionId }),
    });

    if (!result.ok) return forgeFailure(c, result);

    // Bind the task snapshot to the repo it was just published to, so the Forge
    // UI can offer "migrate tasks" keyed by repo. Best-effort.
    try {
      await linkForgeSnapshotToRepo(userId, sessionId, result.data.result.repoUrl);
    } catch (err) {
      console.warn(`[forge] failed to link snapshot for session ${sessionId}: ${err instanceof Error ? err.message : err}`);
    }

    return c.json(result.data);
  },
);

const migrateSchema = z.object({
  repoUrl: urlString(),
  teamId: z.guid().optional(),
});

// POST /forge/migrate-tasks — create/find the agent-tasks project for a forged
// repo and import its captured planforge tasks. Idempotent on re-run.
forge.post("/migrate-tasks", zValidate("json", migrateSchema), async (c) => {
  const userId = c.get("userId")!;
  const { repoUrl, teamId } = c.req.valid("json");

  const outcome = await migrateForgeTasks(userId, repoUrl, teamId);
  if (!outcome.ok) {
    return c.json(
      {
        error: outcome.error,
        code: outcome.code,
        teams: outcome.teams,
        cycle: outcome.cycle,
        taskId: outcome.taskId,
      },
      outcome.status as any,
    );
  }
  return c.json(outcome.result);
});

// ── AI Magic Fill ──────────────────────────────────────────────────────────
// Proxies to project-forge's `/api/v1/ai-assist` route, authenticated like
// every other forge call: `forgeRequest` sends the user's stored forge
// credential as `X-API-Key`. These calls share its 60 s timeout; an LLM
// completion can run well past 30 s, and cutting it short would only waste the
// quota already spent.

const AI_ASSIST_PATH = "/api/v1/ai-assist";

type CapabilitiesReason = "no_credential" | "credential_rejected" | "credential_unreadable" | "unavailable";

function disabledCapabilities(reason: CapabilitiesReason) {
  return { enabled: false, provider: null, model: null, features: { magicFill: false }, reason };
}

function isCredentialRejected(status: number): boolean {
  return status === 401 || status === 403;
}

// GET /forge/ai-assist/capabilities — whether magic-fill is available
forge.get("/ai-assist/capabilities", async (c) => {
  const userId = c.get("userId")!;
  let result;
  try {
    result = await forgeRequest<{
      enabled: boolean;
      provider: string | null;
      model: string | null;
      features: { magicFill: boolean; intakeEnrichment: boolean; postScaffoldReview: boolean };
    }>(userId, AI_ASSIST_PATH);
  } catch (err) {
    // A stored key that cannot be decrypted is the user's to fix in Settings:
    // answer a degraded 200 like the other reasons, not the app-wide 409, so
    // the page can say so instead of hiding the panel silently.
    if (err instanceof CredentialUnreadableError) {
      console.warn("[forge] ai-assist capabilities: stored forge credential is unreadable");
      return c.json(disabledCapabilities("credential_unreadable"));
    }
    throw err;
  }
  if (!result.ok) {
    // Degrade gracefully (still 200, the page probes this on every visit) and
    // say why, so the UI can tell a missing or rejected key from an outage.
    // forgeRequest answers 400 for a missing credential without calling forge.
    const missing = result.status === 400 && result.error === FORGE_NOT_CONFIGURED;
    if (missing) return c.json(disabledCapabilities("no_credential"));
    if (isCredentialRejected(result.status)) {
      console.warn(`[forge] ai-assist capabilities rejected the forge credential: status ${result.status}`);
      return c.json(disabledCapabilities("credential_rejected"));
    }
    // Log the underlying error so ops can still see forge-down in server
    // logs without every client seeing a failure banner.
    console.warn(`[forge] ai-assist capabilities unavailable: status ${result.status}: ${result.error}`);
    return c.json(disabledCapabilities("unavailable"));
  }
  return c.json(result.data);
});

const magicFillSchema = z.object({
  prompt: z.string().min(1, "Prompt is required").max(2000, "Prompt too long"),
});

// POST /forge/ai-assist/magic-fill — ask the AI to fill project form fields
// 10 calls per minute per client IP and per signed-in user: magic-fill spends
// the operator's LLM key on every call (userKey from rate-limit-keys.ts).
// The limiter runs before validation on purpose, so an invalid body also counts against the quota.
forge.post("/ai-assist/magic-fill", rateLimit({ max: 10, windowMs: 60_000, keyGenerator: userKey }), zValidate("json", magicFillSchema), async (c) => {
  const userId = c.get("userId")!;
  const body = c.req.valid("json");
  const result = await forgeRequest<{
    ok: true;
    data: {
      projectName: string;
      summary: string;
      features: string[];
      constraints?: string[];
      targetUsers?: string[];
    };
    provider: string;
    model: string;
  }>(userId, AI_ASSIST_PATH, {
    method: "POST",
    body: JSON.stringify({ prompt: body.prompt }),
  });
  if (!result.ok) {
    // A rejected key is the user's to fix, not a failure of pilot's own
    // session: answer 502 so the status never reads as "you are signed out".
    if (isCredentialRejected(result.status)) {
      return c.json({ error: FORGE_KEY_REJECTED_MESSAGE }, 502);
    }
    return c.json({ error: result.error }, result.status as any);
  }
  return c.json(result.data);
});

export { forge };

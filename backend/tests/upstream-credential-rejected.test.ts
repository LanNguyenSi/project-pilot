import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * An upstream 401 and an upstream 403 are different refusals and must read
 * differently to the user.
 *
 * agent-tasks answers 401 { error: "unauthorized", message: "Invalid or
 * expired token" } for an expired token, and deploy-panel answers the same for
 * a revoked API key. If pilot passed that status through, the tasks and
 * deploys pages (which redirect on an ApiError with status 401) would send a
 * signed-in user to /login because a third-party token went stale. Both
 * proxies therefore map an upstream 401 to 502 with pilot's own text, naming
 * the service and Settings, like `FORGE_KEY_REJECTED_MESSAGE` does for a
 * rejected forge key.
 *
 * An upstream 403 is not a rejected credential: it means the token or key is
 * accepted but refused this action (agent-tasks answers every agent-token
 * project creation and GitHub sync with 403). Claiming a rejected token there
 * would contradict the list that just loaded with the same token, so the
 * proxies keep the 403 (safe: the frontend redirects only on an ApiError
 * whose status is 401, never on the text) and
 * answer pilot's "refused this action" text, forwarding the upstream
 * body.message when it is a non-empty string.
 *
 * These tests run the real proxy routes over the real clients with a stubbed
 * upstream fetch, so the mapping is pinned where the user sees it (not only
 * inside the client).
 *
 *   Guards:
 *     - 401 mapping removed or disabled          → the 401 cases see 401
 *     - 403 branch disabled                      → the 403 cases fall through
 *       to the generic branch: upstream "forbidden" code, not pilot's text
 *     - 403 answered with the rejected text/502  → the 403 status and text
 *       assertions fail
 *     - upstream message ignored                 → the forwarded-reason cases
 *       fail
 *     - fallback removed                         → the no-message and
 *       non-string-message cases fail
 *     - mapping applied to every status          → the pass-through controls
 *       fail
 */

vi.mock("../src/config/index.js", () => ({
  config: {
    AGENT_TASKS_URL: "https://agent-tasks.test",
    DEPLOY_PANEL_URL: "https://deploy-panel.test",
  },
}));

// Pinned requireAuth: these tests are about the upstream credential and
// action branches, so every request arrives authenticated with a known user id.
vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: vi.fn(async (c: any, next: any) => {
    c.set?.("userId", "user-a");
    await next();
  }),
}));

// A stored credential always exists: the 400 "not configured" path is pinned
// elsewhere, and here the upstream itself must be the one refusing.
vi.mock("../src/services/credentials.js", () => ({
  getCredential: vi.fn().mockResolvedValue("stored-token"),
}));

import { tasks } from "../src/routes/tasks.js";
import { deploy } from "../src/routes/deploy.js";

const AGENT_TASKS_REJECTED =
  "Agent Tasks rejected your token. Check the Agent Tasks token in Settings.";
const AGENT_TASKS_REFUSED = "Agent Tasks refused this action for your token.";
const DEPLOY_PANEL_REJECTED =
  "Deploy Panel rejected your API key. Check the Deploy Panel API key in Settings.";

function stubUpstream(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

// The upstream answer of a service that refused the stored credential itself.
const TOKEN_REFUSAL = { error: "unauthorized", message: "Invalid or expired token" };
// The two 403s a documented agent-tasks agent token actually gets, answered
// through the pilot routes the /tasks page calls.
const SYNC_REFUSAL = { error: "forbidden", message: "Agents cannot trigger sync" };
const PROJECT_REFUSAL = { error: "forbidden", message: "Agents cannot create projects" };
// A body accepted by pilot's createProjectSchema, so the route reaches the
// upstream call instead of answering its own 400.
const CREATE_PROJECT_BODY = {
  name: "Pilot",
  slug: "pilot",
  teamId: "11111111-1111-4111-8111-111111111111",
};

describe("agent-tasks proxy: a refused token answers 502, a refused action answers 403", () => {
  it("GET /projects with an upstream 401 → 502 with the agent-tasks text, and no 401 anywhere", async () => {
    stubUpstream(401, TOKEN_REFUSAL);

    const res = await tasks.request("/projects");
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(502);
    expect(body.error).toBe(AGENT_TASKS_REJECTED);
    // Nothing in the response may read as a sign-out.
    expect(JSON.stringify(body)).not.toContain("401");
    expect(JSON.stringify(body)).not.toContain("unauthorized");
  });

  it("the 401 text names the service and Settings", async () => {
    stubUpstream(401, TOKEN_REFUSAL);
    const body = (await (await tasks.request("/projects")).json()) as { error: string };
    expect(body.error).toMatch(/agent tasks/i);
    expect(body.error).toMatch(/settings/i);
  });

  it("GET /teams: the mapping is in the shared client, so every tasks route benefits", async () => {
    stubUpstream(401, TOKEN_REFUSAL);
    const res = await tasks.request("/teams");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe(AGENT_TASKS_REJECTED);
  });

  it("POST /teams/:id/sync with the upstream 403 for an agent token → 403 with the forwarded reason", async () => {
    stubUpstream(403, SYNC_REFUSAL);

    const res = await tasks.request("/teams/team-1/sync", { method: "POST" });
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(403);
    expect(body.error).toBe("Agent Tasks refused this action: Agents cannot trigger sync");
    // The token is not the problem here, so it must not be blamed.
    expect(JSON.stringify(body)).not.toContain("rejected your token");
    // The answer is a 403, never the 502 the rejected token gets.
    expect(JSON.stringify(body)).not.toContain("502");
  });

  it("POST /projects with the upstream 403 for an agent token → 403 with the forwarded reason", async () => {
    stubUpstream(403, PROJECT_REFUSAL);

    const res = await tasks.request("/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(CREATE_PROJECT_BODY),
    });
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(403);
    expect(body.error).toBe("Agent Tasks refused this action: Agents cannot create projects");
    expect(JSON.stringify(body)).not.toContain("rejected your token");
  });

  it("a 403 whose body carries no message answers pilot's fallback, never the upstream code", async () => {
    stubUpstream(403, { error: "forbidden" });

    const res = await tasks.request("/teams/team-1/sync", { method: "POST" });
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(403);
    expect(body.error).toBe(AGENT_TASKS_REFUSED);
    expect(JSON.stringify(body)).not.toContain("forbidden");
  });

  it("a 403 whose message is not a string answers pilot's fallback", async () => {
    stubUpstream(403, { error: "forbidden", message: { text: "Agents cannot create projects" } });

    const res = await tasks.request("/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(CREATE_PROJECT_BODY),
    });
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(403);
    expect(body.error).toBe(AGENT_TASKS_REFUSED);
  });

  it("a non-credential upstream failure keeps its status and its own text", async () => {
    stubUpstream(404, { error: "Project not found" });

    const res = await tasks.request("/projects");
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(404);
    expect(body.error).toBe("Project not found");
  });
});

describe("deploy proxy: a refused API key answers 502, a refused action answers 403", () => {
  it("GET /servers with an upstream 401 → 502 with the deploy-panel text, and no 401 anywhere", async () => {
    stubUpstream(401, TOKEN_REFUSAL);

    const res = await deploy.request("/servers");
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(502);
    expect(body.error).toBe(DEPLOY_PANEL_REJECTED);
    expect(JSON.stringify(body)).not.toContain("401");
    expect(JSON.stringify(body)).not.toContain("unauthorized");
  });

  it("the 401 text names the service and Settings", async () => {
    stubUpstream(401, TOKEN_REFUSAL);
    const body = (await (await deploy.request("/servers")).json()) as { error: string };
    expect(body.error).toMatch(/deploy panel/i);
    expect(body.error).toMatch(/settings/i);
  });

  it("GET /history: the mapping is in the shared helper, so every deploy route benefits", async () => {
    stubUpstream(401, TOKEN_REFUSAL);
    const res = await deploy.request("/history");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe(DEPLOY_PANEL_REJECTED);
  });

  it("GET /servers with a 403 that a non-admin key actually gets → 403 with the forwarded reason", async () => {
    stubUpstream(403, { error: "forbidden", message: "Admin access required" });

    const res = await deploy.request("/servers");
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(403);
    expect(body.error).toBe("Deploy Panel refused this action: Admin access required");
    expect(JSON.stringify(body)).not.toContain("rejected your API key");
  });

  it("a 403 whose body carries no message answers pilot's fallback, never the upstream code", async () => {
    stubUpstream(403, { error: "forbidden" });

    const res = await deploy.request("/servers");
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(403);
    expect(body.error).toBe("Deploy Panel refused this action for your API key.");
    expect(JSON.stringify(body)).not.toContain("forbidden");
  });

  it.each([
    ["an empty-string message", ""],
    ["a whitespace-only message", "   \t "],
  ])("a 403 with %s answers pilot's fallback", async (_label, message) => {
    stubUpstream(403, { error: "forbidden", message });

    const res = await deploy.request("/servers");
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(403);
    expect(body.error).toBe("Deploy Panel refused this action for your API key.");
  });

  it("a 403 with a padded message forwards it trimmed", async () => {
    stubUpstream(403, { error: "forbidden", message: "  Admin access required  " });

    const res = await deploy.request("/servers");
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(403);
    expect(body.error).toBe("Deploy Panel refused this action: Admin access required");
  });

  it("a non-credential upstream failure keeps its status and its own text", async () => {
    stubUpstream(503, { error: "Deploy panel is under maintenance" });

    const res = await deploy.request("/servers");
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(503);
    expect(body.error).toBe("Deploy panel is under maintenance");
  });
});

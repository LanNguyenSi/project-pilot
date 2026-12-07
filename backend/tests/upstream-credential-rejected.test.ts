import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * A rejected upstream credential must never read as "you are signed out".
 *
 * agent-tasks answers 401 { error: "unauthorized", message: "Invalid or
 * expired token" } for an expired token, and deploy-panel answers the same for
 * a revoked API key. If pilot passed that status through, the tasks and
 * deploys pages (which redirect on a message carrying "401") would send a
 * signed-in user to /login because a third-party token went stale.
 *
 * Both proxies therefore map an upstream 401/403 to 502 with pilot's own text,
 * naming the service and Settings, like `FORGE_KEY_REJECTED_MESSAGE` does for
 * a rejected forge key. These tests run the real proxy routes over the real
 * clients with a stubbed upstream fetch, so the mapping is pinned where the
 * user sees it (not only inside the client).
 *
 *   Guards:
 *     - mapping removed or disabled (`false`)  → the 401/403 cases see 401/403
 *     - 403 dropped from the condition         → the 403 cases see 403
 *     - mapping applied to every status        → the pass-through control fails
 *     - text replaced by a generic one         → the exact-text assertion fails
 */

vi.mock("../src/config/index.js", () => ({
  config: {
    AGENT_TASKS_URL: "https://agent-tasks.test",
    DEPLOY_PANEL_URL: "https://deploy-panel.test",
  },
}));

// Pinned requireAuth: these tests are about the upstream-credential branch, so
// every request arrives authenticated with a known user id.
vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: vi.fn(async (c: any, next: any) => {
    c.set?.("userId", "user-a");
    await next();
  }),
}));

// A stored credential always exists: the 400 "not configured" path is pinned
// elsewhere, and here the upstream itself must be the one refusing the token.
vi.mock("../src/services/credentials.js", () => ({
  getCredential: vi.fn().mockResolvedValue("stored-token"),
}));

import { tasks } from "../src/routes/tasks.js";
import { deploy } from "../src/routes/deploy.js";

const AGENT_TASKS_REJECTED =
  "Agent Tasks rejected your token. Check the Agent Tasks token in Settings.";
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

// The upstream answer of a service that refused the stored credential, as both
// services actually answer it.
const REFUSAL = { error: "unauthorized", message: "Invalid or expired token" };

describe("agent-tasks proxy: a rejected token answers 502, never a 401", () => {
  it.each([401, 403])(
    "GET /projects with an upstream %d → 502 with the agent-tasks text, and no 401 anywhere",
    async (status) => {
      stubUpstream(status, REFUSAL);

      const res = await tasks.request("/projects");
      const body = (await res.json()) as Record<string, unknown>;

      expect(res.status).toBe(502);
      expect(body.error).toBe(AGENT_TASKS_REJECTED);
      // Nothing in the response may read as a sign-out.
      expect(JSON.stringify(body)).not.toContain("401");
      expect(JSON.stringify(body)).not.toContain("unauthorized");
    },
  );

  it("the text names the service and Settings", async () => {
    stubUpstream(401, REFUSAL);
    const body = (await (await tasks.request("/projects")).json()) as { error: string };
    expect(body.error).toMatch(/agent tasks/i);
    expect(body.error).toMatch(/settings/i);
  });

  it("GET /teams: the mapping is in the shared client, so every tasks route benefits", async () => {
    stubUpstream(401, REFUSAL);
    const res = await tasks.request("/teams");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe(AGENT_TASKS_REJECTED);
  });

  it("a non-credential upstream failure keeps its status and its own text", async () => {
    stubUpstream(404, { error: "Project not found" });

    const res = await tasks.request("/projects");
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(404);
    expect(body.error).toBe("Project not found");
  });
});

describe("deploy proxy: a rejected API key answers 502, never a 401", () => {
  it.each([401, 403])(
    "GET /servers with an upstream %d → 502 with the deploy-panel text, and no 401 anywhere",
    async (status) => {
      stubUpstream(status, REFUSAL);

      const res = await deploy.request("/servers");
      const body = (await res.json()) as Record<string, unknown>;

      expect(res.status).toBe(502);
      expect(body.error).toBe(DEPLOY_PANEL_REJECTED);
      expect(JSON.stringify(body)).not.toContain("401");
      expect(JSON.stringify(body)).not.toContain("unauthorized");
    },
  );

  it("the text names the service and Settings", async () => {
    stubUpstream(401, REFUSAL);
    const body = (await (await deploy.request("/servers")).json()) as { error: string };
    expect(body.error).toMatch(/deploy panel/i);
    expect(body.error).toMatch(/settings/i);
  });

  it("GET /history: the mapping is in the shared helper, so every deploy route benefits", async () => {
    stubUpstream(403, REFUSAL);
    const res = await deploy.request("/history");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe(DEPLOY_PANEL_REJECTED);
  });

  it("a non-credential upstream failure keeps its status and its own text", async () => {
    stubUpstream(503, { error: "Deploy panel is under maintenance" });

    const res = await deploy.request("/servers");
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(503);
    expect(body.error).toBe("Deploy panel is under maintenance");
  });
});

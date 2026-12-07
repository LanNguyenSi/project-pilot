import { describe, it, expect, vi, beforeEach } from "vitest";
import { hashToken } from "../src/services/auth.js";

// vi.mock calls are hoisted before imports by Vitest.

// The route is rate limited (5/min per user AND per client IP). Each test
// must reach the handler no matter how many ran before it, so every request
// gets its own session token (mapped to its own user id through this map)
// and its own X-Forwarded-For address.
const { sessionUsers } = vi.hoisted(() => ({ sessionUsers: new Map<string, string>() }));

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    session: {
      // requireAuth calls this to validate the session cookie. Tokens
      // registered in sessionUsers resolve to their own user id; any other
      // token resolves to the default test user. Every session is valid and
      // non-expired, so auth passes in every test.
      findUnique: vi.fn(async (args: { where: { tokenHash: string } }) => ({
        id: "sess-1",
        tokenHash: "any",
        expiresAt: new Date(Date.now() + 3_600_000),
        user: {
          id: sessionUsers.get(args.where.tokenHash) ?? "user-1",
          email: "test@example.com",
          name: "Test",
        },
      })),
      delete: vi.fn(),
    },
  },
}));

vi.mock("../src/services/credentials.js", () => ({
  getCredential: vi.fn(),
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    DEPLOY_PANEL_URL: "https://deploy-panel.test",
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    DATABASE_URL: "postgresql://test",
    CORS_ORIGINS: "http://localhost:3000",
    FRONTEND_URL: "http://localhost:3000",
    BACKEND_URL: "http://localhost:3001",
    PORT: 3001,
    PROJECT_FORGE_URL: "https://project-forge.test",
    AGENT_TASKS_URL: "https://agent-tasks.test",
  },
  hasGitHubOAuthConfigured: false,
}));

import { getCredential } from "../src/services/credentials.js";
import { deploy } from "../src/routes/deploy.js";

const mockGetCredential = vi.mocked(getCredential);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * POST to /probe-vps on the deploy router with a fake authenticated
 * session. Each call uses a fresh user id and client address so the route's
 * rate limiter (5/min per user and per address) never caps a test run.
 */
let slot = 0;
async function probeVps(body: unknown): Promise<Response> {
  const id = `pv-${slot++}`;
  const token = `session-token-${id}`;
  sessionUsers.set(hashToken(token), `user-${id}`);
  return deploy.request("/probe-vps", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: `session=${token}`,
      "x-forwarded-for": `203.0.113.${slot}`,
    },
    body: JSON.stringify(body),
  });
}

/** A realistic probe JSON response from deploy-panel. */
const happyProbeResponse = {
  probe: {
    port80: { kind: "free" },
    port443: { kind: "free" },
    containers: [],
    networks: [],
    suggestedMode: "greenfield",
  },
  hostKeySha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("POST /deploy/probe-vps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  // --- Validation -----------------------------------------------------------

  it("returns 400 when host is missing", async () => {
    const res = await probeVps({ sshPassword: "secret" });
    expect(res.status).toBe(400);
  });

  it("returns 400 when neither sshPassword nor sshPrivateKey is provided (XOR refine)", async () => {
    const res = await probeVps({ host: "1.2.3.4" });
    expect(res.status).toBe(400);
  });

  it("returns 400 when BOTH sshPassword and sshPrivateKey are provided (XOR refine)", async () => {
    const res = await probeVps({
      host: "1.2.3.4",
      sshPassword: "secret",
      sshPrivateKey: "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
    });
    expect(res.status).toBe(400);
  });

  it("accepts sshPrivateKey without sshPassword", async () => {
    // Only credential check happens after validation — mock it to 409.
    mockGetCredential.mockResolvedValue(null);
    const res = await probeVps({
      host: "1.2.3.4",
      sshPrivateKey: "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
    });
    // 409 = validation passed, credential check failed → correct
    expect(res.status).toBe(409);
  });

  // --- Missing credential ---------------------------------------------------

  it("returns 409 with a clear message when deploy-panel credential is not configured", async () => {
    mockGetCredential.mockResolvedValue(null);
    const res = await probeVps({ host: "1.2.3.4", sshPassword: "s" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("deploy_panel_not_connected");
    expect(body.message).toMatch(/connect deploy-panel/i);
  });

  // --- Happy path -----------------------------------------------------------

  it("proxies to deploy-panel and returns the probe JSON", async () => {
    mockGetCredential.mockResolvedValue("dp_test_token_abc");

    let capturedUrl: string | undefined;
    let capturedAuthHeader: string | undefined;
    let capturedBody: Record<string, unknown> | undefined;
    let capturedSignal: unknown;

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        capturedUrl = url;
        const headers = init?.headers as Record<string, string> | undefined;
        capturedAuthHeader = headers?.["Authorization"];
        capturedBody = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : undefined;
        capturedSignal = init?.signal;
        return Promise.resolve(
          new Response(JSON.stringify(happyProbeResponse), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    );

    // Spy on every console method — a credential leak would appear in these.
    const consoleSpies = (["log", "error", "warn", "info", "debug"] as const).map(
      (m) => vi.spyOn(console, m).mockImplementation(() => {}),
    );

    const res = await probeVps({
      host: "1.2.3.4",
      sshPassword: "super-secret-probe-password",
      sshPort: 2222,
    });

    expect(res.status).toBe(200);

    // Verify the correct upstream URL was called.
    expect(capturedUrl).toBe("https://deploy-panel.test/api/servers/probe-vps");

    // Verify the dp_ Bearer token is forwarded.
    expect(capturedAuthHeader).toBe("Bearer dp_test_token_abc");

    // Verify host + SSH credentials are forwarded in the body.
    expect(capturedBody?.["host"]).toBe("1.2.3.4");
    expect(capturedBody?.["sshPassword"]).toBe("super-secret-probe-password");
    expect(capturedBody?.["sshPort"]).toBe(2222);

    // The upstream fetch must receive an AbortSignal (the 45s timeout).
    expect(capturedSignal).toBeInstanceOf(AbortSignal);

    // SSH credentials must NOT appear in ANY console output. JSON.stringify
    // (not join) so object-form logging — console.log(body) or a structured
    // logger.info({ body }) — is also caught, not just string concatenation.
    const allLogs = JSON.stringify(consoleSpies.flatMap((s) => s.mock.calls.flat()));
    expect(allLogs).not.toContain("super-secret-probe-password");

    // Response must be the JSON from deploy-panel, passed through as-is.
    const body = (await res.json()) as typeof happyProbeResponse;
    expect(body.probe.suggestedMode).toBe("greenfield");
    expect(body.hostKeySha256).toBe("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");

    // Negative control: the SSH secret must not appear in the response body.
    expect(JSON.stringify(body)).not.toContain("super-secret-probe-password");

    consoleSpies.forEach((s) => s.mockRestore());
  });

  // --- Upstream non-ok ------------------------------------------------------

  it("returns a JSON error (not a throw) when deploy-panel rejects with 502", async () => {
    mockGetCredential.mockResolvedValue("dp_token");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: "probe_failed", message: "SSH connection timed out" }),
          { status: 502, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const res = await probeVps({ host: "1.2.3.4", sshPassword: "s" });

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    // deployRequest extracts the error message from the upstream JSON.
    expect(body.error).toBe("probe_failed");
  });

  it("answers 502 with the Settings text when deploy-panel rejects the stored API key with 401", async () => {
    mockGetCredential.mockResolvedValue("dp_bad_token");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "unauthorized", message: "Unauthorized - invalid API key" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const res = await probeVps({ host: "1.2.3.4", sshPassword: "sentinel-secret-xyz" });

    // A refused key is the user's to fix in Settings, never a sign-out: the
    // upstream 401 must not reach the browser as a 401.
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Deploy Panel rejected your API key. Check the Deploy Panel API key in Settings.");
    expect(JSON.stringify(body)).not.toContain("401");
    // The upstream-error path must not echo the submitted SSH secret.
    expect(JSON.stringify(body)).not.toContain("sentinel-secret-xyz");
    // The response must not be a stream.
    expect(res.headers.get("Content-Type")).not.toContain("text/event-stream");
  });

  // A 403 is not a refused key: the key is accepted but this action is
  // refused for it, so the answer keeps the 403 and forwards the upstream
  // reason instead of blaming the key.
  it("answers 403 with the forwarded reason when deploy-panel refuses the action for a valid key", async () => {
    mockGetCredential.mockResolvedValue("dp_user_key");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "forbidden", message: "Admin access required" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const res = await probeVps({ host: "1.2.3.4", sshPassword: "sentinel-secret-xyz" });

    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("Deploy Panel refused this action: Admin access required");
    // The key works for other calls, so it must not be blamed.
    expect(JSON.stringify(body)).not.toContain("rejected your API key");
    expect(JSON.stringify(body)).not.toContain("sentinel-secret-xyz");
  });

  it("answers 403 with pilot's fallback when the refusal carries no message", async () => {
    mockGetCredential.mockResolvedValue("dp_user_key");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const res = await probeVps({ host: "1.2.3.4", sshPassword: "sentinel-secret-xyz" });

    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("Deploy Panel refused this action for your API key.");
    expect(JSON.stringify(body)).not.toContain("forbidden");
  });

  it("answers 403 with pilot's fallback when the refusal message is not a string", async () => {
    mockGetCredential.mockResolvedValue("dp_user_key");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "forbidden", message: 42 }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const res = await probeVps({ host: "1.2.3.4", sshPassword: "sentinel-secret-xyz" });

    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Deploy Panel refused this action for your API key.",
    );
  });
});

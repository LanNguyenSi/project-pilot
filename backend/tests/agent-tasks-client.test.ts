import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/config/index.js", () => ({
  config: { AGENT_TASKS_URL: "https://agent-tasks.test" },
}));

vi.mock("../src/services/credentials.js", () => ({
  getCredential: vi.fn().mockResolvedValue("tasks-token"),
}));

import { agentTasksRequest } from "../src/services/agent-tasks-client.js";

describe("agentTasksRequest — upstream timeout handling", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  it("returns {ok:false, status:504, error:'Agent Tasks timed out'} when AbortSignal.timeout() rejects with a TimeoutError DOMException", async () => {
    // Real Node 26 message for an AbortSignal.timeout() rejection.
    const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(timeoutErr);

    const result = await agentTasksRequest("user-1", "/api/projects/available");

    expect(result).toEqual({ ok: false, error: "Agent Tasks timed out", status: 504 });
  });

  it("returns {ok:false, status:502, error:'Agent Tasks unreachable'} on a generic network error", async () => {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const result = await agentTasksRequest("user-1", "/api/projects/available");

    expect(result).toEqual({ ok: false, error: "Agent Tasks unreachable", status: 502 });
  });
});

// A refused token and a refused action are different failures and get
// different answers: the upstream 401 becomes a 502 carrying pilot's own
// Settings text (so no caller can read it as "you are signed out"), while the
// upstream 403 (a valid token that may not do this action) keeps its status
// and forwards the upstream human message, with a pilot-owned fallback when
// there is none. Every other status is passed through untouched.
describe("agentTasksRequest - upstream credential rejected vs action refused", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const REJECTED = "Agent Tasks rejected your token. Check the Agent Tasks token in Settings.";
  const REFUSED = "Agent Tasks refused this action for your token.";

  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  function upstream(status: number, body: unknown) {
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );
  }

  // The 401 body of an expired or revoked agent-tasks token.
  it("maps an upstream 401 to {ok:false, status:502, error: the Settings text}", async () => {
    upstream(401, { error: "unauthorized", message: "Invalid or expired token" });

    const result = await agentTasksRequest("user-1", "/api/projects/available");

    expect(result).toEqual({ ok: false, error: REJECTED, status: 502 });
  });

  // The two 403s a documented agent token actually gets.
  it.each([
    ["Agents cannot trigger sync", "/api/teams/team-1/sync"],
    ["Agents cannot create projects", "/api/projects"],
  ])("forwards the upstream 403 message: %s", async (message, path) => {
    upstream(403, { error: "forbidden", message });

    const result = await agentTasksRequest("user-1", path);

    expect(result).toEqual({
      ok: false,
      error: `Agent Tasks refused this action: ${message}`,
      status: 403,
    });
  });

  it("trims the forwarded 403 message", async () => {
    upstream(403, { error: "forbidden", message: "  Agents cannot trigger sync  " });

    const result = await agentTasksRequest("user-1", "/api/teams/team-1/sync");

    expect(result).toEqual({
      ok: false,
      error: "Agent Tasks refused this action: Agents cannot trigger sync",
      status: 403,
    });
  });

  it("answers a 403 with no message using pilot's fallback", async () => {
    upstream(403, { error: "forbidden" });

    const result = await agentTasksRequest("user-1", "/api/projects");

    expect(result).toEqual({ ok: false, error: REFUSED, status: 403 });
  });

  it.each([
    ["an empty string", ""],
    ["a whitespace-only string", "   "],
    ["a number", 42],
    ["null", null],
    ["an object", { text: "Agents cannot trigger sync" }],
  ])("answers a 403 whose message is %s using pilot's fallback", async (_label, message) => {
    upstream(403, { error: "forbidden", message });

    const result = await agentTasksRequest("user-1", "/api/projects");

    expect(result).toEqual({ ok: false, error: REFUSED, status: 403 });
  });

  it("keeps the status and the upstream text for any other status", async () => {
    upstream(404, { error: "Project not found" });

    const result = await agentTasksRequest("user-1", "/api/projects/available");

    expect(result).toEqual({ ok: false, error: "Project not found", status: 404 });
  });
});

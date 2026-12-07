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

// A refused token is the user's to fix in Settings, not a pilot session
// failure: the upstream 401/403 becomes a 502 carrying pilot's own text, so no
// caller can read it as "you are signed out". Every other status is passed
// through with the upstream text and status untouched.
describe("agentTasksRequest - upstream credential rejected", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const REFUSAL = { error: "unauthorized", message: "Invalid or expired token" };
  const REJECTED = "Agent Tasks rejected your token. Check the Agent Tasks token in Settings.";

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

  it.each([401, 403])("maps an upstream %d to {ok:false, status:502, error: the Settings text}", async (status) => {
    upstream(status, REFUSAL);

    const result = await agentTasksRequest("user-1", "/api/projects/available");

    expect(result).toEqual({ ok: false, error: REJECTED, status: 502 });
  });

  it("keeps the status and the upstream text for any other status", async () => {
    upstream(404, { error: "Project not found" });

    const result = await agentTasksRequest("user-1", "/api/projects/available");

    expect(result).toEqual({ ok: false, error: "Project not found", status: 404 });
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

// Module URLs are read from this holder so one test can repoint a module at a
// real local HTTP server (see "real HTTP server" below) without a fixed port.
const cfg = vi.hoisted(() => ({
  PROJECT_FORGE_URL: "https://project-forge.opentriologue.ai",
  AGENT_TASKS_URL: "https://agent-tasks.opentriologue.ai",
  DEPLOY_PANEL_URL: "https://deploy-panel.opentriologue.ai",
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    FRONTEND_URL: "http://localhost:3000",
    BACKEND_URL: "http://localhost:3001",
    get PROJECT_FORGE_URL() {
      return cfg.PROJECT_FORGE_URL;
    },
    get AGENT_TASKS_URL() {
      return cfg.AGENT_TASKS_URL;
    },
    get DEPLOY_PANEL_URL() {
      return cfg.DEPLOY_PANEL_URL;
    },
  },
  hasGitHubOAuthConfigured: false,
}));

vi.mock("../src/services/credentials.js", () => ({
  upsertCredential: vi.fn().mockResolvedValue({}),
}));

import { registerUserWithAllModules } from "../src/services/module-registration.js";
import { upsertCredential } from "../src/services/credentials.js";

const upsert = vi.mocked(upsertCredential);

// Captured before any global stubbing, so the real-HTTP-server test can use the
// genuine fetch for its loopback connection and reject every other host.
const realFetch = globalThis.fetch;

function mockFetchResponses(
  responses: Record<string, Response | { throw: Error }>,
): void {
  const fetchMock = vi.fn().mockImplementation(async (url: string) => {
    for (const [match, r] of Object.entries(responses)) {
      if (url.includes(match)) {
        if ("throw" in r) throw r.throw;
        return r;
      }
    }
    throw new Error(`unmatched URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// --- helpers for the bounded-body read -------------------------------------

const LIMIT = 64 * 1024;
const enc = new TextEncoder();

/** A Response whose body is a stream of the given byte chunks (no Content-Length). */
function streamResponse(status: number, chunks: Uint8Array[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
  return new Response(body, { status });
}

/** Like streamResponse but with an explicit (possibly lying) Content-Length header. */
function streamResponseWithLength(
  status: number,
  chunks: Uint8Array[],
  contentLength: string,
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json", "Content-Length": contentLength },
  });
}

/** A Response whose body errors after the first chunk (a read that never completes). */
function streamThatErrors(status: number, firstChunk: Uint8Array): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(firstChunk);
      controller.error(new Error("aborted mid-body"));
    },
  });
  return new Response(body, { status });
}

/** Split a buffer into fixed-size chunks, to drive reads across boundaries. */
function splitEvery(buf: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < buf.byteLength; i += size) out.push(buf.slice(i, i + size));
  return out;
}

/** A JSON body of exactly `target` bytes, with ASCII padding in a `pad` field. */
function jsonPaddedToBytes(target: number, fields: Record<string, string>): string {
  const base = JSON.stringify({ ...fields, pad: "" });
  const need = target - Buffer.byteLength(base, "utf8");
  if (need < 0) throw new Error(`target ${target} below minimum ${Buffer.byteLength(base)}`);
  return JSON.stringify({ ...fields, pad: "x".repeat(need) });
}

describe("registerUserWithAllModules", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("stores tokens for every module that returns a valid response", async () => {
    mockFetchResponses({
      "project-forge": jsonResponse(200, {
        apiToken: "forge-tok",
        userId: "u1",
        githubLogin: "lan",
      }),
      "agent-tasks": jsonResponse(200, {
        apiToken: "tasks-tok",
        userId: "u1",
        githubLogin: "lan",
      }),
      "deploy-panel": jsonResponse(200, {
        apiToken: "deploy-tok",
        userId: "u1",
        githubLogin: "lan",
      }),
    });

    const results = await registerUserWithAllModules("local-user-id", "gh-tok", "lan");

    expect(results.every((r) => r.ok)).toBe(true);
    expect(upsert).toHaveBeenCalledTimes(3);
    expect(upsert).toHaveBeenCalledWith(
      "local-user-id",
      "agent-tasks",
      "tasks-tok",
      "GitHub: lan",
    );
  });

  it("surfaces per-module failures without aborting the others", async () => {
    mockFetchResponses({
      "project-forge": { throw: new Error("ECONNREFUSED") },
      "agent-tasks": jsonResponse(200, {
        apiToken: "tasks-tok",
        userId: "u1",
        githubLogin: "lan",
      }),
      "deploy-panel": jsonResponse(503, { error: "upstream_unavailable" }),
    });

    const results = await registerUserWithAllModules("user", "gh", "lan");

    const forge = results.find((r) => r.service === "project-forge");
    const tasks = results.find((r) => r.service === "agent-tasks");
    const deploy = results.find((r) => r.service === "deploy-panel");

    expect(forge?.ok).toBe(false);
    expect(forge?.error).toBe("unreachable");
    expect(tasks?.ok).toBe(true);
    expect(deploy?.ok).toBe(false);
    expect(deploy?.error).toBe("http_503");

    // Only the successful module should have written a credential.
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith(
      "user",
      "agent-tasks",
      "tasks-tok",
      expect.stringContaining("lan"),
    );
  });

  it("marks missing apiToken in response body as a failure", async () => {
    mockFetchResponses({
      "project-forge": jsonResponse(200, { userId: "u1", githubLogin: "lan" }),
      "agent-tasks": jsonResponse(200, {
        apiToken: "tasks-tok",
        userId: "u1",
        githubLogin: "lan",
      }),
      "deploy-panel": jsonResponse(200, {
        apiToken: "deploy-tok",
        userId: "u1",
        githubLogin: "lan",
      }),
    });

    const results = await registerUserWithAllModules("u", "gh", "lan");

    const forge = results.find((r) => r.service === "project-forge");
    expect(forge?.ok).toBe(false);
    expect(forge?.error).toBe("no_token_in_response");
    expect(upsert).toHaveBeenCalledTimes(2); // tasks + deploy only
  });

  it("does not leak the GitHub access-token in error payloads", async () => {
    mockFetchResponses({
      "project-forge": jsonResponse(500, {
        error: "internal",
        details: "accidentally logged gh-secret-token",
      }),
      "agent-tasks": jsonResponse(200, {
        apiToken: "x",
        userId: "u",
        githubLogin: "lan",
      }),
      "deploy-panel": jsonResponse(200, {
        apiToken: "y",
        userId: "u",
        githubLogin: "lan",
      }),
    });

    const results = await registerUserWithAllModules("u", "gh-secret-token", "lan");

    const forge = results.find((r) => r.service === "project-forge");
    // Error codes are opaque — no module response body surfaces back.
    expect(forge?.error).toBe("http_500");
    expect(JSON.stringify(results)).not.toContain("gh-secret-token");
  });

  describe("refusal reason from the module", () => {
    function rawResponse(status: number, text: string): Response {
      return new Response(text, { status });
    }

    it.each([
      ["409 github_not_linked", () => jsonResponse(409, { error: "github_not_linked", message: "link GitHub" }), "http_409", "github_not_linked"],
      ["403 registration_closed", () => jsonResponse(403, { error: "registration_closed" }), "http_403", "registration_closed"],
      ["403 forbidden_github_login", () => jsonResponse(403, { error: "forbidden_github_login" }), "http_403", "forbidden_github_login"],
      ["409 unknown code", () => jsonResponse(409, { error: "something_else", message: "x" }), "http_409", undefined],
      ["409 non-string error", () => jsonResponse(409, { error: ["github_not_linked"] }), "http_409", undefined],
      ["409 body is not JSON", () => rawResponse(409, "<html>conflict</html>"), "http_409", undefined],
      ["409 body is JSON null", () => rawResponse(409, "null"), "http_409", undefined],
      ["503 with an unrelated body", () => jsonResponse(503, { error: "upstream_unavailable" }), "http_503", undefined],
      ["500 with an allow-listed code still keeps http_500", () => jsonResponse(500, { error: "registration_closed" }), "http_500", "registration_closed"],
    ])("%s", async (_name, make, error, reason) => {
      mockFetchResponses({
        "project-forge": make(),
        "agent-tasks": jsonResponse(200, { apiToken: "t", userId: "u", githubLogin: "lan" }),
        "deploy-panel": jsonResponse(200, { apiToken: "t", userId: "u", githubLogin: "lan" }),
      });

      const results = await registerUserWithAllModules("u", "gh-secret-token", "lan");
      const forge = results.find((r) => r.service === "project-forge");

      expect(forge?.ok).toBe(false);
      expect(forge?.error).toBe(error);
      expect(forge?.reason).toBe(reason);
      // The module's free-text message is never carried along.
      expect(JSON.stringify(forge)).not.toContain("link GitHub");
    });
  });
});

describe("bounded response body (64 KiB cap)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  async function forgeAgainst(make: () => Response) {
    mockFetchResponses({
      "project-forge": make(),
      "agent-tasks": jsonResponse(200, { apiToken: "t", userId: "u", githubLogin: "lan" }),
      "deploy-panel": jsonResponse(200, { apiToken: "t", userId: "u", githubLogin: "lan" }),
    });
    const results = await registerUserWithAllModules("u", "gh-secret-token", "lan");
    return results.find((r) => r.service === "project-forge");
  }

  // --- success path ---

  it("accepts a success body of exactly the limit", async () => {
    const body = jsonPaddedToBytes(LIMIT, { apiToken: "forge-tok", userId: "u1", githubLogin: "lan" });
    const forge = await forgeAgainst(() => new Response(enc.encode(body), { status: 200 }));
    expect(forge?.ok).toBe(true);
    expect(upsert).toHaveBeenCalledWith("u", "project-forge", "forge-tok", "GitHub: lan");
  });

  it("rejects a valid success body of one byte over the limit and stores nothing", async () => {
    const body = jsonPaddedToBytes(LIMIT + 1, { apiToken: "forge-tok", userId: "u1", githubLogin: "lan" });
    const forge = await forgeAgainst(() => new Response(enc.encode(body), { status: 200 }));
    expect(forge?.ok).toBe(false);
    expect(forge?.error).toBe("invalid_response");
    expect(upsert).not.toHaveBeenCalledWith("u", "project-forge", "forge-tok", expect.anything());
  });

  it("rejects a far-oversized success body whose start is already complete JSON", async () => {
    const start = enc.encode(JSON.stringify({ apiToken: "forge-tok", userId: "u1", githubLogin: "lan" }));
    const forge = await forgeAgainst(() => streamResponse(200, [start, new Uint8Array(512 * 1024).fill(32)]));
    expect(forge?.error).toBe("invalid_response");
    expect(upsert).toHaveBeenCalledTimes(2); // only the two healthy modules
  });

  // --- refusal path ---

  it("keeps the reason for a refusal body of exactly the limit", async () => {
    const body = jsonPaddedToBytes(LIMIT, { error: "registration_closed" });
    const forge = await forgeAgainst(() => new Response(enc.encode(body), { status: 403 }));
    expect(forge?.error).toBe("http_403");
    expect(forge?.reason).toBe("registration_closed");
  });

  it("drops the reason for a refusal body of one byte over the limit", async () => {
    const body = jsonPaddedToBytes(LIMIT + 1, { error: "registration_closed" });
    const forge = await forgeAgainst(() => new Response(enc.encode(body), { status: 403 }));
    expect(forge?.error).toBe("http_403");
    expect(forge?.reason).toBeUndefined();
  });

  it("drops the reason for a far-oversized refusal body whose start is already complete JSON", async () => {
    const start = enc.encode(JSON.stringify({ error: "registration_closed" }));
    const forge = await forgeAgainst(() => streamResponse(403, [start, new Uint8Array(128 * 1024).fill(32)]));
    expect(forge?.error).toBe("http_403");
    expect(forge?.reason).toBeUndefined();
  });

  // --- counted as bytes, not from Content-Length ---

  it("rejects a stream over the limit even though Content-Length claims it is tiny", async () => {
    const forge = await forgeAgainst(() =>
      streamResponseWithLength(200, splitEvery(new Uint8Array(100 * 1024), 8 * 1024), "10"),
    );
    expect(forge?.error).toBe("invalid_response");
  });

  it("accepts a valid body under the limit even though Content-Length claims it is huge", async () => {
    const body = JSON.stringify({ apiToken: "forge-tok", userId: "u1", githubLogin: "lan" });
    const forge = await forgeAgainst(() =>
      streamResponseWithLength(200, splitEvery(enc.encode(body), 8), "9999999"),
    );
    expect(forge?.ok).toBe(true);
    expect(upsert).toHaveBeenCalledWith("u", "project-forge", "forge-tok", "GitHub: lan");
  });

  // --- everything else stays ---

  it("maps a read that errors mid-body on the success path to invalid_response", async () => {
    const forge = await forgeAgainst(() => streamThatErrors(200, enc.encode('{"apiToken":')));
    expect(forge?.error).toBe("invalid_response");
    expect(upsert).toHaveBeenCalledTimes(2);
  });

  it("maps a read that errors mid-body on the refusal path to an opaque status with no reason", async () => {
    const forge = await forgeAgainst(() => streamThatErrors(409, enc.encode('{"error":"registration_')));
    expect(forge?.error).toBe("http_409");
    expect(forge?.reason).toBeUndefined();
  });

  it("maps a missing body on the success path to invalid_response", async () => {
    const forge = await forgeAgainst(() => new Response(null, { status: 200 }));
    expect(forge?.error).toBe("invalid_response");
    expect(upsert).toHaveBeenCalledTimes(2);
  });

  it("maps a missing body on the refusal path to an opaque status with no reason", async () => {
    const forge = await forgeAgainst(() => new Response(null, { status: 500 }));
    expect(forge?.error).toBe("http_500");
    expect(forge?.reason).toBeUndefined();
  });

  it("decodes a multi-byte character split across chunk boundaries correctly", async () => {
    const text = JSON.stringify({ apiToken: "t€ok", userId: "u1", githubLogin: "lan" });
    const all = enc.encode(text);
    const euroStart = all.indexOf(0xe2); // first byte of the 3-byte euro sign
    expect(euroStart).toBeGreaterThan(0);
    const forge = await forgeAgainst(() =>
      streamResponse(200, [all.slice(0, euroStart + 1), all.slice(euroStart + 1)]),
    );
    expect(forge?.ok).toBe(true);
    expect(upsert).toHaveBeenCalledWith("u", "project-forge", "t€ok", "GitHub: lan");
  });
});

describe("real HTTP server that keeps sending past the cap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cfg.PROJECT_FORGE_URL = "https://project-forge.opentriologue.ai";
    cfg.AGENT_TASKS_URL = "https://agent-tasks.opentriologue.ai";
    cfg.DEPLOY_PANEL_URL = "https://deploy-panel.opentriologue.ai";
    vi.resetModules();
  });

  it("stops at the cap, returns invalid_response, and the server sees the connection closed early", async () => {
    let sawEarlyClose = false;
    let maxServerWrite = 0;
    let closes = 0;
    let closeResolve: () => void = () => {};
    const closed = new Promise<void>((r) => {
      closeResolve = r;
    });

    // Three concurrent module calls all point at this one server, which streams
    // a body far past the cap and only stops once the client tears the socket
    // down. A response that reaches res.end() would mean the client read it all.
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      const state = { wrote: 0, finished: false };
      const chunk = Buffer.alloc(16 * 1024, 0x61); // 'a' bytes: a huge non-JSON body
      const pump = () => {
        if (res.destroyed) return;
        while (state.wrote < 8 * 1024 * 1024) {
          const ok = res.write(chunk);
          state.wrote += chunk.length;
          if (state.wrote > maxServerWrite) maxServerWrite = state.wrote;
          if (!ok) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
        state.finished = true;
      };
      pump();
      res.on("error", () => {}); // client reset is expected once we stop reading
      res.on("close", () => {
        if (!state.finished) sawEarlyClose = true;
        closes += 1;
        if (closes >= 3) closeResolve();
      });
    });

    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    cfg.PROJECT_FORGE_URL = local;
    cfg.AGENT_TASKS_URL = local;
    cfg.DEPLOY_PANEL_URL = local;

    // Real fetch for the loopback module calls; every other host is refused so
    // the test never reaches the network.
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return url.startsWith(local) ? realFetch(url, init) : Promise.reject(new Error("blocked"));
    });

    vi.resetModules();
    const { registerUserWithAllModules: fresh } = await import(
      "../src/services/module-registration.js"
    );
    const freshCredentials = await import("../src/services/credentials.js");

    try {
      const results = await fresh("u", "gh-secret-token", "lan");
      for (const r of results) {
        expect(r.ok).toBe(false);
        expect(r.error).toBe("invalid_response");
      }

      // If the client cancelled, the server sees every connection close before
      // it finishes; without the cancel the sockets stay open and this wait
      // times out with sawEarlyClose still false.
      await Promise.race([closed, new Promise((r) => setTimeout(r, 2000))]);
      expect(sawEarlyClose).toBe(true);
      expect(maxServerWrite).toBeGreaterThan(LIMIT); // server kept sending past the cap
      expect(vi.mocked(freshCredentials.upsertCredential)).not.toHaveBeenCalled();
    } finally {
      if ("closeAllConnections" in server) server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

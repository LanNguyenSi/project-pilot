import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Reason for a new file instead of a case in oauth-callback.test.ts: that
// harness mocks the whole github-oauth service module, so the `fetch()` calls
// that carry the timeout signal are not reachable there. This harness keeps
// the real service and stubs global fetch, which is the only way to observe
// both halves of the rule: every GitHub call is bounded, and a bounded call
// that runs out takes the existing /auth/error redirect instead of hanging.

vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    session: { create: vi.fn().mockResolvedValue({}) },
  },
}));

vi.mock("../src/services/module-registration.js", () => ({
  registerUserWithAllModules: vi.fn().mockResolvedValue([]),
}));

vi.mock("../src/config/index.js", () => ({
  config: {
    NODE_ENV: "test",
    SESSION_SECRET: "test-session-secret-must-be-32chars!!",
    FRONTEND_URL: "http://localhost:3000",
    BACKEND_URL: "http://localhost:3001",
    GITHUB_CLIENT_ID: "test-id",
    GITHUB_CLIENT_SECRET: "test-secret",
  },
  hasGitHubOAuthConfigured: true,
}));

import { prisma } from "../src/lib/prisma.js";
import { oauth } from "../src/routes/oauth.js";

const TOKEN_URL = "https://github.com/login/oauth/access_token";
const USER_URL = "https://api.github.com/user";
const EMAILS_URL = "https://api.github.com/user/emails";

const mockUser = prisma.user as unknown as {
  findUnique: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
};
const mockSession = prisma.session as unknown as {
  create: ReturnType<typeof vi.fn>;
};

interface GitHubCall {
  url: string;
  signal: unknown;
}

// `timesOutOn` rejects that one GitHub call the way fetch rejects when an
// AbortSignal.timeout() signal fires; every other call answers normally.
function stubGitHub(options: { timesOutOn?: string } = {}): GitHubCall[] {
  const calls: GitHubCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, signal: init?.signal });
      if (url === options.timesOutOn) {
        // Real Node message for an AbortSignal.timeout() rejection.
        return Promise.reject(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        );
      }
      const body =
        url === TOKEN_URL
          ? { access_token: "gh-tok", token_type: "bearer", scope: "repo" }
          : url === USER_URL
            ? { id: 42, login: "octocat", name: "Octo Cat", avatar_url: "https://gh/u", email: null }
            : [{ email: "octocat@example.com", primary: true, verified: true }];
      return Promise.resolve(Response.json(body));
    }),
  );
  return calls;
}

async function callback(): Promise<Response> {
  return oauth.request("/github/callback?code=abc&state=xyz", {
    headers: { Cookie: "oauth_state=xyz" },
  });
}

let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  mockUser.findUnique.mockResolvedValue(null);
  mockUser.create.mockResolvedValue({ id: "new-user", githubId: "42" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  errSpy.mockRestore();
});

describe("GitHub OAuth upstream timeout", () => {
  // Each GitHub endpoint is its own case: a call that lost its signal, or
  // switched to a signal that never fires, is invisible to the caller (both
  // are an AbortSignal), so the signal is checked to be one that
  // AbortSignal.timeout() produced, with a budget worth waiting for.
  // AbortSignal.timeout is spied, not replaced: the real signal is built.
  it.each([
    ["the token exchange", TOKEN_URL],
    ["the user fetch", USER_URL],
    ["the verified-email fetch", EMAILS_URL],
  ])("bounds %s with an AbortSignal.timeout", async (_name, url) => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const calls = stubGitHub();

    const res = await callback();

    expect(res.status).toBe(302);
    const signal = calls.find((c) => c.url === url)?.signal;
    expect(signal, `${url} was not fetched at all`).toBeDefined();
    expect(signal).toBeInstanceOf(AbortSignal);
    const budgets = new Map<AbortSignal, unknown>();
    timeoutSpy.mock.calls.forEach((call, i) => {
      budgets.set(timeoutSpy.mock.results[i]!.value as AbortSignal, call[0]);
    });
    expect(
      budgets.has(signal as AbortSignal),
      `${url} carries a signal that AbortSignal.timeout() did not produce`,
    ).toBe(true);
    // Bounded from both sides: long enough to be a real budget, short enough
    // that a hung GitHub does not hold the callback open for minutes.
    expect(budgets.get(signal as AbortSignal)).toBeGreaterThanOrEqual(1000);
    expect(budgets.get(signal as AbortSignal)).toBeLessThanOrEqual(30_000);
    timeoutSpy.mockRestore();
  });

  describe.each([
    ["the token exchange", TOKEN_URL],
    ["the user fetch", USER_URL],
    ["the verified-email fetch", EMAILS_URL],
  ])("%s times out", (_name, url) => {
    it("redirects to /auth/error instead of hanging or answering 500", async () => {
      const calls = stubGitHub({ timesOutOn: url });

      const res = await callback();

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toContain("/auth/error?reason=oauth_failed");
      // The run stops at the timed-out call: no later GitHub call, no account
      // write, no session, so a slow GitHub cannot log anyone in half-way.
      expect(calls.at(-1)!.url).toBe(url);
      expect(mockUser.create).not.toHaveBeenCalled();
      expect(mockUser.update).not.toHaveBeenCalled();
      expect(mockSession.create).not.toHaveBeenCalled();
      const setCookies = res.headers.getSetCookie?.() ?? [];
      expect(setCookies.some((c) => c.startsWith("session="))).toBe(false);
      expect(errSpy).toHaveBeenCalledWith("OAuth exchange failed:", expect.any(String));
    });
  });
});

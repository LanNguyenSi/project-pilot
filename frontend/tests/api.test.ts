import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiFetch, isSessionLost } from "../src/lib/api";

// api.ts reads NEXT_PUBLIC_API_URL at module load time; we don't set it here,
// so the module falls back to its documented default.
const BASE_URL = "http://localhost:3001";

describe("apiFetch", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the parsed body on an ok response, calling fetch with the merged init", async () => {
    const data = { id: 1, name: "task" };
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => data,
    });

    const result = await apiFetch<typeof data>("/tasks/1");

    expect(result).toEqual(data);
    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/tasks/1`,
      expect.objectContaining({
        credentials: "include",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        }),
      })
    );
  });

  it("merges caller headers on top of the defaults instead of replacing them", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({}),
    });

    await apiFetch("/x", { method: "POST", headers: { Authorization: "Bearer z" } });

    expect(fetchMock).toHaveBeenCalledWith(
      `${BASE_URL}/x`,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          Authorization: "Bearer z",
        }),
      })
    );
  });

  it("rejects with an ApiError using body.error when present", async () => {
    const body = { error: "bad request" };
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => body,
    });

    await expect(apiFetch("/tasks")).rejects.toThrow(ApiError);

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => body,
    });

    try {
      await apiFetch("/tasks");
      throw new Error("expected apiFetch to reject");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.message).toBe("bad request");
      expect(apiErr.status).toBe(400);
      expect(apiErr.body).toEqual(body);
      expect(apiErr.name).toBe("ApiError");
    }
  });

  it("falls back to body.message when body.error is absent", async () => {
    const body = { message: "forbidden" };
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => body,
    });

    try {
      await apiFetch("/secure");
      throw new Error("expected apiFetch to reject");
    } catch (err) {
      const apiErr = err as ApiError;
      expect(apiErr.message).toBe("forbidden");
      expect(apiErr.status).toBe(403);
    }
  });

  it("falls back to a generic message when the body is unparseable", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => {
        throw new SyntaxError("bad json");
      },
    });

    try {
      await apiFetch("/broken");
      throw new Error("expected apiFetch to reject");
    } catch (err) {
      const apiErr = err as ApiError;
      expect(apiErr.message).toBe("API error: 500");
      expect(apiErr.status).toBe(500);
      expect(apiErr.body).toEqual({});
    }
  });
});

// Generic (non-429, non-auth_busy-503) error branch, one test per input
// combination; the expectation names the winner:
//   message (non-empty string)   wins alone and wins over any error;
//   error (human text)           wins only when the message is absent, empty
//                                or not a string;
//   error (machine code)         never shown, the fallback wins instead;
//   fallback `API error: <n>`    wins when neither field can be shown.
describe("apiFetch error text precedence (generic branch)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function rejection(
    body: Record<string, unknown>,
    status = 401,
  ): Promise<ApiError> {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status,
      headers: new Headers(),
      json: async () => body,
    });
    try {
      await apiFetch("/api/auth/login");
    } catch (err) {
      return err as ApiError;
    }
    throw new Error("expected apiFetch to reject");
  }

  it("message alone: shows the message", async () => {
    const err = await rejection({ message: "Invalid email or password" });
    expect(err.message).toBe("Invalid email or password");
    expect(err.status).toBe(401);
    expect(err.body).toEqual({ message: "Invalid email or password" });
  });

  it("human error alone: shows the error (unchanged from before)", async () => {
    const err = await rejection({ error: "bad request" });
    expect(err.message).toBe("bad request");
    expect(err.status).toBe(401);
  });

  it("machine-code error alone: fallback, the code is never shown", async () => {
    for (const code of ["invalid_credentials", "unauthorized"]) {
      const err = await rejection({ error: code });
      expect(err.message).toBe("API error: 401");
      expect(err.status).toBe(401);
      expect(err.body).toEqual({ error: code });
    }
  });

  it("message and code error: the message wins", async () => {
    const body = { error: "invalid_credentials", message: "Invalid email or password" };
    const err = await rejection(body);
    expect(err.message).toBe("Invalid email or password");
    expect(err.status).toBe(401);
    expect(err.body).toEqual(body);
  });

  it("message and human error: the message wins", async () => {
    const body = { error: "bad request", message: "Connect your GitHub account" };
    const err = await rejection(body);
    expect(err.message).toBe("Connect your GitHub account");
  });

  it("neither field: fallback", async () => {
    const err = await rejection({});
    expect(err.message).toBe("API error: 401");
    expect(err.status).toBe(401);
  });

  it("empty or non-string message with a human error: the error wins", async () => {
    for (const message of ["", "   ", 42, null]) {
      const err = await rejection({ error: "bad request", message });
      expect(err.message).toBe("bad request");
    }
  });

  it("empty or non-string message with a code error: fallback", async () => {
    for (const message of ["", "   ", 42, null]) {
      const err = await rejection({ error: "invalid_credentials", message });
      expect(err.message).toBe("API error: 401");
    }
  });

  it("an error that only looks machine-like is human: shown", async () => {
    // Guards the code regex being narrow: capitals, spaces or punctuation
    // keep the text human and visible.
    for (const errorText of ["Bad request", "Not authorized!", "down here"]) {
      const err = await rejection({ error: errorText });
      expect(err.message).toBe(errorText);
    }
  });

  // The blank-error cases are what a page would otherwise show as an empty
  // alert: an empty or whitespace-only `error` is no text at all, so the
  // fallback must win even though the field is a string.
  it("empty error with no message: fallback, never a blank alert", async () => {
    const err = await rejection({ error: "" });
    expect(err.message).toBe("API error: 401");
    expect(err.status).toBe(401);
    expect(err.body).toEqual({ error: "" });
  });

  it("whitespace-only error with no message: fallback, never a blank alert", async () => {
    const err = await rejection({ error: "   " });
    expect(err.message).toBe("API error: 401");
    expect(err.body).toEqual({ error: "   " });
  });

  it("empty error with an empty message: still the fallback", async () => {
    const err = await rejection({ error: "", message: "  " });
    expect(err.message).toBe("API error: 401");
  });

  it("non-string error with no message: fallback (an object is never shown)", async () => {
    for (const status of [401, 502]) {
      const err = await rejection({ error: { code: "upstream_down" } }, status);
      expect(err.message).toBe(`API error: ${status}`);
      expect(err.status).toBe(status);
    }
  });
});

describe("apiFetch rate limiting (429)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function rejection(body: Record<string, unknown>, retryAfter?: string): Promise<ApiError> {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 429,
      headers: new Headers(retryAfter === undefined ? {} : { "Retry-After": retryAfter }),
      json: async () => body,
    });
    try {
      await apiFetch("/limited");
    } catch (err) {
      return err as ApiError;
    }
    throw new Error("expected apiFetch to reject");
  }

  const limiterBody = { error: "rate_limited", message: "Too many requests. Please try again later." };

  it("shows body.message, not the machine code, and keeps status and body", async () => {
    const err = await rejection(limiterBody);
    expect(err.message).toBe("Too many requests. Please try again later.");
    expect(err.status).toBe(429);
    expect(err.body).toEqual(limiterBody);
    expect(err.retryAfterSeconds).toBeUndefined();
  });

  it("falls back to a fixed text when the body has no message", async () => {
    expect((await rejection({ error: "rate_limited" })).message).toBe("Too many requests, try again later.");
  });

  it("falls back to the fixed text when the message is empty or not a string", async () => {
    expect((await rejection({ error: "rate_limited", message: "   " })).message).toBe(
      "Too many requests, try again later.",
    );
    expect((await rejection({ error: "rate_limited", message: 5 })).message).toBe(
      "Too many requests, try again later.",
    );
  });

  it("appends the wait when Retry-After is in seconds", async () => {
    const err = await rejection(limiterBody, "42");
    expect(err.message).toBe("Too many requests. Please try again later. Try again in 42 s.");
    expect(err.retryAfterSeconds).toBe(42);
  });

  it("appends the wait when Retry-After is an HTTP date, rounded up", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const err = await rejection(limiterBody, "Thu, 01 Jan 2026 00:00:30 GMT");
    expect(err.retryAfterSeconds).toBe(30);
    expect(err.message).toBe("Too many requests. Please try again later. Try again in 30 s.");
  });

  it("rounds an HTTP date up when the clock has a sub-second part", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.400Z"));
    const err = await rejection(limiterBody, "Thu, 01 Jan 2026 00:00:30 GMT");
    expect(err.retryAfterSeconds).toBe(30);
  });

  it("accepts a fractional delay-seconds value and rounds it up", async () => {
    const err = await rejection(limiterBody, "1.2");
    expect(err.retryAfterSeconds).toBe(2);
    expect(err.message).toBe("Too many requests. Please try again later. Try again in 2 s.");
  });

  it("caps a very long wait in the display", async () => {
    expect((await rejection(limiterBody, "999999")).retryAfterSeconds).toBe(3600);
  });

  it("ignores an invalid, zero or past Retry-After", async () => {
    for (const value of ["soon", "0", "Thu, 01 Jan 2000 00:00:00 GMT"]) {
      const err = await rejection(limiterBody, value);
      expect(err.retryAfterSeconds).toBeUndefined();
      expect(err.message).toBe("Too many requests. Please try again later.");
    }
  });

  it("shows the message without a wait when the response carries no headers object", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, json: async () => limiterBody });
    await expect(apiFetch("/x")).rejects.toMatchObject({
      message: "Too many requests. Please try again later.",
      status: 429,
    });
  });

  it("prefers body.message for other statuses", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      headers: new Headers({ "Retry-After": "10" }),
      json: async () => ({ error: "down", message: "other" }),
    });
    await expect(apiFetch("/x")).rejects.toMatchObject({ message: "other", status: 503 });
  });
});

// The backend's bounded password pool answers 503 { error: "auth_busy" } with a
// Retry-After of 1 when every worker is busy and the queue is full. The machine
// code must not reach the UI, so the text is owned by api.ts and the wait is
// appended in the same form as on a 429. One case per input combination.
describe("apiFetch auth busy (503)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  const BUSY_BASE =
    "The server is handling too many password requests right now.";
  const BUSY = `${BUSY_BASE} Please try again in a moment.`;
  const busyBody = {
    error: "auth_busy",
    message: "Too many password checks. Please try again shortly.",
  };

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function rejection(
    status: number,
    body: Record<string, unknown>,
    retryAfter?: string,
  ): Promise<ApiError> {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status,
      headers: new Headers(
        retryAfter === undefined ? {} : { "Retry-After": retryAfter },
      ),
      json: async () => body,
    });
    try {
      await apiFetch("/api/auth/login");
    } catch (err) {
      return err as ApiError;
    }
    throw new Error("expected apiFetch to reject");
  }

  it("shows the frontend text with the wait for Retry-After in seconds", async () => {
    const err = await rejection(503, busyBody, "1");
    expect(err.message).toBe(`${BUSY_BASE} Try again in 1 s.`);
    expect(err.status).toBe(503);
    expect(err.body).toEqual(busyBody);
    expect(err.retryAfterSeconds).toBe(1);
  });

  it("shows the frontend text without a wait when the header is absent", async () => {
    const err = await rejection(503, busyBody);
    expect(err.message).toBe(BUSY);
    expect(err.retryAfterSeconds).toBeUndefined();
  });

  it("never shows the machine code nor the backend message", async () => {
    for (const err of [
      await rejection(503, busyBody, "1"),
      await rejection(503, busyBody),
    ]) {
      expect(err.message).not.toContain("auth_busy");
      expect(err.message).not.toContain("password checks");
    }
  });

  it("keeps the body and the status for a caller that branches on them", async () => {
    const err = await rejection(503, { error: "auth_busy" }, "1");
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(503);
    expect(err.body).toEqual({ error: "auth_busy" });
  });

  it("ignores an invalid, negative or zero Retry-After", async () => {
    for (const value of ["abc", "-1", "0"]) {
      const err = await rejection(503, busyBody, value);
      expect(err.retryAfterSeconds).toBeUndefined();
      expect(err.message).toBe(BUSY);
    }
  });

  it("ignores a past HTTP date and uses a future one, rounded up", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.400Z"));
    const past = await rejection(
      503,
      busyBody,
      "Thu, 01 Jan 2026 00:00:00 GMT",
    );
    expect(past.retryAfterSeconds).toBeUndefined();
    expect(past.message).toBe(BUSY);
    const future = await rejection(
      503,
      busyBody,
      "Thu, 01 Jan 2026 00:00:30 GMT",
    );
    expect(future.retryAfterSeconds).toBe(30);
    expect(future.message).toBe(`${BUSY_BASE} Try again in 30 s.`);
  });

  it("caps a very long wait in the display", async () => {
    expect((await rejection(503, busyBody, "999999")).retryAfterSeconds).toBe(
      3600,
    );
  });

  it("shows the text without a wait when the response carries no headers object", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => busyBody,
    });
    await expect(apiFetch("/api/auth/login")).rejects.toMatchObject({
      message: BUSY,
      status: 503,
    });
  });

  // The busy branch must not fire here; the text itself then follows the
  // generic branch's precedence (message first), not the busy branch's.
  it("lets a 503 with another error fall through, header and all", async () => {
    const err = await rejection(
      503,
      { error: "upstream_down", message: "no pool" },
      "10",
    );
    expect(err.message).toBe("no pool");
    expect(err.retryAfterSeconds).toBeUndefined();
  });

  it("lets auth_busy on any status other than 503 fall through", async () => {
    for (const status of [400, 500, 502, 504]) {
      const err = await rejection(status, busyBody, "1");
      expect(err.message).toBe("Too many password checks. Please try again shortly.");
      expect(err.status).toBe(status);
      expect(err.retryAfterSeconds).toBeUndefined();
    }
  });

  it("keeps the 429 limiter text when both codes could apply", async () => {
    const err = await rejection(
      429,
      {
        error: "auth_busy",
        message: "Too many requests. Please try again later.",
      },
      "42",
    );
    expect(err.message).toBe(
      "Too many requests. Please try again later. Try again in 42 s.",
    );
    expect(err.retryAfterSeconds).toBe(42);
  });
});

describe("ApiError", () => {
  it("carries message, status, body, and a fixed name", () => {
    const err = new ApiError("m", 418, { x: 1 });

    expect(err.message).toBe("m");
    expect(err.status).toBe(418);
    expect(err.body).toEqual({ x: 1 });
    expect(err.name).toBe("ApiError");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ApiError);
  });
});

// isSessionLost is the whole lost-session decision of the six (app) pages,
// so it is pinned here as one direct table over everything a page's catch
// block can hold. The shapes apiFetch really throws (the requireAuth 401, a
// passed-through upstream 403/502 carrying "401" in its text) are driven
// through the entry in the last case and in the page table of
// upstream-credential-rejected-502.test.tsx; the non-ApiError throws can
// never come from apiFetch, which is why the rest is tested directly.
// Regressions this table catches that no other test does: matching on the
// text instead of the status (the "whose text carries 401" rows and the
// plain-Error rows fail), or matching any error (the 429 row fails).
describe("isSessionLost", () => {
  const cases: [string, unknown, boolean][] = [
    [
      "401 with the requireAuth message",
      new ApiError("Session expired", 401, { error: "unauthorized", message: "Session expired" }),
      true,
    ],
    ["401 with the bare status fallback", new ApiError("API error: 401", 401, {}), true],
    ["403 whose text carries 401", new ApiError("upstream 401 refused", 403, {}), false],
    ["502 whose text carries 401", new ApiError("Forge API error: 401", 502, {}), false],
    ["429 rate limit", new ApiError("Too many requests", 429, {}), false],
    ["plain Error whose message carries 401", new Error("gateway reported 401"), false],
    ["plain Error with a sign-out sentence", new Error("Session expired"), false],
    ["non-Error thrown value", "401", false],
    ["undefined (nothing thrown)", undefined, false],
  ];
  it.each(cases)("%s → %s", (_label, err, expected) => {
    expect(isSessionLost(err)).toBe(expected);
  });

  it("fires through the entry: apiFetch keeps the 401 status of the requireAuth refusal", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 401,
        headers: new Headers(),
        json: async () => ({ error: "unauthorized", message: "Session expired" }),
      });
      await apiFetch("/api/dashboard/summary");
      throw new Error("expected apiFetch to reject");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect(isSessionLost(err)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

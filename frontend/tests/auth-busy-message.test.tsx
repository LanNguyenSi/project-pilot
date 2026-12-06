// @vitest-environment jsdom
//
// The backend's bounded password pool answers a busy sign-in or reset with 503
// { error: "auth_busy" } and Retry-After. Both pages read err.message, so the
// rendered text is the mapped one from api.ts: readable, with the wait when the
// header is readable, and never the machine code. Uses the real apiFetch over a
// stubbed fetch so the 503 mapping is part of the path, and finds the message by
// role so the announcement itself is part of the pin.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const push = vi.fn();
let token: string | null = null;
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => ({
    get: (k: string) => (k === "token" ? token : null),
  }),
}));

import LoginPage from "@/app/login/page";
import ResetPasswordPage from "@/app/reset-password/page";

const BUSY_BASE =
  "The server is handling too many password requests right now.";
const BUSY = `${BUSY_BASE} Please try again in a moment.`;

const fetchMock = vi.fn();

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  };
}

function busyResponse(retryAfter?: string) {
  return jsonResponse(
    503,
    {
      error: "auth_busy",
      message: "Too many password checks. Please try again shortly.",
    },
    retryAfter === undefined ? {} : { "Retry-After": retryAfter },
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
    String(input).endsWith("/api/oauth/config")
      ? jsonResponse(200, { github: false })
      : busyResponse("1"),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  push.mockReset();
  token = null;
  vi.unstubAllGlobals();
});

async function submitLogin() {
  render(<LoginPage />);
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "user@example.test" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "any-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  return screen.findByRole("alert");
}

async function submitReset() {
  token = "reset-token";
  render(<ResetPasswordPage />);
  fireEvent.change(screen.getByLabelText("New password"), {
    target: { value: "new-password" },
  });
  fireEvent.change(screen.getByLabelText("Confirm password"), {
    target: { value: "new-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
  return screen.findByRole("alert");
}

describe("login page on a busy password pool", () => {
  it("shows the readable text with the wait, not the machine code", async () => {
    const paragraph = await submitLogin();
    expect(paragraph).toHaveTextContent(`${BUSY_BASE} Try again in 1 s.`);
    expect(paragraph).not.toHaveTextContent("auth_busy");
    expect(paragraph).not.toHaveTextContent("password checks");
    expect(push).not.toHaveBeenCalled();
  });

  it("shows the text without a wait when Retry-After is not readable", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).endsWith("/api/oauth/config")
        ? jsonResponse(200, { github: false })
        : busyResponse(),
    );
    const paragraph = await submitLogin();
    expect(paragraph).toHaveTextContent(BUSY);
    expect(paragraph).not.toHaveTextContent("Try again in");
    expect(paragraph).not.toHaveTextContent("auth_busy");
  });
});

describe("reset-password page on a busy password pool", () => {
  it("shows the readable text with the wait, not the machine code", async () => {
    const paragraph = await submitReset();
    expect(paragraph).toHaveTextContent(`${BUSY_BASE} Try again in 1 s.`);
    expect(paragraph).not.toHaveTextContent("auth_busy");
    expect(paragraph).not.toHaveTextContent("password checks");
  });

  it("shows the text without a wait when Retry-After is not readable", async () => {
    fetchMock.mockImplementation(async () => busyResponse());
    const paragraph = await submitReset();
    expect(paragraph).toHaveTextContent(BUSY);
    expect(paragraph).not.toHaveTextContent("Try again in");
    expect(paragraph).not.toHaveTextContent("auth_busy");
  });
});

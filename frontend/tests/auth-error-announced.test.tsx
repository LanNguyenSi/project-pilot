// @vitest-environment jsdom
//
// A failed sign-in or reset has to be announced, not only painted: both pages
// render their error paragraph inside an element with role="alert", so a screen
// reader speaks it. Uses the real apiFetch over a stubbed fetch, so the alert
// holds exactly the text `api.ts` maps for that answer: a 401 and a 400 carry
// a machine `error` code and a human `message`, and the message wins, so
// those two announce the human text,
// while the readable `auth_busy` text is pinned in auth-busy-message.test.tsx
// (found by role there too). With no error neither page renders anything with
// role alert, so there is nothing to announce and no empty live region either.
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

const fetchMock = vi.fn();

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: async () => body,
  };
}

/** 401 invalid_credentials on login, 400 invalid_token on reset, 200 elsewhere. */
function stubAnswers(status: number, body: unknown) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/oauth/config")) return jsonResponse(200, { github: false });
    if (url.endsWith("/api/auth/login") || url.endsWith("/api/auth/reset-password")) {
      return jsonResponse(status, body);
    }
    return jsonResponse(200, { user: { id: "u1" }, ok: true });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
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

describe("login page announces a failed sign-in", () => {
  it("renders the human 401 message, never the machine code, inside the single role alert", async () => {
    stubAnswers(401, {
      error: "invalid_credentials",
      message: "Invalid email or password",
    });
    const alert = await submitLogin();
    expect(alert).toHaveTextContent("Invalid email or password");
    expect(alert).not.toHaveTextContent("invalid_credentials");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("renders no alert at all when the sign-in succeeds", async () => {
    stubAnswers(200, { user: { id: "u1" } });
    render(<LoginPage />);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "user@example.test" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "any-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("reset-password page announces a failed reset", () => {
  it("renders the human 400 message, never the machine code, inside the single role alert", async () => {
    stubAnswers(400, {
      error: "invalid_token",
      message: "Invalid or expired reset link",
    });
    const alert = await submitReset();
    expect(alert).toHaveTextContent("Invalid or expired reset link");
    expect(alert).not.toHaveTextContent("invalid_token");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("renders no alert before a submit and none on a successful reset", async () => {
    stubAnswers(200, { ok: true });
    token = "reset-token";
    render(<ResetPasswordPage />);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "new-password" },
    });
    fireEvent.change(screen.getByLabelText("Confirm password"), {
      target: { value: "new-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    expect(await screen.findByText(/password updated successfully/i)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

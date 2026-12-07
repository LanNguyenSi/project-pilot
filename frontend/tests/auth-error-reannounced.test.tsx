// @vitest-environment jsdom
//
// A repeated identical error has to be announced again, not only once: a
// screen reader speaks an element with role="alert" when it is added to the
// DOM, so an unchanged text node that stays mounted is silent. These tests
// submit the same failing input twice and assert the alert is a NEW node the
// second time (the old one unmounted, a fresh one mounted). On
// /reset-password the mismatch path keeps its text across submits, so the
// remount comes from the per-submit key of the alert; on /login the repeat
// is a server error, and the page's setError("") before the request already
// unmounts the alert, so removing that clear would leave the same node and
// fail the login case here.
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

/** 401 invalid_credentials-with-message on login, 200 elsewhere. */
function stubLogin(status: number, body: unknown) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/oauth/config")) return jsonResponse(200, { github: false });
    if (url.endsWith("/api/auth/login")) return jsonResponse(status, body);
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

function fillLogin() {
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "user@example.test" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "any-password" },
  });
}

function fillReset(first: string, second: string) {
  fireEvent.change(screen.getByLabelText("New password"), {
    target: { value: first },
  });
  fireEvent.change(screen.getByLabelText("Confirm password"), {
    target: { value: second },
  });
}

describe("reset-password announces a repeated mismatch again", () => {
  it("two identical mismatches mount a new alert node the second time", async () => {
    stubLogin(200, { ok: true });
    token = "reset-token";
    render(<ResetPasswordPage />);
    fillReset("first-password", "another-password");

    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    const first = await screen.findByRole("alert");
    expect(first).toHaveTextContent("Passwords do not match");
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/auth/reset-password"),
      expect.anything(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    await screen.findByRole("alert");
    const second = screen.getByRole("alert");
    expect(second).toHaveTextContent("Passwords do not match");
    expect(second).not.toBe(first);
  });

  it("a different message shown after a mismatch still announces (new node)", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/auth/reset-password")) {
        return jsonResponse(400, {
          error: "invalid_token",
          message: "Invalid or expired reset link",
        });
      }
      return jsonResponse(200, { ok: true });
    });
    token = "reset-token";
    render(<ResetPasswordPage />);
    fillReset("first-password", "another-password");
    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    const mismatch = await screen.findByRole("alert");
    expect(mismatch).toHaveTextContent("Passwords do not match");

    fillReset("same-password", "same-password");
    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Invalid or expired reset link",
      ),
    );
    const serverError = screen.getByRole("alert");
    expect(serverError).not.toHaveTextContent("invalid_token");
    expect(serverError).not.toBe(mismatch);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });
});

describe("login announces a repeated identical server error again", () => {
  it("the same 401 twice still yields a new alert node", async () => {
    stubLogin(401, {
      error: "invalid_credentials",
      message: "Invalid email or password",
    });
    render(<LoginPage />);
    fillLogin();

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const first = await screen.findByRole("alert");
    expect(first).toHaveTextContent("Invalid email or password");

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const second = await screen.findByRole("alert");
    expect(second).toHaveTextContent("Invalid email or password");
    expect(second).not.toBe(first);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
  });
});

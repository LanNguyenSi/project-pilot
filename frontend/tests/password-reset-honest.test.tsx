// @vitest-environment jsdom
//
// Password reset mail delivery does not exist, so no page offers a form or a
// link that waits for an email: the sign-in page points to the administrator,
// the forgot-password page only informs, and the reset page without a token
// links back to sign in.
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const push = vi.fn();
let token: string | null = null;
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => ({ get: (k: string) => (k === "token" ? token : null) }),
}));

import LoginPage from "@/app/login/page";
import ForgotPasswordPage from "@/app/forgot-password/page";
import ResetPasswordPage from "@/app/reset-password/page";

afterEach(() => {
  cleanup();
  token = null;
  vi.unstubAllGlobals();
});

function stubFetch() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ github: false }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function hrefs(): string[] {
  return screen.queryAllByRole("link").map((a) => a.getAttribute("href") ?? "");
}

describe("password reset pages", () => {
  it("login page has no link to /forgot-password and shows the administrator hint", () => {
    stubFetch();
    render(<LoginPage />);
    expect(hrefs()).not.toContain("/forgot-password");
    expect(screen.getByText(/ask the administrator of this project-pilot instance to reset it/i)).toBeInTheDocument();
  });

  it("forgot-password page has no form, no input, no button and makes no request", () => {
    const fetchMock = stubFetch();
    const { container } = render(<ForgotPasswordPage />);
    expect(container.querySelector("form")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByLabelText(/email/i)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Reset password" })).toBeInTheDocument();
    expect(screen.getByText(/administrator/i)).toBeInTheDocument();
    expect(hrefs()).toContain("/login");
  });

  it("reset-password page without a token links to /login, not /forgot-password", () => {
    stubFetch();
    render(<ResetPasswordPage />);
    expect(screen.getByText("Invalid or missing reset link.")).toBeInTheDocument();
    expect(hrefs()).toContain("/login");
    expect(hrefs()).not.toContain("/forgot-password");
  });

  it("reset-password page with a token still renders the password form", () => {
    token = "abc";
    stubFetch();
    render(<ResetPasswordPage />);
    expect(screen.getByLabelText("New password")).toBeInTheDocument();
    expect(screen.getByLabelText("Confirm password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reset password" })).toBeInTheDocument();
  });
});

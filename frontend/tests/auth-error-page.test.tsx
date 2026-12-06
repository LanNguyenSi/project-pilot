// @vitest-environment jsdom
//
// The OAuth callback lands on /auth/error?reason=..., and `not_configured` is
// the one answer that tells the operator's users what to do instead (sign in
// with email and password). Its heading and body are pinned here word for word,
// so the explanation cannot be dropped or reworded unnoticed. Any reason the
// page does not know, and no reason at all, must still land on the fallback
// title, and every case links back to /login. The page is a server component,
// so the test awaits it and renders what it returns.
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import AuthErrorPage from "@/app/auth/error/page";

afterEach(cleanup);

async function renderFor(searchParams: Promise<{ reason?: string }>) {
  render(await AuthErrorPage({ searchParams }));
}

describe("/auth/error not_configured", () => {
  it("states the unavailable GitHub sign-in word for word", async () => {
    await renderFor(Promise.resolve({ reason: "not_configured" }));
    expect(
      screen.getByRole("heading", { level: 1, name: "GitHub sign-in unavailable" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "GitHub sign-in is not set up on this instance. Sign in with your email and password instead.",
      ),
    ).toBeInTheDocument();
  });
});

describe("/auth/error fallback", () => {
  it("uses the fallback title for a reason the page does not know", async () => {
    await renderFor(Promise.resolve({ reason: "reason_nobody_emits" }));
    expect(screen.getByRole("heading", { level: 1, name: "Sign-in error" })).toBeInTheDocument();
    expect(
      screen.getByText("We could not complete your sign-in. Please try again."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/GitHub sign-in is not set up/)).toBeNull();
  });

  it("uses the fallback title when no reason is given", async () => {
    await renderFor(Promise.resolve({}));
    expect(screen.getByRole("heading", { level: 1, name: "Sign-in error" })).toBeInTheDocument();
    expect(
      screen.getByText("We could not complete your sign-in. Please try again."),
    ).toBeInTheDocument();
  });

  it("links back to /login for every case", async () => {
    for (const searchParams of [
      Promise.resolve({ reason: "not_configured" }),
      Promise.resolve({ reason: "reason_nobody_emits" }),
      Promise.resolve({}),
    ]) {
      await renderFor(searchParams);
      const link = screen.getByRole("link", { name: "Back to sign in" });
      expect(link).toHaveAttribute("href", "/login");
      cleanup();
    }
  });
});

// @vitest-environment jsdom
//
// Forge create page: the Magic Fill area follows the capabilities answer.
// Enabled shows the panel; a missing or rejected forge key shows a hint with a
// link to Settings instead; any other reason (forge down, not deployed) keeps
// the area hidden without a message.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));

import { ToastProvider } from "@/components/ui/Toast";
import CreateProjectPage from "@/app/(app)/forge/create/page";

const disabled = { enabled: false, provider: null, model: null, features: { magicFill: false } };

function renderWithCapabilities(capabilities: unknown) {
  apiFetch.mockImplementation(async (url?: string) => (url?.includes("capabilities") ? capabilities : {}));
  render(
    <ToastProvider>
      <CreateProjectPage />
    </ToastProvider>,
  );
}

async function capabilitiesSettled() {
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith("/api/forge/ai-assist/capabilities"),
  );
  // Let the resolved promise's state updates flush.
  await screen.findByRole("heading", { level: 1 });
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => apiFetch.mockReset());
afterEach(cleanup);

describe("forge create Magic Fill states", () => {
  it("enabled: shows the panel and no hint", async () => {
    renderWithCapabilities({ enabled: true, features: { magicFill: true } });
    expect(await screen.findByRole("heading", { level: 2, name: "AI Magic Fill" })).toBeInTheDocument();
    expect(screen.queryByText("AI Magic Fill is not available")).not.toBeInTheDocument();
  });

  it("no_credential: shows the add-key hint linking to Settings, and no panel", async () => {
    renderWithCapabilities({ ...disabled, reason: "no_credential" });
    expect(await screen.findByRole("heading", { level: 2, name: "AI Magic Fill is not available" })).toBeInTheDocument();
    expect(screen.getByText(/Add your Project Forge API key/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add it in Settings" })).toHaveAttribute("href", "/settings");
    expect(screen.queryByRole("heading", { name: "AI Magic Fill" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fill Form" })).not.toBeInTheDocument();
  });

  it("credential_rejected: shows the rejected-key hint linking to Settings, and no panel", async () => {
    renderWithCapabilities({ ...disabled, reason: "credential_rejected" });
    expect(await screen.findByRole("heading", { level: 2, name: "AI Magic Fill is not available" })).toBeInTheDocument();
    expect(screen.getByText(/Project Forge rejected your API key/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Check the key in Settings" })).toHaveAttribute("href", "/settings");
    expect(screen.queryByRole("heading", { name: "AI Magic Fill" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fill Form" })).not.toBeInTheDocument();
  });

  it("credential_unreadable: shows the re-enter hint linking to Settings, and no panel", async () => {
    renderWithCapabilities({ ...disabled, reason: "credential_unreadable" });
    expect(await screen.findByRole("heading", { level: 2, name: "AI Magic Fill is not available" })).toBeInTheDocument();
    expect(screen.getByText(/stored Project Forge key can no longer be read/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Re-enter it in Settings" })).toHaveAttribute("href", "/settings");
    expect(screen.queryByRole("heading", { name: "AI Magic Fill" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Fill Form" })).not.toBeInTheDocument();
  });

  it("unavailable: shows neither the panel nor a hint", async () => {
    renderWithCapabilities({ ...disabled, reason: "unavailable" });
    await capabilitiesSettled();
    expect(screen.queryByRole("heading", { name: "AI Magic Fill" })).not.toBeInTheDocument();
    expect(screen.queryByText("AI Magic Fill is not available")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Settings/ })).not.toBeInTheDocument();
  });

  it("a failed capabilities request keeps the area hidden without a hint", async () => {
    apiFetch.mockImplementation(async (url?: string) => {
      if (url?.includes("capabilities")) throw new Error("boom");
      return {};
    });
    render(
      <ToastProvider>
        <CreateProjectPage />
      </ToastProvider>,
    );
    await capabilitiesSettled();
    expect(screen.queryByText("AI Magic Fill is not available")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "AI Magic Fill" })).not.toBeInTheDocument();
  });
});

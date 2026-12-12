// @vitest-environment jsdom
//
// The dashboard shows a notice for a module refusal carried in the URL by the
// OAuth redirect, and nothing for a value that is not a known service and
// code. Own file: the existing dashboard test files cover other states, and
// this one sets the URL before render.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({
    user: { id: "u1", email: "audit@example.test", name: "Audit User" },
    loading: false,
  }),
}));

import DashboardPage from "@/app/(app)/dashboard/page";

const summary = {
  services: {
    "project-forge": { configured: true, projectCount: 3 },
    "agent-tasks": { configured: false },
    "deploy-panel": { configured: true, serverCount: 3, onlineCount: 2, appCount: 4 },
  },
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => summary }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function openDashboard(search: string) {
  window.history.replaceState(null, "", `/dashboard${search}`);
  render(<DashboardPage />);
}

describe("dashboard registration notice", () => {
  it("shows the fixed text for a known service and code", async () => {
    openDashboard("?registration=agent-tasks:github_not_linked");

    expect(await screen.findByText(/Agent Tasks: Use the sign-in method you used there before/)).toBeInTheDocument();
    expect(screen.getByText(/did not register you/)).toBeInTheDocument();
  });

  it("shows nothing for a forged value and never puts it in the page", async () => {
    openDashboard("?registration=Call+555-0100+now");

    expect(await screen.findByText("Quick Actions")).toBeInTheDocument();
    expect(screen.queryByText(/did not register you/)).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain("555");
  });

  it("shows nothing without the parameter", async () => {
    openDashboard("");

    expect(await screen.findByText("Quick Actions")).toBeInTheDocument();
    expect(screen.queryByText(/did not register you/)).not.toBeInTheDocument();
  });
});

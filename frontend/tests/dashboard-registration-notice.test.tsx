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

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => summary });
  vi.stubGlobal("fetch", fetchMock);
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
  // Same notice whether the summary loads or the first load fails; on failure
  // the error alert stays and the notice sits beside it. The failure shapes
  // match dashboard-summary-error.test.tsx (real apiFetch over a stubbed fetch).
  it.each([
    ["the summary loads", () => ({ ok: true, status: 200, json: async () => summary }), "Quick Actions"],
    ["the first load answers HTTP 500", () => ({ ok: false, status: 500, json: async () => ({}) }), "Could not load the service summary"],
    ["the first load fails with a network error", () => Promise.reject(new TypeError("Failed to fetch")), "Could not load the service summary"],
  ])("shows the fixed text for a known service and code when %s", async (_name, make, marker) => {
    fetchMock.mockImplementation(async () => await make());
    openDashboard("?registration=agent-tasks:github_not_linked");

    expect(await screen.findByText(marker)).toBeInTheDocument();
    expect(await screen.findByText(/Agent Tasks: Use the sign-in method you used there before/)).toBeInTheDocument();
    expect(screen.getByText(/did not register you/)).toBeInTheDocument();
    if (marker !== "Quick Actions") {
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(marker);
      // the error card comes first, the notice after it
      const notice = screen.getByText(/did not register you/);
      expect(alert.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } else {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    }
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

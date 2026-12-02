// @vitest-environment jsdom
//
// A History row is five columns (status, "app on server", commit, duration,
// timestamp) in a flex row. In a row those need about 360 px, which used to widen
// the page at 320 px (measured document scrollWidth 360 at 320). The row now
// wraps: flex-wrap lets the meta columns fall onto a second line, min-w-0 +
// truncate lets the app/server span shrink instead of forcing the row wide (with
// the whole text kept in the title tooltip), and shrink-0 keeps each meta column
// at its full size on whichever line it lands on. jsdom has no layout, so the
// Tailwind classes that produce the behaviour are pinned (same approach as
// deploys-header-wrap.test.tsx). The whole row stays the click target and every
// width from 390 px up (all five columns on one line) is unchanged.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/deploys/InstallRelayWizard", () => ({ InstallRelayWizard: () => null }));

import { ToastProvider } from "@/components/ui/Toast";
import DeploysPage from "@/app/(app)/deploys/page";

const history = {
  deploys: [
    {
      id: "d1",
      server: "vps-01",
      app: "billing-worker",
      status: "success",
      commitAfter: "e4f5a6b7c8d9",
      duration: 45000,
      triggeredBy: "agent:claude",
      createdAt: new Date(0).toISOString(),
    },
  ],
  total: 1,
};

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (url?: string) => {
    if (!url) return {};
    if (url.startsWith("/api/deploy/servers")) return { servers: [] };
    if (url.startsWith("/api/deploy/apps")) return { apps: [] };
    if (url.startsWith("/api/deploy/history")) return history;
    return { projects: [] };
  });
});
afterEach(cleanup);

function classes(el: HTMLElement) {
  return el.className.split(/\s+/);
}

async function renderHistoryRow() {
  const { container } = render(
    <ToastProvider>
      <DeploysPage />
    </ToastProvider>,
  );
  fireEvent.click(await screen.findByRole("tab", { name: /history/i }));
  // The History fetch resolves after the tab is shown; wait for the row to appear.
  // The row is the only element that is both a wrapping flex box and a click
  // target, so this selector skips the filter Selects (which also render a
  // truncated label span above the rows).
  await waitFor(() => expect(container.querySelector("div.flex-wrap.cursor-pointer")).not.toBeNull());
  const row = container.querySelector("div.flex-wrap.cursor-pointer") as HTMLElement;
  const appSpan = row.querySelector("span.truncate") as HTMLElement;
  return { row, appSpan };
}

describe("Deploys History row reflow at 320 px", () => {
  it("lets the row wrap onto a second line instead of forcing one wide row", async () => {
    const { row } = await renderHistoryRow();
    const c = classes(row);
    // The row wraps, and its horizontal gap is separated from a small vertical
    // gap so the wrapped line is not pushed 16 px down.
    expect(c).toContain("flex-wrap");
    expect(c).toContain("gap-x-4");
    expect(c).toContain("gap-y-1");
    // No plain gap-4 is left: the axis split is required so wrapping does not add
    // a 16 px vertical gap between the two lines.
    expect(c).not.toContain("gap-4");
    // The row is still flex and still the whole click target (a single div).
    expect(c).toContain("flex");
    expect(c).toContain("cursor-pointer");
  });

  it("shrinks the app/server span (min-w-0 + truncate) and keeps the full text in the title", async () => {
    const { appSpan } = await renderHistoryRow();
    const c = classes(appSpan);
    // min-w-0 lets the flex item shrink below its content; truncate ellipsises it.
    expect(c).toContain("min-w-0");
    expect(c).toContain("truncate");
    // Still grows to fill the row.
    expect(c).toContain("flex-1");
    // The whole "app on server" text survives the truncation via the tooltip.
    expect(appSpan).toHaveAttribute("title", "billing-worker on vps-01");
  });

  it("pins each meta column to its full size so a wrapped line cannot squash it", async () => {
    const { row } = await renderHistoryRow();
    // commit and duration are matched by text; the timestamp is the last child
    // (its toLocaleString output is locale-dependent, so it is located by slot).
    const commit = within(row).getByText("e4f5a6b");
    const duration = within(row).getByText("45.0s");
    const timestamp = row.lastElementChild as HTMLElement;
    expect(timestamp.textContent!.length).toBeGreaterThan(0);
    for (const s of [commit, duration, timestamp]) expect(classes(s)).toContain("shrink-0");
    // The status badge wrapper is the first child and keeps its own size.
    const badgeWrap = row.firstElementChild as HTMLElement;
    expect(classes(badgeWrap)).toContain("shrink-0");
    // The app/server span must NOT be shrink-0: min-w-0 + truncate is what lets
    // it give up width so the row can fit.
    expect(classes(row.querySelector("span.truncate") as HTMLElement)).not.toContain("shrink-0");
  });
});

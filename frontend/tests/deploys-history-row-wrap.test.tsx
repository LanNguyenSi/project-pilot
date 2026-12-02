// @vitest-environment jsdom
//
// A History row is five columns (status, "app on server", commit, duration,
// timestamp) in a flex row. In one line those need about 360 px, which used to
// widen the page (measured document scrollWidth 360 at a 320 px viewport). The row
// wraps (flex-wrap): the commit, duration and timestamp live in one group whose
// flex basis is the whole row below sm (640 px), so below sm that group drops onto
// a second line and the app/server span keeps the first line to itself (readable,
// not truncated, from 320 px up); from sm up the group shrinks back to its content
// (sm:basis-auto) and all five columns share one line as before. min-w-0 +
// truncate ellipsises an over-long app name (whole text kept in the title) instead
// of widening the row, and shrink-0 keeps each meta column its own size on
// whichever line it lands on. jsdom has no layout, so the Tailwind classes that
// produce the behaviour are pinned (same approach as deploys-header-wrap.test.tsx).
// The whole row stays the click target, and at 320, 390 and 1280 px the page has no
// horizontal overflow.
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
  // The three meta columns are wrapped in a single flex item so they move to the
  // second line as one unit: the row's only div child, identified by its basis.
  const metaGroup = row.querySelector(":scope > div.basis-full") as HTMLElement;
  return { row, appSpan, metaGroup };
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
    const { row, metaGroup } = await renderHistoryRow();
    // commit and duration are matched by text; the timestamp is the last child of
    // the group (its toLocaleString output is locale-dependent, so it is located
    // by slot).
    const commit = within(row).getByText("e4f5a6b");
    const duration = within(row).getByText("45.0s");
    const timestamp = metaGroup.lastElementChild as HTMLElement;
    expect(timestamp.textContent!.length).toBeGreaterThan(0);
    for (const s of [commit, duration, timestamp]) expect(classes(s)).toContain("shrink-0");
    // The status badge wrapper is the first child and keeps its own size.
    const badgeWrap = row.firstElementChild as HTMLElement;
    expect(classes(badgeWrap)).toContain("shrink-0");
    // The app/server span must NOT be shrink-0: min-w-0 + truncate is what lets
    // it give up width so an over-long name cannot force the row wide.
    expect(classes(row.querySelector("span.truncate") as HTMLElement)).not.toContain("shrink-0");
  });

  it("groups the meta columns behind a full flex basis so they drop to a second line below sm", async () => {
    const { row, appSpan, metaGroup } = await renderHistoryRow();
    // The row is three flex items: the badge, the app/server span and the group.
    // Grouping them is what makes the meta columns move to the second line as one
    // unit; three separate items let the row break between them and left the
    // app/server span on a line with the meta columns, 6 to 120 px wide at 390 px.
    expect(row.children).toHaveLength(3);
    expect(appSpan.nextElementSibling).toBe(metaGroup);
    const c = classes(metaGroup);
    // A real flex basis of the whole row is what forces the line break: with
    // flex-basis auto the group sits next to the span and the span collapses.
    expect(c).toContain("basis-full");
    // From sm (640 px) up the basis goes back to auto, so all five columns share
    // one line there exactly as before.
    expect(c).toContain("sm:basis-auto");
    // The group is a plain centre-aligned row of its three columns with the same
    // horizontal gap the row uses, and it must not wrap internally.
    expect(c).toContain("flex");
    expect(c).toContain("items-center");
    expect(c).toContain("gap-x-4");
    expect(c).not.toContain("flex-wrap");
    expect(Array.from(metaGroup.children)).toHaveLength(3);
  });
});

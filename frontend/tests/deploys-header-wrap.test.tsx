// @vitest-environment jsdom
//
// The Deploys page header at 390 px: "Install relay" and "Add Server" shared one
// row with the "Deploys" h1 in the shared PageHeader, so the buttons overlapped
// the title. The header now stacks its actions below the title and returns to a
// single row from the `sm` breakpoint up, the pattern the task list toolbar
// already uses. jsdom has no layout, so the Tailwind classes that produce the
// behaviour are pinned (same approach as mobile-toolbar-touch-targets.test.tsx).
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/deploys/InstallRelayWizard", () => ({ InstallRelayWizard: () => null }));

import { ToastProvider } from "@/components/ui/Toast";
import DeploysPage from "@/app/(app)/deploys/page";

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (url?: string) => {
    if (!url) return {};
    if (url.startsWith("/api/deploy/servers")) return { servers: [] };
    if (url.startsWith("/api/deploy/apps")) return { apps: [] };
    if (url.startsWith("/api/deploy/history")) return { deploys: [], total: 0 };
    return { projects: [] };
  });
});
afterEach(cleanup);

function classes(el: HTMLElement) {
  return el.className.split(/\s+/);
}

async function renderDeploys() {
  render(
    <ToastProvider>
      <DeploysPage />
    </ToastProvider>,
  );
  const h1 = await screen.findByRole("heading", { name: "Deploys", level: 1 });
  const header = h1.parentElement!.parentElement!;
  const actions = h1.parentElement!.nextElementSibling as HTMLElement;
  return { h1, header, actions };
}

describe("Deploys page header", () => {
  it("stacks the actions under the title and puts them back in one row from sm up", async () => {
    const { header } = await renderDeploys();
    const c = classes(header);
    expect(c).toContain("flex-col");
    expect(c).toContain("sm:flex-row");
    expect(c).toContain("sm:items-start");
    expect(c).toContain("sm:justify-between");
  });

  it("keeps the actions slot wrappable and only pinned to the row width from sm up", async () => {
    const { actions } = await renderDeploys();
    const c = classes(actions);
    expect(c).toContain("flex-wrap");
    expect(c).toContain("sm:shrink-0");
    // Both actions live in the stacked slot (the EmptyState below repeats the
    // "Add Server" label, so the query is scoped to the slot).
    const relay = within(actions).getByRole("button", { name: /install relay/i });
    expect(relay).toBeInTheDocument();
    expect(within(actions).getByRole("button", { name: /add server/i })).toBeInTheDocument();
    // The slot wraps, and so does the page's own action row inside it: the
    // outer slot has a single child, so only the inner row can break the two
    // buttons onto a second line.
    expect(classes(relay.parentElement!)).toContain("flex-wrap");
  });
});

// At 320 px the three tab labels plus their counts need about 330 px, which used
// to widen the page (measured document scrollWidth 352 at 320). The tablist now
// owns the overflow: it scrolls sideways and the tabs keep their size, so the
// page itself never scrolls horizontally. jsdom has no layout, so the classes
// that produce it are pinned; the keyboard model itself lives in
// deploys-tabs-keyboard.test.tsx and is untouched.
describe("Deploys tab bar reflow at 320 px", () => {
  it("gives the tablist its own horizontal scroll", async () => {
    await renderDeploys();
    const tablist = await screen.findByRole("tablist", { name: "Deployment sections" });
    const c = classes(tablist);
    expect(c).toContain("overflow-x-auto");
    // pb-px absorbs the 1 px the tabs' underline overhangs the flex box, so the
    // scroll container clips nothing and never scrolls vertically; -mb-px hands
    // that pixel back so the wrapper border sits where it did before.
    expect(c).toContain("pb-px");
    expect(c).toContain("-mb-px");
  });

  it("keeps every tab at its full size, on one line, with a focus ring the scroller cannot clip", async () => {
    await renderDeploys();
    await screen.findByRole("tablist", { name: "Deployment sections" });
    for (const tab of screen.getAllByRole("tab")) {
      const c = classes(tab);
      expect(c).toContain("shrink-0");
      expect(c).toContain("whitespace-nowrap");
      // The underline joint is still there (2 px tab border over the 1 px rule).
      expect(c).toContain("border-b-2");
      expect(c).toContain("-mb-px");
      // The tablist clips anything painted outside the tab box, and the UA focus
      // ring is painted outside, so the repo's brand ring is used inset instead.
      expect(c).toContain("focus-visible:outline-hidden");
      expect(c).toContain("focus-visible:inset-ring-2");
      expect(c).toContain("focus-visible:inset-ring-brand-400");
    }
  });

  it("asks for the newly selected tab to be scrolled into the tablist on an arrow key", async () => {
    // jsdom has no scrollIntoView (and no layout to scroll), so it is stubbed to
    // record what the arrow-key selection asks for. Measured in a real browser at
    // 320 px: without this the History tab stays clipped to 46 of its 101 px.
    const asked: { id: string; opts: unknown }[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, opts?: unknown) {
      asked.push({ id: this.id, opts });
    };
    await renderDeploys();
    const tabs = screen.getAllByRole("tab");
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" }); // -> Applications
    await waitFor(() => expect(asked).toHaveLength(1));
    // Only the newly selected tab, and only the nearest scroll on both axes so
    // the page itself is never scrolled.
    expect(asked[0]).toEqual({
      id: "deploys-tab-apps",
      opts: { block: "nearest", inline: "nearest" },
    });
  });
});

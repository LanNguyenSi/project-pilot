// @vitest-environment jsdom
//
// The forge wizard's step indicator (Configure / Preview / Publish) is a real
// ordered list labelled "Progress". The active step carries aria-current="step",
// a completed step's accessible name includes "completed" (an sr-only label,
// wired in via aria-labelledby) and its tick icon is aria-hidden. Previously it
// was a row of plain divs with an icon-only tick and no current-step signal.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));

import { ToastProvider } from "@/components/ui/Toast";
import CreateProjectPage from "@/app/(app)/forge/create/page";

const preview = {
  projectName: "my-project",
  tasks: [],
  architectureOverview: "",
  fileTree: [],
  taskCount: 0,
  waveCount: 0,
};

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (url?: string) => {
    if (url?.includes("capabilities")) return { enabled: false, features: {} };
    if (url?.includes("/api/forge/generate")) return { sessionId: "s1", preview };
    return {};
  });
});
afterEach(cleanup);

function renderWizard() {
  render(
    <ToastProvider>
      <CreateProjectPage />
    </ToastProvider>,
  );
}

describe("forge wizard headings", () => {
  it("with AI magic fill enabled, its card title follows the page h1 as an h2", async () => {
    apiFetch.mockImplementation(async (url?: string) => {
      if (url?.includes("capabilities")) return { enabled: true, features: { magicFill: true } };
      return {};
    });
    renderWizard();
    await screen.findByRole("heading", { name: "AI Magic Fill" });
    const levels = screen.getAllByRole("heading").map((h) => Number(h.tagName.slice(1)));
    expect(levels).toEqual([1, 2]);
  });
});

describe("forge wizard stepper", () => {
  it("marks the active step with aria-current=step in an ordered list", async () => {
    renderWizard();
    const list = await screen.findByRole("list", { name: "Progress" });
    expect(list).toBeInTheDocument();
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveAccessibleName("Configure");
    expect(items[0]).toHaveAttribute("aria-current", "step"); // Configure is active on the form
    expect(items[1]).not.toHaveAttribute("aria-current");
    expect(items[2]).not.toHaveAttribute("aria-current");
  });

  it("names a completed step after its label plus completed, with a hidden tick", async () => {
    renderWizard();
    await screen.findByRole("list", { name: "Progress" });
    // Advance to the Preview step so Configure is completed.
    fireEvent.change(screen.getByLabelText("Project Name"), { target: { value: "my-project" } });
    fireEvent.change(screen.getByLabelText("Summary"), { target: { value: "does a thing" } });
    fireEvent.click(screen.getByRole("button", { name: "Generate Preview" }));

    const configure = await screen.findByRole("listitem", { name: "Configure completed" });
    expect(configure).not.toHaveAttribute("aria-current");
    // The tick icon inside the completed circle is not announced on its own.
    const icon = configure.querySelector("svg");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    // Preview is now the current step.
    expect(screen.getByRole("listitem", { name: "Preview" })).toHaveAttribute("aria-current", "step");
    expect(screen.getByRole("listitem", { name: "Publish" })).not.toHaveAttribute("aria-current");
  });
});

// The step row used to force one line and overflowed the viewport at 320 px
// (measured document scrollWidth 325 at 320). The list now takes its container's
// width and may wrap onto a second line, so the page never scrolls sideways.
// jsdom has no layout, so the classes are pinned here; the ARIA wiring the wrap
// must leave alone is asserted by the two cases above, unmodified.
function classes(el: HTMLElement) {
  return el.className.split(/\s+/);
}

describe("forge wizard stepper reflow at 320 px", () => {
  it("lets the step list shrink to its container and wrap instead of forcing one row", async () => {
    renderWizard();
    const list = await screen.findByRole("list", { name: "Progress" });
    const c = classes(list);
    // The list fills its container and may wrap; no fixed width is set, so the
    // row can never be wider than the viewport.
    expect(c).toContain("w-full");
    expect(c).toContain("flex-wrap");
    expect(c.filter((k) => /^w-/.test(k))).toEqual(["w-full"]);
    // Still capped at the card width, and the wrapped row keeps a gap.
    expect(c).toContain("max-w-md");
    expect(c).toContain("gap-y-2");
    // The list is still the labelled ordered list of three steps with one
    // current step after the reflow.
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(within(list).getAllByRole("listitem").filter((li) => li.getAttribute("aria-current") === "step")).toHaveLength(1);
  });
});

// The 1 px connector between two steps is a flex item that stretches to fill its
// item. When the row wraps (which it does only below about 349 px) the last item
// on the first line keeps a trailing connector that dangles at the row end,
// pointing at a step that wrapped onto the next line. The connectors are hidden
// by default and shown only from 360 px up, a breakpoint between the wrap zone and
// 390 px, so no connector dangles in the wrap zone while every width from 390 px up
// keeps its connectors exactly as before. jsdom has no layout, so the classes that
// produce the rule are pinned.
describe("forge wizard stepper connectors hidden while the row wraps", () => {
  it("hides each connector below the breakpoint and shows it from 360 px up", async () => {
    render(
      <ToastProvider>
        <CreateProjectPage />
      </ToastProvider>,
    );
    const list = await screen.findByRole("list", { name: "Progress" });
    // Three steps have two connectors between them, each the stretching flex div.
    const connectors = Array.from(list.querySelectorAll("div")).filter((d) =>
      classes(d as HTMLElement).includes("mx-3"),
    );
    expect(connectors).toHaveLength(2);
    for (const conn of connectors) {
      const c = classes(conn as HTMLElement);
      // Hidden by default (so at 320 px it is gone, no dangling line)...
      expect(c).toContain("hidden");
      // ...and shown from a min-width breakpoint up, so 390 px and 1280 px keep it.
      const shown = c.filter((k) => /^min-\[[^\]]+\]:(inline|block|flex)$/.test(k));
      expect(shown).toHaveLength(1);
      // It never becomes visible without that breakpoint (no bare block/flex).
      expect(c).not.toContain("block");
      expect(c).not.toContain("flex");
      // Still the stretching 1 px line once shown, with its step-colour variant.
      expect(c).toContain("flex-1");
      expect(c).toContain("h-px");
      expect(c.some((k) => /^(bg-accent-green|bg-surface-overlay)$/.test(k))).toBe(true);
    }
  });
});

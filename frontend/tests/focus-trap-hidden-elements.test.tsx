// @vitest-environment jsdom
//
// Focus trapping when part of the container is hidden. A focusable element in a
// `display: none` subtree cannot be focused, so counting it as the first or last
// element breaks the wrap: `last.focus()` on a hidden last element leaves the
// focus where it was and Tab stops cycling. The app produces that state with
// responsive utilities (the sidebar's `hidden lg:flex` Collapse toggle is one),
// and this file produces it with the `hidden` attribute, same computed display.
//
// jsdom has no layout engine, so `getClientRects()` returns an empty list for
// every element, a plain visible button included. The hook reads an entirely
// rect-less document as "this environment does not lay out" and skips the
// filter (see getFocusable in useFocusTrap.ts), which is also what keeps the
// other focus tests green here. This file supplies the layout signal itself:
// `Element.prototype.getClientRects` is stubbed to report one client rect (a
// laid out element), and a hidden element overrides the method on its own
// instance to report none, exactly as `display: none` does in a real browser.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef, type ReactNode } from "react";

import { useFocusTrap } from "@/components/ui/useFocusTrap";

const NO_RECTS = () => [] as unknown as DOMRectList;
const ONE_RECT = () => [{} as DOMRect] as unknown as DOMRectList;

beforeAll(() => {
  // Run the focus trap's requestAnimationFrame synchronously.
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(ONE_RECT);
});

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
  // A test may flip the stub to the rect-less (no layout) implementation.
  vi.mocked(Element.prototype.getClientRects).mockImplementation(ONE_RECT);
});

function Trap({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true, () => {});
  return (
    <div ref={ref} role="dialog" aria-label="Trap">
      {children}
    </div>
  );
}

/** Reports no client rects from the moment it is attached (before the effect). */
function hiddenRef(el: HTMLButtonElement | null) {
  if (el) el.getClientRects = NO_RECTS;
}

/**
 * All buttons in the trap, DOM order. `hidden` keeps an element out of the
 * accessibility tree, so the buttons are read from the DOM and not by role: the
 * hidden one has to stay in the list for the assertions to be meaningful.
 */
function buttons(container: HTMLElement) {
  return Array.from(container.querySelectorAll("button"));
}

// Kinds of matching control that cannot take focus for a non-layout reason.
// Each edge helper wraps its button so the control is unfocusable that way.
function inertRef(el: HTMLButtonElement | null) {
  if (el) el.setAttribute("inert", "");
}
function visHiddenRef(el: HTMLButtonElement | null) {
  if (el) el.style.visibility = "hidden";
}

const UNFOCUSABLE_KINDS: Array<[string, (label: string) => ReactNode]> = [
  ["disabled", (l) => <button key={l} disabled>{l}</button>],
  ["disabled fieldset", (l) => <fieldset key={l} disabled><button>{l}</button></fieldset>],
  ["inert", (l) => <button key={l} ref={inertRef}>{l}</button>],
  ["visibility: hidden", (l) => <button key={l} ref={visHiddenRef}>{l}</button>],
  ["closed <details>", (l) => <details key={l}><button>{l}</button></details>],
  [
    "open <details> inside a closed one",
    (l) => <details key={l}><details open><button>{l}</button></details></details>,
  ],
];

function btn(container: HTMLElement, text: string) {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text)!;
}

describe("focus trap with hidden focusable elements", () => {
  it("wraps Tab from the last visible element when the last focusable is hidden", () => {
    const { container } = render(
      <Trap>
        <button>first</button>
        <button>second</button>
        <button ref={hiddenRef} hidden>
          last
        </button>
      </Trap>,
    );
    const [first, second, last] = buttons(container);
    expect(last.hasAttribute("hidden")).toBe(true);

    second.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("wraps Shift+Tab from the first visible element when the first focusable is hidden", () => {
    const { container } = render(
      <Trap>
        <button ref={hiddenRef} hidden>
          first
        </button>
        <button>second</button>
        <button>last</button>
      </Trap>,
    );
    const [first, second, last] = buttons(container);

    second.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    expect(document.activeElement).not.toBe(first);
  });

  it("moves the initial focus to the first visible element", () => {
    const { container } = render(
      <Trap>
        <button ref={hiddenRef} hidden>
          first
        </button>
        <button>second</button>
      </Trap>,
    );
    const [first, second] = buttons(container);
    expect(document.activeElement).toBe(second);
    expect(document.activeElement).not.toBe(first);
  });

  it("still treats a rect-less document (no layout engine) as unfiltered", () => {
    // Guards the fallback itself: with no element reporting any rect the hook
    // must keep wrapping instead of concluding that everything is hidden.
    vi.mocked(Element.prototype.getClientRects).mockImplementation(NO_RECTS);
    const { container } = render(
      <Trap>
        <button>first</button>
        <button>second</button>
      </Trap>,
    );
    const [first, second] = buttons(container);
    second.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  // AC2 and AC3: the fallback relaxes only the layout (client-rect) check, so a
  // control that cannot take focus for a DOM reason must never come back through
  // it. With every control unfocusable for kind %s the trap must swallow Tab
  // rather than move focus onto an unfocusable control.
  it.each(UNFOCUSABLE_KINDS)(
    "swallows Tab when the only controls cannot take focus (%s)",
    (_name, edge) => {
      render(<Trap>{edge("edge-a")}{edge("edge-b")}</Trap>);
      expect(fireEvent.keyDown(document, { key: "Tab" })).toBe(false);
    },
  );
});

// AC1, AC2: every non-layout reason a matching control cannot take focus,
// driven through the same trap. The visible control sits between two edges that
// are each unfocusable for the kind under test; the trap must treat the visible
// control as both first and last focusable, and give it the initial focus.
describe("focus trap skips controls that cannot take focus", () => {
  it.each(UNFOCUSABLE_KINDS)(
    "the visible control is the only focusable one when both edges are unfocusable for %s",
    (_name, edge) => {
      const { container } = render(
        <Trap>
          {edge("edge-a")}
          <button>visible</button>
          {edge("edge-b")}
        </Trap>,
      );
      const visible = btn(container, "visible");

      // Initial focus lands on the only focusable control, not on an edge.
      expect(document.activeElement).toBe(visible);

      // Tab and Shift+Tab both keep focus on the single focusable control.
      visible.focus();
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(visible);
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(visible);
    },
  );

  it("keeps a control in the summary of a closed <details> as a tab stop", () => {
    const { container } = render(
      <Trap>
        <details>
          <summary><button>in summary</button></summary>
          <button>in content</button>
        </details>
        <button>last</button>
      </Trap>,
    );
    btn(container, "last").focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(btn(container, "in summary"));
  });

  it.each(UNFOCUSABLE_KINDS)(
    "wraps across the visible controls past the unfocusable edges for %s",
    (_name, edge) => {
      const { container } = render(
        <Trap>
          {edge("edge-a")}
          <button>first</button>
          <button>last</button>
          {edge("edge-b")}
        </Trap>,
      );
      const first = btn(container, "first");
      const last = btn(container, "last");

      expect(document.activeElement).toBe(first);

      last.focus();
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(first);

      first.focus();
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(last);
    },
  );
});

"use client";

import { useEffect, useLayoutEffect, useCallback, useRef } from "react";

const FOCUSABLE_SELECTOR =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * Whether the element itself could take focus, ignoring whether it is laid out.
 *
 * A control that cannot receive focus must never be the wrap target: `last.focus()`
 * on one is a no-op, so the trap looks frozen. This covers every non-layout reason
 * a matching element is unfocusable:
 *  - disabled, directly or through an ancestor disabled `<fieldset>` (`:disabled`
 *    reflects the inherited state for form controls);
 *  - inside an `inert` subtree (`[inert]` is reflected as an attribute);
 *  - inside a closed `<details>` at any level, except an element within the
 *    `<summary>` of that `<details>`, which stays focusable;
 *  - computed `visibility: hidden` (which still has client rects, so the layout
 *    check below cannot catch it).
 *
 * None of these depend on a layout engine, so the jsdom fallback in getFocusable
 * must not bring them back: only the layout check is relaxed there.
 */
function canTakeFocus(el: HTMLElement): boolean {
  if (el.matches(":disabled")) return false;
  if (el.closest("[inert]")) return false;
  for (
    let details = el.closest("details");
    details;
    details = details.parentElement?.closest("details") ?? null
  ) {
    if (!details.open && !details.querySelector(":scope > summary")?.contains(el)) return false;
  }
  if (getComputedStyle(el).visibility !== "visible") return false;
  return true;
}

/**
 * Focusable descendants that can actually take focus and are laid out.
 *
 * An element in a `display: none` subtree has no client rects and cannot be
 * focused, so keeping it in the list makes the trap wrap to a control that
 * swallows the focus: `last.focus()` on a hidden last element leaves the focus
 * where it was and Tab stops cycling. Only `display: none` shows up as an empty
 * client-rect list; `visibility: hidden` keeps its rects and is handled by
 * canTakeFocus.
 *
 * jsdom has no layout engine, so it reports no client rects for *anything*
 * (a plain button included). That signal is meaningless rather than "hidden",
 * so when nothing has a rect the layout filter is dropped and the DOM-state
 * filtered list is returned. The fallback relaxes only the layout check:
 * disabled, inert, hidden and closed-details controls were already removed and
 * stay removed, so an unfocusable-only container yields an empty list.
 */
function getFocusable(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    canTakeFocus,
  );
  const rendered = candidates.filter((el) => el.getClientRects().length > 0);
  return rendered.length > 0 ? rendered : candidates;
}

/**
 * Traps Tab focus inside `containerRef` and closes on Escape.
 *
 * Extracted from Modal.tsx and TaskDetailPanel.tsx (both had identical logic).
 * Both now import this hook.
 *
 * @param containerRef  Ref to the panel/dialog element
 * @param active        Whether the trap is active (open state)
 * @param onClose       Called when Escape is pressed
 */
export function useFocusTrap(
  containerRef: React.RefObject<HTMLElement | null>,
  active: boolean,
  onClose: () => void,
) {
  const onCloseRef = useRef(onClose);
  // Keep the latest onClose without re-subscribing the keydown listener.
  // A layout effect runs in the commit, before the browser can dispatch a key event.
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  const handleKey = useCallback((e: KeyboardEvent) => {
    if (e.key === "Escape") {
      onCloseRef.current();
      return;
    }
    if (e.key === "Tab" && containerRef.current) {
      const focusable = getFocusable(containerRef.current);
      if (focusable.length === 0) {
        // Nothing in the dialog can take focus: swallow Tab so it cannot move
        // out to whatever follows the dialog, and keep it on the dialog itself.
        e.preventDefault();
        containerRef.current.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }, [containerRef]);

  useEffect(() => {
    if (!active) return;
    document.addEventListener("keydown", handleKey);
    document.body.style.overflow = "hidden";
    // Focus first focusable element (skipping hidden ones, same list as Tab).
    // With nothing focusable, focus the dialog container itself so the focus
    // stays inside it (Tab below keeps it there); a container without a
    // tabindex just stays put, which is as close as a focus-less dialog gets.
    requestAnimationFrame(() => {
      if (!containerRef.current) return;
      const el = getFocusable(containerRef.current)[0];
      (el ?? containerRef.current).focus();
    });
    return () => {
      document.removeEventListener("keydown", handleKey);
      document.body.style.overflow = "";
    };
  }, [active, handleKey, containerRef]);
}

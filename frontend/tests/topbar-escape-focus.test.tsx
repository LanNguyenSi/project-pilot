// @vitest-environment jsdom
//
// The TopBar user menu's Escape handling. Escape while focus sits inside the menu
// (the trigger or the popover, i.e. anywhere under menuRef) closes the popover and
// puts focus back on the "User menu" trigger: the focused popover item is unmounted
// and without that handoff focus falls to <body>, which loses the keyboard user's
// place. Escape while focus is elsewhere closes the menu and leaves focus where it
// was, and Escape while the menu is closed does nothing. jsdom has no sequential
// focus navigation, so "Tab to Logout" is modelled by focusing the popover's Logout
// button, which is the same DOM state a Tab lands in.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const apiFetch = vi.fn();
const push = vi.fn();
vi.mock("@/lib/api", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/deploys" }));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "u1", email: "ada@example.com", name: "Ada" }, loading: false }),
}));

import { TopBar } from "@/components/layout/TopBar";

const trigger = () => screen.getByRole("button", { name: "User menu" });
const logout = () => screen.queryByRole("button", { name: "Logout" });
const escape = () => fireEvent.keyDown(document, { key: "Escape" });

/** Renders TopBar next to an unrelated button: the "focus is elsewhere" case. */
function renderWithNeighbour() {
  render(
    <>
      <TopBar onMenuClick={() => {}} />
      <button type="button">Neighbour</button>
    </>,
  );
  return screen.getByRole("button", { name: "Neighbour" });
}

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockResolvedValue({});
  push.mockClear();
});
afterEach(cleanup);

describe("TopBar user menu Escape focus handling", () => {
  it("returns focus to the trigger when Escape closes the menu from its Logout item", () => {
    renderWithNeighbour();
    fireEvent.click(trigger());
    expect(logout()).toBeInTheDocument();
    logout()!.focus();
    escape();
    expect(logout()).not.toBeInTheDocument();
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).toHaveFocus();
  });

  it("returns focus to the trigger when Escape closes the menu from the trigger itself", () => {
    renderWithNeighbour();
    trigger().focus();
    fireEvent.click(trigger());
    expect(logout()).toBeInTheDocument();
    escape();
    expect(logout()).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();
  });

  it("leaves focus where it is when Escape is pressed with focus outside the menu", () => {
    const neighbour = renderWithNeighbour();
    fireEvent.click(trigger());
    expect(logout()).toBeInTheDocument();
    neighbour.focus();
    escape();
    expect(logout()).not.toBeInTheDocument();
    expect(neighbour).toHaveFocus();
    expect(trigger()).not.toHaveFocus();
  });

  it("does nothing when Escape is pressed while the menu is closed", () => {
    const neighbour = renderWithNeighbour();
    neighbour.focus();
    escape();
    expect(logout()).not.toBeInTheDocument();
    expect(neighbour).toHaveFocus();
    trigger().focus();
    escape();
    expect(logout()).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();
  });

  it("keeps the menu open for any other key, and keeps focus on the focused item", () => {
    renderWithNeighbour();
    fireEvent.click(trigger());
    const item = logout()!;
    item.focus();
    fireEvent.keyDown(document, { key: "Enter" });
    expect(item).toBeInTheDocument();
    expect(item).toHaveFocus();
  });
});

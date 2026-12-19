// @vitest-environment jsdom
//
// Dashboard load failure: when the summary cannot be loaded (HTTP 500 or a
// network error) and no earlier data exists, the page says so instead of
// reading the missing summary as "not configured". A later poll failure keeps
// the last good data and says it is stale; a later success clears the notice.
//
// Every case here runs the page over the real `apiFetch` with a stubbed
// `fetch`, because what the page branches on is the text `apiFetch` actually
// produces: the requireAuth refusal carries the machine code `unauthorized`
// and the human text in `message`, and only the real precedence decides which
// one the page sees. A mocked `apiFetch` could not fail on that (the 401
// redirect case used to pass against a message the page never receives).
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const push = vi.fn();
// One stable router object, like next/navigation: the page effect depends on it.
const router = { push };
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
    "agent-tasks": { configured: true, projectCount: 3, claimableCount: 7 },
    "deploy-panel": { configured: true, serverCount: 3, onlineCount: 2, appCount: 4 },
  },
};

let fetchMock: ReturnType<typeof vi.fn>;

/** A fetch resolution shaped like the Response apiFetch reads (no headers:
 *  none of these statuses are the 429 or the auth_busy 503 branch). */
function respond(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

beforeEach(() => {
  push.mockReset();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("dashboard summary load failure without earlier data", () => {
  it.each([
    ["an HTTP 500", () => respond(500, {})],
    ["a network error", () => Promise.reject(new TypeError("Failed to fetch"))],
    // A refused status whose text mentions 401 must stay an error card: the
    // redirect reads the ApiError's status, never the text, so a passed-
    // through upstream mention cannot sign a signed-in user out.
    ["a 403 whose text carries 401", () => respond(403, { message: "Upstream reported 401 Bad Gateway for the service" })],
    ["a 502 whose text carries 401", () => respond(502, { message: "Upstream reported 401 Bad Gateway for the service" })],
  ])("shows the error card and no not-configured claim on %s", async (_name, make) => {
    fetchMock.mockImplementation(async () => (await make()));
    render(<DashboardPage />);

    expect(await screen.findByText("Could not load the service summary")).toBeInTheDocument();
    expect(screen.getByText(/retries every 30 seconds/)).toBeInTheDocument();
    expect(screen.queryByText(/Not configured/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Not set")).not.toBeInTheDocument();
    expect(screen.queryByText("Open Tasks")).not.toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it("a 401 with nothing readable in the body still redirects to login", async () => {
    // No message and no usable error: apiFetch falls back to "API error: 401",
    // and the page's existing status-text match turns that into a redirect.
    fetchMock.mockResolvedValue(respond(401, {}));
    render(<DashboardPage />);
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
    expect(screen.queryByText("Could not load the service summary")).not.toBeInTheDocument();
  });

  it("redirects to login on the human 401 message of the requireAuth refusal", async () => {
    // The real requireAuth answer with no session: a machine code in `error`
    // and the human text in `message`. apiFetch shows the message and hides
    // the code, and the page redirects on that text. Before the message took
    // precedence the message the page saw was `unauthorized`, which matched
    // neither "401" nor "Not authenticated", so the page showed the error
    // card and stayed on /dashboard: both assertions below fail there.
    fetchMock.mockResolvedValue(respond(401, { error: "unauthorized", message: "Not authenticated" }));
    render(<DashboardPage />);
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
    expect(screen.queryByText("Could not load the service summary")).not.toBeInTheDocument();
  });

  it("the retry button loads again and replaces the error card with the data", async () => {
    fetchMock
      .mockResolvedValueOnce(respond(500, {}))
      .mockResolvedValue(respond(200, summary));
    render(<DashboardPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(await screen.findByText("Open Tasks")).toBeInTheDocument();
    expect(screen.queryByText("Could not load the service summary")).not.toBeInTheDocument();
  });
});

describe("dashboard poll failure after a successful load", () => {
  it("keeps the last good data, says it is stale, and clears the notice on the next success", async () => {
    // Capture the 30 s poll callback and fire it by hand inside act().
    let poll: (() => void) | undefined;
    // Testing Library's own waitFor polling uses setInterval too, so only the
    // 30 s call is intercepted and everything else passes through.
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((cb: () => void, ms?: number) => {
      if (ms === 30_000) {
        poll = cb;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }
      return realSetInterval(cb, ms);
    }) as unknown as typeof setInterval);
    fetchMock
      .mockResolvedValueOnce(respond(200, summary))
      .mockResolvedValueOnce(respond(500, {}))
      .mockResolvedValue(respond(200, summary));
    render(<DashboardPage />);
    expect(await screen.findByText("Open Tasks")).toBeInTheDocument();
    expect(screen.queryByText(/latest refresh failed/)).not.toBeInTheDocument();

    await act(async () => poll?.());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/latest refresh failed/)).toBeInTheDocument();
    expect(screen.getByText("Open Tasks")).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.queryByText("Could not load the service summary")).not.toBeInTheDocument();
    expect(screen.queryByText(/Not configured/i)).not.toBeInTheDocument();

    await act(async () => poll?.());
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/latest refresh failed/)).not.toBeInTheDocument();
    expect(screen.getByText("Open Tasks")).toBeInTheDocument();
  });
});

// AC5 to AC7: the "Try again" button shows its own in-progress state, ignores a
// second activation while a request is in flight, keeps keyboard focus on itself
// when it fails (the button stays focusable, not disabled), and is never driven
// into that state by the 30 s poll.
describe("dashboard retry button in-progress state", () => {
  /** A pending request plus a resolver, to hold the retry open across assertions. */
  function deferred() {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  /** Holds the page's 30 s poll callback so a test can fire it by hand. */
  function capturePoll() {
    const poll = { run: () => {} };
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((cb: () => void, ms?: number) => {
      if (ms !== 30_000) return realSetInterval(cb, ms);
      poll.run = cb;
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval);
    return poll;
  }

  it("shows an in-progress label, marks itself busy, and starts no second request on re-activation", async () => {
    const pending = deferred();
    fetchMock
      .mockResolvedValueOnce(respond(500, {})) // initial load fails, card shows
      .mockImplementationOnce(() => pending.promise); // retry hangs open
    render(<DashboardPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    const busy = await screen.findByRole("button", { name: "Retrying..." });
    expect(busy).toHaveAttribute("aria-busy", "true");
    // The label change must not make a screen reader read the whole card again.
    expect(screen.getByRole("alert")).toHaveAttribute("aria-atomic", "false");
    expect(screen.getByText("Could not load the service summary")).toBeInTheDocument();

    // A second activation while running must not fire another request.
    fireEvent.click(busy);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    pending.resolve(respond(200, summary));
    expect(await screen.findByText("Open Tasks")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retrying..." })).not.toBeInTheDocument();
  });

  it("stays focusable and keeps focus when the retry fails again, and its label resets", async () => {
    const pending = deferred();
    fetchMock
      .mockResolvedValueOnce(respond(500, {}))
      .mockImplementationOnce(() => pending.promise);
    render(<DashboardPage />);

    const first = await screen.findByRole("button", { name: "Try again" });
    first.focus();
    fireEvent.click(first);

    const busy = await screen.findByRole("button", { name: "Retrying..." });
    expect(busy).toBeEnabled(); // aria-disabled, never the disabled attribute
    busy.focus();
    expect(document.activeElement).toBe(busy);

    pending.resolve(respond(500, {})); // retry fails again

    const again = await screen.findByRole("button", { name: "Try again" });
    expect(again).toBeEnabled();
    expect(screen.getByText("Could not load the service summary")).toBeInTheDocument();
    // Same focusable node through the whole cycle, so keyboard focus is retained.
    expect(document.activeElement).toBe(again);
  });

  it("redirects to login when the retry finds the session lost", async () => {
    fetchMock
      .mockResolvedValueOnce(respond(500, {}))
      .mockResolvedValue(respond(401, { error: "unauthorized", message: "Not authenticated" }));
    render(<DashboardPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
  });

  it.each([
    ["fails", () => respond(500, {})],
    [
      "brings older figures",
      () =>
        respond(200, {
          services: {
            ...summary.services,
            "agent-tasks": { configured: true, projectCount: 3, claimableCount: 99 },
          },
        }),
    ],
  ])("a retry that %s after a later poll succeeded changes nothing", async (_name, late) => {
    const poll = capturePoll();
    const pending = deferred();
    fetchMock
      .mockResolvedValueOnce(respond(500, {}))
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue(respond(200, summary));
    render(<DashboardPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await act(async () => poll.run());
    expect(screen.getByText("7")).toBeInTheDocument();

    await act(async () => pending.resolve(late()));
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.queryByText(/latest refresh failed/)).not.toBeInTheDocument();
  });

  it("a retry that succeeds after a later poll failed still shows the data", async () => {
    const poll = capturePoll();
    const pending = deferred();
    fetchMock
      .mockResolvedValueOnce(respond(500, {}))
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue(respond(500, {}));
    render(<DashboardPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await act(async () => poll.run());
    await act(async () => pending.resolve(respond(200, summary)));
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.queryByText(/latest refresh failed/)).not.toBeInTheDocument();
  });

  it("the 30 s poll never puts the button into the in-progress state", async () => {
    const poll = capturePoll();
    fetchMock.mockResolvedValue(respond(500, {})); // every load fails, card stays
    render(<DashboardPage />);

    await screen.findByRole("button", { name: "Try again" });
    await act(async () => poll.run());

    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retrying..." })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).not.toHaveAttribute("aria-busy");
  });
});

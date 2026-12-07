// @vitest-environment jsdom
//
// A rejected upstream credential must not read as "you are signed out".
//
// When the agent-tasks token expires or a deploy-panel key is revoked, the
// upstream answers 401, and pilot's proxies answer 502 with a text that names
// the service and Settings (see backend/src/services/agent-tasks-client.ts and
// backend/src/routes/deploy.ts). Both pages here still carry the
// `err.message.includes("401")` sign-out match, so this pins the pair:
//
//   - upstream credential refused (502)  → banner with the Settings text, no redirect
//   - pilot's own session refused (401)  → redirect to /login (the reader works)
//
// An upstream 403 is a different refusal (a valid token that may not do this
// action), so the proxy keeps the 403 and answers the service's reason, e.g.
// "Agent Tasks refused this action: Agents cannot trigger sync". It carries
// no "401" either, so it must show as text and never redirect.
//
// Rendered over the real apiFetch with a stubbed fetch, because the pages
// branch on the text apiFetch produces: an error text carrying "401" would
// redirect, so the mapping is only safe together with the text that replaces it.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const push = vi.fn();
const router = { push };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/components/deploys/InstallRelayWizard", () => ({ InstallRelayWizard: () => null }));

import { ToastProvider } from "@/components/ui/Toast";
import TasksPage from "@/app/(app)/tasks/page";
import DeploysPage from "@/app/(app)/deploys/page";

const AGENT_TASKS_REJECTED =
  "Agent Tasks rejected your token. Check the Agent Tasks token in Settings.";
const DEPLOY_PANEL_REJECTED =
  "Deploy Panel rejected your API key. Check the Deploy Panel API key in Settings.";

function respond(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

let fetchMock: ReturnType<typeof vi.fn>;

/**
 * One stub for every case: the routes `refused` answers `status` with `body`,
 * everything else answers the empty payload its page expects.
 *
 * `/api/deploy/history` is never refused: the deploys page fires it as a second
 * concurrent request whose rejection has no owner (only a `finally`, so an
 * unhandled rejection would be blamed on the test run), and the case is about
 * the request whose error the page does show.
 */
function stubFetch(status: number, refused: (url: string) => boolean, body: (url: string) => unknown) {
  fetchMock.mockImplementation(async (url: string) => {
    if (!url.includes("/api/deploy/history") && refused(url)) return respond(status, body(url));
    if (url.includes("/api/tasks/teams")) return respond(200, { teams: [] });
    if (url.includes("/api/tasks/projects")) return respond(200, { projects: [] });
    if (url.includes("/api/deploy/apps")) return respond(200, { apps: [] });
    if (url.includes("/api/deploy/history")) return respond(200, { deploys: [], total: 0 });
    return respond(200, {});
  });
}

const refusedTasks = (url: string) => url.includes("/api/tasks/");
const refusedDeployServers = (url: string) => url.includes("/api/deploy/servers");
const refusedDeploy = (url: string) => url.includes("/api/deploy/");
const rejectedFor = (url: string) => ({
  error: url.includes("/api/deploy/") ? DEPLOY_PANEL_REJECTED : AGENT_TASKS_REJECTED,
});

beforeEach(() => {
  push.mockReset();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("/tasks with a refused agent-tasks token", () => {
  it("shows the Settings text and never redirects to /login", async () => {
    stubFetch(502, refusedTasks, rejectedFor);
    render(
      <ToastProvider>
        <TasksPage />
      </ToastProvider>,
    );

    expect(await screen.findByText(AGENT_TASKS_REJECTED)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(AGENT_TASKS_REJECTED);
    expect(push).not.toHaveBeenCalled();
  });

  it("shows an action refusal (403) as the service's reason and never redirects to /login", async () => {
    stubFetch(403, refusedTasks, () => ({
      error: "Agent Tasks refused this action: Agents cannot trigger sync",
    }));
    render(
      <ToastProvider>
        <TasksPage />
      </ToastProvider>,
    );

    expect(await screen.findByText("Agent Tasks refused this action: Agents cannot trigger sync")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Agent Tasks refused this action: Agents cannot trigger sync",
    );
    expect(push).not.toHaveBeenCalled();
  });

  it("control: pilot's own 401 still redirects, so the reader above really is live", async () => {
    stubFetch(401, refusedTasks, () => ({}));
    render(
      <ToastProvider>
        <TasksPage />
      </ToastProvider>,
    );

    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
  });
});

describe("/deploys with a refused deploy-panel key", () => {
  it("shows the Settings text and never redirects to /login", async () => {
    stubFetch(502, refusedDeployServers, rejectedFor);
    render(
      <ToastProvider>
        <DeploysPage />
      </ToastProvider>,
    );

    expect(await screen.findByText(DEPLOY_PANEL_REJECTED)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(DEPLOY_PANEL_REJECTED);
    expect(push).not.toHaveBeenCalled();
  });

  it("control: pilot's own 401 still redirects, so the reader above really is live", async () => {
    stubFetch(401, refusedDeploy, () => ({}));
    render(
      <ToastProvider>
        <DeploysPage />
      </ToastProvider>,
    );

    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
  });
});

// @vitest-environment jsdom
//
// A rejected upstream credential must not read as "you are signed out".
//
// When the agent-tasks token expires or a deploy-panel key is revoked, the
// upstream answers 401, and pilot's proxies answer 502 with a text that names
// the service and Settings (see backend/src/services/agent-tasks-client.ts and
// backend/src/routes/deploy.ts). The pages read a lost session from the
// ApiError's status via isSessionLost (frontend/src/lib/api.ts), never from
// the message text, so this pins the pair:
//
//   - upstream credential refused (502)  → banner with the Settings text, no redirect
//   - pilot's own session refused (401)  → redirect to /login (the reader works)
//
// An upstream 403 is a different refusal (a valid token that may not do this
// action), so the proxy keeps the 403 and answers the service's reason, e.g.
// "Agent Tasks refused this action: Agents cannot trigger sync". It must
// never redirect either, not even when its text happens to mention "401".
//
// Rendered over the real apiFetch with a stubbed fetch, because that is the
// entry the pages' catch blocks read from: the 401 must survive apiFetch with
// its status, and a passed-through upstream text must not gain one.
//
// The second half is the status-vs-text split as a table over the pages: a
// 401 with a human message ("Session expired") redirects on every page; a
// 403 or a 502 whose text carries "401" shows the text and never redirects.
// /dashboard runs its own 401 and 502-with-"401" cases in
// dashboard-summary-error.test.tsx, so the table here covers the five other
// pages of the (app) group over this file's existing harness.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const push = vi.fn();
const router = { push };
// tasks/[projectId] and its create page read the route segment via useParams.
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useParams: () => ({ projectId: "p1" }),
}));
vi.mock("@/components/deploys/InstallRelayWizard", () => ({ InstallRelayWizard: () => null }));

import { ToastProvider } from "@/components/ui/Toast";
import DeploysPage from "@/app/(app)/deploys/page";
import ForgePage from "@/app/(app)/forge/page";
import TasksPage from "@/app/(app)/tasks/page";
import ProjectTasksPage from "@/app/(app)/tasks/[projectId]/page";
import CreateTaskPage from "@/app/(app)/tasks/[projectId]/create/page";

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

// ── Session loss is read from the status, not the text ───────────────────
//
// One table over the five (app) pages whose file owns no other 401 case
// (/dashboard drives the same pair through its real apiFetch in
// dashboard-summary-error.test.tsx). Per page:
//
//   - pilot's own 401 with the human message of the requireAuth refusal
//     ("Session expired": no "401" anywhere in the text the old match read,
//     so every redirect row here fails on the old `includes("401")` code);
//   - a 403 and a 502 whose text carries "401" (the shapes a proxy passes
//     through: a forwarded upstream 403 reason, an upstream non-2xx whose
//     own error text mentions 401) show the text and never redirect, which
//     is the sign-out the old text match caused.
const SESSION_LOST = { error: "unauthorized", message: "Session expired" };
const TEXT_CARRYING_401 = "Upstream reported 401 Bad Gateway for the service";

const sessionPages = [
  { label: "/deploys", render: () => <DeploysPage /> },
  { label: "/forge", render: () => <ForgePage /> },
  { label: "/tasks", render: () => <TasksPage /> },
  { label: "/tasks/[projectId]", render: () => <ProjectTasksPage /> },
  { label: "/tasks/[projectId]/create", render: () => <CreateTaskPage /> },
];

describe.each(sessionPages)("session loss on $label", ({ render: renderPage }) => {
  it("redirects to /login on a 401 whose body only carries a human message", async () => {
    stubFetch(401, () => true, () => SESSION_LOST);
    render(<ToastProvider>{renderPage()}</ToastProvider>);

    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/login"));
  });

  it.each([403, 502])(
    "shows a refused %i whose text carries 401 as the error and never redirects",
    async (status) => {
      stubFetch(status, () => true, () => ({ message: TEXT_CARRYING_401 }));
      render(<ToastProvider>{renderPage()}</ToastProvider>);

      expect(await screen.findByText(TEXT_CARRYING_401)).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(TEXT_CARRYING_401);
      expect(push).not.toHaveBeenCalled();
    },
  );
});

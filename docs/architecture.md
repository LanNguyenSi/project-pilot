# Architecture

project-pilot is the unified control plane that aggregates three independent services into a single dashboard, single login, and single MCP surface.

It is one part of a wider toolchain. For the system-level view (shared design principles, how the tools connect, integration points), see [ecosystem.md](ecosystem.md).

```
project-pilot/
├── backend/     Hono API (port 3001)
├── frontend/    Next.js 15 (port 3000)
└── mcp/         MCP server (stdio)
```

## Aggregation model

project-pilot keeps business logic in the three services. The backend owns only user accounts and sessions, GitHub sign-in that registers the user with each service, encrypted service credentials, and forge task snapshots used to hand generated tasks to agent-tasks. All other calls are forwarded.

- **Backend** is a Hono API with Zod-validated inputs. It authenticates users (email/password or GitHub, see [GitHub sign-in](configuration.md#github-sign-in)), stores encrypted service credentials, keeps forge task snapshots for migration, and forwards requests (including the relay-install SSE stream) to downstream APIs.
- **Frontend** is a Next.js 15 app and provides a unified dark-mode UI across all services.
- **MCP** exposes 18 tools for AI agent integration over stdio.

The MCP server is a separate client of the three services and uses keys from its own environment, not the credentials stored in the backend.

The component map below shows the browser loading pages from the frontend and calling the backend directly, the separate MCP path, the database and the external dependencies. The auth header each service expects is listed under [Downstream services](#downstream-services).

```mermaid
flowchart TD
  Browser -->|"page loads"| FE["Frontend<br/>Next.js :3000"]
  Browser -->|"apiFetch (frontend code), session cookie"| BE["Backend<br/>Hono :3001"]
  FE -.->|"iframe on /security"| DS[depsight]
  BE --> DB[(PostgreSQL)]
  BE -->|"OAuth code exchange"| GH[GitHub]
  BE -->|"per-user keys from PostgreSQL"| SVC
  MCP["MCP server<br/>stdio"] -->|"keys from its own env"| SVC
  subgraph SVC["Downstream services"]
    PF[project-forge]
    AT[agent-tasks]
    DP[deploy-panel]
  end
```

## Create to Develop handoff

Generating a project in `/forge/create` saves the preview's tasks as a `ForgeTaskSnapshot` keyed by user and forge session, and publishing binds that snapshot to the GitHub repo. **Migrate tasks** on `/forge` then loads the snapshot by repo, finds or creates the agent-tasks project for that repo, and imports the tasks. Re-runs are idempotent through each task's `externalRef`, and the snapshot is deleted only when the migration completed: it is kept when a task failed or when an already existing task's `dependsOn` edges could not be applied.

The sequence below shows the snapshot lifecycle and the two import paths.

```mermaid
sequenceDiagram
  participant UI as Frontend
  participant P as Backend
  participant F as project-forge
  participant T as agent-tasks
  participant D as PostgreSQL
  UI->>P: POST /api/forge/generate
  P->>F: POST /api/v1/generate
  P->>D: save snapshot (user, sessionId)
  UI->>P: POST /api/forge/publish
  P->>F: POST /api/v1/publish
  P->>D: link snapshot to repo
  UI->>P: POST /api/forge/migrate-tasks
  P->>D: load snapshot by repo
  P->>T: find or create project for the repo
  alt no task has dependsOn
    P->>T: POST /api/projects/:id/tasks/import (batches)
  else dependsOn present
    P->>T: POST /api/projects/:id/tasks per task, in dependency order
    Note over P,T: on 409, look up the task by externalRef
  end
  opt migration complete
    P->>D: delete snapshot
  end
```

## Module map

- `backend/src/routes/`: one Hono router per API area (`auth`, `oauth`, `credentials`, `dashboard`, `forge`, `tasks`, `deploy`, `health`), mounted in `backend/src/app.ts`.
- `backend/src/services/`: `auth`, `credentials`, `downstream`, `agent-tasks-client`, `github-oauth`, `module-registration`, `forge-task-snapshot`, `forge-task-migration`.
- `backend/src/middleware/`: `auth` (session check), `csrf`, `cors`, `rate-limit`, `rate-limit-keys` (the shared per-user rate-limit key generator), `body-limit` (global 128 KiB request body cap, `413` before any route), `security` (response headers), `login-failure-lock` (per-email failed-password lock: repeated failures lock that email's login with a `429` before any password check, doubling up to a cap, and a known-device cookie exempts the account owner).
- `backend/src/lib/`: `crypto` (credential encryption), `credential-keys` (parsing and ids of the optional `CREDENTIAL_KEY` and `CREDENTIAL_KEYS_OLD`, shared by `crypto` and the config check), `prisma` (client), `upstream-timeout`, `validate` (`zValidate`, `urlString`), and the subdirectory `password-pool/` (`backend/src/lib/password-pool/index.ts`: the worker-thread pool that runs the bcrypt hashing and comparison of sign-in, the first account and password reset off the event loop, and refuses a submit over a full queue with a busy error; `services/auth.ts` calls it, `routes/auth.ts` turns that error into the `503`, and `server-cleanup.ts` closes it on shutdown).
- `backend/src/types/`: `hono.ts` (`AppEnv`, the Hono context types: the optional `userId` variable that `requireAuth` sets and the rate-limit key generator reads).
- `backend/src/config/index.ts`: the process environment, validated with Zod at startup: defaults, the placeholder-`SESSION_SECRET` refusal, the check of the optional credential keys and the required-in-production service URLs; modules read configuration through the parsed `config` object (`middleware/security.ts` still reads `NODE_ENV` directly).
- `backend/src/scripts/`: operator-run scripts compiled into the image next to the server, run with `node dist/scripts/<name>.js`; today `reencrypt-credentials` (see [Rotating the credential key](configuration.md#rotating-the-credential-key)). Nothing here runs at startup.
- `backend/src/server.ts`: the entry point: serves `app.fetch` over HTTP on `config.PORT` (default 3001) and wires the SIGTERM/SIGINT handler built by `shutdown.ts` with the cleanup from `server-cleanup.ts`.
- `backend/src/shutdown.ts`: `createShutdownHandler`, the dependency-injected drain sequence described below, unit-tested with fakes in `backend/tests/shutdown.test.ts`.
- `backend/src/server-cleanup.ts`: `runShutdownCleanup`, the shutdown cleanup: Prisma disconnect and password-pool close, started together and both awaited before a failure is rethrown, fake-tested in `backend/tests/server-cleanup-pool.test.ts`.

On SIGTERM (what `docker stop` sends, so every deploy and container restart) or SIGINT, the backend drains instead of cutting: `server.close()` stops accepting new connections, in-flight requests run to completion, idle keep-alive connections are ticked closed by `closeIdleConnections()` every 250 ms (`SHUTDOWN_DRAIN_INTERVAL_MS`) while draining so a connection that turns idle after the signal cannot hold the exit either, then the Prisma client is disconnected and the process exits 0. If a hung request keeps `close()` from completing, the hard deadline `SHUTDOWN_DEADLINE_MS` (8000 ms, `backend/src/server.ts`) forces exit 1; it sits below Docker's default 10 s stop grace period (no `stop_grace_period` is set in the compose files), so the drain itself is bounded by the 8 s deadline. The deadline is cancelled once `close()` completes; the cleanup after it (the Prisma disconnect and the password-pool close) is bounded only by that 10 s grace period, after which Docker sends SIGKILL. A second signal while shutting down is ignored, and a cleanup that fails is logged and the process still exits 0.

## Data model

The Prisma schema (`backend/prisma/schema.prisma`) is applied with `prisma db push`; the repository has no migrations directory. The backend image does not apply it on start: production applies it in the relay `post_update` step, the development compose stack in its `migrate` service.

- `User`: a local email/password account, a GitHub identity, or both.
- `Session`: hashed session token, valid for 30 days.
- `PasswordReset`: hashed reset token, valid for 1 hour.
- `ServiceCredential`: encrypted token per user and service.
- `ForgeTaskSnapshot`: forge preview tasks, kept until they are migrated into agent-tasks.

## Downstream services

| Service | Purpose | Auth |
|---------|---------|------|
| [project-forge](https://github.com/LanNguyenSi/project-forge) | AI-powered project scaffolding | `X-API-Key` |
| [agent-tasks](https://github.com/LanNguyenSi/agent-tasks) | Task management for human-agent collaboration | `Bearer` token |
| [deploy-panel](https://github.com/LanNguyenSi/deploy-panel) | VPS deployment management | `Bearer` API key |

## Tech stack

- **Frontend:** Next.js 15, React 19, Tailwind CSS
- **Backend:** Hono 4, TypeScript (strict), Prisma 5, PostgreSQL 16
- **MCP:** @modelcontextprotocol/sdk 1.32
- **Deployment:** Docker, Traefik

## MCP surface

The MCP server provides 18 tools for Claude Code and other MCP clients, grouped by domain.

**Forge:** `forge_list_projects`, `forge_create_project`, `forge_publish_project`

**Tasks:** `tasks_list_projects`, `tasks_list_tasks`, `tasks_claimable`, `tasks_get_instructions`, `tasks_claim`, `tasks_transition`, `tasks_create`

**Deploy:** `deploy_list_servers`, `deploy_list_apps`, `deploy_app`, `deploy_status`, `deploy_preflight`, `deploy_rollback`, `deploy_history`

**Aggregation:** `dashboard_summary`

See [configuration.md](configuration.md) for env vars and [api.md](api.md) for the HTTP surface.

## Pages

| Route | Description |
|-------|-------------|
| `/` | Landing page |
| `/login` | Sign in (email and password, GitHub when configured); no sign-up form |
| `/dashboard` | Aggregated overview |
| `/settings` | Service credential management |
| `/forge` | Project list |
| `/forge/create` | Create project wizard |
| `/tasks` | agent-tasks project list, create project, sync a team's GitHub repos |
| `/tasks/[projectId]` | Per-project task list & board |
| `/tasks/[projectId]/create` | Create task form |
| `/deploys` | Server fleet & deploy management |
| `/security` | Depsight CVE / repo health view |
| `/forgot-password` | Information page: reset is issued by an administrator, no form |
| `/reset-password` | Set new password with token |
| `/auth/error` | OAuth sign-in error landing page |
| `/styleguide` | UI primitives showcase outside auth group, no login |

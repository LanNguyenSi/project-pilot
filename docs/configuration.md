# Configuration

Credential storage, env vars, password reset.

## Credential storage

Service credentials (Forge API key, Tasks token, Deploy API key) are stored encrypted in PostgreSQL via the backend, scoped to the logged-in user. By default the encryption key is derived from `SESSION_SECRET`; with the optional `CREDENTIAL_KEY` set, new values are encrypted under that key instead, which can be rotated without losing data (see [Rotating the credential key](#rotating-the-credential-key)). The Settings page (`/settings`) saves each credential and then offers a **Test** action that calls the downstream service with the saved token.

The MCP server is a separate process and reads credentials from environment variables, not from the encrypted store.

## Rotating the credential key

Stored service credentials are encrypted with AES-256-GCM in one of two formats, told apart by their shape:

- **Old format**, `salt:iv:tag:ciphertext` (four hex parts): the key comes from `SESSION_SECRET`. This is what the backend writes while `CREDENTIAL_KEY` is unset or empty, and what every existing row looks like. Such a value is always read under `SESSION_SECRET`, whatever else is configured. Each of its four parts must be whole hex of its fixed length (the ciphertext whole bytes); a damaged value is not readable and answers 409 `credential_unreadable`, like a damaged `v2` value.
- **`v2`**, `v2:<key id>:<iv>:<tag>:<ciphertext>`: written once `CREDENTIAL_KEY` is set. The key id is a non-secret fingerprint of the key. A value is read with the key that carries its id (`CREDENTIAL_KEY` or an entry of `CREDENTIAL_KEYS_OLD`); no other key is tried. An id that is not configured, a wrong key and a damaged value all end as a stored credential that is not readable: requests answer 409 `credential_unreadable` and the user re-enters it in `/settings`, nothing else changes.

Without the two new variables nothing differs from before. Setting them is the operator's choice, and nothing re-encrypts at start or in a deploy.

**Generate a key.** `openssl rand -base64 32` (or `openssl rand -hex 32`). It must decode to exactly 32 bytes. Put it in the `.env` next to `docker-compose.prod.yml` (never in the repository) and back it up like the `SESSION_SECRET`, see [Backup and restore](#backup-and-restore).

**Turn it on.** Set `CREDENTIAL_KEY` and redeploy. From then on every save writes a `v2` value; rows written earlier stay readable as they are. To move them too, run the re-encrypt script (below).

**Rotate it** (planned, or after the key leaked):

1. Generate a new key. Set `CREDENTIAL_KEY` to it and move the previous value to `CREDENTIAL_KEYS_OLD` (add it to the list if there already is one). Redeploy.
2. Take a backup (`make backup`), then run the script with `--dry-run`, then without, until it reports `updated=0` and `unreadable=0`; if rows stay `unreadable`, see below.
3. Remove the previous key from `CREDENTIAL_KEYS_OLD` once no row and no dump you might still restore was written under it (dumps live for `KEEP_DAYS`, see [Backup and restore](#backup-and-restore)). A leaked key keeps opening every dump taken before the rotation, and rotating does not revoke the tokens themselves: rotate those at the services as well.

**Re-encrypt script.** `reencrypt-credentials` reads every stored value and rewrites each one that is not a `v2` value under the current `CREDENTIAL_KEY`: old-format values and `v2` values under an older key. A value that already carries the current key but does not decrypt (damaged) is counted as `unreadable`, not as `already_current`. Run it by hand, in the running backend container (it uses the container's environment and database):

```bash
docker compose -f docker-compose.prod.yml exec backend node dist/scripts/reencrypt-credentials.js --dry-run
docker compose -f docker-compose.prod.yml exec backend node dist/scripts/reencrypt-credentials.js
```

It prints one line of counts and nothing else (no token, key, key id or row id): `total`, `already_current`, `updated` (`would_update` with `--dry-run`, which writes nothing), `skipped_changed` and `unreadable`. A row is written only while it still holds the value that was read, so a credential a user saves during the run is never overwritten; such a row counts as `skipped_changed`, and a second run picks up what is left. `updatedAt` of a row is not changed. Rows deleted while it runs do not stop it. The script can be repeated at any time. Exit codes: `0` done, `1` at least one row could not be read (`unreadable`, left untouched, for example a value under a key that is no longer listed) or the database failed, `2` not run because `CREDENTIAL_KEY` is not set or an argument is unknown.

**Rows that stay `unreadable`.** Do not delete them first: most are recoverable. A row is unreadable for one of three reasons:

1. It was written under an earlier `CREDENTIAL_KEY` that is not listed. Add that key to `CREDENTIAL_KEYS_OLD`, redeploy and run the script again.
2. It is an old-format value and `SESSION_SECRET` was changed before the script had moved it. Set the old `SESSION_SECRET` back (keep `CREDENTIAL_KEY` set), redeploy, run the script again, then change the secret once more.
3. The key or secret it needs no longer exists anywhere, or the value is damaged. Only then is it lost: the user enters the credential again in `/settings` (saving writes it under the current key), or you delete the row.

An affected user sees the badge "Credential unreadable" for the service on the dashboard. This query lists every row with its format or key id, without the token, which shows the rows under a key you did not expect:

```bash
docker compose -f docker-compose.prod.yml exec -T db psql -U project_pilot -d project_pilot <<'SQL'
SELECT "userId", service,
       CASE WHEN token LIKE 'v2:%' THEN split_part(token, ':', 2) ELSE 'old format' END AS key_id
FROM "ServiceCredential" ORDER BY key_id, "userId";
SQL
```

Go on with the next step (removing a key from `CREDENTIAL_KEYS_OLD`, or changing `SESSION_SECRET`) only when the script reports `unreadable=0` and `already_current` equal to `total`.

**Changing `SESSION_SECRET` itself.** It also keys the known-device cookie of the sign-in lock, so a change makes returning browsers look new again, and it makes every old-format value unreadable. The order that loses nothing: first set `CREDENTIAL_KEY` and run the script until `already_current` equals `total` (no old-format value is left), and only then change `SESSION_SECRET`. A dump taken before the script ran holds old-format values and needs the old `SESSION_SECRET` to be restored.

**Rollback.** A release from before this change cannot read `v2` values: they answer 409 `credential_unreadable` until the credential is saved again. So after the first `v2` write, rolling the release back (a failed deploy with `rollback: true`, or by hand) costs the credentials written since, and every one the script moved. Rolling back the configuration alone is safe: moving the key from `CREDENTIAL_KEY` to `CREDENTIAL_KEYS_OLD` keeps every `v2` value readable and makes new saves use the old format again. A database restore brings back the values of the dump, which need the keys of that day.

## Backend (`backend/.env`)

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DATABASE_URL` | yes |  | PostgreSQL connection string |
| `SESSION_SECRET` | yes |  | Secret from which the backend derives the AES-256-GCM key that encrypts stored service credentials unless `CREDENTIAL_KEY` is set (min 16 chars). It also keys the known-device cookie of the sign-in lock. Values written before `CREDENTIAL_KEY` was set are always read under it. With `NODE_ENV=production` a known placeholder value (the ones in `backend/.env.example` and `docker-compose.yml`) is rejected at start even though it clears the length rule (the comparison trims and lower-cases, so `" Change-Me-To-Something-Secure "` is the same placeholder); outside production a placeholder is accepted with a warning. Sessions do not use it. Changing it makes every stored credential in the old format unreadable (see [Rotating the credential key](#rotating-the-credential-key) for the order that avoids it): users must re-enter them in `/settings`, and until then requests that use a stored credential fail with 409 (`credential_unreadable`, "Re-enter it in /settings"); **Test** reports the same message. The dashboard does not fail as a whole: the affected service is marked **Credential unreadable** with a hint to re-enter it in Settings, and the other services still show their data. To end sessions, delete rows from the `Session` table instead. |
| `CREDENTIAL_KEY` | no |  | Own key for stored service credentials: 32 random bytes as base64 or hex (`openssl rand -base64 32`). Unset or empty (also blank) counts as not set, and everything behaves as without it: new values stay in the old four-part format under `SESSION_SECRET`. Set, new values are written as `v2:<key id>:<iv>:<tag>:<ciphertext>`; the key id is a non-secret fingerprint of the key, and the format and id are authenticated, so a value cannot be moved to another key id. Invalid length or characters, and a key equal to one in `CREDENTIAL_KEYS_OLD`, stop the start with a message that names the variable and never the value. With `NODE_ENV=production` a placeholder (all 32 bytes the same, such as 64 zeros) stops the start too; outside production it warns. See [Rotating the credential key](#rotating-the-credential-key). |
| `CREDENTIAL_KEYS_OLD` | no |  | Earlier credential keys, separated by commas or whitespace, in the same form as `CREDENTIAL_KEY`. They only decrypt: a value names its key by id, and the backend uses the key with that id and no other (it never tries the rest). Same validation as `CREDENTIAL_KEY`; a key may appear once across both variables. Needed only while values under those keys are stored or restorable from a dump, see [Rotating the credential key](#rotating-the-credential-key). |
| `PORT` | no | 3001 | Backend port |
| `CORS_ORIGINS` | no | http://localhost:3000 | Allowed origins |
| `FRONTEND_URL` | no | http://localhost:3000 | Frontend URL |
| `NODE_ENV` | no | development | development, production, test. The backend image sets `ENV NODE_ENV=production` in its runner stage, so a Docker run is production unless the compose service `environment:` says otherwise (see [Docker deployment](#docker-deployment)) |
| `ALLOW_FIRST_PASSWORD_ACCOUNT` | no | false | Bootstrap switch for the first password account only, see [Password registration](#password-registration). Only the literal `true` (any case, surrounding space ignored) opens it; unset, empty or any other value keeps `POST /api/auth/register` closed |
| `PROJECT_FORGE_URL` | yes in production | https://project-forge.opentriologue.ai | Forge API base URL. Required with `NODE_ENV=production` (missing or empty fails startup); outside production it falls back to this default with a warning |
| `AGENT_TASKS_URL` | yes in production | https://agent-tasks.opentriologue.ai | Tasks API base URL. Required with `NODE_ENV=production` (missing or empty fails startup); outside production it falls back to this default with a warning |
| `DEPLOY_PANEL_URL` | yes in production | https://deploy-panel.opentriologue.ai | Deploy API base URL. Required with `NODE_ENV=production` (missing or empty fails startup); outside production it falls back to this default with a warning |
| `BACKEND_URL` | no | http://localhost:3001 | Public backend URL, used to build the OAuth redirect URI |
| `GITHUB_CLIENT_ID` | no |  | GitHub OAuth app client ID. When unset (along with `GITHUB_CLIENT_SECRET`), the login page hides **Continue with GitHub** and `GET /api/oauth/github/start` redirects to the frontend's `/auth/error?reason=not_configured` page (the callback route answers 503). GitHub sign-in is on only when both values are set; one alone counts as unset. Enabling it forwards users' GitHub tokens to the three service URLs, see [GitHub sign-in](#github-sign-in) |
| `GITHUB_CLIENT_SECRET` | no |  | GitHub OAuth app client secret. When unset (along with `GITHUB_CLIENT_ID`), GitHub sign-in is off, see `GITHUB_CLIENT_ID`. Enabling it forwards users' GitHub tokens to the three service URLs, see [GitHub sign-in](#github-sign-in) |
| `PASSWORD_HASH_WORKERS` | no | 2 | Number of worker threads that run the bcrypt `hash`/`compare` of login, registration and password reset, so they do not block the event loop. Must be an integer from 1 to the number of cores the process may use (a value over that bound, `0`, a negative, a fraction, an empty string or a non-number fails startup); the pool never starts more workers than cores regardless. Read at start; takes effect after a restart. `docker-compose.prod.yml` does not pass it, so the Docker deployment uses the default unless the compose file is edited. |
| `PASSWORD_HASH_QUEUE_MAX` | no | 32 | Backlog beyond the workers: at most this many password checks wait while every worker is busy. The effective worker count is capped at the cores available to the process (the smaller of `PASSWORD_HASH_WORKERS` and the core count), so capacity is the effective workers plus `PASSWORD_HASH_QUEUE_MAX`: a submit beyond that in flight is refused at once, and login, register and reset answer `503` `auth_busy` with `Retry-After: 1` (the same answer for unknown and known accounts; it does not count toward the failed-login lock). Validation is as for `PASSWORD_HASH_WORKERS` (minimum 1, no upper bound beyond memory). |

## Password registration

Password sign-up is closed. Accounts are not mail-verified, so an open route would let anyone register an address first and then block that person's later GitHub sign-in (the OAuth flow refuses to attach to an existing password account with the same email, and that guard stays). `POST /api/auth/register` therefore answers `403 registration_closed` with one fixed body for every refusal, creates nothing and says nothing about whether the email exists. There is no invite or admin-create path; GitHub sign-in is how users get an account.

The one exception is the bootstrap for a stack without GitHub sign-in: with `ALLOW_FIRST_PASSWORD_ACCOUNT=true` the route accepts a registration while the user table is empty, and is closed again as soon as any user exists. The backend reads the variable at start, so setting or unsetting it takes effect after a restart; unset it after creating the account. If you may enable GitHub sign-in later, give the bootstrap account an email that is not your GitHub primary email: the guard above would otherwise refuse your own GitHub sign-in, and there is no account linking. While the table is empty and the variable is `true`, whoever reaches the backend first can create that account, so do not leave it on for an exposed fresh deployment. The dev compose stack sets it (its backend port is loopback only); the production compose file passes it through from the host environment and leaves it empty by default. The login page has no sign-up form; create the bootstrap account with the `curl` call in the [README](../README.md#quick-start) and sign in on the page.

## GitHub sign-in

The login page asks the public `GET /api/oauth/config` endpoint, which answers `{"github": true|false}` (nothing else, no client id or callback URL), and shows the GitHub button only on `true`; while that request is pending or fails, the button stays hidden. When `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are both set, the login page's **Continue with GitHub** button signs users in through a GitHub OAuth App, and the backend registers each user with the three downstream services.

- Register `<BACKEND_URL>/api/oauth/github/callback` as the OAuth App's callback URL.
- The requested scopes are `read:user user:email read:org repo workflow`. `repo` lets the downstream services read the user's repositories; `workflow` lets project-forge push scaffolds that contain `.github/workflows`.
- After sign-in, the backend sends the user's GitHub access token once to `POST /api/auth/register-from-project-pilot` on `PROJECT_FORGE_URL`, `AGENT_TASKS_URL` and `DEPLOY_PANEL_URL`. It stores each returned API token as that user's encrypted credential (labelled `GitHub: <login>`) and does not keep the GitHub token.
- Point these three variables at instances you trust before you set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, because their defaults are the hosted instances listed in the table above. `PROJECT_FORGE_URL`, `AGENT_TASKS_URL` and `DEPLOY_PANEL_URL` are required with `NODE_ENV=production`: a missing or empty one stops the backend at start, so the defaults are never used in production.
- If a service fails to register the user, sign-in still succeeds, and that service's credential can be pasted in `/settings`. When a service refuses with one of the codes `github_not_linked`, `registration_closed` or `forbidden_github_login`, the redirect is `/dashboard?registration=<service>:<code>[,<service>:<code>]` and the dashboard shows a fixed notice per known pair; any other value in that parameter is ignored and never rendered, and the service's free-text message is never passed on.
- An existing email/password account with the same verified email is not merged, and neither is an account already linked to a different GitHub user. The user lands on `/auth/error?reason=email_collision`.
- The session cookie from GitHub sign-in is `SameSite=Lax`; password login sets a `SameSite=Strict` cookie.

The sequence below shows one GitHub sign-in, from the login button to the dashboard redirect.

```mermaid
sequenceDiagram
  participant B as Browser
  participant P as Backend
  participant G as GitHub
  participant M as Downstream services
  participant D as PostgreSQL
  B->>P: GET /api/oauth/github/start
  P-->>B: oauth_state cookie, 302 to GitHub authorize URL
  B->>G: authorize (user consents)
  G-->>B: 302 to callback with code, state
  B->>P: GET /api/oauth/github/callback?code&state
  P->>P: compare state with oauth_state cookie
  P->>G: exchange code, fetch user and primary verified email
  P->>D: find user by githubId or verified email, create or update User
  P->>M: POST /api/auth/register-from-project-pilot (GitHub token)
  M-->>P: apiToken
  P->>D: store apiToken encrypted as ServiceCredential
  P->>D: create Session
  P-->>B: session cookie (SameSite=Lax), 302 to /dashboard
```

## Frontend (`frontend/.env`)

| Variable | Default | Description |
|----------|---------|-------------|
| `NEXT_PUBLIC_API_URL` | http://localhost:3001 | Backend URL for browser requests |
| `NEXT_PUBLIC_DEPSIGHT_URL` | https://depsight.opentriologue.ai | Depsight URL used by the Security page (`/security`) |

Both values are fixed when the frontend is built (Next.js inlines `NEXT_PUBLIC_*` into the client bundle); after changing them, rebuild the frontend image (or restart the dev server). `NEXT_PUBLIC_DEPSIGHT_URL` is also the only extra origin allowed in the CSP `frame-src`.

## MCP server

| Variable | Required | Description |
|----------|----------|-------------|
| `FORGE_API_KEY` | yes | project-forge API key (`pf_...`) |
| `TASKS_TOKEN` | yes | agent-tasks Bearer token |
| `DEPLOY_API_KEY` | yes | deploy-panel API key (`dp_...`) |
| `FORGE_URL` | no | Override Forge API URL |
| `TASKS_URL` | no | Override Tasks API URL |
| `DEPLOY_URL` | no | Override Deploy API URL |

`FORGE_URL`, `TASKS_URL` and `DEPLOY_URL` default to the public `*.opentriologue.ai` instances (`mcp/src/config.ts`), and the MCP client sends the configured key or token with every request to its URL (`mcp/src/client.ts`): a key set without its URL override is sent to the public instance.

## Password reset

The backend endpoints of a forgot-password / reset-with-token flow are implemented and answer as listed below. There is no mail delivery, so no page runs this flow for a user: the sign-in page and `/forgot-password` tell users to ask an administrator of the instance to reset the password, and only `/reset-password?token=<token>` is a working form.

- `POST /api/auth/forgot-password` issues a reset token.
- `POST /api/auth/reset-password` consumes the token to set a new password.

Email delivery for the reset link is on the roadmap, not yet wired. Only the SHA-256 hash of the reset token is stored (`PasswordReset` table) and the token itself is discarded, so it cannot be read back from the database. `POST /api/auth/forgot-password` always responds with `{ "ok": true }`. Until email delivery exists, an operator can recover an account by inserting a `PasswordReset` row with a new UUID `id`, the user's `userId`, an `expiresAt` in the future and `tokenHash` set to the lowercase hex SHA-256 of a token they choose, then opening `/reset-password?token=<token>`. A successful reset ends all of that user's sessions.

## Security headers

The backend always emits `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin`, and adds `Strict-Transport-Security` in production (`NODE_ENV=production`). The frontend emits the `Content-Security-Policy` header on every response, regardless of `NODE_ENV`: `next start` sends it and `next dev` sends it too (verified with Next.js 15: `next dev` applies the `headers()` from `frontend/next.config.ts`). Its `connect-src` allows `'self'` plus the origin of `NEXT_PUBLIC_API_URL`, the same value and default (`http://localhost:3001`) the browser calls in `frontend/src/lib/api.ts`, so the dev setup's cross-origin API calls pass; an unparseable `NEXT_PUBLIC_API_URL` adds nothing and leaves `connect-src` at `'self'` only. Like the other `NEXT_PUBLIC_*` values, that origin is fixed when the frontend is built, so changing it takes a rebuild (or a dev server restart, see [Frontend](#frontend-frontendenv)).

Session, CSRF, rate-limit and CORS rules for API requests are listed in [api.md](api.md#authentication-and-request-rules).

## Manual setup

If you don't want `make dev-full` and prefer to run the steps individually (replace `make docker-up` with your own PostgreSQL 16 on :5432 if you do not use Docker):

```bash
make install        # npm install at the root (workspaces: backend, frontend, mcp)
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env

make docker-up      # start Postgres on :5432
make db-generate    # prisma generate
make db-push        # prisma db push (reads DATABASE_URL from backend/.env)

make dev            # backend on :3001, frontend on :3000
```

See the env var tables above for what each `.env` file needs.

Other Makefile targets:

| Target | What it does |
|--------|--------------|
| `make setup` | `make install` plus `prisma generate` |
| `make dev-backend` | Backend dev server only |
| `make dev-frontend` | Frontend dev server only |
| `make build` | Builds backend, frontend and mcp |
| `make clean` | Removes `backend/dist`, `frontend/.next` and `mcp/dist` |
| `make docker-down` | Stops the Docker Compose stack |
| `make deploy` | Manual fallback for the relay deploy: `git pull`, a base-image refresh (`docker compose -f docker-compose.prod.yml pull db` plus `build --pull`), the production compose up (see [Production](#production-with-traefik)), `prisma db push` without a data-loss flag, then bounded waits on `/api/health` and on the frontend's port 3000 that exit non-zero on failure |
| `make backup` | Dumps the production database with `scripts/backup.sh` (see [Backup and restore](#backup-and-restore)) |
| `make restore` | `FILE=<dump> CONFIRM=yes [NO_PRE_BACKUP=yes]`: replaces the production database with a dump (destructive; see [Backup and restore](#backup-and-restore)) |

### Dev database volume and port

`docker-compose.yml` (the dev stack behind `make docker-up`) sets its own compose project name, `project-pilot-dev`, so its database volume is `project-pilot-dev_pgdata`. The production stack in `docker-compose.prod.yml` pins its own compose project name, `project-pilot`, so its database volume is `project-pilot_pgdata` whichever directory the checkout lives in; a checkout in another directory therefore still opens the same database instead of a silently empty one. `COMPOSE_PROJECT_NAME` (exported or set in the shared `.env`) and `-p` override `name:` there too, so never run the production file with another project name: it would come up on a different, empty `pgdata` volume. The dev file also pins the volume's own name, so the dev database volume stays `project-pilot-dev_pgdata` even when `COMPOSE_PROJECT_NAME` is exported or set in the shared `.env`, or when `-p` is passed; running the dev file on the production host therefore starts a separate, empty database and never touches the production volume. Those overrides do change the project of the dev containers and network, though: `docker compose -f docker-compose.yml -p project-pilot ...` on the production host acts on the production containers (same project), so never pass `-p project-pilot` with the dev file. The same happens when the shared `.env` or the shell sets `COMPOSE_PROJECT_NAME=project-pilot`: then `make docker-up` replaces the production db container with the dev one (the production data stays in its volume, but production is down) and `make docker-down` removes the production containers. Never run the dev targets on the production host. CI renders both files (the dev side once as `-f docker-compose.yml` and once as a plain `docker compose` in the repo root, with every compose profile enabled) and fails if their effective pgdata volume names are equal, if any dev volume carries the production volume's name, if a dev service uses `volumes_from`, or if a dev service publishes a port that is not bound to `127.0.0.1`. The dev Postgres, backend and frontend publish only on `127.0.0.1` (`:5432`, `:3001`, `:3000`), so other machines cannot reach them: the dev stack runs with a fixed database password and a placeholder `SESSION_SECRET`. To reach the dev UI from another machine, forward the port (for example over SSH) rather than editing the binding.

Upgrade note for developers: before this change the dev database lived in a volume named after your checkout directory (for example `project-pilot_pgdata`). The dev stack now starts with a fresh `project-pilot-dev_pgdata`. Either re-seed (`make docker-up`, then `make db-push`), or carry the old data over once. Everything below is for a developer machine only; never run it on the production host, where the old directory name is the production project. Stop the old dev database first (the new file targets `project-pilot-dev`, so a plain `docker compose down` would not stop it): find its container with `docker ps` and run `docker stop <old-db-container>`, or run `docker compose -p <old-directory-name> stop` using the OLD revision of `docker-compose.yml`. Then copy the old volume into the new one:

```bash
docker stop <old-db-container>
docker volume create project-pilot-dev_pgdata
docker run --rm -v <old-volume>:/from:ro -v project-pilot-dev_pgdata:/to alpine cp -a /from/. /to/
```

Replace `<old-volume>` with the old dev volume (`docker volume ls`). Only do this on a developer machine: on the production host the old name is the production volume, so skip the copy there, and never run `docker compose down -v` with `docker-compose.prod.yml`.

## Docker deployment

No deploy path passes a data-loss flag to Prisma, and exactly one step applies the schema in production. The backend image only starts the server (`node dist/server.js`); it runs no `prisma` command, so a container restart (crash, host reboot, `docker restart`) never touches the schema and two containers never push DDL at the same time. The one schema step is `prisma db push` without a data-loss flag:

- The relay deploy (`.relay.yml`) runs it as a `post_update` step, inside the running backend container, after `compose up -d` and before the `/api/health` check (the health route reads the `User` table, which the previous schema already has, so a deploy that adds tables still passes that check before the push). When the push fails the step fails, the deploy fails and agent-relay rolls back; read Prisma's error in the deploy output. The same `post_update` then waits for the frontend (see "Frontend gate" below), and `pre_update` refreshes the base images (see "Base-image refresh" below).
- `make deploy` is the manual fallback and runs the same sequence: `git pull`, `docker compose -f docker-compose.prod.yml pull db` and `docker compose -f docker-compose.prod.yml build --pull` (the base-image refresh the relay path does in `pre_update`), `docker compose -f docker-compose.prod.yml up -d`, the push, then a bounded wait for `/api/health` inside the backend container and for the frontend on port 3000: `HEALTH_TRIES` attempts `HEALTH_INTERVAL` seconds apart (default 30 x 2; both must be positive integers or the target exits with status 2 before pulling), and every attempt carries its own 3 s budget (the backend probe is `wget -q -T 3 --spider`, a 3 s network read timeout; the frontend check carries the 3 s `AbortSignal` described under "Frontend gate" below), so a container that accepts the connection but never answers costs at most `HEALTH_TRIES` x (3 s + `HEALTH_INTERVAL`) per wait, never an unbounded hang. It exits non-zero when a pull or the push fails or the backend or frontend does not become healthy.
- The development stack (`docker-compose.yml`) has a one-shot `migrate` service that runs the same push once per `docker compose up`, before the backend starts. Without it the image would start against an empty database.

**Base-image refresh.** agent-relay builds with `docker compose build` and starts with `up -d`, both without `--pull`, and it never pulls the postgres image at all, so without a refresh a deploy keeps rebuilding on stale base layers and keeps a stale database image indefinitely. `.relay.yml` `pre_update` runs `docker compose -f docker-compose.prod.yml pull db` and `docker pull node:22-alpine`; `make deploy` runs `pull db` and `build --pull` (which pulls the base images the build uses). A pull failure fails before any image is built or any container is restarted, so a retry is safe (`make deploy` has already run `git pull` at that point; on the relay path `pre_update` runs before the pull). `node:22-alpine` is the base both Dockerfiles name and `db` pins `image:` in `docker-compose.prod.yml`; `backend/tests/deploy-config.test.ts` pins that the pulled names and the Dockerfiles' `FROM` lines stay equal. First-deploy timing: agent-relay runs `pre_update` before `git pull`, with the `.relay.yml` that is on the host before the deploy, so the deploy that brings these lines in still runs the previous (empty) `pre_update`; the first automatic refresh happens one deploy later, or the operator runs the two pull commands by hand at that deploy.

**Frontend gate.** Both deploy paths also wait, after the schema push, for the frontend container to answer on port 3000: `docker compose -f docker-compose.prod.yml exec -T frontend node -e "fetch('http://localhost:3000', { signal: AbortSignal.timeout(3000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"`, the same check as the frontend image's own `HEALTHCHECK`, and it carries the same 3 s budget per attempt as that `HEALTHCHECK`: a frontend that accepts the connection but never answers fails one attempt in 3 s instead of waiting for `fetch` to time out. The retry budget differs between the paths. In `make deploy` the frontend wait uses the same `HEALTH_TRIES` x `HEALTH_INTERVAL` budget as its own backend wait (default 30 tries, 2 s apart); that budget belongs to `make deploy` only. On the relay path the frontend loop is fixed at 30 tries, 2 s apart, and the backend wait is agent-relay's own `/api/health` check, not this loop. A frontend that does not answer fails the deploy: `make deploy` exits non-zero, and on the relay path the failing `post_update` step rolls the code back like any other step. The public Traefik route in front of the container is not part of this check. `backend/tests/deploy-behaviour.test.ts` runs both gates against stub executables and pins the attempt counts and exit codes.

Between `compose up -d` and the `post_update` push, the new backend container serves requests against the previous schema (a few seconds on a deploy that changes the schema).

A change that Prisma flags as data loss (dropping a column or table that still holds values, adding a UNIQUE constraint over duplicate values) makes the push exit non-zero, so the deploy fails and nothing is dropped. The database keeps its old schema and data; the deploy stays failed, and the rollback restores the previous commit, until the schema change is resolved or applied by hand.

To apply such a change deliberately, run the push once from a one-off container built from the new image. Do not use `exec` for this: after a relay failure, agent-relay rolls back (`git reset --hard` to the previous commit, rebuilds and restarts the old image), so a push exec'd into the running backend sees the old schema and does nothing; after a failed `make deploy` the running backend is the new image, but the schema is still old. `run --rm --no-deps` starts a fresh container from the image you just built, whichever commit the running container was built from. On the host:

1. Check out the new commit (`git pull`). After a relay failure the host tree and the backend are back at the previous commit, so the pull is needed; after a failed `make deploy` the tree is already at the new commit and the backend stays down until this procedure is done or the commit is reverted.
2. Build the new backend image: `docker compose -f docker-compose.prod.yml build backend`.
3. Back up the database with `make backup` (or `scripts/backup.sh`; see [Backup and restore](#backup-and-restore)) and continue only if it exits 0; it prints the path of the new dump, which you keep for a restore. The script writes outside the checkout (by default into `$HOME/project-pilot-backups`) and refuses a directory inside it: agent-relay refuses to deploy a tree with untracked files, so the redeploy in step 6 would fail, and a production dump does not belong next to the app source.
4. Optional, to avoid errors during the next step: stop the backend (`docker compose -f docker-compose.prod.yml stop backend`). Otherwise the backend that is still running (the previous commit after a relay failure) serves requests against the changed schema from step 5 until the redeploy in step 6 and fails on queries that touch the dropped column or table.
5. Apply the schema once, with the flag: `docker compose -f docker-compose.prod.yml run --rm --no-deps -e HOME=/tmp backend npx prisma db push --schema=prisma/schema.prisma --skip-generate --accept-data-loss` (the schema path is relative to the image's working directory, which holds `prisma/schema.prisma`; `--no-deps` leaves the running database container alone; `--skip-generate` keeps the Prisma client the image built, as in every production schema call).
6. Redeploy as usual (relay or `make deploy`); the push now finds nothing to change.

Do not add `--accept-data-loss` to `.relay.yml`, the Makefile, the compose files or the Dockerfile, and do not add a second schema step (a `prisma` call in the image `CMD` or in the production compose file).

### Development

```bash
docker compose up
```

The `migrate` service applies the schema (`prisma db push`) and exits before the backend starts; to re-apply it later without restarting the stack run `docker compose run --rm migrate`. The local, non-Docker flow keeps using `make db-push`.

### Production (with Traefik)

Prerequisites:

1. Set `POSTGRES_PASSWORD` (keep it URL-safe: letters and digits only, e.g. generate one with `openssl rand -hex 24`; it is interpolated raw into the backend `DATABASE_URL` in `docker-compose.prod.yml`, so a `/`, `@`, `:` or `?` in it breaks that URL and the backend crash-loops), a real `SESSION_SECRET` (min 16 chars, not a known placeholder), and `PROJECT_FORGE_URL`, `AGENT_TASKS_URL` and `DEPLOY_PANEL_URL` in the shell or in a `.env` file next to `docker-compose.prod.yml`; optionally set `CREDENTIAL_KEY` (see [Rotating the credential key](#rotating-the-credential-key)) and `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. The backend exits at start when `SESSION_SECRET` is missing, shorter than 16 chars, or a known placeholder, and `docker-compose.prod.yml` passes `POSTGRES_PASSWORD` (both the Postgres variable and the `DATABASE_URL` of the backend) and the three service URLs with `${NAME:?...}`, so compose itself fails until you set them (see [GitHub sign-in](#github-sign-in)).
2. Run Traefik attached to an external Docker network named `traefik`, with a certificate resolver named `letsencrypt`.
3. The hostname is set inside `docker-compose.prod.yml`: in the `Host()` router rules, `CORS_ORIGINS`, `FRONTEND_URL`, `BACKEND_URL` and the frontend `NEXT_PUBLIC_*` build args. To deploy under another domain, change all of them and rebuild the frontend image, because `NEXT_PUBLIC_*` values are fixed at build time.

```bash
docker compose -f docker-compose.prod.yml up --build -d
```

Exposes via Traefik at `project-pilot.opentriologue.ai` with automatic HTTPS. `make deploy` runs `git pull`, the base-image refresh, the up, the schema push and the backend and frontend health waits (see [Docker deployment](#docker-deployment)).

**Client address and sign-in limits.** The backend limits requests per client IP, and it reads that address as the LAST entry of `X-Forwarded-For` (the socket address when the header is absent). That is correct only behind exactly one trusted reverse proxy that appends the connecting address to the header, which is what the Traefik setup above does. Behind two proxies the last entry is the outer proxy's address, so every client shares one bucket; with no proxy, a client can send its own `X-Forwarded-For` and pick its own bucket. Put the backend behind exactly one proxy, or change the address logic in `backend/src/middleware/rate-limit.ts` first.

On top of the per-address limits, failed password sign-ins are counted per email regardless of the client address (`backend/src/middleware/login-failure-lock.ts`): ten failures for one email within 15 minutes lock its login for 1 minute, and each further lock doubles the time up to 15 minutes; the locked login answers `429` with `Retry-After` before any password is checked, for unknown emails too. A password check that is still running counts against the ten, so parallel guesses cannot exceed it either (a request refused only for that reason gets `Retry-After: 1`). A success while the email is not locked or a completed password reset clears it. A browser that signed in successfully holds a `known_device_*` cookie, signed with a key derived from `SESSION_SECRET` (no new setting), which lets that browser past the lock (its password is still checked), so a stranger cannot lock out a returning user. Residuals: the counters live in the backend process's memory, so they reset on restart and are kept per instance if you run several; a device without the cookie (a new browser, cleared cookies) can stay locked while an attack on that email lasts, 15 minutes at a time at most; changing `SESSION_SECRET` invalidates every known-device cookie. The forgot-password route has no failure lock, only the per email and client IP bucket.

**First start.** After the first `up --build -d` on an empty database the schema is not applied yet: the production compose file has no `migrate` service and the backend image runs no `prisma` command (see [Docker deployment](#docker-deployment)), so apply it once, either by running `make deploy` or by the one-off push, the step-5 command from that section without the data-loss flag: `docker compose -f docker-compose.prod.yml run --rm --no-deps -e HOME=/tmp backend npx prisma db push --schema=prisma/schema.prisma --skip-generate`. Until the schema is applied, `/api/health` answers `503` `{"status":"unavailable"}` (the route probes the `User` table; the reason is not in the anonymous body, it is the single log line `[health] database schema missing` on the backend) and the backend container stays `unhealthy` through the image's own `HEALTHCHECK`.

Every service in `docker-compose.prod.yml` rotates its json-file logs (`max-size: 10m`, `max-file: 3`, shared through the `x-logging` anchor) and sets a memory limit with `mem_limit` (db `1g`, backend `768m`, frontend `512m`), so a chatty or leaking container cannot fill the host disk or memory. CPU is also capped, at one CPU's worth of time per container (`cpus: "1.0"` on every service, the same service-level style as `mem_limit`; a CFS quota, not pinning to one core); Docker refuses to start a container whose `cpus` exceeds the host's CPU count, so 1.0 is the largest value valid on every host, and a host with more cores can raise the values in `docker-compose.prod.yml`. `mem_limit` is the Compose spec key applied by plain `docker compose up -d` without swarm; `docker compose -f docker-compose.prod.yml config` shows it in the rendered config. The limits take effect when `up -d` recreates the containers; a container that reaches its limit is OOM-killed and comes back through `restart: unless-stopped`, so check `docker inspect --format '{{.State.OOMKilled}}' <container>` after a restart.

Both images build with the repository root as context and install dependencies with `npm ci` from the root `package-lock.json`, so run image builds from the repository root (`docker build -f backend/Dockerfile .`, `docker build -f frontend/Dockerfile --build-arg NEXT_PUBLIC_API_URL=https://project-pilot.opentriologue.ai --build-arg NEXT_PUBLIC_DEPSIGHT_URL=https://depsight.opentriologue.ai .`). Do not build the frontend image without those two `--build-arg` flags: `docker-compose.prod.yml` passes both build args, but a manual `docker build` otherwise bakes the `ARG` defaults (`http://localhost:3001` and the public depsight instance) silently into the production bundle, because `NEXT_PUBLIC_*` values are inlined by `next build` at build time and the running container cannot change them. The root `.dockerignore` is an allow list (`*` first, then one `!` entry per path the two Dockerfiles read), so any path they do not name (a stray key, `docs/`, anything at the checkout root) never reaches the daemon, and a second layer of excludes keeps secrets and host-built artifacts (env files, `*.pem`, `*.key`, `.npmrc`, `node_modules`, `dist`, `.next`, `coverage`, `*.tsbuildinfo`, `*.db`, `*.db-journal`) out even inside the allowed directories; when a build starts reading a new path, add it there or the build loses the file. CI builds both images from `docker-compose.prod.yml` on every pull request (the `image-build` job) and checks that each runs as `node` and carries its runtime files, and that the frontend's compiled CSS exists and holds no unprocessed Tailwind directive. A dropped path the build copies, a missing runtime file, a root user and a dropped `postcss.config.mjs` therefore fail the pull request instead of the deploy; a build input that does not change the build output or those checks is not caught.

The backend image sets `ENV NODE_ENV=production` in its runner stage, so the production-only refusals (placeholder `SESSION_SECRET`, required downstream service URLs) apply to a bare `docker run` of the image with no compose file, and `NODE_ENV` needs no compose entry to be production in production. A compose service `environment:` value overrides the image value, which is how the development stack runs the same image with `NODE_ENV: development`; its one-shot `migrate` service sets no `NODE_ENV` and does not read the app config (it only runs the Prisma CLI).

Both production containers run as the image's unprivileged `node` user (uid 1000), not root; neither compose file sets `user:`, the `USER` line in each Dockerfile does. The application files in the images stay root-owned and read-only for that user. The backend writes no files itself, and every production schema step passes `--skip-generate` (`.relay.yml`, `make deploy`, `scripts/restore.sh`), so the Prisma client the image built is used as it is and `node_modules/.prisma` is root-owned like the rest: no backend path is owned by `node`. The frontend writes only the Next.js image-optimizer cache, so only `frontend/.next/cache` is owned by `node`. Neither service mounts a volume in `docker-compose.prod.yml` (the only volume is the database's `pgdata`, owned by the `postgres` image's own user and unaffected), so no ownership change is needed on upgrade. A host directory that an operator bind-mounts into the backend or frontend through an override file must be readable (and, if the container writes there, writable) by uid 1000.

On top of running as `node`, every service in `docker-compose.prod.yml` sets `security_opt: ["no-new-privileges:true"]`, so no process in these containers can gain privileges at exec time (setuid/setgid binaries, file capabilities). `backend` and `frontend` additionally set `cap_drop: [ALL]`: they need no capability at all as `node`. `db` deliberately does **not** set `cap_drop`: the postgres entrypoint starts as root, chowns the data directory and drops to the `postgres` user with gosu, which needs the CHOWN, SETUID, SETGID, DAC_OVERRIDE and FOWNER capabilities, so `cap_drop: [ALL]` on `db` would break the container at start (this is stated in a comment in the compose file too). The per-service split is pinned by `backend/tests/deploy-config.test.ts`.

### Backup and restore

The database in the volume `project-pilot_pgdata` holds the only state that cannot be rebuilt: users, sessions, password-reset tokens, the stored (encrypted) service credentials and the forge task snapshots. A deploy never backs it up and nothing in the compose files does it for you: **scheduling `scripts/backup.sh` on the host is the operator's job**, and a lost volume without a dump is a lost instance. The commands below are for the production stack in `docker-compose.prod.yml`, run in the checkout on the production host. They never act on the development stack (`docker-compose.yml`), and both scripts refuse to run with it: they refuse the checkout's `docker-compose.yml` however it is named (relative path, directory symlink, file symlink, hardlink); a separate copy of that file is not recognised.

**Backup.** `scripts/backup.sh` (or `make backup`) runs `pg_dump -Fc` (custom format, compressed) inside the `db` service through `docker compose exec -T`, so the host needs no Postgres client and the database stays on its private network. The dump goes to a hidden temp file first. Before it is published, `pg_restore` inside the `db` container reads the whole archive (`pg_restore -f /dev/null`): a truncated or corrupt custom-format archive fails that read, which `pg_restore --list` would not notice because it reads only the table of contents. Only then the file is renamed to `project-pilot-<YYYYMMDD_HHMMSS>.dump` (directory mode 700 when the script creates it, files 600; a second run in the same second gets a `-<pid>` suffix instead of overwriting). A failed run never leaves a truncated `.dump` behind. It refuses to start (exit 2) while the `db` service is not running in the compose file, so a cron job cannot report success for a stack that is down. Exit codes: 0 done, 1 dump failed or invalid, 2 refused (configuration, compose file, a directory inside the checkout, db not running, an unknown argument), 3 dump kept but the off-host hook failed. After a fully successful run (published dump, and the off-host hook succeeded if one is set) the script replaces `$BACKUP_DIR/.last-success` atomically (a temp file in `BACKUP_DIR`, then `mv`) with one line: the UTC time and the dump's file name, mode 600 like the dumps. A run that fails never writes or refreshes the stamp, and an exit 3 run does not count as success either.

```bash
# crontab of the user that runs docker, daily at 03:17 (install it yourself; nothing does it for you)
17 3 * * * cd /path/to/project-pilot && scripts/backup.sh >> "$HOME/project-pilot-backup.log" 2>&1
# one hour later, a freshness check whose threshold catches this same night's miss
17 4 * * * cd /path/to/project-pilot && scripts/backup.sh --check-fresh 2 >> "$HOME/project-pilot-backup.log"
```

Keep the log under the home directory of that user: a user in the `docker` group cannot create files in `/var/log`, and a cron redirect that cannot open its file means the script never runs, with no error anywhere you would look.

**Freshness check.** `scripts/backup.sh --check-fresh [hours]` closes the gap of a cron job that stopped running without anyone noticing. It takes no backup and needs no docker and no compose file: it reads the `.last-success` stamp from the same `BACKUP_DIR` the backup writes (the same default and the same inside-the-checkout refusal apply). It exits 0 printing one `ok:` line with the stamp's content when the stamp is a regular file (not a symlink, a directory or a special file), is non-empty and its modification time lies between 5 minutes ahead of and `hours` hours ago; it exits 1 when the stamp is missing, empty, a symlink, not a regular file, older than `hours`, or dated more than 5 minutes into the future, or `BACKUP_DIR` cannot be resolved, naming the problem and printing the stamp content when present. A stamp can only prove a recent success if a real run could have written it: the backup replaces the stamp itself (a temp file, then `mv`), never through a symlink, and a stamp whose modification time is in the future (beyond a 5-minute clock-skew margin) is clock skew or a manual touch, never a fresh backup, so the check refuses it with a message that says to check the host clock (the comparison uses a temporary reference file touched to now plus 5 minutes in UTC, created in `BACKUP_DIR` or, when that directory is not writable, in the system temp directory, and removed on exit, so the check needs one writable temp location). One known limit: a stamp that is a hard link to another file is not refused (a successful run always writes a fresh file, so a hard link can only be made by hand). `hours` must be a positive integer without a leading zero and at most 6 digits, and the default is 26; an invalid `hours`, an unknown argument or an extra argument is a usage error (exit 2). Pair it with the backup cron one hour later and a threshold that catches the same night's miss, as in the crontab above: backup at 03:17, check at 04:17 with `--check-fresh 2`. The default 26 (a nightly run plus slack) is for ad-hoc and monitoring use, because a 26-hour threshold checked one hour after the backup cannot flag the first missed night. The check's output must reach someone: the crontab line above keeps stderr out of the log redirect, so cron mails the failure message (set `MAILTO` or make sure local mail delivery works), or use a monitor that runs the check and alerts on its exit code. A successful pre-restore dump of `scripts/restore.sh` also refreshes the stamp (it is a validated dump of the live database in the same `BACKUP_DIR`); `--no-pre-backup` does not. If the stamp itself cannot be written after a published dump, the run exits 1 with a message that says the dump is published.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BACKUP_COMPOSE_FILE` | `docker-compose.prod.yml` in the checkout | Compose file of the stack to back up (the checkout's `docker-compose.yml` is refused) |
| `BACKUP_DB_SERVICE` | `db` | Compose service that runs Postgres |
| `BACKUP_DIR` | `$HOME/project-pilot-backups` | Where dumps and the `.last-success` stamp go. Set and non-empty wins; empty counts as unset. A directory inside the checkout is refused (see below) |
| `BACKUP_SKIP_ROTATION` | (unset) | Any value skips the rotation (`restore.sh` sets it for its pre-restore dump) |
| `PG_USER`, `PG_DB` | `project_pilot`, `project_pilot` | Database role and name |
| `KEEP_FILES` | `14` | Keep at most this many dumps |
| `KEEP_DAYS` | `14` | Delete dumps older than this many days |
| `BACKUP_OFFHOST_HOOK` | (unset) | Executable that copies a finished dump off the host |

**Where dumps live.** Outside the checkout, on purpose: agent-relay refuses to deploy a tree with untracked files, and both Dockerfiles build from the repository root, so a dump in the checkout would block the next deploy and be sent to the Docker daemon with every build. `backup.sh` therefore refuses (exit 2) any `BACKUP_DIR` that lies inside the checkout, after resolving symlinks and `..`. The default `$HOME/project-pilot-backups` belongs to the user that runs the job; point `BACKUP_DIR` at a dedicated directory or another disk if you prefer (for example `/var/backups/project-pilot` created for the cron user).

**Retention.** After a successful run the script keeps the newest `KEEP_FILES` dumps and deletes any older than `KEEP_DAYS` days; both rules apply, so the stricter one decides, and the dump it just wrote is never aged out. A run that fails (including a failed off-host hook) rotates nothing, so a broken run never pushes the last good dump out. A dump is about the size of the data: plan `KEEP_FILES` x dump size of disk.

**Off-host copy.** Dumps in `$HOME/project-pilot-backups` live on the same disk as the database, so a lost host loses the restore points too. Set `BACKUP_OFFHOST_HOOK` to the path of an executable; it is called once per successful dump with the dump path as its only argument, for example a script that runs `gpg --encrypt` and `rclone copy`. The script does not schedule or ship anything itself. A hook that is not an executable file stops the run before dumping (exit 2); a hook that fails makes the run exit 3 with the local dump kept.

**What a dump contains, and what it needs.** The dump holds the user rows (email, password hashes), the session and password-reset token hashes and the stored service credentials, which are encrypted under a key derived from `SESSION_SECRET` or under `CREDENTIAL_KEY` or one of the `CREDENTIAL_KEYS_OLD`. Treat it like the database itself: keep it mode 600, and encrypt it in the off-host hook before it leaves the host. The dump does not contain `.env`: **a dump is useless without the keys it was written under**: the `SESSION_SECRET`, and `CREDENTIAL_KEY` plus every key in `CREDENTIAL_KEYS_OLD` once you use them. A restore without them leaves the affected credentials unreadable (users have to enter them again). Back up the `.env` file next to `docker-compose.prod.yml` separately, with the same care, and keep a key until no dump you might restore (see `KEEP_DAYS`) was written under it.

**Restore.** `scripts/restore.sh --yes <dump>` (or `make restore FILE=<dump> CONFIRM=yes`) replaces the content of the running database with a dump. It is destructive: the whole `public` schema is dropped and recreated before the dump is loaded, so every table that is not in the dump is gone and rows written after the dump are lost. (Loading the dump over the existing tables is not enough: a table a newer release added with a foreign key into a dumped table would make the restore fail.) Without `--yes` it only says so, naming the compose file it would act on, and exits 2; without a file argument it never runs. There is no interactive prompt. In order it:

1. checks that `db` is running and converts the dump to SQL with `pg_restore -f -` inside the `db` container into a private temporary file. `pg_restore` reads the whole archive, so a truncated or corrupt file fails here, before anything is changed; the file is read once, so a file that is rotated away or truncated meanwhile cannot change what is loaded. The SQL must carry pg_dump's "dump complete" marker as a line of its own and no transaction control statements, and the temporary file is removed on every exit path;
2. **stops the `backend` service**, whether the stack reports it as running or not (its open connections would block the `DROP`s and it would write rows meanwhile; a backend in a restart loop is not in the running list but comes back on its own and would do both again mid-restore, so it is stopped too; `RESTORE_APP_SERVICE` names another service, an empty value leaves it alone);
3. takes a dump of the **current** state with `scripts/backup.sh` into `BACKUP_DIR` (rotation skipped, so it can never age out the file you are restoring), unless you pass `--no-pre-backup` (`NO_PRE_BACKUP=yes` for `make restore`). If that backup fails nothing has been changed: the backend is started again when it ran or was restarting, and the script exits 3. A nearly empty database is below the size floor of the validation and fails the same way; restore into it with `--no-pre-backup`;
4. feeds `BEGIN;`, `DROP SCHEMA public CASCADE`, the re-creation of the schema with the owner and grants of a fresh PostgreSQL 16 database, the SQL and, only when the whole SQL was read successfully, `COMMIT;` to `psql -v ON_ERROR_STOP=1`. `--single-transaction` is not used because it commits at the end of the input: an input that ends early would commit an empty schema. Any error, or input that cannot be read to the end, ends the session without a commit, so the database keeps its old content; the backend stays stopped;
5. re-applies the schema the way a deploy does: `docker compose -f docker-compose.prod.yml run --rm -T --no-deps -e HOME=/tmp backend npx prisma db push --schema=prisma/schema.prisma --skip-generate`, **without** `--accept-data-loss`, so a dump that predates a schema change gets the tables and columns the deployed code expects before any request arrives (`RESTORE_SCHEMA_SERVICE` names another service, an empty value skips the step);
6. starts the backend again, only after steps 4 and 5 succeeded and only when it ran or was restarting before step 2; a backend you had left stopped stays stopped.

Exit codes: 0 restored (the backend is started again when it ran or was restarting before step 2, and stays stopped when you had left it stopped), 1 invalid dump, backend could not be stopped (nothing changed) or psql failed (rolled back), 2 refused, 3 the pre-restore backup failed (nothing changed), 4 the dump is restored but the schema step or the backend start failed (the message prints the command to run).

```bash
ls -t "$HOME"/project-pilot-backups/project-pilot-*.dump | head -3      # pick a dump
scripts/restore.sh --yes "$HOME/project-pilot-backups/project-pilot-20261027_031700.dump"
curl -fsS https://project-pilot.opentriologue.ai/api/health            # the backend answers again
```

The dump is the schema and the data of the moment it was taken. Restoring a dump taken from newer code than the deployed code is not supported: the schema step may refuse to drop what the older schema lacks (exit 4, backend left stopped). The dump does not carry roles: it assumes the `project_pilot` role of the same compose file exists, as it does on a stack created from it.

**Rollback does not restore data.** `rollback: true` in `.relay.yml` makes agent-relay reset the checkout to the previous commit and rebuild the containers after a failed deploy. That restores code only: the schema changes `prisma db push` applied and the rows the new code wrote stay in the volume. Only a restore from a dump takes the database back.

**Restore drill.** A backup that has never been restored is a hope. CI job `Restore drill (Postgres)` runs `scripts/restore-drill.sh` on the triggers of `ci.yml` (push and pull request to `main` and `develop`, plus `workflow_call`): it applies the schema with `prisma db push`, seeds users, a session and service credentials, runs the real `scripts/backup.sh`, restores that dump with the real `scripts/restore.sh` into a freshly created second database, and asserts the row counts, the content of one row and the unique constraint on the credentials. It then repeats the restore into that populated database after adding a table with a foreign key into a dumped table (what a newer release does) and a row written after the dump, and asserts that both are gone, that the pre-restore dump holds them, that the schema owner is the one of a fresh database and that `prisma db push` finds the restored schema in sync. A truncated dump and a SQL copy that disappears after the conversion must each leave the database unchanged, and a `pg_dump` that is cut short (inside the data, not only the table of contents) must not be published. The drill itself refuses to seed a container named `project-pilot-db` or a database that already holds users whose id does not start with `drill-`. The scripts see a `docker` shim that forwards their `docker compose exec -T db ...` calls to a scratch Postgres container, so every `pg_dump`, `pg_restore` and `psql` option the drill uses is the one in the scripts; if the options drift or the dump stops restoring, the job fails. The shim has no `backend` service, so stopping the backend, the schema step and the start are covered by the stub tests (`scripts/restore.test.sh`) only. Job `Backup scripts` runs `shellcheck` and the stub tests for both scripts. Run the drill by hand against a scratch container (never production) with `DRILL_PG_CONTAINER=<container> DRILL_DATABASE_URL=postgresql://project_pilot:<password>@127.0.0.1:<port>/project_pilot scripts/restore-drill.sh`. The drill proves the scripts work; it does not prove that your cron job runs, that the off-host copy arrives, or that you hold the `.env` key material. Do a real restore into a spare stack now and then, and check the age of the newest dump.

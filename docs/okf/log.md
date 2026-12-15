# Log

<!-- Add new entries at the top, newest first. -->

- 2026-12-15T10:49:04Z, okf-staleness workflow re-synced from the okf-kit 0.29.0 template, so text a pull request controls (file names, messages) reaches the job summary and the annotations only escaped; the pin moved from okf-kit@0.16.0 to okf-kit@0.29.0. Measured on this bundle before the change with `okf-kit check --json --require-anchors docs/okf`: at okf-kit@0.16.0, 0 errors, 0 warnings, 0 notices (exit 0); at okf-kit@0.29.0, 0 errors, 4 warnings, 0 notices (exit 0). Difference by rule: citations-resolve warnings 0 -> 2; reserved-files-structure warnings 0 -> 2. No error is new.
- 2026-12-15T09:11:54Z, credential-trust-boundary re-verified after the module registration reads at most 64 KiB of an answer (`backend/src/services/module-registration.ts`): its seven citations into that file were re-read, five re-pointed by line, and the list of failed registrations names the oversized body with one new citation.
- 2026-12-12T14:16:51Z, credential-trust-boundary and request-gating-and-sessions re-verified after #265 (refusal reason on the dashboard), the whole-hex check of legacy credential parts in `backend/src/lib/crypto.ts`, and #260 (health body, 502 for a rejected key, status-based session-lost check): every citation into crypto.ts, oauth.ts, module-registration.ts, health.ts, forge.ts, deploy.ts and frontend/src/lib/api.ts was re-read at its line; all hold. credential-trust-boundary gained one paragraph (both stored formats are checked as whole hex before key derivation, so a damaged old-format value is unreadable) and two citations for the refusal allow-list and the dashboard redirect; request-gating-and-sessions needed no change. Check: `npx -y okf-kit@0.16.0 check --require-anchors docs/okf`.
- 2026-12-12T09:34:06Z, credential-trust-boundary re-verified after #263 (10 s timeout on the three GitHub OAuth calls, comment change in the config schema): every citation into config/index.ts and github-oauth.ts was re-read at its line, plus the scopes, the email lower-casing and the oauth_failed catch in the callback; all hold. One sentence and one citation pair added to the callback steps: the GitHub calls are bounded to 10 s and a timeout ends in the oauth_failed redirect with no token kept.
- 2026-12-11T15:28:13Z, credential-trust-boundary re-verified after #261 (optional `CREDENTIAL_KEY`): both formats, the key choice by id, the readers of `SESSION_SECRET` and every `getCredential` caller were read against the code. One sentence corrected: a new write lands under `CREDENTIAL_KEY` when it is set, not always under the session secret.
- 2026-12-07T13:09:14Z, credential-trust-boundary, forge-task-migration and request-gating-and-sessions re-verified after the proxy clients split an upstream 401 (502 with the Settings hint) from an upstream 403 (403 with the service's own reason): getCredential, requireAuth and the rate-limit keys are unchanged; citations re-pointed by line only.
- 2026-12-07T12:52:41Z, credential-trust-boundary, forge-task-migration and request-gating-and-sessions re-verified after agentTasksRequest and deployRequest started answering an upstream 401 or 403 with 502 and a Settings hint: getCredential and the shared agentTasksRequest path are unchanged, requireAuth and the rate-limit keys are unchanged; citations re-pointed by line only.
- 2026-12-07T12:26:29Z, Re-verified after apiFetch's generic error branch started preferring the human `message` over a machine-code `error`: the X-Requested-With header claim is unchanged, its citation was re-pointed by line.
- 2026-12-04T08:23:46Z, Re-pointed the apiFetch headers citation after the formatting revert; claim unchanged.
- 2026-12-04T08:19:01Z, Re-verified after the auth_busy message mapping in apiFetch: the X-Requested-With and credentials claim still holds at its re-pointed range; no claim changed.
- 2026-12-03T17:41:40Z, credential-trust-boundary and request-gating-and-sessions re-verified
  and re-stamped after password hashing moved into the bounded worker pool
  (`backend/src/lib/password-pool/`), which shifted lines in `backend/src/config/index.ts`,
  `backend/src/routes/auth.ts` and `backend/src/services/auth.ts`; the citations were
  re-pointed and re-read at HEAD. The pool reads no secret, and a busy pool answers 503
  before the failed-login lock is counted, so no claim needed correction. The
  `backend/src/routes/forge.ts` claims were re-read as well (requireAuth at 20,
  `getCredential` 28-29, limiters 100, 153 and 274, capabilities unlimited): unchanged.
- 2026-12-02T15:11:21Z, credential-trust-boundary, forge-task-migration and request-gating-and-sessions
  re-verified and re-stamped after `backend/src/routes/forge.ts` changed again (`forgeRequest`
  parses error bodies tolerantly, the capabilities handler answers `credential_unreadable`).
  Lines above the AI section grew by five and the limiter moved, so the citations were
  re-pointed and re-read at HEAD: snapshot 112-119 and 116, link 166-172, `migrateForgeTasks`
  178-189, limiters 100, 153 and 274; `getCredential` 28-29 is unchanged. No claim needed
  correction.
- 2026-12-02T15:02:25Z, credential-trust-boundary, forge-task-migration and request-gating-and-sessions
  re-verified and re-stamped after `backend/src/routes/forge.ts` changed (the magic-fill
  proxy and its capabilities probe now go through `forgeRequest` to `/api/v1/ai-assist`
  with the user's stored key; the keyless `forgeAiRequest` is gone). The section grew by
  two lines above and shrank below, so the `forge.ts` citations were re-pointed and
  re-read at HEAD: `getCredential` 28-29, snapshot 107-114 and 111, link 161-167,
  `migrateForgeTasks` 173-184, limiters 95, 148 and 257. The request-gating claim that
  the magic-fill route is limited per user and the capabilities probe is not still holds;
  the credential claim that `forgeRequest` reads the stored credential now also covers
  the magic-fill proxy. No other claim needed correction.
- 2026-12-02T12:35:19Z, Re-stamped after the recent merges; every claim of the stamped docs was re-verified against the merged change.
- 2026-12-02T08:26:26Z, request-gating-and-sessions re-stamped after #242 (login bucket keyed per email and client IP with hashed keys, rate-limit store bounded at 10,000 buckets). #242 updated the doc's Rate limits section and its citations in the same commit, and they were checked in that PR's review. No further claim changed. Check: `npx -y okf-kit@0.23.0 check --require-anchors docs/okf`.
- 2026-11-25T13:21:01Z, request-gating-and-sessions re-verified and re-stamped after the
  API client rate-limit handling (`frontend/src/lib/api.ts`: a 429 answer is turned into
  an `ApiError` carrying the limiter's `message` and, when the `Retry-After` header is
  readable, `retryAfterSeconds`, with `parseRetryAfter` and two constants added above
  `apiFetch`; the dashboard page shows an error state for a failed summary). The PR had
  already re-pointed the `X-Requested-With` citation to `frontend/src/lib/api.ts:57-64`;
  re-read at HEAD, that range is the `fetch` call with `credentials: "include"` and the
  default headers including `X-Requested-With: XMLHttpRequest`, so the CSRF header claim
  holds. `API_URL` (line 1, `NEXT_PUBLIC_API_URL` with the `http://localhost:3001`
  default) is untouched, so the CSP `connect-src` sentence that cites it by name still
  matches. The doc's 429 claim concerns the backend limiter answering with `Retry-After`
  and is unchanged. No claim or citation needed correcting. Check: `npx -y okf-kit@0.22.0
  check --require-anchors docs/okf`.
- 2026-11-24T10:37:03Z, request-gating-and-sessions re-verified and
  re-stamped after the sign-out-other-sessions change (`backend/src/routes/auth.ts`
  gains `GET /auth/sessions` and `POST /auth/sessions/revoke-others` below
  reset-password, so no line above them moved). The sentence added with that change was
  re-read against the routes (the count covers unexpired sessions only, revoke-others
  keeps the request's own session) and now carries a citation to them; the existing
  `auth.ts` citations, the eleven-route rate-limit list (the new routes are not rate
  limited) and the CSRF claim (`/api/auth/*` is covered) still match. Check:
  `npx -y okf-kit@0.22.0 check --require-anchors docs/okf`.
- 2026-11-22T10:54:23Z, credential-trust-boundary and request-gating-and-sessions re-verified and
  re-stamped after the bootstrap registration change (`backend/src/routes/auth.ts`,
  `backend/src/services/auth.ts`: the user count and the create run in one transaction behind
  a transaction-scoped advisory lock, the route's count is only the early refusal) and the
  rate-limit change (`backend/src/middleware/rate-limit.ts`, `backend/src/routes/tasks.ts`: an
  optional fixed `bucket` option, team sync pinned to `tasks:team-sync`). The registration,
  lock, `bucket` and team-sync sentences, the eleven-route rate-limit list and the shifted
  `auth.ts`, `rate-limit.ts` and `tasks.ts` citations were re-read at HEAD and match the code;
  the session-token citations in credential-trust-boundary still point at the same code. No
  claim or citation needed further correction.
- 2026-11-22T08:02:23Z, credential-trust-boundary, forge-task-migration and request-gating-and-sessions
  re-verified and re-stamped after the per-user rate limits on the expensive proxy routes
  (`backend/src/middleware/rate-limit-keys.ts`, `routes/deploy.ts`, `routes/forge.ts`,
  `routes/tasks.ts`, `routes/credentials.ts`) and the security-page iframe sandbox change
  (frontend only, no bundle claim). The citations the rate-limit change had already shifted
  (`getCredential` in `forgeRequest` and `deployRequest`, the `probe-vps` and `install-relay`
  handlers, the generate snapshot, publish link, `migrate-tasks` route and `extractPreviewTasks`
  lines) and the eleven-route rate-limit list with its limits, keys and timeouts were re-read at
  HEAD and match the code. No claim or citation needed further correction.
- 2026-11-18T08:52:00Z, credential-trust-boundary, forge-task-migration and request-gating-and-sessions
  re-verified and re-stamped after `backend/src/routes/forge.ts` (magic-fill proxy rate limit,
  10 per minute per address and per user, registered before body validation) changed: the
  `forge.ts` citations (`forge.use` 19, `getCredential` 25-26, snapshot 95-102 and 99, link
  144, `migrateForgeTasks` 150-161, limiter 242) were re-read at HEAD and still point at the
  code their sentences describe. The request-gating invariant "Rate limits exist only on the
  public auth endpoints" was false (the credential write and the magic-fill proxy are limited
  too) and now names all six limited routes. No other claim needed correction.
- 2026-11-17T12:31:00Z, request-gating-and-sessions re-verified and re-stamped after
  `backend/src/routes/auth.ts` (forgot-password does its lookup and token issuance after the
  response, 27c5b89, which shifted the lines below it) and `frontend/src/lib/csp.ts` (243f722,
  comment-only change): the forgot-password and reset-password rate-limit citations (169, 195)
  and the password-reset session deletion (211-215) were re-pointed, the other `auth.ts` and
  `csp.ts` citations were re-read at HEAD and still match; the limits, cookie and CSP claims
  hold. No claim needed correction.
- 2026-11-16T12:05:00Z, credential-trust-boundary and request-gating-and-sessions re-verified and
  re-stamped after `backend/src/services/auth.ts` (every login attempt pays one bcrypt compare,
  against a lazily memoized dummy hash for unknown and OAuth-only accounts) and
  `backend/src/app.ts` plus the new `backend/src/middleware/body-limit.ts` (global 128 KiB body
  cap registered after CORS and the security headers, before CSRF and the limiters) changed:
  the `app.ts` citations (middleware order 39-54, OAuth exemption 45-49, router mounts 56-63,
  `onError` 20-34 and 25-29) and the `auth.ts` session-token citations (65-66, 69-70) were
  re-read at HEAD and still point at the code their sentences describe; the middleware-order
  paragraph already names the body cap, its 413 answer and its place before CSRF, and the
  credential and session claims do not depend on the login timing change. No claim needed
  correction.
- 2026-11-14T08:14:08Z, credential-trust-boundary and request-gating-and-sessions re-verified and
  re-stamped after `backend/src/routes/auth.ts` (register behind `requireRegistrationOpen`,
  closed with 403 unless `ALLOW_FIRST_PASSWORD_ACCOUNT=true` and the `User` table is empty) and
  `backend/src/config/index.ts` (new `ALLOW_FIRST_PASSWORD_ACCOUNT` flag, which shifted the
  placeholder-secret and service-URL lines) changed, plus `backend/src/routes/credentials.ts`
  from the earlier rate-limit change: the shifted `auth.ts` and `config/index.ts` citations were
  already re-pointed in the change itself and were re-read at HEAD, as were the `credentials.ts`
  ones (router `requireAuth`, `userKey` limiter on `PUT`); the claims (five limited routes,
  Strict cookie for login and bootstrap register, `SESSION_SECRET` read only by the key
  derivation) still hold.
- 2026-11-10T08:19:40Z, credential-trust-boundary re-verified and re-stamped after `backend/src/routes/credentials.ts`
  (per-user rate-limit key without the unreachable branch, three lines shorter),
  `backend/src/services/credentials.ts` and `backend/src/lib/crypto.ts` (squash of the async
  scrypt change) and `mcp/src/client.ts` (ids encoded into one path segment, blank and
  dot-segment ids refused): every citation into these files re-read at HEAD, the
  `credentials.ts` unreadable-credential range narrowed to end on its anchor; the claims
  (encrypted at rest, decrypt-only key cache, the three request helpers' auth headers) still hold.
- 2026-11-10T07:01:02Z, credential-trust-boundary and request-gating-and-sessions re-verified and
  re-stamped after `backend/src/lib/crypto.ts` (async scrypt, decrypt-only key cache bounded to
  256 salts, shared pending derivations) and `backend/src/routes/credentials.ts` (token and
  label bounds, `PUT` limited to 10 per minute per IP and per user) changed: eight line
  citations re-pointed, the key-derivation paragraph now names the async derivation and the
  cache, and the rate-limit section lists five limited routes instead of four.
- 2026-11-03T16:42:38Z, credential-trust-boundary and request-gating-and-sessions re-verified and
  re-stamped after `backend/src/config/index.ts` (placeholder secret compared trimmed and
  lower-cased) and `backend/src/routes/health.ts` (reads the `User` table, 503 `schema_missing`)
  changed: the cited lines `config/index.ts:5`, `:33`, `:42` and `health.ts:7` are unchanged, the
  production refusal still holds (now also for padded or upper-case copies) and `GET /api/health`
  still has no auth check.
- 2026-11-03T07:09:36Z, credential-trust-boundary and request-gating-and-sessions re-verified and
  re-stamped after `backend/src/routes/oauth.ts` gained the public `GET /config` flag
  and the unconfigured start redirect: twelve line citations re-pointed (the cited
  text moved, unchanged); no claim in either doc covers the not-configured path.
- 2026-10-26T13:53:12Z, request-gating-and-sessions re-verified and re-stamped after the CSP
  moved into `frontend/src/lib/csp.ts`: `connect-src` adds the http(s) origin of
  `NEXT_PUBLIC_API_URL`; the `next.config.ts` and `csp.ts` citations were re-pointed.
  The route files changed by the zod 4 migration (auth, credentials, forge, tasks,
  deploy) were re-read against the doc: CSRF per prefix, `requireAuth` per router,
  the four auth rate limits and the session claims still hold.
- 2026-10-25T06:19:11Z, credential-trust-boundary re-verified and re-stamped after the review
  fix of the production config check: an empty service URL now counts as unset
  before parsing as well, and the paragraph on who receives GitHub tokens says
  that production refuses to start without the three URLs (new citation on
  `backend/src/config/index.ts:42`); the lines 5 and 33 citations are unchanged.
- 2026-10-25T05:44:43Z, credential-trust-boundary re-verified and re-stamped after the
  production config check: `backend/src/config/index.ts` keeps the schema (and
  the cited `SESSION_SECRET: z.string().min(16),` on line 5) and adds
  `parseConfig`, which in production also rejects the template placeholder
  secrets (new citation on line 33). The route sources flagged as newer are the
  squash commit of the zod 4 migration; their cited quotes still match.
- 2026-10-24T14:13:19Z, the same three docs re-verified and re-stamped after
  `repoUrl` (forge.ts) and `relayUrl` (deploy.ts) moved to the `urlString()`
  helper on the same lines; no cited line moved.
- 2026-10-24T13:37:21Z, zod 3 -> 4 migration: credential-trust-boundary,
  forge-task-migration and request-gating-and-sessions re-verified against
  their sources and re-stamped. The route files only swap `zValidator` for the
  shared `zValidate` helper (same 400 body) and move `.email()`, `.url()` and
  `.uuid()` to `z.email()`, `z.url()` and `z.guid()` on the same lines, so no
  cited line moved and every cited quote still matches.
- 2026-10-15T12:39:53Z, credential-trust-boundary re-verified against its
  sources and re-stamped: `backend/src/routes/dashboard.ts` is now one of its
  sources, and the dashboard summary route is described as the exception to the
  error pattern, pre-checking each credential's readability with
  `getCredential`, flagging an unreadable service `unreadable: true` and
  skipping its downstream calls instead of letting `CredentialUnreadableError`
  reach `app.onError`. request-gating-and-sessions: its dashboard citation was
  re-pointed to `backend/src/routes/dashboard.ts:20`.
  `okf-kit check --json --require-anchors docs/okf`: no errors.
- 2026-10-15T04:27:24Z, citations re-pointed and re-stamped after a review. Four
  `backend/prisma/schema.prisma` citations (credential-trust-boundary and
  forge-task-migration) and five `backend/src/app.ts` citations
  (credential-trust-boundary and request-gating-and-sessions) now cover the
  lines their anchors sit on after the schema and error handler shifted.
  credential-trust-boundary: `app.onError` logs one line for an unreadable
  credential. A script that checks every `path:start-end#"anchor"` citation
  finds none out of range; `okf-kit check --json --require-anchors docs/okf`
  does not check `.prisma` anchors.
- 2026-10-15T04:19:15Z, all three docs re-verified against their sources and
  re-stamped after a source change. credential-trust-boundary: a stored
  credential that cannot be decrypted is now caught in `getCredential` and
  surfaces as `CredentialUnreadableError`; the validate route reports it as
  `valid: false` and every other caller gets a 409 `credential_unreadable`
  from `app.onError` instead of a 500. request-gating-and-sessions: the CSRF
  middleware comment now names Strict and Lax. forge-task-migration: only
  citations moved.
  `okf-kit check --json --require-anchors docs/okf`: no errors, no warnings.
- 2026-10-11T16:05:30Z, all three docs re-verified against their sources and
  re-stamped. credential-trust-boundary: the list of callers that turn a
  `SESSION_SECRET` rotation into a 500 now includes the two direct
  `getCredential` calls in the deploy proxy, listing and deleting keep working
  because neither decrypts the token, and whether a failed registration leaves
  a user without a credential depends on whether one existed before.
  forge-task-migration: a new snapshot has `repoUrl` null, the generate route
  saves the list `extractPreviewTasks` returns, and a v2 task gets the ids of
  its own dependencies. request-gating-and-sessions: the CSRF check covers six
  route prefixes, and four of the public auth endpoints are rate-limited.
  `okf-kit check --json --require-anchors docs/okf`: no errors, no warnings.
- 2026-10-11T15:44:19Z, forge-task-migration and credential-trust-boundary
  re-verified and re-stamped. forge-task-migration no longer says which fields
  project-forge emits; the v1 path is tied to no snapshot task carrying
  `dependsOn`, and the v2 skip and delete-gate wording now says this run
  cannot apply or confirm the edges of a skipped task with dependencies of
  its own. credential-trust-boundary: a failed module registration stores no
  new credential and leaves an earlier one in place.
- 2026-10-11T12:40:55Z, bundle introduced: `okf-kit init docs/okf` scaffold, the
  unused type templates removed, and three docs written and verified against
  their sources: credential-trust-boundary (invariant),
  request-gating-and-sessions (invariant), forge-task-migration (module).
  Every code citation carries a string anchor on its last cited line. CI
  watches staleness warn-only through `.github/workflows/okf-staleness.yml`
  (okf-kit 0.16.0, `--require-anchors`). `okf-kit check --json
  --require-anchors docs/okf` on the committed tree: no errors, no warnings.

---
type: invariant
title: Credential and identity trust boundaries
description: SESSION_SECRET is the default key material for stored service credentials unless the optional CREDENTIAL_KEY is set, and its only other reader is the HMAC key of the login known-device cookie; the GitHub access token is used for sign-in, forwarded once to the three module hosts and never stored; a failed module registration still signs the user in; the MCP server never touches the credential store.
tags: [credentials, encryption, oauth, identity, mcp]
timestamp: 2026-12-15T09:11:54Z
sources:
  - backend/src/lib/crypto.ts
  - backend/src/lib/credential-keys.ts
  - backend/src/scripts/reencrypt-credentials.ts
  - backend/src/config/index.ts
  - backend/src/services/auth.ts
  - backend/src/middleware/login-failure-lock.ts
  - backend/src/services/credentials.ts
  - backend/src/routes/credentials.ts
  - backend/src/services/downstream.ts
  - backend/src/routes/dashboard.ts
  - backend/src/services/agent-tasks-client.ts
  - backend/src/routes/forge.ts
  - backend/src/routes/deploy.ts
  - backend/src/app.ts
  - backend/src/routes/oauth.ts
  - backend/src/services/github-oauth.ts
  - backend/src/services/module-registration.ts
  - backend/prisma/schema.prisma
  - mcp/src/config.ts
  - mcp/src/client.ts
---

# Credential and identity trust boundaries

project-pilot holds two kinds of secrets with different lifetimes: the
per-user API tokens for project-forge, agent-tasks and deploy-panel, stored
encrypted in the `ServiceCredential` table, and a user's GitHub access token,
which exists only for the duration of one OAuth callback. The MCP server is a
third, separate trust domain with its own keys.

## The invariants

- Without `CREDENTIAL_KEY`, `SESSION_SECRET` is the root of every stored
  credential's encryption key. With it, new values are written under that key
  (format `v2`, key id in the clear and authenticated); values in the old
  four-part format are always read under `SESSION_SECRET`. The only other
  thing in the backend that reads `SESSION_SECRET` is the HMAC subkey
  of the login known-device cookie
  (`backend/src/middleware/login-failure-lock.ts:288#"project-pilot:login-known-device:v1"`),
  which only exempts a returning browser from the failed-login lock (and
  keys that cookie's name). Sessions
  do not use it.
- Rotating `SESSION_SECRET` makes every old-format stored credential
  unreadable and every known-device cookie invalid; it does not end any
  session. Values already re-encrypted under `CREDENTIAL_KEY` survive it.
- The GitHub access token is never written to the database. After the
  callback has used it to identify the user, it is sent once to each of the
  three module hosts and then dropped.
- A module registration that fails does not block sign-in.
- The MCP server (`mcp/`) reads its keys from its own environment and never
  reads the backend database or `SESSION_SECRET`.

## Stored credentials: two formats, one current key

Two formats exist, told apart by their shape. The old format derives the
key with scrypt over `config.SESSION_SECRET` and a per-ciphertext salt,
asynchronously on the libuv thread pool so a write or a read does not block
the event loop
(`backend/src/lib/crypto.ts:33#"scrypt(secret, salt, KEY_LENGTH"`), and stores
AES-256-GCM output as `salt:iv:tag:ciphertext`
(`backend/src/lib/crypto.ts:111#"const iv = randomBytes(IV_LENGTH);"`). Only
legacy decrypt caches derived keys, at most 256 entries keyed by a
fingerprint of the secret plus the salt, oldest evicted first, and
concurrent decrypts of one salt share a single derivation
(`backend/src/lib/crypto.ts:64#"while (keyCache.size > KEY_CACHE_MAX)"`).
With `CREDENTIAL_KEY` set, `encrypt` writes `v2:keyId:iv:tag:ciphertext`
under a key derived with HKDF from the 32 configured bytes, and binds the
marker and the key id as additional authenticated data
(`backend/src/lib/crypto.ts:138-139#"return current ? encryptV2(plaintext, current) : encryptLegacy(plaintext);"`).
The key id is an HMAC fingerprint of the key, not a plain hash. Anyone who
holds a guessed key can compute its id and compare it with the id in a stored
value, so the id confirms a guess; it tells nothing about a random 32-byte
key, which is why the key must be random bytes and never a passphrase
(`backend/src/lib/credential-keys.ts:63#"update(KEY_ID_LABEL)"`).
A `v2` value is not bound to the user or the service it belongs to: whoever
can write to the database can copy a value into another row, and it reads
there. The additional authenticated data cover the marker and the key id only.
This is accepted; the write access it needs already reaches every column.
`decrypt` picks the key by the id in the value, from `CREDENTIAL_KEY` and the
decrypt-only `CREDENTIAL_KEYS_OLD`, and never tries another key.
Both formats are checked whole before any key is derived: salt, iv and tag
must be exactly 32, 24 and 32 hex characters and the ciphertext whole hex
bytes, otherwise `decrypt` throws "Invalid encrypted format"
(`backend/src/lib/crypto.ts:154-162#"throw new Error("Invalid encrypted format");"`).
Node's hex decoder stops at the first character it does not know, so without
this a value with something appended, or a short part, would still decrypt.
A damaged old-format value is therefore unreadable the same way a rotated one
is (see below).
The config schema requires `SESSION_SECRET` to be at least 16 characters
(`backend/src/config/index.ts:7#"SESSION_SECRET: z.string().min(16),"`),
and with `NODE_ENV=production` the backend also refuses to start on the
placeholder values shipped in the example and compose templates
(`backend/src/config/index.ts:64#"export const PLACEHOLDER_SESSION_SECRETS = ["`).
Both new keys are validated at startup (length, characters, duplicates, and a
placeholder key in production) with messages that never carry a value
(`backend/src/config/index.ts:130#"keyring = buildKeyring(data.CREDENTIAL_KEY, data.CREDENTIAL_KEYS_OLD);"`).

Despite its name, the value plays no part in sessions. A session token is 32
random bytes (`backend/src/services/auth.ts:100-101#"randomBytes(32).toString("`),
and only its SHA-256 hash is stored and looked up
(`backend/src/services/auth.ts:104-105#"update(token)"`). See
[request gating and sessions](request-gating-and-sessions.md) for the session
model.

`upsertCredential` encrypts before every write
(`backend/src/services/credentials.ts:32-38#"update: { token: encrypted, label },"`),
and the column holds only ciphertext
(`backend/prisma/schema.prisma:82-87#"// encrypted"`). `getCredential` is the
only decrypting reader
(`backend/src/services/credentials.ts:43-50#"return await decrypt(cred.token);"`).

### What a `SESSION_SECRET` rotation does

For an old-format value, `decrypt` derives the key from the current secret,
so a ciphertext written under the old one fails the GCM tag check and throws
(`backend/src/lib/crypto.ts:176#"decrypted += decipher.final("`). The same
happens to a `v2` value whose key id is not configured, or whose bytes were
changed. The operator-run script `reencrypt-credentials` moves every value
under the current `CREDENTIAL_KEY` before the secret changes, which is the
order that loses nothing
(`backend/src/scripts/reencrypt-credentials.ts:67#"isUnderCurrentKey(row.token)"`).
`getCredential` catches that error and throws `CredentialUnreadableError`
instead
(`backend/src/services/credentials.ts:49-53#"throw new CredentialUnreadableError(service);"`),
and its callers call it before their own `try` blocks:

- `POST /api/credentials/validate`, which catches the error itself and answers
  `{ valid: false }` with the re-enter message
  (`backend/src/routes/credentials.ts:89-91#"return c.json({ valid: false, error: err.message });"`),
- `callService` behind the downstream calls of the dashboard summary
  (`backend/src/services/downstream.ts:22-27#"const token = await getCredential(userId, service);"`).
  The summary route is the exception to the pattern: it pre-checks readability
  with `getCredential` inside a `try`/`catch`
  (`backend/src/routes/dashboard.ts:37-41#"unreadable.add(service);"`),
  marks a service whose credential cannot be decrypted `unreadable: true`, and
  skips that service's downstream calls, so `GET /api/dashboard/summary` keeps
  answering 200 and the dashboard shows "Credential unreadable" for that
  service instead of failing with 409;
- `agentTasksRequest`, used by the `/api/tasks` proxy and the forge task
  migration (`backend/src/services/agent-tasks-client.ts:50-55#"getCredential(userId, "`),
- `forgeRequest` in the forge proxy
  (`backend/src/routes/forge.ts:38-39#"getCredential(userId, "`),
- `deployRequest` in the deploy proxy
  (`backend/src/routes/deploy.ts:121-122#"getCredential(userId, "`),
- the `probe-vps` and `install-relay` handlers of the deploy proxy, which call
  it directly before forwarding
  (`backend/src/routes/deploy.ts:307#"getCredential(userId, "`,
  `backend/src/routes/deploy.ts:346#"getCredential(userId, "`).

Every other caller lets the error reach `app.onError`, which answers 409 with
code `credential_unreadable` and the message "Re-enter it in /settings"
(`backend/src/app.ts:25-29#"code: err.code"`), after logging one line with the
method, path and service name, so a rotation shows up in the logs; any other error without its
own numeric status becomes a 500 with a generic message
(`backend/src/app.ts:20-34#"Internal server error"`). Listing and deleting
credentials keep working, because neither decrypts the token
(`backend/src/services/credentials.ts:56-59#"select: { id: true, service: true, label: true, updatedAt: true },"`,
`backend/src/services/credentials.ts:64-66#"where: { userId_service: { userId, service } },"`).
A new `PUT /api/credentials`, or a successful module registration on the next
GitHub sign-in, overwrites the row with a ciphertext under the key in
force (`CREDENTIAL_KEY` when set, otherwise the current `SESSION_SECRET`). Sessions are unaffected, because they never involved the secret; the
known-device cookies stop exempting their browsers from the failed-login lock
until the next successful sign-in sets a new one.

## The GitHub access token: used, forwarded, dropped

The module header states the contract: project-pilot is an identity broker,
never persists the GitHub token, and stores only the module tokens it gets
back (`backend/src/routes/oauth.ts:10-13#"API tokens which we then store encrypted."`).

1. The callback exchanges the code and uses the token to read the GitHub user
   and the primary verified email
   (`backend/src/routes/oauth.ts:111-114#"fetchPrimaryVerifiedEmail(tokenResponse.access_token);"`).
   The token carries the scopes `read:user user:email read:org repo workflow`
   (`backend/src/services/github-oauth.ts:40#"read:user user:email read:org repo workflow"`).
   Each of the three GitHub calls is bounded to 10 s
   (`backend/src/services/github-oauth.ts:47#"const GITHUB_TIMEOUT_MS = 10_000;"`),
   so a GitHub that stops answering ends in the `oauth_failed` redirect
   instead of a hanging callback, with no token kept
   (`backend/src/routes/oauth.ts:117#"reason=oauth_failed"`).
2. The user row receives identity fields only, no token
   (`backend/src/routes/oauth.ts:170-176#"email: resolvedEmail,"`).
3. `registerUserWithAllModules` gets the token
   (`backend/src/routes/oauth.ts:197-201#"githubUser.login,"`) and posts it in
   the request body to `/api/auth/register-from-project-pilot`
   (`backend/src/services/module-registration.ts:23#"/api/auth/register-from-project-pilot"`)
   on all three modules in parallel
   (`backend/src/services/module-registration.ts:186#"registerWithModule(service, SERVICE_URLS[service], userId, payload),"`).
4. Each module answers with its own `apiToken`, which is stored through
   `upsertCredential`
   (`backend/src/services/module-registration.ts:167#"await upsertCredential(userId, service, body.apiToken"`).

The three target hosts come from `PROJECT_FORGE_URL`, `AGENT_TASKS_URL` and
`DEPLOY_PANEL_URL`
(`backend/src/services/module-registration.ts:17-21#"config.DEPLOY_PANEL_URL,"`),
which default to the public opentriologue hosts
(`backend/src/config/index.ts:57#"deploy-panel.opentriologue.ai"`). With
`NODE_ENV=production` a missing or empty URL stops startup
(`backend/src/config/index.ts:73#"const SERVICE_URL_KEYS = ["`), so these
public defaults never receive tokens in production. These
variables therefore decide who receives every signing-in user's GitHub token
with the scopes above. A module error is mapped to a status code only,
without echoing the response body
(`backend/src/services/module-registration.ts:147#"response.status"`).
The one value taken from a refusal body is `error`, and only when it is exactly
`github_not_linked`, `registration_closed` or `forbidden_github_login`; it
reaches the dashboard as a `registration=<service>:<code>` query pair that the
page renders only for a known service and code, and no module-supplied text
is passed on
(`backend/src/services/module-registration.ts:77-81#"] as const;"`,
`backend/src/routes/oauth.ts:242-244#"dashboardUrl,"`).

### Identity matching

The callback first looks the user up by `githubId`
(`backend/src/routes/oauth.ts:127#"where: { githubId }"`). Only when that
misses does it fall back to the primary verified email, which
`fetchPrimaryVerifiedEmail` returns lower-cased or as null
(`backend/src/services/github-oauth.ts:137-139#"match.email.toLowerCase()"`).
An email match is refused with `email_collision` when that row is already
linked to a different `githubId` or is a password account without a
`githubId`
(`backend/src/routes/oauth.ts:135-153#"user = byEmail;"`).

### Partial registration still signs the user in

`registerWithModule` turns an unreachable host, a non-2xx answer, an
unparsable body, a body over 64 KiB or a missing `apiToken` into an
`ok: false` result, and the callback only logs the failed services. The size
is counted while the body arrives, and the read stops at the limit
(`backend/src/services/module-registration.ts:33#"MAX_RESPONSE_BODY_BYTES"`). A thrown error from the orchestrator
is caught and logged as well
(`backend/src/routes/oauth.ts:217#"module registration orchestrator threw"`).
The session is created afterwards, whatever the registration outcome
(`backend/src/routes/oauth.ts:222#"sessionToken = await createSession(user.id);"`).
The `upsertCredential` call is the one step inside `registerWithModule`
without its own error handling, so a database error there rejects the whole
`Promise.all`; tokens already stored for the other modules stay stored, and
the user is still signed in. A failed registration stores no new credential
for that module and leaves an earlier one in place: every `ok: false` return
comes before the only write
(`backend/src/services/module-registration.ts:139-164#"no_token_in_response"`),
and that write is an upsert keyed on user and service
(`backend/src/services/credentials.ts:35-38#"update: { token: encrypted, label },"`).
A user with no earlier credential for that module therefore has none until
they paste a token in `/settings` or sign in with GitHub again; a user who
already has one keeps it.

## The MCP server is a separate trust domain

`loadConfig` reads `FORGE_API_KEY`, `TASKS_TOKEN` and `DEPLOY_API_KEY` from
the environment and exits when one is missing
(`mcp/src/config.ts:10-24#"process.exit(1);"`). The target URLs come from
`FORGE_URL`, `TASKS_URL` and `DEPLOY_URL`
(`mcp/src/config.ts:26-32#"deployApiKey,"`). `PilotClient` sends the forge key
as `X-API-Key` and the other two as Bearer tokens
(`mcp/src/client.ts:33-43#"this.config.deployApiKey"`). Nothing under
`mcp/src` imports backend code, Prisma or `SESSION_SECRET`, so tokens a user
stored in the web UI are not available to MCP clients, and keys given to the
MCP server never reach the database.

## What breaks these invariants

- Reading `SESSION_SECRET` anywhere else (for example to sign cookies) would
  tie session lifetime to credential readability, and a rotation would then
  end sessions as well.
- Adding a token column to `User`, or logging `tokenResponse`, would persist
  the GitHub token that the broker design keeps transient.
- Pointing a module URL variable at an untrusted host hands that host the
  GitHub token of every user who signs in.

/**
 * Module registration orchestrator
 *
 * After a user completes GitHub OAuth, we call each downstream module's
 * `POST /api/auth/register-from-project-pilot` endpoint with the verified
 * GitHub access-token. Each module re-verifies the token against GitHub
 * itself (we do not blindly delegate trust), provisions the user, and
 * returns `{ apiToken, userId, githubLogin }`. We store the apiToken
 * encrypted in ServiceCredential so day-to-day API calls use it.
 *
 * Per-module failures do not abort the whole flow — we surface them so the
 * caller (UI) can prompt a retry for the affected module only.
 */
import { config } from "../config/index.js";
import { upsertCredential, type ServiceName } from "./credentials.js";

const SERVICE_URLS: Record<ServiceName, string> = {
  "project-forge": config.PROJECT_FORGE_URL,
  "agent-tasks": config.AGENT_TASKS_URL,
  "deploy-panel": config.DEPLOY_PANEL_URL,
};

const REGISTER_PATH = "/api/auth/register-from-project-pilot";
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Hard ceiling on how many bytes of a module's response body we will buffer,
 * counted from the stream as the bytes arrive — never trusted from
 * Content-Length, which the module controls. A body larger than this is not
 * read further and its stream is cancelled. A body of exactly this size is
 * still accepted.
 */
const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

/** Sentinel returned by {@link readCappedBodyText} when the body exceeds the cap. */
const OVER_LIMIT: unique symbol = Symbol("over-limit");

/**
 * Read a response body up to {@link MAX_RESPONSE_BODY_BYTES}, counting bytes as
 * they arrive. Returns the decoded text, or {@link OVER_LIMIT} if the body runs
 * past the cap (in which case the stream is cancelled and the rest is not read).
 * Bytes are accumulated whole and decoded once, so a multi-byte character split
 * across chunks still decodes. A read error (e.g. the request aborting mid
 * body) propagates so callers handle it as they already do.
 */
async function readCappedBodyText(response: Response): Promise<string | typeof OVER_LIMIT> {
  const reader = response.body?.getReader();
  if (!reader) return "";

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BODY_BYTES) {
      await reader.cancel();
      return OVER_LIMIT;
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Refusal codes a module may send back in `{ error }`. Only these exact
 * strings are ever passed on; anything else stays an opaque `http_<status>`.
 */
export const REGISTRATION_REASONS = [
  "github_not_linked",
  "registration_closed",
  "forbidden_github_login",
] as const;

export type RegistrationReason = (typeof REGISTRATION_REASONS)[number];

export interface ModuleRegistrationResult {
  service: ServiceName;
  ok: boolean;
  error?: string;
  /** Known refusal code from the module; never a free-text field. */
  reason?: RegistrationReason;
}

/** Read the module's refusal code defensively; null for anything not on the allow-list. */
async function readRefusalReason(response: Response): Promise<RegistrationReason | null> {
  try {
    const text = await readCappedBodyText(response);
    if (text === OVER_LIMIT) return null;
    const body = JSON.parse(text) as { error?: unknown } | null;
    const code = body?.error;
    return (REGISTRATION_REASONS as readonly unknown[]).includes(code)
      ? (code as RegistrationReason)
      : null;
  } catch {
    return null;
  }
}

interface RegisterResponseBody {
  apiToken: string;
  userId: string;
  githubLogin: string;
}

/**
 * Register the user with one module. Idempotent from the module's side —
 * repeat calls for the same GitHub identity upsert rather than duplicate.
 */
async function registerWithModule(
  service: ServiceName,
  baseUrl: string,
  userId: string,
  payload: { githubAccessToken: string; githubLogin: string },
): Promise<ModuleRegistrationResult> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${REGISTER_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { service, ok: false, error: "unreachable" };
  }

  if (!response.ok) {
    // Map the module's response to an actionable error code, but don't echo
    // any body that could contain the access-token or sensitive headers.
    // The one thing taken from the body is an `error` code on the allow-list.
    const reason = await readRefusalReason(response);
    return {
      service,
      ok: false,
      error: `http_${response.status}`,
      ...(reason ? { reason } : {}),
    };
  }

  let body: RegisterResponseBody;
  try {
    const text = await readCappedBodyText(response);
    if (text === OVER_LIMIT) {
      return { service, ok: false, error: "invalid_response" };
    }
    body = JSON.parse(text) as RegisterResponseBody;
  } catch {
    return { service, ok: false, error: "invalid_response" };
  }

  if (!body.apiToken) {
    return { service, ok: false, error: "no_token_in_response" };
  }

  await upsertCredential(userId, service, body.apiToken, `GitHub: ${body.githubLogin}`);
  return { service, ok: true };
}

/**
 * Orchestrate registration across all configured modules. Each module's
 * result is independent — one failing module never blocks another from
 * succeeding.
 */
export async function registerUserWithAllModules(
  userId: string,
  githubAccessToken: string,
  githubLogin: string,
): Promise<ModuleRegistrationResult[]> {
  const services: ServiceName[] = ["project-forge", "agent-tasks", "deploy-panel"];
  const payload = { githubAccessToken, githubLogin };

  return Promise.all(
    services.map((service) =>
      registerWithModule(service, SERVICE_URLS[service], userId, payload),
    ),
  );
}

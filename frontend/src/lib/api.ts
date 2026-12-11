export const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001";

/**
 * Error thrown by {@link apiFetch} on a non-2xx response. Extends `Error` so
 * existing `instanceof Error` / `err.message` call sites keep working, while
 * also carrying the HTTP `status` and parsed response `body` for callers that
 * need to branch on a structured error (e.g. a `multiple_teams` code).
 */
export class ApiError extends Error {
  status: number;
  body: Record<string, unknown>;
  /**
   * Seconds until a retry is allowed, from a readable `Retry-After` header
   * (429, and a 503 whose body `error` is `auth_busy`). Rounded up and
   * display-capped at 3600 s: a longer wait is reported as 3600.
   */
  retryAfterSeconds?: number;
  constructor(message: string, status: number, body: Record<string, unknown>, retryAfterSeconds?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

const RATE_LIMIT_FALLBACK_MESSAGE = "Too many requests, try again later.";
/**
 * Shown when the backend's bounded password pool refuses a sign-in, register
 * or reset call with 503 `{ error: "auth_busy" }`. Owned by the frontend: the
 * machine code says nothing a user can act on, and the backend's own message
 * is not trusted here (unlike the 429 body message it is not written for the
 * UI). The body and the status still reach callers on `ApiError`.
 */
const AUTH_BUSY_MESSAGE = "The server is handling too many password requests right now.";
/** Longest wait shown to the user; a larger header value is displayed as this cap. */
const MAX_RETRY_DISPLAY_SECONDS = 3600;
/**
 * Shape of a machine-readable error code: lowercase alphanumeric words
 * joined by single underscores (`invalid_credentials`, `unauthorized`).
 * These are contracts between the backend and callers, not text for a
 * user, so the generic error branch never shows one. A human sentence
 * ("bad request", "Invalid or expired reset link") never matches because
 * of its spaces, punctuation or capitals.
 */
const MACHINE_CODE_RE = /^[a-z0-9]+(_[a-z0-9]+)*$/;

/**
 * Parse a `Retry-After` value (delay-seconds or an HTTP date) into whole
 * seconds, rounded up and capped. Returns undefined when the header is absent,
 * invalid, or already due.
 */
function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  let seconds: number;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    seconds = Number(trimmed);
  } else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return undefined;
    seconds = (at - Date.now()) / 1000;
  }
  const rounded = Math.ceil(seconds);
  if (rounded <= 0) return undefined;
  return Math.min(rounded, MAX_RETRY_DISPLAY_SECONDS);
}

export async function apiFetch<T>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    credentials: "include",
    ...options,
    // Merge headers last so caller options.headers layer ON TOP of the
    // defaults rather than replacing the whole headers key. A caller can
    // still intentionally override Content-Type by passing it in headers.
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      ...options?.headers,
    },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // Some backends answer { message: "..." } and pilot's proxy routes wrap
    // upstream errors as { error: "..." }. Prefer a non-empty message (the
    // human text); else keep a non-empty error unless it is a machine code
    // like `invalid_credentials`; else the status-text fallback, which keeps
    // the status in the message so a reader still sees which status failed.
    // Lost-session redirects never read the text: they branch on the
    // ApiError's status through isSessionLost below. Actionable server
    // messages (e.g. "Connect your GitHub account") reach the UI instead of
    // a generic "API error: 403".
    if (res.status === 429) {
      // The limiter answers { error: "rate_limited", message: "..." }: the
      // human text is the message, not the machine code. Retry-After is only
      // readable same-origin (CORS exposes no headers), so it may be absent.
      const text =
        typeof body.message === "string" && body.message.trim() !== ""
          ? body.message
          : RATE_LIMIT_FALLBACK_MESSAGE;
      const retryAfter = parseRetryAfter(res.headers?.get("Retry-After"));
      throw new ApiError(
        retryAfter === undefined ? text : `${text} Try again in ${retryAfter} s.`,
        res.status,
        body,
        retryAfter,
      );
    }
    if (res.status === 503 && body.error === "auth_busy") {
      // The password pool answers { error: "auth_busy", message: "..." } when
      // every worker is busy and the queue is full. The code is the contract,
      // so the text is this module's, and the wait is appended in the same
      // form as the 429 branch when Retry-After is readable (1 s today).
      const retryAfter = parseRetryAfter(res.headers?.get("Retry-After"));
      throw new ApiError(
        retryAfter === undefined
          ? `${AUTH_BUSY_MESSAGE} Please try again in a moment.`
          : `${AUTH_BUSY_MESSAGE} Try again in ${retryAfter} s.`,
        res.status,
        body,
        retryAfter,
      );
    }
    const errorText =
      typeof body.message === "string" && body.message.trim() !== ""
        ? body.message
        : typeof body.error === "string" &&
            body.error.trim() !== "" &&
            !MACHINE_CODE_RE.test(body.error.trim())
          ? body.error
          : `API error: ${res.status}`;
    throw new ApiError(errorText, res.status, body);
  }

  return res.json();
}

/**
 * True when an error thrown by {@link apiFetch} means the pilot session was
 * lost: the backend's `requireAuth` answers 401 with a human prose `message`
 * naming the missing or expired session. The pages of the (app) group
 * use it to send the user to /login.
 *
 * Matches the ApiError's status, never its text, for two reasons:
 * - A proxy route can pass through an upstream error whose text mentions a
 *   status number ("... 401 ...") although the pilot session is fine; a
 *   text match would sign the user out over that. Credential refusals from
 *   the upstream services are rewritten by the proxies
 *   (`backend/src/services/agent-tasks-client.ts`,
 *   `backend/src/routes/deploy.ts`, `backend/src/routes/forge.ts`) so they
 *   do not arrive as a 401, and a 403 or 502 that does carry "401" in its
 *   text is not a lost session.
 * - The human message of a real 401 carries no number at all, so a text
 *   match on "401" misses it and a signed-out user keeps staring at an
 *   error banner instead of reaching the sign-in page.
 */
export function isSessionLost(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

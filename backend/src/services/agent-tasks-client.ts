import { config } from "../config/index.js";
import { getCredential } from "./credentials.js";
import { isUpstreamTimeout } from "../lib/upstream-timeout.js";

export type AgentTasksResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; status: number };

const TASKS_URL = config.AGENT_TASKS_URL;

/**
 * Shown when agent-tasks answers 401 or 403 to a proxied call, i.e. it refused
 * the user's stored token (expired or revoked). Same pattern as `forge.ts`'s
 * `FORGE_KEY_REJECTED_MESSAGE`: the refusal is about that token, never about
 * the pilot session, so the status is rewritten to 502 and the text names the
 * service and Settings. Passing a 401 through would read as "you are signed
 * out" to the pages that redirect on a 401.
 */
const AGENT_TASKS_KEY_REJECTED_MESSAGE =
  "Agent Tasks rejected your token. Check the Agent Tasks token in Settings.";

/** See `AGENT_TASKS_KEY_REJECTED_MESSAGE`. */
function isCredentialRejected(status: number): boolean {
  return status === 401 || status === 403;
}

/**
 * Thin Bearer-authenticated proxy to the agent-tasks REST API on behalf of a
 * pilot user. Shared by the `/api/tasks` proxy routes and the forge→tasks
 * migration service so the auth + error handling lives in one place.
 */
export async function agentTasksRequest<T>(
  userId: string,
  path: string,
  options?: RequestInit & { timeoutMs?: number },
): Promise<AgentTasksResult<T>> {
  const token = await getCredential(userId, "agent-tasks");
  if (!token) {
    return { ok: false, error: "Agent Tasks not configured. Add your token in Settings.", status: 400 };
  }

  const { timeoutMs = 10_000, ...fetchOptions } = options ?? {};

  try {
    const res = await fetch(`${TASKS_URL}${path}`, {
      ...fetchOptions,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...fetchOptions.headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    const body = (await res.json()) as T;
    if (!res.ok) {
      if (isCredentialRejected(res.status)) {
        return { ok: false, error: AGENT_TASKS_KEY_REJECTED_MESSAGE, status: 502 };
      }
      return {
        ok: false,
        error: (body as any).error || (body as any).message || `API error: ${res.status}`,
        status: res.status,
      };
    }
    return { ok: true, data: body };
  } catch (err) {
    if (isUpstreamTimeout(err)) {
      return { ok: false, error: "Agent Tasks timed out", status: 504 };
    }
    return { ok: false, error: "Agent Tasks unreachable", status: 502 };
  }
}

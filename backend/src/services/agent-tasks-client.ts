import { config } from "../config/index.js";
import { getCredential } from "./credentials.js";
import { isUpstreamTimeout } from "../lib/upstream-timeout.js";

export type AgentTasksResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; status: number };

const TASKS_URL = config.AGENT_TASKS_URL;

/**
 * Shown when agent-tasks answers 401 to a proxied call, i.e. it refused the
 * user's stored token outright (expired or revoked). Same pattern as
 * `forge.ts`'s `FORGE_KEY_REJECTED_MESSAGE`: the refusal is about that token,
 * never about the pilot session, so the status is rewritten to 502 and the
 * text names the service and Settings. Passing a 401 through would read as
 * "you are signed out" to the pages that redirect on a 401 status.
 */
const AGENT_TASKS_KEY_REJECTED_MESSAGE =
  "Agent Tasks rejected your token. Check the Agent Tasks token in Settings.";

/**
 * Fallback for an upstream 403, which is a different refusal from a 401: the
 * token itself is accepted, but agent-tasks would not let it do this action
 * (an agent token may not create projects or trigger a GitHub sync). Saying
 * "rejected your token" here would contradict the list that loaded with the
 * same token seconds earlier, so the answer keeps the 403 (safe to pass
 * through: the frontend redirects only on an ApiError with status 401, never
 * on the text) and names the service. When the upstream body carries a human
 * message it is forwarded trimmed, the actionable part ("Agents cannot trigger sync").
 */
const AGENT_TASKS_ACTION_REFUSED_MESSAGE =
  "Agent Tasks refused this action for your token.";

/** The token itself was refused (expired or revoked). See the constants. */
function isTokenRejected(status: number): boolean {
  return status === 401;
}

/** The token was accepted but this action was refused for it. */
function isActionRefused(status: number): boolean {
  return status === 403;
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
      if (isTokenRejected(res.status)) {
        return { ok: false, error: AGENT_TASKS_KEY_REJECTED_MESSAGE, status: 502 };
      }
      if (isActionRefused(res.status)) {
        const reason = typeof (body as any).message === "string" ? (body as any).message.trim() : "";
        return {
          ok: false,
          error: reason ? `Agent Tasks refused this action: ${reason}` : AGENT_TASKS_ACTION_REFUSED_MESSAGE,
          status: 403,
        };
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

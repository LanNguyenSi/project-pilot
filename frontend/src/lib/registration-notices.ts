/**
 * Turns the `registration` query value of the dashboard URL into notices.
 * The backend sends `<service>:<code>` pairs, comma separated, after GitHub
 * sign-in when a module refused the user. The value comes from the URL, so it
 * is untrusted: only pairs whose service and code are both known produce a
 * notice, and the raw value is never part of the result.
 */

const SERVICES = {
  "project-forge": "Project Forge",
  "agent-tasks": "Agent Tasks",
  "deploy-panel": "Deploy Panel",
} as const;

type RegistrationService = keyof typeof SERVICES;

const MESSAGES = {
  github_not_linked:
    "Use the sign-in method you used there before, then connect GitHub in its settings.",
  registration_closed: "It is not accepting new sign-ups.",
  forbidden_github_login: "It does not allow this GitHub account.",
} as const;

type RegistrationCode = keyof typeof MESSAGES;

export interface RegistrationNotice {
  /** Display label of the service, e.g. "Agent Tasks". */
  label: string;
  /** Fixed explanation for the refusal code. */
  message: string;
}

function isOwn<T extends object>(obj: T, key: string): key is Extract<keyof T, string> {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function registrationNotices(raw: string | null | undefined): RegistrationNotice[] {
  if (!raw) return [];
  const notices: RegistrationNotice[] = [];
  const seen = new Set<string>();
  for (const pair of raw.split(",")) {
    const [service, code, ...rest] = pair.split(":");
    if (rest.length > 0 || !service || !code) continue;
    if (!isOwn(SERVICES, service) || !isOwn(MESSAGES, code)) continue;
    const key = `${service}:${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    notices.push({
      label: SERVICES[service as RegistrationService],
      message: MESSAGES[code as RegistrationCode],
    });
  }
  return notices;
}

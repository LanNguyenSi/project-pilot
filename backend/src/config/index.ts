import { availableParallelism } from "node:os";
import { z } from "zod";
import { buildKeyring, CredentialKeyError, type CredentialKeyring } from "../lib/credential-keys.js";

const configSchema = z.object({
  DATABASE_URL: z.string(),
  SESSION_SECRET: z.string().min(16),
  // Optional own key for stored service credentials (32 random bytes, base64
  // or hex). Unset or empty means credentials stay under SESSION_SECRET in the
  // legacy format. CREDENTIAL_KEYS_OLD lists earlier keys, separated by commas
  // or whitespace; they only decrypt. Both are validated in parseConfig.
  CREDENTIAL_KEY: z.string().optional(),
  CREDENTIAL_KEYS_OLD: z.string().optional(),
  PORT: z.coerce.number().default(3001),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  FRONTEND_URL: z.string().default("http://localhost:3000"),
  BACKEND_URL: z.string().default("http://localhost:3001"),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  // GitHub OAuth App, optional so local dev + self-hosted users without an
  // OAuth App configured can still run project-pilot on email/password alone.
  // When either is absent, /api/oauth/github/start redirects to
  // /auth/error?reason=not_configured and the callback returns 503.
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
  // Bootstrap switch for the very first password account. Default closed:
  // anything but the literal "true" (any case, surrounding space ignored,
  // including an empty compose default) leaves POST /api/auth/register
  // refused. Even when open it only works while the User table is empty.
  ALLOW_FIRST_PASSWORD_ACCOUNT: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() === "true"),
  // Password hashing runs on a pool of worker_threads (backend/src/lib/
  // password-pool/). The worker count is capped at the cores the process
  // may use; the queue is the backlog beyond that: a submit over a full
  // queue is refused at once (503) instead of growing without bound.
  // An empty string coerces to 0 and is refused, so an unset compose pass-
  // through of one of these keys fails startup instead of silently disabling
  // the bound.
  PASSWORD_HASH_WORKERS: z.coerce
    .number()
    .int()
    .min(1)
    .max(availableParallelism())
    .default(2),
  PASSWORD_HASH_QUEUE_MAX: z.coerce.number().int().min(1).default(32),
  PROJECT_FORGE_URL: z
    .string()
    .default("https://project-forge.opentriologue.ai"),
  AGENT_TASKS_URL: z
    .string()
    .default("https://agent-tasks.opentriologue.ai"),
  DEPLOY_PANEL_URL: z
    .string()
    .default("https://deploy-panel.opentriologue.ai"),
});

// Known placeholder SESSION_SECRET values shipped in example and compose
// templates. They clear the min(16) length rule above, so in production they
// must be rejected explicitly or a deploy silently derives credentials from a
// publicly known key.
export const PLACEHOLDER_SESSION_SECRETS = [
  "change-me-to-something-secure",
  "dev-credential-key-change-me",
] as const;

// Downstream services whose schema defaults above are public
// opentriologue.ai instances: fine for local development, dangerous in
// production where they would receive users' forwarded GitHub tokens, so they
// are required (not defaulted) there.
const SERVICE_URL_KEYS = [
  "PROJECT_FORGE_URL",
  "AGENT_TASKS_URL",
  "DEPLOY_PANEL_URL",
] as const;

export type Config = z.infer<typeof configSchema>;

// Validates `env` (process.env at startup, a controlled object in tests).
// Throws on any fatal problem so the caller decides how to exit; a schema
// default only fills an absent key, so an empty service URL is turned into an
// absent key on a copy before parsing (development really gets the default)
// while the required-in-production check still reads the raw `env` (an empty
// string counts as missing there too) and the fallback the warning reports is
// taken from the parsed default.
export function parseConfig(env: NodeJS.ProcessEnv): Config {
  const schemaEnv = { ...env };
  for (const key of SERVICE_URL_KEYS) {
    if (schemaEnv[key] === "") delete schemaEnv[key];
  }
  const parsed = configSchema.safeParse(schemaEnv);
  if (!parsed.success) {
    throw new Error(
      `Invalid environment configuration:\n${JSON.stringify(
        parsed.error.format(),
        null,
        2,
      )}`,
    );
  }

  const data = parsed.data;
  const isProduction = data.NODE_ENV === "production";
  const errors: string[] = [];

  // Surrounding whitespace and letter case are not protection: a secret that
  // only differs from a placeholder that way is still the publicly known key,
  // so both are normalised away before the comparison.
  const normalizedSecret = data.SESSION_SECRET.trim().toLowerCase();
  const isPlaceholder = (
    PLACEHOLDER_SESSION_SECRETS as readonly string[]
  ).some((placeholder) => placeholder.toLowerCase() === normalizedSecret);
  if (isPlaceholder) {
    if (isProduction) {
      errors.push(
        "SESSION_SECRET is set to a known placeholder value; set a unique secret before running in production",
      );
    } else {
      console.warn(
        `SESSION_SECRET "${data.SESSION_SECRET}" is a known placeholder value; acceptable only outside production`,
      );
    }
  }

  // A key problem names the variable and the entry, never a value.
  let keyring: CredentialKeyring | null = null;
  try {
    keyring = buildKeyring(data.CREDENTIAL_KEY, data.CREDENTIAL_KEYS_OLD);
  } catch (error) {
    if (!(error instanceof CredentialKeyError)) throw error;
    errors.push(error.message);
  }
  if (keyring && [...keyring.byId.values()].some((key) => key.placeholder)) {
    const sources = [
      ...new Set(
        [...keyring.byId.values()].filter((key) => key.placeholder).map((key) => key.source),
      ),
    ].join(", ");
    if (isProduction) {
      errors.push(
        `${sources} is set to a placeholder key (every byte the same); set 32 random bytes before running in production`,
      );
    } else {
      console.warn(
        `${sources} is a placeholder key (every byte the same); acceptable only outside production`,
      );
    }
  }

  const missingServiceUrls = SERVICE_URL_KEYS.filter((key) => !env[key]);
  if (missingServiceUrls.length > 0) {
    if (isProduction) {
      errors.push(
        `Missing required downstream service URL(s) in production: ${missingServiceUrls.join(
          ", ",
        )}. Set each to an instance you trust.`,
      );
    } else {
      console.warn(
        `Using default downstream service URLs (public opentriologue.ai instances): ${missingServiceUrls
          .map((key) => `${key}=${data[key]}`)
          .join(", ")}`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }

  return data;
}

function loadConfig(): Config {
  try {
    return parseConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

export const config = loadConfig();

export const hasGitHubOAuthConfigured = Boolean(
  config.GITHUB_CLIENT_ID && config.GITHUB_CLIENT_SECRET,
);

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  beforeAll,
} from "vitest";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config/index.js";

// Importing the config module runs its startup validation against
// process.env, so it is loaded dynamically once a minimal valid env is in
// place. parseConfig itself is a pure function over the env it is given.
let parseConfig: (env: NodeJS.ProcessEnv) => Config;

const REAL_SECRET = "test-session-secret-must-be-32chars!!";
let PLACEHOLDER: string;

beforeAll(async () => {
  process.env.DATABASE_URL = "postgresql://test";
  process.env.SESSION_SECRET = REAL_SECRET;
  const mod = await import("../src/config/index.js");
  parseConfig = mod.parseConfig;
  PLACEHOLDER = mod.PLACEHOLDER_SESSION_SECRETS[0];
});

const URL_KEYS = [
  "PROJECT_FORGE_URL",
  "AGENT_TASKS_URL",
  "DEPLOY_PANEL_URL",
] as const;

const URL_DEFAULTS: Record<(typeof URL_KEYS)[number], string> = {
  PROJECT_FORGE_URL: "https://project-forge.opentriologue.ai",
  AGENT_TASKS_URL: "https://agent-tasks.opentriologue.ai",
  DEPLOY_PANEL_URL: "https://deploy-panel.opentriologue.ai",
};

const SET_URLS = {
  PROJECT_FORGE_URL: "https://forge.internal",
  AGENT_TASKS_URL: "https://tasks.internal",
  DEPLOY_PANEL_URL: "https://deploy.internal",
};

function envWith(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgresql://test",
    SESSION_SECRET: REAL_SECRET,
    ...SET_URLS,
    ...overrides,
  };
}

function without(env: NodeJS.ProcessEnv, keys: readonly string[]) {
  for (const key of keys) delete env[key];
  return env;
}

// The placeholder values as actually shipped in the templates, read from the
// files themselves: changing or deleting a PLACEHOLDER_SESSION_SECRETS entry
// without changing the template (or vice versa) breaks the rejection tests
// below instead of staying green by the test taking its value from the list.
const ENV_EXAMPLE_SECRET =
  readFileSync(join(__dirname, "..", ".env.example"), "utf8").match(
    /^SESSION_SECRET=(.+)$/m,
  )?.[1]
    .trim() ?? "";
const COMPOSE_SECRET =
  readFileSync(join(__dirname, "..", "..", "docker-compose.yml"), "utf8").match(
    /^\s+SESSION_SECRET:\s*(.+)$/m,
  )?.[1]
    .trim() ?? "";

const TEMPLATE_PLACEHOLDERS = [
  { file: "backend/.env.example", secret: ENV_EXAMPLE_SECRET },
  { file: "docker-compose.yml", secret: COMPOSE_SECRET },
];

let warnSpy: { mock: { calls: unknown[][] }; mockRestore: () => void };

beforeEach(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {}) as unknown as typeof warnSpy;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const warnText = () => warnSpy.mock.calls.map((c) => String(c[0])).join("\n");

describe("SESSION_SECRET placeholder rejection", () => {
  it("production + placeholder secret throws naming SESSION_SECRET as a placeholder", () => {
    expect(() =>
      parseConfig(envWith({ NODE_ENV: "production", SESSION_SECRET: PLACEHOLDER })),
    ).toThrow(/SESSION_SECRET/i);
    try {
      parseConfig(envWith({ NODE_ENV: "production", SESSION_SECRET: PLACEHOLDER }));
    } catch (error) {
      expect(String(error)).toMatch(/placeholder/i);
    }
  });

  it("production + real secret is accepted", () => {
    const config = parseConfig(envWith({ NODE_ENV: "production" }));
    expect(config.SESSION_SECRET).toBe(REAL_SECRET);
    expect(warnSpy.mock.calls).toHaveLength(0);
  });

  it("development + placeholder secret is accepted with a warning", () => {
    const config = parseConfig(
      envWith({ NODE_ENV: "development", SESSION_SECRET: PLACEHOLDER }),
    );
    expect(config.SESSION_SECRET).toBe(PLACEHOLDER);
    expect(warnText()).toMatch(/placeholder/i);
  });

  it("the min(16) length rule still applies even outside production", () => {
    expect(() =>
      parseConfig(envWith({ NODE_ENV: "development", SESSION_SECRET: "short" })),
    ).toThrow(/SESSION_SECRET/i);
  });
});

// The known placeholder is the value, not one spelling of it: padding and
// letter case are not protection against a publicly known key, so each of them
// is its own case in both environments (and a real secret stays accepted).
describe("placeholder comparison ignores padding and case", () => {
  // PLACEHOLDER is only set once beforeAll has imported the config module, i.e.
  // after this describe body ran, so the variants are built inside each case.
  const VARIANTS = ["as shipped", "padded", "upper case", "mixed case"] as const;
  const secretFor = (variant: (typeof VARIANTS)[number]) => {
    if (variant === "padded") return `  ${PLACEHOLDER}  `;
    if (variant === "upper case") return PLACEHOLDER.toUpperCase();
    if (variant === "mixed case") {
      return PLACEHOLDER.split("-")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("-");
    }
    return PLACEHOLDER;
  };

  it.each(VARIANTS.map((variant) => ({ variant })))(
    "production + $variant placeholder throws",
    ({ variant }) => {
      expect(() =>
        parseConfig(
          envWith({ NODE_ENV: "production", SESSION_SECRET: secretFor(variant) }),
        ),
      ).toThrow(/placeholder/i);
    },
  );

  it("production + real secret that no normalisation turns into a placeholder is accepted", () => {
    const config = parseConfig(
      envWith({ NODE_ENV: "production", SESSION_SECRET: `  ${REAL_SECRET}` }),
    );
    expect(config.SESSION_SECRET).toBe(`  ${REAL_SECRET}`);
    expect(warnSpy.mock.calls).toHaveLength(0);
  });

  it.each(VARIANTS.map((variant) => ({ variant })))(
    "development + $variant placeholder is accepted with a warning and keeps the value as set",
    ({ variant }) => {
      const secret = secretFor(variant);
      const config = parseConfig(
        envWith({ NODE_ENV: "development", SESSION_SECRET: secret }),
      );
      expect(config.SESSION_SECRET).toBe(secret);
      expect(warnText()).toMatch(/placeholder/i);
    },
  );
});

describe("placeholders shipped in the templates are rejected in production", () => {
  it("backend/.env.example literally ships change-me-to-something-secure", () => {
    expect(ENV_EXAMPLE_SECRET).toBe("change-me-to-something-secure");
  });

  it("docker-compose.yml literally ships dev-credential-key-change-me", () => {
    expect(COMPOSE_SECRET).toBe("dev-credential-key-change-me");
  });

  it.each(TEMPLATE_PLACEHOLDERS)(
    "production + $file placeholder throws naming SESSION_SECRET",
    ({ secret }) => {
      expect(() =>
        parseConfig(envWith({ NODE_ENV: "production", SESSION_SECRET: secret })),
      ).toThrow(/SESSION_SECRET/i);
    },
  );

  it.each(TEMPLATE_PLACEHOLDERS)(
    "development + $file placeholder is accepted with a warning",
    ({ secret }) => {
      const config = parseConfig(
        envWith({ NODE_ENV: "development", SESSION_SECRET: secret }),
      );
      expect(config.SESSION_SECRET).toBe(secret);
      expect(warnText()).toMatch(/placeholder/i);
    },
  );
});

describe("downstream service URL requirements", () => {
  it.each(URL_KEYS.map((key) => ({ key })))(
    "production + $key missing alone throws naming only $key",
    ({ key: missing }) => {
      const env = without(envWith({ NODE_ENV: "production" }), [missing]);
      let message = "";
      try {
        parseConfig(env);
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain(missing);
      for (const other of URL_KEYS) {
        if (other !== missing) expect(message).not.toContain(other);
      }
    },
  );

  it("production + all three missing throws one error naming all three", () => {
    const env = without(envWith({ NODE_ENV: "production" }), URL_KEYS);
    let message = "";
    expect(() => parseConfig(env)).toThrow();
    try {
      parseConfig(env);
    } catch (error) {
      message = String(error);
    }
    expect(message.split("Missing required").length - 1).toBe(1);
    for (const key of URL_KEYS) expect(message).toContain(key);
  });

  it("production + all three set is accepted", () => {
    const config = parseConfig(envWith({ NODE_ENV: "production" }));
    expect(config.PROJECT_FORGE_URL).toBe(SET_URLS.PROJECT_FORGE_URL);
    expect(config.AGENT_TASKS_URL).toBe(SET_URLS.AGENT_TASKS_URL);
    expect(config.DEPLOY_PANEL_URL).toBe(SET_URLS.DEPLOY_PANEL_URL);
  });

  it.each(URL_KEYS.map((key) => ({ key })))(
    "production + $key set to empty string throws (empty counts as missing)",
    ({ key }) => {
      expect(() =>
        parseConfig(envWith({ NODE_ENV: "production", [key]: "" })),
      ).toThrow(new RegExp(key));
    },
  );

  it("development + URLs absent falls back to defaults with one warning", () => {
    const config = parseConfig(without(envWith({ NODE_ENV: "development" }), URL_KEYS));
    for (const key of URL_KEYS) expect(config[key]).toBe(URL_DEFAULTS[key]);
    expect(warnSpy.mock.calls).toHaveLength(1);
    for (const key of URL_KEYS) expect(warnText()).toContain(key);
  });

  it.each(URL_KEYS.map((key) => ({ key })))(
    "development + $key set to empty string falls back to the default with a warning naming $key",
    ({ key }) => {
      const config = parseConfig(envWith({ NODE_ENV: "development", [key]: "" }));
      expect(config[key]).toBe(URL_DEFAULTS[key]);
      expect(warnSpy.mock.calls).toHaveLength(1);
      expect(warnText()).toContain(key);
    },
  );

  it("development + URLs set uses given values with no warning", () => {
    const config = parseConfig(envWith({ NODE_ENV: "development" }));
    expect(config.PROJECT_FORGE_URL).toBe(SET_URLS.PROJECT_FORGE_URL);
    expect(config.DEPLOY_PANEL_URL).toBe(SET_URLS.DEPLOY_PANEL_URL);
    expect(warnSpy.mock.calls).toHaveLength(0);
  });
});

// Password worker pool sizing (backend/src/lib/password-pool/): every
// validation branch of the two keys is its own case, each naming the key it
// rejects and accepting everything else (so one bad key cannot hide another).
describe("password pool sizing validation", () => {
  const PARALLELISM = availableParallelism();

  it("PASSWORD_HASH_WORKERS accepts 1 and the machine bound", () => {
    expect(parseConfig(envWith({ PASSWORD_HASH_WORKERS: "1" })).PASSWORD_HASH_WORKERS).toBe(1);
    expect(
      parseConfig(envWith({ PASSWORD_HASH_WORKERS: String(PARALLELISM) })).PASSWORD_HASH_WORKERS,
    ).toBe(PARALLELISM);
  });

  it.each(["0", "-1", String(PARALLELISM + 1), "abc", "2.5", ""])(
    "PASSWORD_HASH_WORKERS %j is rejected naming the key",
    (value) => {
      expect(() => parseConfig(envWith({ PASSWORD_HASH_WORKERS: value }))).toThrow(
        /PASSWORD_HASH_WORKERS/,
      );
    },
  );

  it("PASSWORD_HASH_QUEUE_MAX accepts 1 and 7", () => {
    expect(parseConfig(envWith({ PASSWORD_HASH_QUEUE_MAX: "1" })).PASSWORD_HASH_QUEUE_MAX).toBe(1);
    expect(parseConfig(envWith({ PASSWORD_HASH_QUEUE_MAX: "7" })).PASSWORD_HASH_QUEUE_MAX).toBe(7);
  });

  it.each(["0", "-1", "1.5", "abc", ""])(
    "PASSWORD_HASH_QUEUE_MAX %j is rejected naming the key",
    (value) => {
      expect(() => parseConfig(envWith({ PASSWORD_HASH_QUEUE_MAX: value }))).toThrow(
        /PASSWORD_HASH_QUEUE_MAX/,
      );
    },
  );

  it("an invalid PASSWORD_HASH_WORKERS does not silence an invalid PASSWORD_HASH_QUEUE_MAX", () => {
    expect(() =>
      parseConfig(envWith({ PASSWORD_HASH_WORKERS: "0", PASSWORD_HASH_QUEUE_MAX: "-1" })),
    ).toThrow(/PASSWORD_HASH_WORKERS/);
    try {
      parseConfig(envWith({ PASSWORD_HASH_WORKERS: "0", PASSWORD_HASH_QUEUE_MAX: "-1" }));
    } catch (error) {
      expect(String(error)).toMatch(/PASSWORD_HASH_QUEUE_MAX/);
    }
  });
});

describe("optional credential keys (CREDENTIAL_KEY, CREDENTIAL_KEYS_OLD)", () => {
  const KEY_HEX = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const KEY_BASE64 = "obLD1OX2BxgpOktcbX6PkKGyw9Tl9gcYKTpLXG1+j5A=";
  const OTHER_HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
  const THIRD_HEX = "5566778899aabbccddeeff00112233445566778899aabbccddeeff0011223344";
  const PLACEHOLDER_HEX = "00".repeat(32);
  const PLACEHOLDER_BASE64 = Buffer.alloc(32, 7).toString("base64");
  const ENVIRONMENTS = ["development", "production"] as const;

  const messageOf = (env: NodeJS.ProcessEnv): string => {
    try {
      parseConfig(env);
    } catch (error) {
      return String(error);
    }
    return "";
  };

  type ValidRow = { NODE_ENV: (typeof ENVIRONMENTS)[number]; name: string; env: Record<string, string> };
  it.each(
    ENVIRONMENTS.flatMap((NODE_ENV): ValidRow[] => [
      { NODE_ENV, name: "both unset", env: {} },
      { NODE_ENV, name: "both empty", env: { CREDENTIAL_KEY: "", CREDENTIAL_KEYS_OLD: "" } },
      { NODE_ENV, name: "both blank", env: { CREDENTIAL_KEY: "  ", CREDENTIAL_KEYS_OLD: "\n" } },
      { NODE_ENV, name: "a hex key", env: { CREDENTIAL_KEY: KEY_HEX } },
      { NODE_ENV, name: "a base64 key", env: { CREDENTIAL_KEY: KEY_BASE64 } },
      { NODE_ENV, name: "a key and two old keys", env: { CREDENTIAL_KEY: KEY_HEX, CREDENTIAL_KEYS_OLD: `${OTHER_HEX}, ${THIRD_HEX}` } },
      { NODE_ENV, name: "old keys without a current key", env: { CREDENTIAL_KEYS_OLD: OTHER_HEX } },
    ]),
  )("$NODE_ENV: $name starts without a warning", ({ NODE_ENV, env }) => {
    expect(() => parseConfig(envWith({ NODE_ENV, ...env }))).not.toThrow();
    expect(warnSpy.mock.calls).toHaveLength(0);
  });

  type KeyRow = { name: string; env: Record<string, string>; names: RegExp };
  const INVALID: KeyRow[] = [
    { name: "a short hex key", env: { CREDENTIAL_KEY: KEY_HEX.slice(0, 62) }, names: /CREDENTIAL_KEY/ },
    { name: "a 31-byte base64 key", env: { CREDENTIAL_KEY: Buffer.alloc(31, 5).toString("base64") }, names: /CREDENTIAL_KEY/ },
    { name: "a 33-byte base64 key", env: { CREDENTIAL_KEY: Buffer.alloc(33, 5).toString("base64") }, names: /CREDENTIAL_KEY/ },
    { name: "free text", env: { CREDENTIAL_KEY: "not a key at all, really" }, names: /CREDENTIAL_KEY/ },
    // The bytes are right: Node's base64 decoder skips the quotes, so only the
    // character check turns this down (a quoted .env value that was pasted as is).
    { name: "a correct base64 key in double quotes", env: { CREDENTIAL_KEY: `"${KEY_BASE64}"` }, names: /CREDENTIAL_KEY/ },
    { name: "a correct base64 old key in double quotes", env: { CREDENTIAL_KEYS_OLD: `"${KEY_BASE64}"` }, names: /CREDENTIAL_KEYS_OLD entry 1/ },
    { name: "the second old entry", env: { CREDENTIAL_KEYS_OLD: `${OTHER_HEX},tooshort` }, names: /CREDENTIAL_KEYS_OLD entry 2/ },
    { name: "the current key repeated in the old list", env: { CREDENTIAL_KEY: KEY_HEX, CREDENTIAL_KEYS_OLD: KEY_BASE64 }, names: /CREDENTIAL_KEYS_OLD entry 1 repeats/ },
    { name: "an old key listed twice", env: { CREDENTIAL_KEYS_OLD: `${OTHER_HEX} ${OTHER_HEX.toUpperCase()}` }, names: /CREDENTIAL_KEYS_OLD entry 2 repeats/ },
  ];

  it.each(ENVIRONMENTS.flatMap((NODE_ENV) => INVALID.map((row) => ({ NODE_ENV, ...row }))))(
    "$NODE_ENV: $name prevents the start and the message carries no key",
    ({ NODE_ENV, env, names }) => {
      const message = messageOf(envWith({ NODE_ENV, ...env }));
      expect(message).toMatch(names);
      for (const value of Object.values(env)) {
        for (const piece of value.split(/[\s,]+/)) {
          if (piece.length >= 8) expect(message).not.toContain(piece);
        }
      }
    },
  );

  const PLACEHOLDERS: KeyRow[] = [
    { name: "an all-zero hex key", env: { CREDENTIAL_KEY: PLACEHOLDER_HEX }, names: /CREDENTIAL_KEY\b/ },
    { name: "a repeated-byte base64 key", env: { CREDENTIAL_KEY: PLACEHOLDER_BASE64 }, names: /CREDENTIAL_KEY\b/ },
    { name: "a placeholder old key", env: { CREDENTIAL_KEY: KEY_HEX, CREDENTIAL_KEYS_OLD: PLACEHOLDER_HEX }, names: /CREDENTIAL_KEYS_OLD/ },
  ];

  it.each(PLACEHOLDERS)("production: $name prevents the start", ({ env, names }) => {
    const message = messageOf(envWith({ NODE_ENV: "production", ...env }));
    expect(message).toMatch(names);
    expect(message).toMatch(/placeholder/i);
    expect(message).not.toContain(PLACEHOLDER_HEX);
    expect(message).not.toContain(PLACEHOLDER_BASE64);
  });

  it.each(PLACEHOLDERS)("development: $name starts with a warning that carries no key", ({ env, names }) => {
    expect(() => parseConfig(envWith({ NODE_ENV: "development", ...env }))).not.toThrow();
    expect(warnText()).toMatch(names);
    expect(warnText()).not.toContain(PLACEHOLDER_HEX);
    expect(warnText()).not.toContain(PLACEHOLDER_BASE64);
  });

  it("the shipped templates carry no usable key and compose passes both variables optionally", () => {
    const read = (...path: string[]) => readFileSync(join(__dirname, "..", ...path), "utf8");
    // A real value in a template would be a publicly known key.
    expect(read(".env.example")).not.toMatch(/^\s*CREDENTIAL_KEYS?(_OLD)?\s*=\s*\S/m);
    for (const file of ["docker-compose.yml", "docker-compose.prod.yml"]) {
      const compose = read("..", file);
      for (const name of ["CREDENTIAL_KEY", "CREDENTIAL_KEYS_OLD"]) {
        // `:-` (not `:?`): an existing .env without the variable must still start.
        expect(compose, `${file} ${name}`).toMatch(new RegExp(`^\\s+${name}:\\s*\\$\\{${name}:-\\}\\s*$`, "m"));
      }
    }
  });
});

// The keys the shipped example names, with the value it shows (commented
// entries count: they are the documented form of an optional key). A value
// here is one word, so prose that merely mentions a key (it carries spaces)
// is not read as an entry.
const ENV_EXAMPLE = readFileSync(join(__dirname, "..", ".env.example"), "utf8");
const ENV_EXAMPLE_ENTRIES = new Map(
  [...ENV_EXAMPLE.matchAll(/^\s*#?\s*([A-Z][A-Z0-9_]*)=(\S*)$/gm)].map(
    (m) => [m[1] as string, m[2]!] as [string, string],
  ),
);

// A key the backend reads but the example does not name is invisible to
// whoever copies the file (that is how the OAuth and password-pool keys went
// missing), and a key the example names that the schema does not know is a
// typo that does nothing. The second case checks every key the example names
// against the schema; the first checks only the five keys listed in it
// (the ones that went missing), not every key the schema reads.
describe("backend/.env.example and the config schema", () => {
  it.each([
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "BACKEND_URL",
    "PASSWORD_HASH_WORKERS",
    "PASSWORD_HASH_QUEUE_MAX",
  ])("names %s", (key) => {
    expect([...ENV_EXAMPLE_ENTRIES.keys()]).toContain(key);
  });

  it("names no key the config schema does not know", () => {
    // The pool keys are checked with 1, the smallest accepted value: the
    // example's 2 would exceed PASSWORD_HASH_WORKERS' bound on a single-core
    // host, which is a machine limit, not a key problem.
    const parsed = parseConfig(
      envWith({
        ...Object.fromEntries(ENV_EXAMPLE_ENTRIES),
        PASSWORD_HASH_WORKERS: "1",
        PASSWORD_HASH_QUEUE_MAX: "1",
      }),
    ) as unknown as Record<string, unknown>;
    // parseConfig returns exactly the schema's keys, so a key it dropped is a
    // key the schema does not have.
    const unknown = [...ENV_EXAMPLE_ENTRIES.keys()].filter((key) => !(key in parsed));
    expect(unknown).toEqual([]);
  });
});

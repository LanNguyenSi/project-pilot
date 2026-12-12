import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The module map in docs/architecture.md must name exactly the modules that
// exist: a file added, renamed or removed without a matching map edit, or a
// map name with no file behind it, fails here. Only the four directory
// bullets (routes, services, middleware, lib) are compared; the other bullets
// describe single files or prose. A module name is a backticked lowercase
// hyphenated word inside the bullet, which excludes the directory itself and
// path names (they contain `/` or a dot), `413` (starts with a digit) and
// exported identifiers like `zValidate` (carry upper case). A subdirectory of
// one of those four (backend/src/lib/password-pool/) counts as a module of its
// parent and is written with its trailing slash, so a reader sees it is a
// directory rather than a module.

const root = join(__dirname, "..", "..");

const DIRS = ["routes", "services", "middleware", "lib"] as const;

const mapSection = (): string[] => {
  const lines = readFileSync(join(root, "docs", "architecture.md"), "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === "## Module map");
  expect(start, "docs/architecture.md has no `## Module map` section").toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return end === -1 ? rest : rest.slice(0, end);
};

const MODULE_NAME = /^[a-z][a-z0-9-]*$/;

// The exact bullet of a directory. The closing backtick matters: without it
// the prefix of `backend/src/lib/` would also match a `backend/src/lib/x/`
// bullet and the wrong line would be compared.
const bulletOf = (dir: string): string | undefined =>
  mapSection().find((l) => l.startsWith(`- \`backend/src/${dir}/\``));

const documentedEntries = (dir: string): string[] => {
  const bullet = bulletOf(dir);
  expect(bullet, `the module map has no backend/src/${dir}/ bullet`).toBeDefined();
  return [...new Set((bullet!.match(/`([^`]+)`/g) ?? []).map((token) => token.slice(1, -1)))];
};

// Directory entries are the same name with a trailing slash.
const documentedNames = (dir: string): string[] =>
  [...new Set(documentedEntries(dir).map((entry) => entry.replace(/\/$/, "")))]
    .filter((name) => MODULE_NAME.test(name))
    .sort();

const modulesOf = (dir: string): string[] =>
  readdirSync(join(root, "backend", "src", dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")))
    .map((entry) => (entry.isDirectory() ? entry.name : entry.name.slice(0, -".ts".length)))
    .sort();

const subdirectoriesOf = (dir: string): string[] =>
  readdirSync(join(root, "backend", "src", dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

describe("docs/architecture.md module map", () => {
  it("has the four directory bullets the test compares", () => {
    for (const dir of DIRS) {
      expect(
        mapSection().some((l) => l.startsWith(`- \`backend/src/${dir}/\``)),
        `the module map lost its backend/src/${dir}/ bullet`,
      ).toBe(true);
    }
  });

  for (const dir of DIRS) {
    it(`names exactly the modules and subdirectories of backend/src/${dir}/`, () => {
      expect(
        documentedNames(dir),
        `backend/src/${dir}/: the module map and the directory disagree`,
      ).toEqual(modulesOf(dir));
      for (const sub of subdirectoriesOf(dir)) {
        expect(
          documentedEntries(dir),
          `backend/src/${dir}/: ${sub}/ must be named as a directory, with its trailing slash`,
        ).toContain(`${sub}/`);
      }
    });
  }
});

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The module map in docs/architecture.md must name exactly the modules that
// exist: a file added, renamed or removed without a matching map edit, or a
// map name with no file behind it, fails here. Only the four directory
// bullets (routes, services, middleware, lib) are compared; the other bullets
// describe single files or prose. A module name is a backticked lowercase
// hyphenated word inside the bullet, which excludes the directory itself and
// path names (they contain `/`), `413` (starts with a digit) and exported
// identifiers like `zValidate` (carry upper case).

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

const documentedNames = (dir: string): string[] => {
  const bullet = mapSection().find((l) => l.startsWith(`- \`backend/src/${dir}/\``));
  expect(bullet, `the module map has no backend/src/${dir}/ bullet`).toBeDefined();
  const names = (bullet!.match(/`([^`]+)`/g) ?? [])
    .map((token) => token.slice(1, -1))
    .filter((name) => MODULE_NAME.test(name));
  return [...new Set(names)].sort();
};

const onDiskNames = (dir: string): string[] =>
  readdirSync(join(root, "backend", "src", dir))
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => file.slice(0, -".ts".length))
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
    it(`names exactly the .ts modules of backend/src/${dir}/`, () => {
      expect(
        documentedNames(dir),
        `backend/src/${dir}/: the module map and the directory disagree`,
      ).toEqual(onDiskNames(dir));
    });
  }
});

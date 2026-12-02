// @vitest-environment jsdom
//
// Every route names itself in the browser tab: one row per route, each row
// carrying the metadata chain Next assembles for it (root layout, every
// segment layout, the leaf page) and asserting both the name the segment
// publishes for itself and the document title that chain resolves to. `/` is
// the one route with no segment title: it shows the root default.
//
// The chain walk below mirrors next 15.5's metadata resolution
// (resolve-metadata.js accumulateMetadata + resolvers/resolve-title.js) for
// the title key: a segment runs its own title through the template stashed
// by the nearest ancestor that declared one, a template-only or templated
// object keeps a template stashed for its descendants, and a plain-string
// title resets the stash to nothing, so descendants that publish their own
// title must re-declare the template. The rule test enforces exactly that.
//
// The jsdom environment is for the hook at the bottom: a route whose title is
// only known after a request writes document.title itself.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Metadata } from "next";
import { renderHook } from "@testing-library/react";

// Font loading is Next.js' build-time concern and its loader needs the Next
// bundler; the test only reads the metadata the root layout exports.
vi.mock("next/font/local", () => {
  const font = () => ({ className: "mock-font", variable: "--mock-font" });
  return { default: font, localFont: font };
});

import { APP_NAME, TITLE_TEMPLATE } from "../src/lib/app-title";
import { metadata as rootMeta } from "../src/app/layout";
import { metadata as dashboardMeta } from "../src/app/(app)/dashboard/layout";
import { metadata as deploysMeta } from "../src/app/(app)/deploys/layout";
import { metadata as forgeMeta } from "../src/app/(app)/forge/layout";
import { metadata as forgeCreateMeta } from "../src/app/(app)/forge/create/layout";
import { metadata as settingsMeta } from "../src/app/(app)/settings/layout";
import { metadata as tasksMeta } from "../src/app/(app)/tasks/layout";
import { metadata as projectMeta } from "../src/app/(app)/tasks/[projectId]/layout";
import { metadata as taskCreateMeta } from "../src/app/(app)/tasks/[projectId]/create/layout";
import { metadata as securityMeta } from "../src/app/(app)/security/page";
import { metadata as loginMeta } from "../src/app/login/layout";
import { metadata as authErrorMeta } from "../src/app/auth/error/page";
import { metadata as forgotMeta } from "../src/app/forgot-password/page";
import { metadata as resetMeta } from "../src/app/reset-password/layout";
import { metadata as styleguideMeta } from "../src/app/styleguide/layout";
import { useDocumentTitle } from "../src/lib/use-document-title";

const rootTitle = rootMeta.title as { default: string; template: string };

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/app");

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.name.endsWith(".tsx")) files.push(full);
  }
  return files;
}

// A segment without a metadata export still occupies a slot in the chain
// Next walks (its layout file, or the missing one, is one item), so chains
// below use null for those.
type Chain = (Metadata | null)[];

/**
 * The name a segment publishes for itself: a plain title, or the `default`
 * of a `{ default, template }` object. Anything else (an `absolute` title, a
 * template-only object) is not a name and fails the row.
 */
function publishedName(meta: Metadata): string {
  const title = meta.title;
  if (typeof title === "string") return title;
  if (title && typeof title === "object" && "default" in title && typeof title.default === "string") {
    return title.default;
  }
  throw new Error(`unexpected title shape: ${JSON.stringify(title)}`);
}

/** The metadata of the route's own (deepest) carrier. */
function segmentMeta(chain: Chain): Metadata {
  for (let i = chain.length - 1; i >= 0; i--) {
    const meta = chain[i];
    if (meta) return meta;
  }
  throw new Error("chain without a carrier");
}

/**
 * The document title the browser shows for a metadata chain, following the
 * rule Next 15.5 applies: the last title export wins, run through the
 * template stashed by the nearest ancestor that declared one (`%s` replaced
 * with the name, every occurrence); a title export that declares no template
 * leaves nothing stashed for the segments below it. The two leaf slots (leaf
 * layout and page) do not restash, which is unobservable here because no
 * page beside a titled layout exports its own title (rule test below).
 */
function resolveTabTitle(chain: Chain): string {
  let stashedTemplate: string | null = null;
  let resolvedTitle = "";
  let resolvedTemplate: string | null = null;
  for (let i = 0; i < chain.length; i++) {
    const title = chain[i]?.title as
      | string
      | { default?: string; template?: string; absolute?: string }
      | undefined;
    if (title !== undefined) {
      if (typeof title === "string") {
        resolvedTitle = stashedTemplate ? stashedTemplate.replace(/%s/g, title) : title;
        resolvedTemplate = null;
      } else {
        let resolved = "";
        if (title.default !== undefined) {
          resolved = stashedTemplate ? stashedTemplate.replace(/%s/g, title.default) : title.default;
        }
        if (title.absolute) resolved = title.absolute;
        resolvedTitle = resolved;
        resolvedTemplate = title.template ?? null;
      }
    }
    if (i < chain.length - 2) stashedTemplate = resolvedTemplate;
  }
  return resolvedTitle;
}

// One row per route except `/`, which has no segment title of its own. The
// segments whose title is a plain string sit under a parent that re-declared
// the template (or directly under the root), so each resolves with the suffix.
const ROUTES: { route: string; chain: Chain; title: string; documentTitle: string }[] = [
  { route: "/dashboard", chain: [rootMeta, null, dashboardMeta, null], title: "Dashboard", documentTitle: "Dashboard | project-pilot" },
  { route: "/deploys", chain: [rootMeta, null, deploysMeta, null], title: "Deploys", documentTitle: "Deploys | project-pilot" },
  { route: "/forge", chain: [rootMeta, null, forgeMeta, null], title: "Forge", documentTitle: "Forge | project-pilot" },
  { route: "/forge/create", chain: [rootMeta, null, forgeMeta, forgeCreateMeta, null], title: "New project", documentTitle: "New project | project-pilot" },
  { route: "/settings", chain: [rootMeta, null, settingsMeta, null], title: "Settings", documentTitle: "Settings | project-pilot" },
  { route: "/tasks", chain: [rootMeta, null, tasksMeta, null], title: "Tasks", documentTitle: "Tasks | project-pilot" },
  { route: "/tasks/[projectId]", chain: [rootMeta, null, tasksMeta, projectMeta, null], title: "Project", documentTitle: "Project | project-pilot" },
  { route: "/tasks/[projectId]/create", chain: [rootMeta, null, tasksMeta, projectMeta, taskCreateMeta, null], title: "New task", documentTitle: "New task | project-pilot" },
  { route: "/security", chain: [rootMeta, null, null, securityMeta], title: "Security", documentTitle: "Security | project-pilot" },
  { route: "/login", chain: [rootMeta, loginMeta, null], title: "Sign in", documentTitle: "Sign in | project-pilot" },
  { route: "/auth/error", chain: [rootMeta, null, null, authErrorMeta], title: "Sign-in error", documentTitle: "Sign-in error | project-pilot" },
  { route: "/forgot-password", chain: [rootMeta, null, forgotMeta], title: "Reset password", documentTitle: "Reset password | project-pilot" },
  { route: "/reset-password", chain: [rootMeta, resetMeta, null], title: "Set new password", documentTitle: "Set new password | project-pilot" },
  { route: "/styleguide", chain: [rootMeta, styleguideMeta, null], title: "Design system", documentTitle: "Design system | project-pilot" },
];

/** Directories with a layout or page that exports metadata or generateMetadata. */
function carrierDirs(): Map<string, string[]> {
  const carriers = new Map<string, string[]>();
  for (const file of walk(APP_ROOT)) {
    const base = path.basename(file);
    if (base !== "page.tsx" && base !== "layout.tsx") continue;
    const source = fs.readFileSync(file, "utf8");
    if (
      !/export const metadata\b/.test(source) &&
      !/export (async )?function generateMetadata\b/.test(source)
    ) {
      continue;
    }
    const dir = path.dirname(file);
    carriers.set(dir, [...(carriers.get(dir) ?? []), base]);
  }
  return carriers;
}

describe("route document titles", () => {
  it("names the app once and spells the suffix once", () => {
    expect(APP_NAME).toBe("project-pilot");
    expect(TITLE_TEMPLATE).toBe("%s | project-pilot");
  });

  it("roots the app title with a default for / and a template for every other route", () => {
    expect(rootTitle).toEqual({ default: APP_NAME, template: TITLE_TEMPLATE });
  });

  it("keeps / on the bare app name", () => {
    // `/` publishes no segment title of its own, so the root default shows.
    expect(resolveTabTitle([rootMeta, null])).toBe("project-pilot");
    expect(ROUTES.some((row) => row.route === "/")).toBe(false);
  });

  it.each(ROUTES)("$route publishes the segment title $title", ({ route, chain, title }) => {
    expect(publishedName(segmentMeta(chain)), route).toBe(title);
  });

  it.each(ROUTES)("$route shows $documentTitle in the tab", ({ route, chain, documentTitle }) => {
    expect(resolveTabTitle(chain), route).toBe(documentTitle);
  });

  it("gives every route exactly one title carrier", () => {
    // Structural sweep, so a route added later cannot slip through the table
    // above: every folder under src/app with a page must publish a title from
    // either its own page (only legal for a server page) or a sibling layout,
    // and never from both.
    const carriers = carrierDirs();
    for (const [dir, bases] of carriers) {
      if (bases.includes("page.tsx") && /^"use client";/m.test(fs.readFileSync(path.join(dir, "page.tsx"), "utf8"))) {
        // A client page cannot export metadata: next build rejects it.
        expect.fail(`${path.relative(APP_ROOT, dir)}/page.tsx is a client page and exports metadata`);
      }
    }
    const pages = walk(APP_ROOT).filter((f) => path.basename(f) === "page.tsx");
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      const dir = path.dirname(page);
      expect(carriers.get(dir) ?? [], path.relative(APP_ROOT, page)).toHaveLength(1);
    }
  });

  it("re-declares the title template in every carrier with a carrier below it", () => {
    // Next stashes a segment's template for its descendants only while that
    // segment declares one; a plain-string title leaves the descendants with
    // no template at all. So a carrier that has a descendant carrier must
    // declare a template itself, or the descendant's tab title loses the
    // suffix.
    const carriers = carrierDirs();
    for (const [dir, bases] of carriers) {
      const hasCarrierBelow = [...carriers.keys()].some(
        (other) => other !== dir && other.startsWith(dir + path.sep),
      );
      if (!hasCarrierBelow) continue;
      for (const base of bases) {
        const file = path.join(dir, base);
        const source = fs.readFileSync(file, "utf8");
        if (!/\btemplate\s*:/.test(source)) {
          expect.fail(
            `${path.relative(APP_ROOT, file)} has a title carrier below it but declares no title template`,
          );
        }
      }
    }
  });
});

describe("useDocumentTitle", () => {
  it("writes the name through the root template once it is known", () => {
    document.title = "Project | project-pilot";
    renderHook(() => useDocumentTitle("Atlas Platform"));
    expect(document.title).toBe("Atlas Platform | project-pilot");
  });

  it("writes a name with replacement patterns literally", () => {
    renderHook(() => useDocumentTitle("Cost $& Co $1"));
    expect(document.title).toBe("Cost $& Co $1 | project-pilot");
  });

  it("leaves the segment title alone for an empty name", () => {
    document.title = "Project | project-pilot";
    renderHook(() => useDocumentTitle(""));
    expect(document.title).toBe("Project | project-pilot");
  });

  it("leaves the segment title alone for a missing name", () => {
    document.title = "Project | project-pilot";
    renderHook(() => useDocumentTitle(null));
    expect(document.title).toBe("Project | project-pilot");
  });

  it("follows the name when it arrives late", () => {
    document.title = "Project | project-pilot";
    const { rerender } = renderHook(({ name }) => useDocumentTitle(name), {
      initialProps: { name: "" },
    });
    expect(document.title).toBe("Project | project-pilot");
    rerender({ name: "Atlas Platform" });
    expect(document.title).toBe("Atlas Platform | project-pilot");
  });
});

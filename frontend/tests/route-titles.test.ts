// @vitest-environment jsdom
//
// Every route names itself in the browser tab: one row per route, each row
// importing the module that publishes the segment title (a server `layout.tsx`
// beside a client page, or the page itself where the page is already a server
// component) and asserting both that title and the document title the root
// layout's template composes out of it. `/` is the one route with no segment
// title: it shows the root default.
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

/**
 * The finished title of a segment that opts out of templating. Next's public
 * `Title` type spells the object form `{ default?, template? }`; `absolute` is
 * the third form resolveMetadata accepts, so it is read through a local shape.
 */
function absoluteTitle(meta: Metadata): string | null {
  const title = meta.title as { absolute?: string } | string | null | undefined;
  return title && typeof title === "object" && typeof title.absolute === "string"
    ? title.absolute
    : null;
}

/**
 * The name a segment publishes for itself. A plain title is that name and Next
 * runs it through the nearest template; `absolute` is already the finished
 * title, and it is only used for segments too deep for the root template to
 * reach, so its name is what is left once the suffix comes off.
 */
function publishedName(meta: Metadata): string {
  const absolute = absoluteTitle(meta);
  if (absolute !== null) return absolute.replace(/ \| project-pilot$/, "");
  if (typeof meta.title === "string") return meta.title;
  throw new Error(`unexpected title shape: ${JSON.stringify(meta.title)}`);
}

/** The document title the browser ends up showing for a segment's metadata. */
function tabTitle(meta: Metadata): string {
  return absoluteTitle(meta) ?? rootTitle.template.replace("%s", publishedName(meta));
}

// One row per route except `/`, which has no segment title of its own. The two
// `/create` routes publish `absolute` instead of a bare name: Next does not
// propagate a template past the segment that carries it, and both of them sit
// under a parent segment that already publishes a title.
const ROUTES: { route: string; meta: Metadata; title: string; documentTitle: string }[] = [
  { route: "/dashboard", meta: dashboardMeta, title: "Dashboard", documentTitle: "Dashboard | project-pilot" },
  { route: "/deploys", meta: deploysMeta, title: "Deploys", documentTitle: "Deploys | project-pilot" },
  { route: "/forge", meta: forgeMeta, title: "Forge", documentTitle: "Forge | project-pilot" },
  { route: "/forge/create", meta: forgeCreateMeta, title: "New project", documentTitle: "New project | project-pilot" },
  { route: "/settings", meta: settingsMeta, title: "Settings", documentTitle: "Settings | project-pilot" },
  { route: "/tasks", meta: tasksMeta, title: "Tasks", documentTitle: "Tasks | project-pilot" },
  { route: "/tasks/[projectId]", meta: projectMeta, title: "Project", documentTitle: "Project | project-pilot" },
  { route: "/tasks/[projectId]/create", meta: taskCreateMeta, title: "New task", documentTitle: "New task | project-pilot" },
  { route: "/security", meta: securityMeta, title: "Security", documentTitle: "Security | project-pilot" },
  { route: "/login", meta: loginMeta, title: "Sign in", documentTitle: "Sign in | project-pilot" },
  { route: "/auth/error", meta: authErrorMeta, title: "Sign-in error", documentTitle: "Sign-in error | project-pilot" },
  { route: "/forgot-password", meta: forgotMeta, title: "Reset password", documentTitle: "Reset password | project-pilot" },
  { route: "/reset-password", meta: resetMeta, title: "Set new password", documentTitle: "Set new password | project-pilot" },
  { route: "/styleguide", meta: styleguideMeta, title: "Design system", documentTitle: "Design system | project-pilot" },
];

describe("route document titles", () => {
  it("roots the app title with a default for / and a template for every other route", () => {
    expect(rootTitle).toEqual({ default: "project-pilot", template: "%s | project-pilot" });
  });

  it("keeps / on the bare app name", () => {
    expect(rootTitle.default).toBe("project-pilot");
    // `/` publishes no segment title of its own, so nothing gets templated.
    expect(ROUTES.some((row) => row.route === "/")).toBe(false);
  });

  it.each(ROUTES)("$route publishes the segment title $title", ({ route, meta, title }) => {
    expect(publishedName(meta), route).toBe(title);
  });

  it.each(ROUTES)("$route shows $documentTitle in the tab", ({ route, meta, documentTitle }) => {
    expect(tabTitle(meta), route).toBe(documentTitle);
  });

  it("gives every route exactly one title carrier", () => {
    // Structural sweep, so a route added later cannot slip through the table
    // above: every folder under src/app with a page must publish a title from
    // either its own page (only legal for a server page) or a sibling layout,
    // and never from both.
    const carriers = new Map<string, string[]>();
    for (const file of walk(APP_ROOT)) {
      const base = path.basename(file);
      if (base !== "page.tsx" && base !== "layout.tsx") continue;
      const source = fs.readFileSync(file, "utf8");
      if (!/export const metadata\b/.test(source)) continue;
      const dir = path.dirname(file);
      carriers.set(dir, [...(carriers.get(dir) ?? []), base]);
      if (base === "page.tsx" && /^"use client";/m.test(source)) {
        // A client page cannot export metadata: next build rejects it.
        expect.fail(`${file} is a client page and exports metadata`);
      }
    }
    const pages = walk(APP_ROOT).filter((f) => path.basename(f) === "page.tsx");
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      const dir = path.dirname(page);
      expect(carriers.get(dir) ?? [], path.relative(APP_ROOT, page)).toHaveLength(1);
    }
  });
});

describe("useDocumentTitle", () => {
  it("writes the name through the root template once it is known", () => {
    document.title = "Project | project-pilot";
    renderHook(() => useDocumentTitle("Atlas Platform"));
    expect(document.title).toBe("Atlas Platform | project-pilot");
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

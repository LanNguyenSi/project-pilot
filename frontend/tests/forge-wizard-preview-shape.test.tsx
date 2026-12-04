// @vitest-environment jsdom
//
// Every shape of a 200 generate answer must stay out of the error boundary.
// The wizard's guard checks the whole preview, not only its top level: each
// `tasks` element, each `fileTree` node (recursively, within the page's depth
// and node-count bounds) and each rendered scalar. A malformed answer returns
// the wizard to the form behind the existing banner with every entered value
// kept, exactly like a response without a preview at all, and nothing is ever
// rendered that React would throw on.
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const apiFetch = vi.fn();
vi.mock("@/lib/api", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));

import { ToastProvider } from "@/components/ui/Toast";
import CreateProjectPage from "@/app/(app)/forge/create/page";

// Mirrors the two bounds in the page's tree walk. A tree at the bound is still
// walked, one node or one level past it is refused without being walked.
const DEPTH_BOUND = 64;
const NODE_BOUND = 5000;

const task = { id: "t1", title: "Set up CI", wave: "wave-1", priority: "HIGH" };
const leaf = { name: "index.ts", path: "src/index.ts", type: "file" as const };
const dir = { name: "src", path: "src", type: "directory" as const, children: [leaf] };

function preview(patch: Record<string, unknown> = {}) {
  return {
    projectName: "my-project",
    tasks: [task],
    architectureOverview: "React frontend, Fastify backend.",
    fileTree: [dir],
    taskCount: 1,
    waveCount: 1,
    ...patch,
  };
}

/** A single nested chain whose deepest node sits at `depth`. */
function chainWithDepth(depth: number) {
  let node: Record<string, unknown> = {
    name: "leaf.txt",
    path: `${"d".repeat(depth)}/leaf.txt`,
    type: "file",
  };
  for (let level = depth - 1; level >= 1; level -= 1) {
    node = { name: `dir-${level}`, path: "d".repeat(level), type: "directory", children: [node] };
  }
  return [node];
}

/** One directory root holding `childCount` file children. */
function rootWithFiles(dirName: string, childCount: number) {
  return {
    name: dirName,
    path: dirName,
    type: "directory" as const,
    children: Array.from({ length: childCount }, (_, i) => ({
      name: `f${i}.txt`,
      path: `${dirName}/f${i}.txt`,
      type: "file" as const,
    })),
  };
}

/** One directory holding enough files that the tree visits exactly `nodeCount` nodes. */
function wideTree(nodeCount: number) {
  return [rootWithFiles("src", nodeCount - 1)];
}

function mockGenerate(response: unknown) {
  apiFetch.mockImplementation(async (url?: string) => {
    if (url?.includes("capabilities")) return { enabled: false, features: {} };
    if (url?.includes("/api/forge/generate")) return response;
    return {};
  });
}

/** Text React itself prints when a value it cannot render reaches the tree. A
 *  refused answer must never produce one of these: the guard turns it into the
 *  banner instead of letting the page throw mid-render. */
const RENDER_CRASH = /Objects are not valid as a React child|Cannot read propert|is not a function|Nothing was returned from render/;

let consoleErrors: string[];

beforeEach(() => {
  apiFetch.mockReset();
  mockGenerate({ sessionId: "s1", preview: preview() });
  consoleErrors = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    consoleErrors.push(args.map(String).join(" "));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function fillAndGenerate() {
  await screen.findByRole("list", { name: "Progress" });
  fireEvent.change(screen.getByLabelText("Project Name"), { target: { value: "my-project" } });
  fireEvent.change(screen.getByLabelText("Summary"), { target: { value: "does a thing" } });
  fireEvent.click(screen.getByRole("button", { name: "Generate Preview" }));
}

async function expectBannerAndNoCrash(answerPreview: unknown) {
  mockGenerate({ sessionId: "s1", preview: answerPreview });
  render(
    <ToastProvider>
      <CreateProjectPage />
    </ToastProvider>,
  );
  await fillAndGenerate();
  expect(await screen.findByRole("alert")).toHaveTextContent("no preview");
  expect(screen.getByLabelText("Project Name")).toHaveValue("my-project");
  expect(screen.getByLabelText("Summary")).toHaveValue("does a thing");
  expect(screen.getByRole("button", { name: "Generate Preview" })).toBeInTheDocument();
  expect(screen.queryByText("Back to form")).not.toBeInTheDocument();
  expect(consoleErrors.filter((line) => RENDER_CRASH.test(line))).toEqual([]);
}

async function expectPreviewRendered(answerPreview: unknown) {
  mockGenerate({ sessionId: "s1", preview: answerPreview });
  render(
    <ToastProvider>
      <CreateProjectPage />
    </ToastProvider>,
  );
  await fillAndGenerate();
  expect(await screen.findByRole("button", { name: "Back to form" })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(consoleErrors.filter((line) => RENDER_CRASH.test(line))).toEqual([]);
}

describe("forge wizard preview shape guard: malformed tasks elements", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["a null task", { tasks: [null] }],
    ["a task without an id", { tasks: [{ title: "Set up CI", wave: "wave-1", priority: "HIGH" }] }],
    ["a task whose id is a number", { tasks: [{ ...task, id: 7 }] }],
    ["a task whose title is an object", { tasks: [{ ...task, title: { text: "Set up CI" } }] }],
    ["a task whose title is null", { tasks: [{ ...task, title: null }] }],
    ["a task whose wave is a number", { tasks: [{ ...task, wave: 1 }] }],
    ["a task whose priority is null", { tasks: [{ ...task, priority: null }] }],
    ["a task whose summary is an object", { tasks: [{ ...task, summary: { s: 1 } }] }],
  ];
  for (const [label, patch] of cases) {
    it(`${label} is refused with the banner`, async () => {
      await expectBannerAndNoCrash(preview(patch));
    });
  }

  it("a task with a string summary is accepted", async () => {
    await expectPreviewRendered(preview({ tasks: [{ ...task, summary: "Scaffold the repo" }] }));
  });
});

describe("forge wizard preview shape guard: malformed file tree nodes", () => {
  const cases: [string, unknown[]][] = [
    ["a null node", [null]],
    ["a string node", ["src"]],
    ["a node whose type is neither file nor directory", [{ name: "x", path: "x", type: "link" }]],
    ["a node without a path", [{ name: "x", type: "file" }]],
    ["a node whose name is a number", [{ name: 1, path: "x", type: "file" }]],
    ["a node whose children is a string", [{ name: "src", path: "src", type: "directory", children: "index.ts" }]],
    ["a node whose children is null", [{ name: "src", path: "src", type: "directory", children: null }]],
    [
      "a node three levels deep without a type",
      [
        {
          name: "a",
          path: "a",
          type: "directory",
          children: [{ name: "b", path: "a/b", type: "directory", children: [{ name: "c", path: "a/b/c" }]}],
        },
      ],
    ],
    [
      "a null node three levels deep",
      [
        {
          name: "a",
          path: "a",
          type: "directory",
          children: [{ name: "b", path: "a/b", type: "directory", children: [null] }],
        },
      ],
    ],
    ["a malformed second root after a valid first root", [leaf, { name: "b", path: "b", type: "directory", children: "x" }]],
  ];
  for (const [label, fileTree] of cases) {
    it(`${label} is refused with the banner`, async () => {
      await expectBannerAndNoCrash(preview({ fileTree }));
    });
  }

  it("a tree one level past the depth bound is refused without being walked", async () => {
    await expectBannerAndNoCrash(preview({ fileTree: chainWithDepth(DEPTH_BOUND + 1) }));
  });

  it("a tree one node past the node bound is refused without being walked", async () => {
    await expectBannerAndNoCrash(preview({ fileTree: wideTree(NODE_BOUND + 1) }));
  });

  it("two roots whose combined size is past the node bound are refused with the banner", async () => {
    // The node budget is shared by the whole walk, not restarted per root: each
    // of these roots is under the bound alone (2601 nodes), the two together
    // (5202) are not, so only the shared budget can refuse them.
    const childrenPerRoot = 2600;
    const fileTree = [rootWithFiles("a", childrenPerRoot), rootWithFiles("b", childrenPerRoot)];
    await expectBannerAndNoCrash(preview({ fileTree }));
  });
});

describe("forge wizard preview shape guard: malformed rendered scalars", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["projectName", { projectName: { p: 1 } }],
    ["projectName as null", { projectName: null }],
    ["architectureOverview", { architectureOverview: { a: 1 } }],
    ["taskCount", { taskCount: {} }],
    ["taskCount as an array", { taskCount: [1] }],
    ["waveCount", { waveCount: [] }],
  ];
  for (const [label, patch] of cases) {
    it(`an unusable ${label} is refused with the banner`, async () => {
      await expectBannerAndNoCrash(preview(patch));
    });
  }

  it("a scalar that is absent, or a string instead of a number, is accepted", async () => {
    await expectPreviewRendered({
      tasks: [task],
      architectureOverview: "React frontend, Fastify backend.",
      fileTree: [dir],
      taskCount: "1",
      waveCount: "1",
    });
  });
});

describe("forge wizard preview shape guard: valid trees stay usable", () => {
  it("a preview with empty tasks and nested children renders the preview step", async () => {
    await expectPreviewRendered(preview({ tasks: [], taskCount: 0, fileTree: [dir] }));
    expect(await screen.findByRole("heading", { name: "Tasks (0)" })).toBeInTheDocument();
    expect(screen.getByText("src/")).toBeInTheDocument();
    expect(screen.getByText("index.ts")).toBeInTheDocument();
  });

  it("a tree exactly at the depth bound is walked and accepted", async () => {
    await expectPreviewRendered(preview({ fileTree: chainWithDepth(DEPTH_BOUND) }));
  });

  it("a tree exactly at the node bound is walked and accepted", async () => {
    await expectPreviewRendered(preview({ fileTree: wideTree(NODE_BOUND) }));
  });

  it("a node with an empty children array is accepted", async () => {
    await expectPreviewRendered(preview({ fileTree: [{ ...dir, children: [] }] }));
  });
});

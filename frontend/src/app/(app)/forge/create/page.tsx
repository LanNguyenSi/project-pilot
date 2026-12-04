"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiFetch } from "@/lib/api";
import { Button, Card, ErrorBanner, Icon, Input, Textarea, useToast } from "@/components/ui";
import { PageHeader } from "@/components/layout/PageHeader";

interface Task {
  id: string;
  title: string;
  wave: string;
  priority: string;
  summary?: string;
}

interface FileTreeNode {
  name: string;
  path: string;
  type: "file" | "directory";
  children?: FileTreeNode[];
}

interface Preview {
  projectName: string;
  tasks: Task[];
  architectureOverview: string;
  fileTree: FileTreeNode[];
  taskCount: number;
  waveCount: number;
}

type Phase = "form" | "generating" | "preview" | "publishing" | "done";

const steps = [
  { key: "form", label: "Configure" },
  { key: "preview", label: "Preview" },
  { key: "done", label: "Publish" },
] as const;

function stepIndex(phase: Phase): number {
  if (phase === "form" || phase === "generating") return 0;
  if (phase === "preview" || phase === "publishing") return 1;
  return 2;
}

/**
 * Nesting and size bounds for the `fileTree` walk. Both are guards against a
 * hostile answer stalling the check rather than the render: the walk stops
 * counting once the node budget is spent and refuses any node deeper than the
 * depth bound, and either refusal makes the whole preview unusable. A real
 * scaffold is far below both.
 */
const MAX_PREVIEW_TREE_DEPTH = 64;
const MAX_PREVIEW_TREE_NODES = 5000;

/** A rendered scalar is absent, a string or a number. A plain object (or an
 *  array holding one) rendered as a React child throws mid-render; `null` and
 *  booleans render as nothing but are no part of the declared shape either, so
 *  only `undefined` counts as absent here. */
function isRenderableScalar(value: unknown): boolean {
  return value === undefined || typeof value === "string" || typeof value === "number";
}

/** One `tasks` element as the preview step renders it: the four badges and the
 *  title come straight out of the element, so all four must be strings.
 *  `summary` is not rendered today but is part of the declared shape, so it is
 *  accepted only when absent or a string. */
function isUsableTaskElement(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const task = value as Partial<Task>;
  return (
    typeof task.id === "string" &&
    typeof task.title === "string" &&
    typeof task.wave === "string" &&
    typeof task.priority === "string" &&
    (task.summary === undefined || typeof task.summary === "string")
  );
}

/** One `fileTree` node, recursively. `name` and `path` are rendered (`path` is
 *  also the React key), `type` picks the branch, and `children` is spread into
 *  a recursive `FileTree` when truthy, so it must be an array of valid nodes
 *  when present. `budget` is shared across the whole walk and counts down. */
function isUsableFileTreeNode(value: unknown, depth: number, budget: { remaining: number }): boolean {
  if (depth > MAX_PREVIEW_TREE_DEPTH || budget.remaining <= 0) return false;
  budget.remaining -= 1;
  if (typeof value !== "object" || value === null) return false;
  const node = value as Partial<FileTreeNode>;
  if (typeof node.name !== "string" || typeof node.path !== "string") return false;
  if (node.type !== "file" && node.type !== "directory") return false;
  if (node.children === undefined) return true;
  if (!Array.isArray(node.children)) return false;
  return node.children.every((child) => isUsableFileTreeNode(child, depth + 1, budget));
}

/**
 * A 200 generate response is only usable when `preview` carries the shape the
 * preview step renders. A missing or null `preview` is unusable; so is any
 * non-object, and any object whose `tasks` or `fileTree` is not an array,
 * because the preview step calls `.map` on both and a non-array would crash
 * the page mid-render, which is worse than the empty dead-end this guard
 * avoids. Every element of those arrays is checked too: a `null` task, a task
 * whose `id`, `title`, `wave` or `priority` is not a string, a node whose
 * `children` is not an array, or a node whose `type` is neither `"file"` nor
 * `"directory"` would crash the same way, so the whole preview is unusable as
 * soon as one element is malformed. The tree walk is bounded (see
 * `MAX_PREVIEW_TREE_DEPTH`); a tree past either bound counts as unusable
 * instead of being walked to the end. The scalar fields are checked as well:
 * `projectName`, `architectureOverview` and the two counts must be absent, a
 * string or a number, because an object rendered as a React child throws
 * (absent is fine: React renders nothing, and a missing count reads as empty
 * text). `null` is accepted nowhere: only `undefined` counts as absent.
 * Element checks run after their array check, and a bound breach before the
 * depth of a node is examined, so the first failure in that order decides.
 * A missing `sessionId` is not checked either: Publish would then fail
 * with a server error, which the publish error path already surfaces on top
 * of a rendered preview page.
 */
function isUsablePreview(value: unknown): value is Preview {
  if (typeof value !== "object" || value === null) return false;
  const preview = value as Partial<Preview>;
  if (!Array.isArray(preview.tasks) || !Array.isArray(preview.fileTree)) return false;
  if (!preview.tasks.every(isUsableTaskElement)) return false;
  const budget = { remaining: MAX_PREVIEW_TREE_NODES };
  if (!preview.fileTree.every((node) => isUsableFileTreeNode(node, 1, budget))) return false;
  return (
    isRenderableScalar(preview.projectName) &&
    isRenderableScalar(preview.architectureOverview) &&
    isRenderableScalar(preview.taskCount) &&
    isRenderableScalar(preview.waveCount)
  );
}

const HINTS = {
  no_credential: {
    text: "Add your Project Forge API key to use AI Magic Fill.",
    link: "Add it in Settings",
  },
  credential_rejected: {
    text: "Project Forge rejected your API key, so AI Magic Fill is off.",
    link: "Check the key in Settings",
  },
  credential_unreadable: {
    text: "Your stored Project Forge key can no longer be read.",
    link: "Re-enter it in Settings",
  },
} as const;

export default function CreateProjectPage() {
  const { toast } = useToast();
  const [phase, setPhase] = useState<Phase>("form");
  const [projectName, setProjectName] = useState("");
  const [summary, setSummary] = useState("");
  const [features, setFeatures] = useState("");
  const [constraints, setConstraints] = useState("");
  const [targetUsers, setTargetUsers] = useState("");
  const [error, setError] = useState("");

  const [sessionId, setSessionId] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [repoUrl, setRepoUrl] = useState("");

  const [magicEnabled, setMagicEnabled] = useState(false);
  // Why Magic Fill is off when the user can fix it: no forge key stored, it
  // cannot be read, or forge rejected it. Any other reason keeps the panel hidden without a hint.
  const [magicKeyIssue, setMagicKeyIssue] = useState<"no_credential" | "credential_rejected" | "credential_unreadable" | null>(null);
  const [magicPrompt, setMagicPrompt] = useState("");
  const [magicLoading, setMagicLoading] = useState(false);

  useEffect(() => {
    apiFetch<{ enabled: boolean; features: { magicFill?: boolean }; reason?: string }>("/api/forge/ai-assist/capabilities")
      .then((data) => {
        const enabled = !!data.enabled && !!data.features?.magicFill;
        setMagicEnabled(enabled);
        setMagicKeyIssue(
          !enabled &&
            (data.reason === "no_credential" ||
              data.reason === "credential_rejected" ||
              data.reason === "credential_unreadable")
            ? data.reason
            : null,
        );
      })
      .catch(() => {
        setMagicEnabled(false);
        setMagicKeyIssue(null);
      });
  }, []);

  const currentStep = stepIndex(phase);

  async function handleMagicFill() {
    if (!magicPrompt.trim()) return;
    setError("");
    setMagicLoading(true);
    try {
      const data = await apiFetch<{
        data: {
          projectName: string;
          summary: string;
          features: string[];
          constraints?: string[];
          targetUsers?: string[];
        };
      }>("/api/forge/ai-assist/magic-fill", {
        method: "POST",
        body: JSON.stringify({ prompt: magicPrompt }),
      });
      const ai = data.data;
      // The form's Project Name input filters to `[a-zA-Z0-9._-]+`; apply
      // the same filter here so the LLM's kebab-case output survives
      // the controlled-input sanitizer without silently dropping chars.
      setProjectName((ai.projectName || "").replace(/[^a-zA-Z0-9._-]/g, ""));
      setSummary(ai.summary || "");
      setFeatures((ai.features || []).join("\n"));
      setConstraints((ai.constraints || []).join("\n"));
      setTargetUsers((ai.targetUsers || []).join("\n"));
      setMagicPrompt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI assist failed");
    } finally {
      setMagicLoading(false);
    }
  }

  async function handleGenerate(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setPhase("generating");

    try {
      const data = await apiFetch<{ sessionId?: string; preview: Preview | null }>("/api/forge/generate", {
        method: "POST",
        body: JSON.stringify({
          projectName,
          summary,
          features: features ? features.split("\n").filter(Boolean) : undefined,
          constraints: constraints ? constraints.split("\n").filter(Boolean) : undefined,
          targetUsers: targetUsers ? targetUsers.split("\n").filter(Boolean) : undefined,
        }),
      });
      if (!isUsablePreview(data?.preview)) {
        // A 200 without a usable preview (e.g. {"ok":true}) must not
        // dead-end on an empty Preview step: stay on the form, keep every
        // entered value, and name the problem so Generate can be retried.
        setError("The server returned no preview for this project. Please try again.");
        setSessionId("");
        setPreview(null);
        setPhase("form");
        return;
      }
      setSessionId(data.sessionId ?? "");
      setPreview(data.preview);
      setPhase("preview");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Generation failed");
      setPhase("form");
    }
  }

  async function handlePublish() {
    setError("");
    setPhase("publishing");

    try {
      const data = await apiFetch<{ result: { repoUrl: string } }>("/api/forge/publish", {
        method: "POST",
        body: JSON.stringify({ sessionId }),
      });
      setRepoUrl(data.result.repoUrl);
      setPhase("done");
      toast({ title: "Project published to GitHub", variant: "success" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Publish failed");
      setPhase("preview");
    }
  }

  return (
    <>
      <PageHeader
        title="New Project"
        description="Configure, preview, and publish a new scaffolded project."
      />

      {/* Step indicator: an ordered list so the step order and the current step
          are exposed to assistive tech. Each <li> names itself after its visible
          label (and the sr-only "completed" for finished steps) via
          aria-labelledby, so the accessible name is derived from real text.
          Tailwind preflight already resets list styles; list-none is the explicit
          reset so the visual is identical to the previous flex-of-divs.
          w-full + flex-wrap: at 320 px the three labels cannot share one row, so
          the row wraps onto a second line instead of the list overflowing the
          viewport (each item keeps its content-based minimum width, so no label is
          ever clipped, truncated or hidden from the accessible name). From 390 px
          up all three items still fit one row, so the visual is unchanged there.
          Connector rule: the 1 px line between two steps is a flex item that
          stretches to fill its item, so when the last item of a wrapped row keeps
          a trailing connector that connector dangles at the row end pointing at a
          step that wrapped onto the next line. The row is a single line from about
          349 px up, so each connector is hidden below 360 px (and shown from there
          up), which leaves no dangling connector in the wrap zone while every width
          from 360 px up keeps its connectors exactly as before. The row still wraps
          below 360 px: with both connectors hidden the three items need about
          288 px and the list is 272 px wide at 320 px. Hiding a connector also
          takes away the mx-3 space it carried, which left the "Configure" label
          flush against the "2" circle at 320 px (measured gap 0), so the list keeps
          a gap-x-3 below that breakpoint (measured 12 px column gap, 49 px from the
          label to the next circle) and drops it from 360 px (min-[360px]:gap-x-0),
          where the connectors' mx-3 spaces the steps by 24 px again. */}
      <ol className="flex w-full flex-wrap items-center gap-x-3 min-[360px]:gap-x-0 gap-y-2 mb-8 max-w-md list-none" aria-label="Progress">
        {steps.map((step, i) => {
          const isCompleted = i < currentStep;
          const labelId = `forge-step-${step.key}-label`;
          const stateId = `forge-step-${step.key}-state`;
          return (
            <li
              key={step.key}
              className="flex items-center flex-1 list-none"
              aria-current={i === currentStep ? "step" : undefined}
              aria-labelledby={isCompleted ? `${labelId} ${stateId}` : labelId}
            >
              <div className="flex items-center gap-2">
                <div
                  className={`h-7 w-7 rounded-full flex items-center justify-center text-xs font-medium transition-colors ${
                    i < currentStep
                      ? "bg-accent-green text-white"
                      : i === currentStep
                        ? "bg-brand-500 text-white"
                        : "bg-surface-overlay text-content-tertiary"
                  }`}
                >
                  {i < currentStep ? (
                    <Icon name="check" size={14} aria-hidden="true" />
                  ) : (
                    i + 1
                  )}
                </div>
                <span id={labelId} className={`text-xs font-medium ${i <= currentStep ? "text-content-primary" : "text-content-tertiary"}`}>
                  {step.label}
                </span>
                {isCompleted && <span id={stateId} className="sr-only">completed</span>}
              </div>
              {i < steps.length - 1 && (
                <div className={`hidden min-[360px]:block flex-1 h-px mx-3 ${i < currentStep ? "bg-accent-green" : "bg-surface-overlay"}`} />
              )}
            </li>
          );
        })}
      </ol>

      {error && (
        <div className="mb-6 max-w-2xl">
          <ErrorBanner message={error} />
        </div>
      )}

      {/* Magic Fill (only when AI is configured on the forge side) */}
      {magicEnabled && (phase === "form" || phase === "generating") && (
        <Card className="p-4 max-w-2xl mb-4 border-accent-purple/40">
          <div className="flex items-center gap-2 mb-2">
            <svg className="h-5 w-5 text-accent-purple" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.455 2.456L21.75 6l-1.036.259a3.375 3.375 0 00-2.455 2.456z" />
            </svg>
            <h2 className="text-sm font-semibold text-accent-purple">AI Magic Fill</h2>
          </div>
          <p className="text-xs text-content-tertiary mb-3">
            Describe your project idea in one sentence. AI will fill the form.
          </p>
          <div className="flex gap-2">
            <Input
              value={magicPrompt}
              onChange={(e) => setMagicPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleMagicFill();
                }
              }}
              placeholder="E.g., 'A todo app with React and TypeScript that syncs across devices'"
              disabled={magicLoading || phase === "generating"}
              className="flex-1"
            />
            <Button
              type="button"
              onClick={handleMagicFill}
              disabled={!magicPrompt.trim() || phase === "generating"}
              loading={magicLoading}
            >
              Fill Form
            </Button>
          </div>
        </Card>
      )}

      {/* Magic Fill hint: the panel is off because the user's forge key is
          missing or was rejected, which they can fix in Settings. */}
      {magicKeyIssue && (phase === "form" || phase === "generating") && (
        <Card className="p-4 max-w-2xl mb-4 border-accent-amber/50">
          <h2 className="text-sm font-semibold text-accent-amber mb-1">AI Magic Fill is not available</h2>
          <p className="text-sm text-accent-amber">
            {HINTS[magicKeyIssue].text}{" "}
            <Link href="/settings" className="underline hover:text-accent-amber/80 transition-colors">
              {HINTS[magicKeyIssue].link}
            </Link>
          </p>
        </Card>
      )}

      {/* Generating status feedback */}
      {phase === "generating" && (
        <Card className="p-4 max-w-2xl mb-4 border-brand-500/20">
          <div className="flex items-center gap-3">
            <div
              className="h-5 w-5 rounded-full border-2 border-brand-500/30 border-t-brand-500 animate-spin shrink-0"
              aria-hidden="true"
            />
            <span className="text-sm text-content-secondary">Generating project plan, this may take a moment...</span>
          </div>
        </Card>
      )}

      {/* Step 1: Form */}
      {(phase === "form" || phase === "generating") && (
        <Card className="p-6 max-w-2xl">
          <form onSubmit={handleGenerate} className="space-y-4">
            <Input
              label="Project Name"
              required
              value={projectName}
              onChange={(e) => {
                const v = e.target.value.replace(/[^a-zA-Z0-9._-]/g, "");
                setProjectName(v);
              }}
              placeholder="my-project"
              hint="Alphanumeric, dots, hyphens, underscores"
            />
            <Textarea
              label="Summary"
              required
              rows={3}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="Describe what this project does..."
            />
            <Textarea
              label="Target Users (one per line, optional)"
              rows={2}
              value={targetUsers}
              onChange={(e) => setTargetUsers(e.target.value)}
              placeholder={"productivity users\ndevelopers"}
            />
            <Textarea
              label="Features (one per line, optional)"
              rows={3}
              value={features}
              onChange={(e) => setFeatures(e.target.value)}
              placeholder={"User authentication\nREST API\nDashboard"}
            />
            <Textarea
              label="Constraints (one per line, optional)"
              rows={2}
              value={constraints}
              onChange={(e) => setConstraints(e.target.value)}
              placeholder={"Must use TypeScript\nPostgreSQL only"}
            />
            <Button type="submit" loading={phase === "generating"} className="w-full" size="lg">
              Generate Preview
            </Button>
          </form>
        </Card>
      )}

      {/* Step 2: Preview */}
      {(phase === "preview" || phase === "publishing") && preview && (
        <div className="space-y-6 max-w-3xl">
          <Card className="p-6">
            <h2 className="text-section-title text-content-primary mb-1">Tasks ({preview.taskCount})</h2>
            <p className="text-xs text-content-tertiary mb-4">{preview.waveCount} wave(s)</p>
            <div className="space-y-2">
              {preview.tasks.map((t) => (
                <div key={t.id} className="flex items-center gap-3 text-sm">
                  <span className="text-xs bg-surface-overlay rounded-badge px-2 py-0.5 text-content-secondary">{t.wave}</span>
                  <span className="text-xs bg-surface-overlay rounded-badge px-2 py-0.5 text-content-secondary">{t.priority}</span>
                  <span className="text-content-primary">{t.title}</span>
                </div>
              ))}
            </div>
          </Card>

          <Card className="p-6">
            <h2 className="text-section-title text-content-primary mb-3">Architecture</h2>
            <pre className="text-xs text-content-secondary whitespace-pre-wrap overflow-auto max-h-64 font-mono">{preview.architectureOverview}</pre>
          </Card>

          <Card className="p-6">
            <h2 className="text-section-title text-content-primary mb-3">File Tree</h2>
            <div className="text-xs text-content-secondary font-mono">
              <FileTree nodes={preview.fileTree} />
            </div>
          </Card>

          <div className="flex gap-3">
            <Button
              variant="secondary"
              className="flex-1"
              onClick={() => { setPhase("form"); setPreview(null); setSessionId(""); }}
            >
              Back to form
            </Button>
            <Button
              className="flex-1"
              onClick={handlePublish}
              loading={phase === "publishing"}
            >
              Publish to GitHub
            </Button>
          </div>
        </div>
      )}

      {/* Defence in depth: a preview/publishing phase without preview data
          (which handleGenerate no longer enters, but any future code path
          could) must not leave the step indicator pointing at "Preview"
          above an empty content area with no way back but the breadcrumb. */}
      {(phase === "preview" || phase === "publishing") && !preview && (
        <div className="max-w-2xl space-y-4">
          <ErrorBanner message="There is no preview to show. Go back to the form and generate again." />
          <Button
            variant="secondary"
            className="w-full"
            onClick={() => { setError(""); setSessionId(""); setPreview(null); setPhase("form"); }}
          >
            Back to form
          </Button>
        </div>
      )}

      {/* Step 3: Done */}
      {phase === "done" && (
        <Card className="border-accent-green/50 p-8 text-center max-w-lg mx-auto">
          <div className="text-accent-green mb-3">
            <Icon name="check-circle" size={40} className="mx-auto" />
          </div>
          <h2 className="text-section-title text-content-primary mb-1">Project Created</h2>
          <p className="text-content-secondary text-sm mb-6">{projectName}</p>
          <div className="flex gap-3 justify-center">
            <Button href={repoUrl} target="_blank" rel="noopener noreferrer">
              Open on GitHub
            </Button>
            <Button variant="secondary" href="/forge">
              All Projects
            </Button>
          </div>
        </Card>
      )}
    </>
  );
}

function FileTree({ nodes, depth = 0 }: { nodes: FileTreeNode[]; depth?: number }) {
  return (
    <>
      {nodes.map((node) => (
        <div key={node.path}>
          <div
            className="flex items-center gap-1"
            style={{ paddingLeft: `${depth * 16}px` }}
          >
            {node.type === "directory" ? (
              <>
                <Icon name="folder" size={13} className="text-content-tertiary shrink-0" />
                <span>{node.name}/</span>
              </>
            ) : (
              <span className="pl-4">{node.name}</span>
            )}
          </div>
          {node.children && <FileTree nodes={node.children} depth={depth + 1} />}
        </div>
      ))}
    </>
  );
}

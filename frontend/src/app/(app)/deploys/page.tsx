"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { apiFetch } from "@/lib/api";
import { Badge, Button, Card, ConfirmModal, EmptyState, ErrorBanner, Icon, Input, Modal, Select, SkeletonBox, useToast } from "@/components/ui";
import { PageHeader } from "@/components/layout/PageHeader";
import { InstallRelayWizard } from "@/components/deploys/InstallRelayWizard";
import type { BadgeVariant } from "@/components/ui";

interface Server {
  id: string;
  name: string;
  host: string;
  status: string;
  appCount: number;
}

interface App {
  id: string;
  name: string;
  status: string;
  server: { id: string; name: string };
  lastDeployAt: string | null;
}

interface Deploy {
  id: string;
  server: string;
  app: string;
  status: string;
  commitAfter: string | null;
  duration: number | null;
  triggeredBy: string;
  createdAt: string;
}

type Tab = "servers" | "apps" | "history";

const statusBadge: Record<string, BadgeVariant> = {
  online: "success",
  success: "success",
  healthy: "success",
  offline: "error",
  failed: "error",
  unhealthy: "error",
  running: "warning",
  deploying: "warning",
  rolled_back: "purple",
  unknown: "neutral",
  "no-relay": "warning",
};

export default function DeploysPage() {
  const router = useRouter();
  const { toast } = useToast();
  const [servers, setServers] = useState<Server[]>([]);
  const [apps, setApps] = useState<App[]>([]);
  const [deploys, setDeploys] = useState<Deploy[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<Tab>("servers");
  const [deployTarget, setDeployTarget] = useState<{ server: string; app: string } | null>(null);
  const [deploying, setDeploying] = useState(false);
  const [tasksProjects, setTasksProjects] = useState<{ id: string; name: string; slug: string; githubRepo: string | null }[]>([]);
  const [logDeploy, setLogDeploy] = useState<Deploy | null>(null);
  const [logContent, setLogContent] = useState<string | null>(null);
  const [logLoading, setLogLoading] = useState(false);
  const [deployTotal, setDeployTotal] = useState(0);
  const [deployPage, setDeployPage] = useState(0);
  const deploysPerPage = 20;
  const [serverFilter, setServerFilter] = useState("");
  const [appFilter, setAppFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");

  const [addServerOpen, setAddServerOpen] = useState(false);
  const [installRelayOpen, setInstallRelayOpen] = useState(false);
  const [addServerSubmitting, setAddServerSubmitting] = useState(false);
  const [addServerError, setAddServerError] = useState("");
  const [newServerName, setNewServerName] = useState("");
  const [newServerHost, setNewServerHost] = useState("");
  const [newServerRelayUrl, setNewServerRelayUrl] = useState("");
  const [newServerRelayToken, setNewServerRelayToken] = useState("");
  const [deleteServerTarget, setDeleteServerTarget] = useState<Server | null>(null);
  const [deleteServerSubmitting, setDeleteServerSubmitting] = useState(false);
  const [testingServerId, setTestingServerId] = useState<string | null>(null);

  const buildHistoryParams = useCallback((page: number, server: string, app: string, status: string) => {
    const params = new URLSearchParams();
    params.set("limit", String(deploysPerPage));
    params.set("offset", String(page * deploysPerPage));
    if (server) params.set("server_id", server);
    if (app) params.set("app_id", app);
    if (status) params.set("status", status);
    return params;
  }, []);

  const fetchHistory = useCallback(async (page: number, server: string, app: string, status: string) => {
    const params = buildHistoryParams(page, server, app, status);
    const data = await apiFetch<{ deploys: Deploy[]; total: number }>(
      `/api/deploy/history?${params}`,
    );
    setDeploys(data.deploys);
    setDeployTotal(data.total ?? data.deploys.length);
  }, [buildHistoryParams]);

  const fetchData = useCallback(async () => {
    try {
      const [srvData, appData, tasksData] = await Promise.all([
        apiFetch<{ servers: Server[] }>("/api/deploy/servers"),
        apiFetch<{ apps: App[] }>("/api/deploy/apps"),
        apiFetch<{ projects: { id: string; name: string; slug: string; githubRepo: string | null }[] }>("/api/tasks/projects").catch(() => ({ projects: [] as { id: string; name: string; slug: string; githubRepo: string | null }[] })),
      ]);
      setServers(srvData.servers);
      setApps(appData.apps);
      setTasksProjects(tasksData.projects);
    } catch (err) {
      if (err instanceof Error && err.message.includes("401")) {
        router.push("/login");
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load");
    }
  }, [router]);

  useEffect(() => {
    void Promise.all([fetchData(), fetchHistory(deployPage, serverFilter, appFilter, statusFilter)])
      .finally(() => setLoading(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!loading) {
      void fetchHistory(deployPage, serverFilter, appFilter, statusFilter);
    }
  }, [deployPage, serverFilter, appFilter, statusFilter, fetchHistory]);

  // Auto-refresh while active deploys exist
  const hasActiveDeploys = deploys.some((d) => d.status === "running" || d.status === "deploying");
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // WAI-ARIA tabs: roving focus needs a handle on each tab button so the arrow
  // keys can move DOM focus (not just selection) to the newly selected tab.
  const tabRefs = useRef<Partial<Record<Tab, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (hasActiveDeploys) {
      pollRef.current = setInterval(() => {
        void fetchData();
        void fetchHistory(deployPage, serverFilter, appFilter, statusFilter);
      }, 5_000);
    }
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [hasActiveDeploys, fetchData]);

  async function handleDeploy() {
    if (!deployTarget) return;
    setDeploying(true);
    try {
      await apiFetch("/api/deploy/trigger", {
        method: "POST",
        body: JSON.stringify({ server: deployTarget.server, app: deployTarget.app, force: true }),
      });
      toast({ title: `Deploy started for ${deployTarget.app}`, variant: "success" });
      setDeployPage(0);
      setServerFilter("");
      setAppFilter("");
      setStatusFilter("");
      await fetchHistory(0, "", "", "");
      setTab("history");
    } catch (err) {
      toast({ title: err instanceof Error ? err.message : "Deploy failed", variant: "error" });
    } finally {
      setDeploying(false);
      setDeployTarget(null);
    }
  }

  function resetAddServerForm() {
    setNewServerName("");
    setNewServerHost("");
    setNewServerRelayUrl("");
    setNewServerRelayToken("");
    setAddServerError("");
  }

  async function handleAddServer(e: React.FormEvent) {
    e.preventDefault();
    setAddServerError("");
    if (!newServerName.trim() || !newServerHost.trim()) {
      setAddServerError("Name and host are required");
      return;
    }
    setAddServerSubmitting(true);
    try {
      await apiFetch("/api/deploy/servers", {
        method: "POST",
        body: JSON.stringify({
          name: newServerName.trim(),
          host: newServerHost.trim(),
          relayUrl: newServerRelayUrl.trim() || undefined,
          relayToken: newServerRelayToken.trim() || undefined,
        }),
      });
      toast({ title: `Server "${newServerName.trim()}" added`, variant: "success" });
      setAddServerOpen(false);
      resetAddServerForm();
      await fetchData();
    } catch (err) {
      setAddServerError(err instanceof Error ? err.message : "Failed to add server");
    } finally {
      setAddServerSubmitting(false);
    }
  }

  async function handleDeleteServer() {
    if (!deleteServerTarget) return;
    setDeleteServerSubmitting(true);
    try {
      await apiFetch(`/api/deploy/servers/${encodeURIComponent(deleteServerTarget.id)}`, {
        method: "DELETE",
      });
      toast({ title: `Server "${deleteServerTarget.name}" deleted`, variant: "success" });
      setDeleteServerTarget(null);
      await fetchData();
    } catch (err) {
      toast({ title: err instanceof Error ? err.message : "Failed to delete server", variant: "error" });
    } finally {
      setDeleteServerSubmitting(false);
    }
  }

  async function handleTestServer(s: Server) {
    setTestingServerId(s.id);
    try {
      const data = await apiFetch<{ status: string; message?: string }>(
        `/api/deploy/servers/${encodeURIComponent(s.id)}/test`,
        { method: "POST" },
      );
      if (data.status === "online") {
        toast({ title: `${s.name} is reachable`, variant: "success" });
      } else if (data.status === "no-relay") {
        // Not a reachability failure: the server simply has no relay configured
        // yet, so there's nothing to probe. Surfacing this as "unreachable"
        // would be misleading. "warning" isn't a ToastVariant here, so "info"
        // is the closest non-alarming existing variant.
        toast({
          title: `${s.name} has no relay configured${data.message ? `: ${data.message}` : ""}`,
          variant: "info",
        });
      } else {
        toast({
          title: `${s.name} is unreachable${data.message ? `: ${data.message}` : ""}`,
          variant: "error",
        });
      }
      // The panel persists the probed status server-side; refetch to pick up
      // the authoritative row (also covers no-relay / offline reason changes).
      await fetchData();
    } catch (err) {
      toast({ title: err instanceof Error ? err.message : `Failed to test ${s.name}`, variant: "error" });
    } finally {
      // Only clear the spinner if this request still owns it — a slower
      // in-flight test for another server must not steal this row's reset
      // (and vice versa), since testingServerId is a single-slot id.
      setTestingServerId((prev) => (prev === s.id ? null : prev));
    }
  }

  async function handleViewLogs(d: Deploy) {
    setLogDeploy(d);
    setLogContent(null);
    setLogLoading(true);
    try {
      const data = await apiFetch<{ deploy?: { log?: string; steps?: unknown[] } }>(`/api/deploy/status/${encodeURIComponent(d.id)}`);
      const log = data.deploy?.log;
      if (log) {
        // Try to parse as JSON steps, fall back to raw text
        try {
          const steps = JSON.parse(log) as { step: string; status: string; output?: string }[];
          setLogContent(steps.map((s) => `[${s.status}] ${s.step}${s.output ? `\n${s.output}` : ""}`).join("\n\n"));
        } catch {
          setLogContent(log);
        }
      } else {
        setLogContent("No logs available for this deploy.");
      }
    } catch (err) {
      setLogContent(err instanceof Error ? err.message : "Failed to load logs");
    } finally {
      setLogLoading(false);
    }
  }

  async function handleCopyLog() {
    if (!logContent) return;
    try {
      await navigator.clipboard.writeText(logContent);
      toast({ title: "Log copied to clipboard", variant: "success" });
    } catch {
      toast({ title: "Failed to copy log", variant: "error" });
    }
  }

  if (loading) {
    return (
      <div role="status" aria-label="Loading">
        <SkeletonBox className="h-9 w-36 mb-6" />
        <div className="space-y-2">
          {Array.from({ length: 5 }, (_, i) => (
            <Card key={i} className="flex items-center gap-4">
              <SkeletonBox className="h-4 w-16" />
              <SkeletonBox className="h-4 flex-1 max-w-xs" />
              <SkeletonBox className="h-4 w-20" />
            </Card>
          ))}
        </div>
        <span className="sr-only">Loading</span>
      </div>
    );
  }

  const tabs: { key: Tab; label: string; count: number }[] = [
    { key: "servers", label: "Servers", count: servers.length },
    { key: "apps", label: "Applications", count: apps.length },
    { key: "history", label: "History", count: deployTotal },
  ];

  // Roving-tabindex tablist keyboard model: arrow keys move selection AND focus
  // (wrapping at both ends); Home/End jump to the first/last tab. Selection and
  // focus move together, so the newly selected tab is the focused one.
  function selectTabByIndex(index: number) {
    const wrapped = (index + tabs.length) % tabs.length;
    const key = tabs[wrapped].key;
    setTab(key);
    const el = tabRefs.current[key];
    el?.focus();
    // The tablist scrolls sideways at narrow widths, so the newly selected tab can
    // be clipped inside it. focus() alone is not enough: scroll-on-focus treats a
    // partly visible tab as visible and leaves it half clipped. inline "nearest"
    // scrolls the tablist sideways, never the page; block "nearest" only scrolls
    // the page vertically when the tab is off-screen, as focus() would. The typeof guard is there
    // because jsdom (and any pre-scrollIntoView DOM) has no such method.
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function onTabKeyDown(e: React.KeyboardEvent) {
    const current = tabs.findIndex((t) => t.key === tab);
    if (e.key === "ArrowRight") {
      e.preventDefault();
      selectTabByIndex(current + 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      selectTabByIndex(current - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      selectTabByIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      selectTabByIndex(tabs.length - 1);
    }
  }

  // Select options derived from loaded data
  const serverOptions = [
    { value: "", label: "All servers" },
    ...servers.map((s) => ({ value: s.id, label: s.name })),
  ];
  const appOptions = [
    { value: "", label: "All apps" },
    ...apps.map((a) => ({ value: a.id, label: a.name })),
  ];
  const statusOptions = [
    { value: "", label: "All statuses" },
    { value: "success", label: "Success" },
    { value: "failed", label: "Failed" },
    { value: "running", label: "Running" },
    { value: "deploying", label: "Deploying" },
    { value: "rolled_back", label: "Rolled back" },
  ];

  return (
    <>
      <PageHeader
        title="Deploys"
        description="Manage servers, applications, and deployment history."
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Button size="sm" variant="secondary" onClick={() => setInstallRelayOpen(true)}>
              <Icon name="rocket" size={16} className="mr-1" />
              Install relay
            </Button>
            <Button size="sm" onClick={() => setAddServerOpen(true)}>
              <Icon name="plus" size={16} className="mr-1" />
              Add Server
            </Button>
          </div>
        }
      />

      {error && (
        <div className="mb-6">
          <ErrorBanner message={error} />
        </div>
      )}

      {/* Tab bar. At 320 px the three labels and their counts need about 330 px,
          which used to widen the page, so the tablist scrolls sideways on its own
          and the tabs keep their size (shrink-0, no wrap). Arrow keys move focus
          and selectTabByIndex scrolls the selected tab fully into that scroll
          container. pb-px plus -mb-px on the tablist reserve the 1 px each tab's
          -mb-px overhangs its box, so the scroll container neither clips the
          selected tab's 2 px underline nor scrolls vertically, and the underline
          still lands on the wrapper's 1 px border at every width. The focus ring
          is the repo's brand ring drawn inset rather than the UA ring: a scroll
          container clips anything painted outside the tab box, and the UA ring
          sits outside, so three of its four sides disappeared at the container
          edge. Inset it is always fully painted. */}
      <div className="border-b border-stroke-default mb-6">
        <div className="flex gap-0 overflow-x-auto pb-px -mb-px" role="tablist" aria-label="Deployment sections">
          {tabs.map((t) => (
            <button
              key={t.key}
              role="tab"
              id={`deploys-tab-${t.key}`}
              aria-selected={tab === t.key}
              aria-controls={`deploys-panel-${t.key}`}
              tabIndex={tab === t.key ? 0 : -1}
              onClick={() => setTab(t.key)}
              onKeyDown={onTabKeyDown}
              ref={(el) => {
                tabRefs.current[t.key] = el;
              }}
              className={`shrink-0 whitespace-nowrap px-4 py-2 text-sm font-medium border-b-2 transition-colors duration-fast -mb-px focus-visible:outline-hidden focus-visible:inset-ring-2 focus-visible:inset-ring-brand-400 ${
                tab === t.key
                  ? "text-content-primary border-brand-500"
                  : "text-content-secondary border-transparent hover:text-content-primary"
              }`}
            >
              {t.label}
              <span className="ml-1.5 text-xs text-content-tertiary">{t.count}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Servers tab */}
      {tab === "servers" && (
        <div role="tabpanel" id="deploys-panel-servers" aria-labelledby="deploys-tab-servers" tabIndex={0}>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {servers.map((s) => (
              <Card key={s.id}>
                <div className="flex items-center justify-between mb-2 gap-2">
                  <h2 className="font-medium text-sm text-content-primary truncate" title={s.name}>{s.name}</h2>
                  <Badge variant={statusBadge[s.status] || "neutral"} dot>{s.status}</Badge>
                </div>
                <p className="text-xs text-content-tertiary font-mono truncate" title={s.host}>{s.host}</p>
                <div className="flex items-center justify-between mt-1">
                  <p className="text-xs text-content-tertiary">{s.appCount} app{s.appCount !== 1 ? "s" : ""}</p>
                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => void handleTestServer(s)}
                      disabled={testingServerId === s.id}
                      className="inline-flex items-center justify-center gap-1 min-h-6 min-w-6 -my-1 text-xs text-content-tertiary hover:text-content-primary transition-colors disabled:opacity-50"
                      aria-label={`Test connection to ${s.name}`}
                      aria-busy={testingServerId === s.id || undefined}
                    >
                      {testingServerId === s.id && (
                        <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />
                      )}
                      {testingServerId === s.id ? "Testing…" : "Test"}
                    </button>
                    <button
                      onClick={() => setDeleteServerTarget(s)}
                      className="inline-flex items-center justify-center min-h-6 min-w-6 -my-1 text-xs text-content-tertiary hover:text-accent-red transition-colors"
                      aria-label={`Delete ${s.name}`}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              </Card>
            ))}
            {servers.length === 0 && (
              <div className="col-span-full">
                <EmptyState
                  headingLevel={2}
                  icon={<Icon name="rocket" size={40} />}
                  title="No servers configured"
                  description='Click "Add Server" to connect your first server.'
                  actionLabel="Add Server"
                  onAction={() => setAddServerOpen(true)}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Apps tab */}
      {tab === "apps" && (
        <div role="tabpanel" id="deploys-panel-apps" aria-labelledby="deploys-tab-apps" tabIndex={0} className="space-y-2">
          {apps.map((a) => {
            const appLower = a.name.toLowerCase();
            const linkedProject = tasksProjects.find((tp) => tp.slug.toLowerCase() === appLower || tp.name.toLowerCase() === appLower);
            return (
            <Card key={a.id} className="flex items-center gap-4">
              <Badge variant={statusBadge[a.status] || "neutral"} dot>{a.status}</Badge>
              <span className="flex-1 text-sm text-content-primary">
                {a.name}
                {linkedProject && (
                  <Link href={`/tasks/${linkedProject.id}`} className="ml-2 text-xs text-brand-300 hover:text-brand-200 hover:underline" onClick={(e) => e.stopPropagation()}>
                    Tasks
                    <Icon name="arrow-right" size={12} className="inline ml-0.5" />
                  </Link>
                )}
              </span>
              <span className="text-xs text-content-tertiary">{a.server.name}</span>
              <Button
                variant="secondary"
                size="sm"
                disabled={deploying}
                onClick={() => setDeployTarget({ server: a.server.name, app: a.name })}
              >
                Deploy
              </Button>
            </Card>
            );
          })}
        </div>
      )}

      {/* History tab */}
      {tab === "history" && (
        <div role="tabpanel" id="deploys-panel-history" aria-labelledby="deploys-tab-history" tabIndex={0}>
          {/* Filters */}
          <div className="flex items-center gap-2 mb-4 flex-wrap">
            <Select
              value={serverFilter}
              onChange={(v) => { setServerFilter(v); setDeployPage(0); }}
              aria-label="Filter by server"
              options={serverOptions}
              className="w-36"
            />
            <Select
              value={appFilter}
              onChange={(v) => { setAppFilter(v); setDeployPage(0); }}
              aria-label="Filter by app"
              options={appOptions}
              className="w-36"
            />
            <Select
              value={statusFilter}
              onChange={(v) => { setStatusFilter(v); setDeployPage(0); }}
              aria-label="Filter by status"
              options={statusOptions}
              className="w-36"
            />
            {(serverFilter || appFilter || statusFilter) && (
              <button
                onClick={() => { setServerFilter(""); setAppFilter(""); setStatusFilter(""); setDeployPage(0); }}
                className="px-2.5 py-1.5 text-xs text-content-tertiary hover:text-content-primary transition-colors"
              >
                Clear filters
              </button>
            )}
          </div>

          {deploys.length === 0 ? (
            <EmptyState
              headingLevel={2}
              icon={<Icon name="rocket" size={40} />}
              title={serverFilter || appFilter || statusFilter ? "No matching deploys" : "No deploys yet"}
              description={
                serverFilter || appFilter || statusFilter
                  ? "Try adjusting the filters above."
                  : "Trigger a deploy from the Applications tab."
              }
            />
          ) : (
            <>
              <div className="space-y-0">
                {deploys.map((d) => {
                  const isActive = d.status === "running" || d.status === "deploying";
                  return (
                    // Row reflow: the five columns (status, app/server, commit,
                    // duration, timestamp) need about 360 px in one line, which used
                    // to widen the page (measured document scrollWidth 360 at a
                    // 320 px viewport). The row wraps (flex-wrap) and the commit,
                    // duration and timestamp live in one group whose flex basis is
                    // the whole row below sm (640 px), so below sm the group drops
                    // onto a second line and the app/server span has the first line
                    // to itself: 162 to 196 px wide at 320 px and 232 to 266 px at
                    // 390 px, one readable line per name (without the group the
                    // span shared the line with the meta columns and came out 32 to
                    // 82 px wide at 390 px, each name broken over up to five lines).
                    // From sm up the group shrinks back to its content
                    // (sm:basis-auto) and all five columns share one line, 638 to
                    // 732 px for the span at 1280 px, as before. min-w-0 + truncate
                    // keeps an over-long app name ellipsised (the whole text stays
                    // in the title) instead of widening the row, and shrink-0 keeps
                    // every meta column its own size on whichever line it lands on.
                    // The row is still the whole click target.
                    <div
                      key={d.id}
                      onClick={() => void handleViewLogs(d)}
                      className={`flex flex-wrap items-center gap-x-4 gap-y-1 py-3 border-b border-stroke-default cursor-pointer hover:bg-surface-overlay/50 transition-colors ${
                        isActive ? "bg-accent-amber/5" : ""
                      }`}
                    >
                      <span className={`shrink-0 ${isActive ? "animate-pulse" : ""}`}>
                        <Badge variant={statusBadge[d.status] || "neutral"} dot>{d.status}</Badge>
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm text-content-primary" title={`${d.app} on ${d.server}`}>
                        {d.app} <span className="text-content-tertiary">on</span> {d.server}
                      </span>
                      <div className="flex basis-full items-center gap-x-4 sm:basis-auto">
                        <span className="shrink-0 text-xs text-content-tertiary font-mono">
                          {d.commitAfter?.slice(0, 7) || "·"}
                        </span>
                        <span className="shrink-0 text-xs text-content-tertiary">
                          {d.duration ? `${(d.duration / 1000).toFixed(1)}s` : "·"}
                        </span>
                        <span className="shrink-0 text-xs text-content-tertiary">
                          {new Date(d.createdAt).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
              {deployTotal > deploysPerPage && (
                <div className="flex items-center justify-between pt-4">
                  <span className="text-xs text-content-tertiary">
                    {deployPage * deploysPerPage + 1}-{Math.min((deployPage + 1) * deploysPerPage, deployTotal)} of {deployTotal}
                  </span>
                  <div className="flex gap-1">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={deployPage === 0}
                      onClick={() => setDeployPage((p) => p - 1)}
                    >
                      Previous
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={(deployPage + 1) * deploysPerPage >= deployTotal}
                      onClick={() => setDeployPage((p) => p + 1)}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      <ConfirmModal
        open={!!deployTarget}
        onClose={() => setDeployTarget(null)}
        onConfirm={handleDeploy}
        title="Deploy application"
        description={deployTarget ? `Deploy ${deployTarget.app} on ${deployTarget.server}?` : ""}
        confirmLabel="Deploy"
        loading={deploying}
      />

      <ConfirmModal
        open={!!deleteServerTarget}
        onClose={() => deleteServerSubmitting ? undefined : setDeleteServerTarget(null)}
        onConfirm={handleDeleteServer}
        title="Delete server"
        description={
          deleteServerTarget
            ? `Delete "${deleteServerTarget.name}" (${deleteServerTarget.host})? This permanently removes the server${
                deleteServerTarget.appCount > 0
                  ? `, its ${deleteServerTarget.appCount} app${deleteServerTarget.appCount === 1 ? "" : "s"},`
                  : ""
              } and all deploy history for it. This cannot be undone.`
            : ""
        }
        confirmLabel="Delete"
        variant="danger"
        loading={deleteServerSubmitting}
      />

      {/* Install Relay wizard */}
      <InstallRelayWizard
        open={installRelayOpen}
        onClose={() => setInstallRelayOpen(false)}
        onSuccess={() => { void fetchData(); setInstallRelayOpen(false); }}
      />

      {/* Add Server modal */}
      <Modal
        open={addServerOpen}
        onClose={() => {
          if (addServerSubmitting) return;
          setAddServerOpen(false);
          resetAddServerForm();
        }}
        title="Add Server"
      >
        <form onSubmit={handleAddServer} className="space-y-3">
          <Input
            label="Name"
            required
            value={newServerName}
            onChange={(e) => setNewServerName(e.target.value)}
            placeholder="vps-01"
            disabled={addServerSubmitting}
          />
          <Input
            label="Host"
            required
            value={newServerHost}
            onChange={(e) => setNewServerHost(e.target.value)}
            placeholder="1.2.3.4 or example.com"
            disabled={addServerSubmitting}
          />
          <Input
            label="Relay URL (optional)"
            type="url"
            value={newServerRelayUrl}
            onChange={(e) => setNewServerRelayUrl(e.target.value)}
            placeholder="https://relay.example.com"
            disabled={addServerSubmitting}
            hint="Without a relay URL this server can't run deployments yet; you can add one later via Install Relay."
          />
          <Input
            label="Relay Token (optional)"
            type="password"
            value={newServerRelayToken}
            onChange={(e) => setNewServerRelayToken(e.target.value)}
            placeholder="..."
            disabled={addServerSubmitting}
            autoComplete="new-password"
          />
          {addServerError && (
            <div>
              <ErrorBanner message={addServerError} />
            </div>
          )}
          <div className="flex gap-2 justify-end pt-1">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setAddServerOpen(false);
                resetAddServerForm();
              }}
              disabled={addServerSubmitting}
            >
              Cancel
            </Button>
            <Button type="submit" loading={addServerSubmitting}>
              Add
            </Button>
          </div>
        </form>
      </Modal>

      {/* Log viewer modal */}
      <Modal
        open={!!logDeploy}
        onClose={() => setLogDeploy(null)}
        title={logDeploy ? `${logDeploy.app} on ${logDeploy.server}` : "Deploy Log"}
      >
        {logDeploy && (
          <>
            <div className="flex items-center gap-2 mb-4">
              <Badge variant={statusBadge[logDeploy.status] || "neutral"} dot>{logDeploy.status}</Badge>
              <span className="text-xs text-content-tertiary">{new Date(logDeploy.createdAt).toLocaleString()}</span>
            </div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs text-content-tertiary font-medium uppercase tracking-wider">Log output</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void handleCopyLog()}
                disabled={!logContent || logLoading}
                className="gap-1 text-content-secondary"
              >
                <Icon name="copy" size={14} />
                Copy
              </Button>
            </div>
            <div className="bg-surface-primary border border-stroke-default rounded-button p-3 max-h-80 overflow-y-auto">
              {logLoading ? (
                <div className="space-y-2">
                  <SkeletonBox className="h-3 w-full" />
                  <SkeletonBox className="h-3 w-3/4" />
                  <SkeletonBox className="h-3 w-5/6" />
                </div>
              ) : (
                <pre className="text-xs text-content-secondary font-mono whitespace-pre-wrap wrap-break-word">{logContent}</pre>
              )}
            </div>
          </>
        )}
      </Modal>
    </>
  );
}

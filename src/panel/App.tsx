import {
  useAtom,
  useAtomMount,
  useAtomRefresh,
  useAtomSet,
  useAtomValue,
} from "@effect/atom-react";
import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  Edit02Icon,
  Settings02Icon,
  StopIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Exit, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  WINDOW_LABELS,
  WINDOW_MINUTES,
  type CdpMode,
  type TabReach,
  type WindowMinutes,
} from "../contracts/access.ts";
import type { ActivityEntry } from "../contracts/activity.ts";
import { BRIDGE_MCP_PATH } from "../contracts/protocol.ts";
import type { ExtensionStatus } from "../contracts/rpc.ts";
import { DEFAULT_GROUP_TITLE } from "../contracts/settings.ts";
import { normalizeHosts, tabReachFrom } from "../implementation/access-policy.ts";
import { agentMcpUrl, executorOrigin, hostLabel, shortHost } from "../implementation/key-help.ts";
import { Alert } from "../ui/components/alert.tsx";
import { Brand } from "../ui/components/brand.tsx";
import { Button } from "../ui/components/button.tsx";
import { Input } from "../ui/components/input.tsx";
import { SegmentedControl } from "../ui/components/segmented.tsx";
import { cn } from "../ui/lib/utils.ts";
import { AgentControl } from "./AgentControl.tsx";
import { deriveGlance, type ExtensionAtoms } from "./atoms.ts";
import { BrowserSettingsForm } from "./BrowserSettingsForm.tsx";
import { ConnectCard } from "./ConnectCard.tsx";
import { SessionSyncCard } from "./SessionSyncCard.tsx";

const CDP_OPTIONS: ReadonlyArray<{ readonly value: CdpMode; readonly label: string }> = [
  { value: "off", label: "Off" },
  { value: "session", label: "For a while" },
  { value: "always", label: "Always" },
];

const TAB_REACH_OPTIONS: ReadonlyArray<{ readonly value: TabReach; readonly label: string }> = [
  { value: "group", label: "Agent tabs" },
  { value: "session", label: "For a while" },
  { value: "always", label: "Always" },
];

const WINDOW_OPTIONS = WINDOW_MINUTES.map((value) => ({
  value: String(value),
  label: WINDOW_LABELS[value],
}));

function formatRelativeAge(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

function formatRemaining(expiresAt: number, now: number): string {
  const mins = Math.max(1, Math.ceil((expiresAt - now) / 60_000));
  const until = new Date(expiresAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `Allowed until ${until} · ${mins} min left`;
}

function cdpDescription(mode: CdpMode): string {
  if (mode === "always") return "Always on. Chrome shows a bar while an agent uses them.";
  if (mode === "session") return "Page scripts, console and network, only for a set time.";
  return "Off. Agents can still open pages, click and type.";
}

function tabsDescription(reach: TabReach, groupedCount: number): string {
  if (reach === "always") return "Agents can use every tab.";
  if (reach === "session") return "Agents can use every tab, only for a set time.";
  return groupedCount === 0
    ? "Agents open their own tabs, or you add yours."
    : "Agents can only use the tabs in their group.";
}

/** A long address that may wrap, but only after a separator, never inside a word. */
function Breakable({ text, after }: { readonly text: string; readonly after: "/" | "." }) {
  const parts = text.split(after);
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={`${index}-${part}`}>
          {index > 0 && (
            <>
              {after}
              <wbr />
            </>
          )}
          {part}
        </Fragment>
      ))}
    </>
  );
}

export function PanelApp({
  atoms,
  autoBoot = true,
}: {
  readonly atoms: ExtensionAtoms;
  readonly autoBoot?: boolean | undefined;
}) {
  useAtomMount(atoms.subscribeStorageAtom);
  const statusResult = useAtomValue(atoms.statusAtom);
  const refreshStatus = useAtomRefresh(atoms.statusAtom);

  const [connectResult, runConnect] = useAtom(atoms.connectAtom, { mode: "promiseExit" });
  const [disconnectResult, runDisconnect] = useAtom(atoms.disconnectAtom, { mode: "promiseExit" });
  const saveSettings = useAtomSet(atoms.saveSettingsAtom);
  const saveSettingsAsync = useAtomSet(atoms.saveSettingsAtom, { mode: "promiseExit" });
  const [startSessionResult, runStartSession] = useAtom(atoms.startSessionAtom);
  const [endSessionResult, runEndSession] = useAtom(atoms.endSessionAtom);
  const openAgentTab = useAtomSet(atoms.openAgentTabAtom);
  const removeAgentTab = useAtomSet(atoms.removeAgentTabAtom);
  const removeActivity = useAtomSet(atoms.removeActivityAtom);
  const clearActivity = useAtomSet(atoms.clearActivityAtom);

  const status: ExtensionStatus | undefined = Option.getOrUndefined(
    AsyncResult.value(statusResult),
  );
  const connecting = AsyncResult.isWaiting(connectResult);
  const disconnecting = AsyncResult.isWaiting(disconnectResult);

  const [editing, setEditing] = useState(false);
  const closeEdit = useCallback(() => setEditing(false), []);
  const [hostInput, setHostInput] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [now, setNow] = useState(() => Date.now());
  const bootedRef = useRef(false);
  const claimBoot = useCallback(() => {
    const first = !bootedRef.current;
    bootedRef.current = true;
    return first;
  }, []);
  const statusFailed = AsyncResult.isFailure(statusResult) && status === undefined;

  const settings = status?.settings;
  const channel = status?.channel;
  const deviceSignIn = status?.deviceSignIn ?? null;
  const deviceSignInActive =
    deviceSignIn?.status === "pending" || deviceSignIn?.status === "verifying";
  const live = Boolean(channel?.mode === "reverse" && channel.running && settings?.hasCredential);
  const allowedHosts = settings?.allowedHosts ?? [];
  const controlExpiresAt = status?.controlSession?.expiresAt ?? null;
  const sessionRunning = Boolean(controlExpiresAt && controlExpiresAt > now);

  useEffect(() => {
    const id = setInterval(() => {
      setNow(Date.now());
      refreshStatus();
    }, 15_000);
    return () => clearInterval(id);
  }, [refreshStatus]);

  useEffect(() => {
    if (!deviceSignInActive) return;
    const id = setInterval(() => {
      refreshStatus();
    }, 1_500);
    return () => clearInterval(id);
  }, [deviceSignInActive, refreshStatus]);

  useEffect(() => {
    if (!controlExpiresAt) return;
    const remaining = controlExpiresAt - Date.now();
    if (remaining <= 0) return;
    const tick = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= controlExpiresAt) {
        refreshStatus();
      }
    }, 10_000);
    const expiry = setTimeout(() => {
      setNow(Date.now());
      refreshStatus();
    }, remaining + 50);
    return () => {
      clearInterval(tick);
      clearTimeout(expiry);
    };
  }, [controlExpiresAt, refreshStatus]);

  const glance = deriveGlance(status);

  const cdpMode: CdpMode = settings?.cdpMode ?? "off";
  const tabReach: TabReach = tabReachFrom(settings);
  const sessionMinutes: WindowMinutes = WINDOW_MINUTES.includes(
    Number(settings?.sessionMinutes) as WindowMinutes,
  )
    ? (Number(settings?.sessionMinutes) as WindowMinutes)
    : 30;
  const showWindowInTabs = tabReach === "session" && cdpMode !== "session";
  const showWindowInCdp = cdpMode === "session" && tabReach !== "session";
  const showWindowShared = tabReach === "session" && cdpMode === "session";
  const wideOpen = cdpMode === "always" && tabReach === "always";
  const allTabsReachable = tabReach === "always" || (tabReach === "session" && sessionRunning);

  const origin = executorOrigin(settings?.executorUrl);
  const groupTitle = settings?.groupTitle || DEFAULT_GROUP_TITLE;

  const connection = channel?.connection || settings?.connectionName || "desktop";
  const displayAddress = channel?.address || "";
  const mcpEndpoint = agentMcpUrl(settings?.executorUrl);
  const fullServerHost = hostLabel(settings?.executorUrl);
  const shortServerHost = shortHost(settings?.executorUrl);
  const activityList: readonly ActivityEntry[] = status?.activity ?? [];
  const latestActivity = channel?.activeUse?.summary || activityList[0]?.summary || "Idle";

  const handleRetryConnection = async () => {
    const saved = settings?.executorUrl?.trim();
    if (saved && settings?.hasCredential) {
      await runConnect({ executorUrl: saved });
      return;
    }
    refreshStatus();
  };

  const handleCopyAgentInfo = async () => {
    if (!mcpEndpoint || !connection) return;
    try {
      await navigator.clipboard.writeText(
        `Use the browser MCP at ${mcpEndpoint} with connection "${connection}" (for example: tabs.list with {"connection": "${connection}"}).`,
      );
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    setTimeout(() => setCopyState("idle"), 1500);
  };

  const handleStartRename = () => {
    setRenameDraft(settings?.connectionLabel || connection);
    setRenameError("");
    setRenaming(true);
  };

  const handleSaveRename = async () => {
    if (savingRename) return;
    setSavingRename(true);
    setRenameError("");
    const exit = await saveSettingsAsync({ connectionLabel: renameDraft.trim() });
    setSavingRename(false);
    if (Exit.isSuccess(exit)) {
      setRenaming(false);
    } else {
      setRenameError("Could not rename browser.");
    }
  };

  const addAllowedHosts = (raw: string) => {
    const additions = normalizeHosts(raw);
    if (additions.length === 0) return;
    const merged = [...new Set([...allowedHosts, ...additions])];
    setHostInput("");
    saveSettings({ allowedHosts: merged });
  };

  const removeAllowedHost = (hostToRemove: string) => {
    const next = allowedHosts.filter((host) => host !== hostToRemove);
    saveSettings({ allowedHosts: next });
  };

  const renderWindowControls = (label: string, inline: boolean) => (
    <div className={cn("flex flex-col gap-2.5", inline ? "mt-1" : "border-t border-border pt-3.5")}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <SegmentedControl
        name="sessionMinutes"
        ariaLabel="How long"
        value={String(sessionMinutes)}
        options={WINDOW_OPTIONS}
        compact
        onChange={(next) => saveSettings({ sessionMinutes: Number(next) })}
      />
      <div className="flex items-center justify-between gap-2 pt-0.5 text-xs">
        <span
          id="sessionStatus"
          className={cn(sessionRunning ? "font-medium text-warning" : "text-muted-foreground")}
        >
          {sessionRunning && status?.controlSession
            ? formatRemaining(status.controlSession.expiresAt, now)
            : "Not allowed right now"}
        </span>
        {sessionRunning ? (
          <Button
            type="button"
            id="btnEndSession"
            variant="outline"
            size="xs"
            loading={AsyncResult.isWaiting(endSessionResult)}
            onClick={() => runEndSession()}
          >
            <HugeiconsIcon icon={StopIcon} size={12} strokeWidth={2} aria-hidden />
            Stop
          </Button>
        ) : (
          <Button
            type="button"
            id="btnStartSession"
            variant="outline"
            size="xs"
            loading={AsyncResult.isWaiting(startSessionResult)}
            onClick={() => runStartSession()}
          >
            Allow {WINDOW_LABELS[sessionMinutes]}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <main className="mx-auto flex min-h-full w-full max-w-[440px] flex-col gap-3 px-3 py-3.5">
      <header className="flex items-center justify-between gap-2 px-1">
        <Brand />
        <Button
          type="button"
          variant={showSettings ? "secondary" : "ghost"}
          size="icon"
          aria-label={showSettings ? "Close settings" : "Settings"}
          aria-expanded={showSettings}
          title={showSettings ? "Close settings" : "Settings"}
          onClick={() => setShowSettings((open) => !open)}
        >
          <HugeiconsIcon
            icon={showSettings ? Cancel01Icon : Settings02Icon}
            size={17}
            strokeWidth={1.8}
            aria-hidden
          />
        </Button>
      </header>

      {showSettings && <BrowserSettingsForm atoms={atoms} settings={settings} />}

      {live && channel && settings && (
        <AgentControl
          atoms={atoms}
          channel={channel}
          paused={settings.agentsPaused}
          problem={status?.pauseProblem}
        />
      )}

      <section aria-label="Connection status" className="flex flex-col gap-2">
        {statusFailed ? (
          <div className="flex flex-col gap-3 rounded-lg border border-destructive/35 bg-card p-3.5">
            <p role="alert" className="text-xs text-destructive">
              Could not reach the extension background worker.
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => refreshStatus()}>
              Retry
            </Button>
          </div>
        ) : live && !editing ? (
          <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-3.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                {renaming ? (
                  <div className="flex flex-col gap-1">
                    <form
                      className="flex items-center gap-1.5"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void handleSaveRename();
                      }}
                    >
                      <Input
                        aria-label="Browser name"
                        type="text"
                        placeholder="Automatic"
                        autoComplete="off"
                        autoFocus
                        className="h-8 text-sm font-medium"
                        value={renameDraft}
                        onChange={(event) => {
                          setRenameDraft(event.target.value);
                          setRenameError("");
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            event.preventDefault();
                            setRenameError("");
                            setRenaming(false);
                          }
                        }}
                      />
                      <Button
                        type="submit"
                        variant="outline"
                        size="icon-xs"
                        className="size-8 shrink-0"
                        aria-label="Save browser name"
                        loading={savingRename}
                      >
                        <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2} aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="size-8 shrink-0 text-muted-foreground"
                        aria-label="Cancel rename"
                        onClick={() => {
                          setRenameError("");
                          setRenaming(false);
                        }}
                      >
                        <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={2} aria-hidden />
                      </Button>
                    </form>
                    {renameError && (
                      <p role="alert" className="text-[11px] text-destructive">
                        {renameError}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      id="callName"
                      title="Click to rename this browser"
                      onClick={handleStartRename}
                      className="min-w-0 truncate text-left text-lg leading-tight font-semibold tracking-[-0.02em] hover:opacity-80"
                    >
                      {connection}
                    </button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Rename browser"
                      title="Rename browser"
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                      onClick={handleStartRename}
                    >
                      <HugeiconsIcon icon={Edit02Icon} size={13} strokeWidth={1.8} aria-hidden />
                    </Button>
                  </div>
                )}
                <p
                  id="glance"
                  role="status"
                  data-state={glance.state}
                  className="mt-1 inline-flex items-center gap-1.5 text-xs font-medium text-live"
                >
                  <span className="size-2 rounded-full bg-live" aria-hidden />
                  <span>{glance.text}</span>
                  {settings?.authMethod === "api-key" && (
                    <>
                      <span className="text-muted-foreground" aria-hidden>
                        ·
                      </span>
                      <span className="font-normal text-muted-foreground">API key</span>
                    </>
                  )}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-muted-foreground hover:text-foreground"
                onClick={() => setEditing(true)}
              >
                Edit
              </Button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5 text-xs text-muted-foreground">
              {origin ? (
                <a
                  id="serverLine"
                  href={`${origin}/browsers`}
                  target="_blank"
                  rel="noreferrer"
                  title={`Open ${fullServerHost}`}
                  className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-muted-foreground hover:text-foreground"
                >
                  <span className="truncate">{shortServerHost}</span>
                  <HugeiconsIcon
                    icon={ArrowUpRight01Icon}
                    size={11}
                    strokeWidth={2}
                    className="shrink-0 opacity-70"
                    aria-hidden
                  />
                </a>
              ) : (
                <span id="serverLine" title={fullServerHost} className="truncate font-mono">
                  {shortServerHost}
                </span>
              )}
              <span>
                {allTabsReachable
                  ? "All Chrome tabs"
                  : `${status?.tabs.length ?? 0} ${(status?.tabs.length ?? 0) === 1 ? "tab" : "tabs"} in ${groupTitle}`}
              </span>
            </div>
          </div>
        ) : (
          <ConnectCard
            atoms={atoms}
            status={status}
            live={live}
            claimBoot={claimBoot}
            autoBoot={autoBoot}
            onClose={closeEdit}
          />
        )}
      </section>

      {live && !editing && settings && (
        <SessionSyncCard
          atoms={atoms}
          settings={settings}
          receipts={status?.receiptsByWorkspace}
          // A status that could not be read says nothing of what is chosen now.
          choice={AsyncResult.isSuccess(statusResult) ? status?.chosenSites : undefined}
          activeUrl={status?.activeTab?.url}
        />
      )}

      {live && (
        <section
          aria-label="Access controls"
          className="flex flex-col gap-4 rounded-lg border border-border bg-card p-3.5"
        >
          <div className="flex flex-col gap-2">
            <h2 className="text-xs font-medium text-foreground">Tabs</h2>
            <p className="text-xs text-muted-foreground">
              {tabsDescription(
                tabReach,
                (status?.tabs ?? []).filter((tab) => /^https?:/i.test(tab.url)).length,
              )}
            </p>
            <SegmentedControl
              name="tabReach"
              ariaLabel="Tabs"
              value={tabReach}
              options={TAB_REACH_OPTIONS}
              onChange={(next) =>
                saveSettings(
                  next === "group"
                    ? { accessMode: "limited", fullAccess: "session" }
                    : { accessMode: "full", fullAccess: next === "always" ? "always" : "session" },
                )
              }
            />

            {tabReach === "group" &&
              (status?.activeTab?.inGroup ? (
                <div className="mt-0.5 flex h-7 items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/30 px-2.5 text-xs">
                  <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
                    <HugeiconsIcon
                      icon={Tick02Icon}
                      size={13}
                      strokeWidth={2}
                      className="shrink-0 text-live"
                      aria-hidden
                    />
                    <span className="truncate">Current tab is in {groupTitle}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => removeAgentTab(status.activeTab?.id)}
                    className="shrink-0 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                  >
                    Remove
                  </button>
                </div>
              ) : status?.activeTab && !status.activeTab.canAdd ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled
                  className="mt-0.5 w-full"
                >
                  {status.activeTab.reason || "Open a website tab to add it"}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-0.5 w-full"
                  onClick={() => openAgentTab({ mode: "current" })}
                >
                  <HugeiconsIcon icon={Add01Icon} size={13} strokeWidth={2} aria-hidden />
                  Add current tab to {groupTitle}
                </Button>
              ))}

            {tabReach === "group" && (
              <div className="mt-1 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="allowedHosts" className="text-xs text-muted-foreground">
                    Sites agents may open
                  </label>
                  {allowedHosts.length > 1 && (
                    <button
                      type="button"
                      onClick={() => saveSettings({ allowedHosts: [] })}
                      className="text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      Clear all
                    </button>
                  )}
                </div>
                <Input
                  id="allowedHosts"
                  type="text"
                  placeholder={
                    allowedHosts.length > 0
                      ? "Add another domain…"
                      : "Any site. Type a domain to limit it."
                  }
                  autoComplete="off"
                  spellCheck={false}
                  value={hostInput}
                  onChange={(event) => setHostInput(event.target.value)}
                  onBlur={(event) => addAllowedHosts(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addAllowedHosts(event.currentTarget.value);
                    }
                  }}
                />
                {allowedHosts.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {allowedHosts.map((host) => (
                      <span
                        key={host}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground"
                      >
                        <span>{host}</span>
                        <button
                          type="button"
                          aria-label={`Remove ${host}`}
                          onClick={() => removeAllowedHost(host)}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          <HugeiconsIcon
                            icon={Cancel01Icon}
                            size={11}
                            strokeWidth={2}
                            aria-hidden
                          />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
            {showWindowInTabs && renderWindowControls("How long to allow it", true)}
          </div>

          <div className="flex flex-col gap-2 border-t border-border pt-3.5">
            <h2 className="text-xs font-medium text-foreground">Developer tools</h2>
            <p className="text-xs text-muted-foreground">{cdpDescription(cdpMode)}</p>
            {wideOpen && (
              <Alert id="wideOpen" variant="warning">
                <HugeiconsIcon
                  icon={Alert02Icon}
                  size={15}
                  strokeWidth={2}
                  className="mt-0.5 shrink-0"
                  aria-hidden
                />
                <span>
                  Anyone with this server&apos;s key can run JavaScript in every tab. Choose “For a
                  while” when you can.
                </span>
              </Alert>
            )}
            <SegmentedControl
              name="cdpMode"
              ariaLabel="Developer tools"
              value={cdpMode}
              options={CDP_OPTIONS}
              onChange={(next) =>
                saveSettings({
                  cdpMode: next,
                  advancedMode: next !== "off",
                })
              }
            />
            {showWindowInCdp && renderWindowControls("How long to allow it", true)}
          </div>

          <label className="flex items-start gap-2 border-t border-border pt-3.5 text-xs text-foreground">
            <input
              type="checkbox"
              className="mt-0.5 accent-primary"
              checked={settings?.allowSensitiveScreenshots ?? false}
              onChange={(event) =>
                saveSettings({ allowSensitiveScreenshots: event.target.checked })
              }
            />
            <span>
              Allow sensitive screenshots and PDFs
              <span className="block text-muted-foreground">
                Pages with a password in use, and sites excluded from sync. Tank&apos;s own pages
                are never captured or printed.
              </span>
            </span>
          </label>

          {showWindowShared && renderWindowControls("How long to allow both", false)}
        </section>
      )}

      {live && displayAddress && (
        <details id="advanced" className="group rounded-lg border border-border bg-card">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-foreground select-none [&::-webkit-details-marker]:hidden">
            <span>Connection details</span>
            <HugeiconsIcon
              icon={ArrowDown01Icon}
              size={14}
              strokeWidth={1.8}
              className="text-muted-foreground transition-transform group-open:rotate-180"
              aria-hidden
            />
          </summary>
          <div className="flex flex-col gap-3 border-t border-border px-3.5 py-3">
            {displayAddress && (
              <div
                id="addressRow"
                className="flex flex-col gap-2.5 rounded-md border border-border bg-muted p-3 text-xs"
              >
                <dl className="flex flex-col gap-2">
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-[11px] text-muted-foreground">Endpoint</dt>
                    <dd className="font-mono text-[11px] leading-relaxed text-foreground">
                      <code>
                        <Breakable text={mcpEndpoint || BRIDGE_MCP_PATH} after="/" />
                      </code>
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-[11px] text-muted-foreground">Connection</dt>
                    <dd className="font-mono text-[11px] text-foreground">
                      <code>{connection}</code>
                    </dd>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    <dt className="text-[11px] text-muted-foreground">Shown as</dt>
                    <dd className="font-mono text-[11px] leading-relaxed text-foreground">
                      <code>
                        <Breakable text={displayAddress} after="." />
                      </code>
                    </dd>
                  </div>
                </dl>
                <Button
                  type="button"
                  id="btnCopyAddress"
                  variant="outline"
                  size="xs"
                  className="self-start"
                  onClick={() => void handleCopyAgentInfo()}
                >
                  <HugeiconsIcon
                    icon={copyState === "copied" ? Tick02Icon : Copy01Icon}
                    size={12}
                    strokeWidth={2}
                    aria-hidden
                  />
                  <span>
                    {copyState === "copied"
                      ? "Copied"
                      : copyState === "failed"
                        ? "Could not copy"
                        : "Copy for an agent"}
                  </span>
                </Button>
              </div>
            )}
          </div>
        </details>
      )}

      {(live || activityList.length > 0) && (
        <details className="group rounded-lg border border-border bg-card">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-xs select-none [&::-webkit-details-marker]:hidden">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="shrink-0 font-medium text-foreground">Activity</span>
              <span className="text-muted-foreground" aria-hidden>
                ·
              </span>
              <span className="truncate text-muted-foreground" id="activityLine">
                {latestActivity}
              </span>
            </div>
            <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
              {activityList.length > 0 && (
                <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[11px]">
                  {activityList.length}
                </span>
              )}
              <HugeiconsIcon
                icon={ArrowDown01Icon}
                size={14}
                strokeWidth={1.8}
                className="transition-transform group-open:rotate-180"
                aria-hidden
              />
            </span>
          </summary>
          <div className="border-t border-border px-3.5 py-2.5">
            {activityList.length === 0 ? (
              <p className="text-xs text-muted-foreground">No recent activity yet.</p>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Recent events</span>
                  <button
                    type="button"
                    onClick={() => clearActivity()}
                    className="hover:text-foreground"
                  >
                    Clear all
                  </button>
                </div>
                <ul className="flex max-h-48 flex-col divide-y divide-border overflow-y-auto">
                  {activityList.slice(0, 20).map((entry) => (
                    <li
                      key={entry.id}
                      className="flex items-start justify-between gap-2 py-2 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="flex items-center gap-1.5 text-xs text-foreground">
                          {entry.outcome && (
                            <span
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                entry.outcome === "ok" ? "bg-live" : "bg-destructive",
                              )}
                              aria-hidden
                            />
                          )}
                          <span className="truncate">{entry.summary || entry.message}</span>
                        </p>
                        {(entry.detail || entry.error) && (
                          <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                            {entry.error || entry.detail}
                          </p>
                        )}
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          {entry.actor ? `${entry.actor} · ` : ""}
                          {formatRelativeAge(entry.t, now)}
                        </p>
                      </div>
                      <button
                        type="button"
                        aria-label={`Remove ${entry.summary || entry.message}`}
                        onClick={() => removeActivity(entry.id)}
                        className="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
                      >
                        <HugeiconsIcon
                          icon={Delete02Icon}
                          size={12}
                          strokeWidth={1.8}
                          aria-hidden
                        />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </details>
      )}

      <footer className="mt-auto flex items-center justify-between px-1 pt-1 text-xs text-muted-foreground">
        <span id="versionLabel" className="font-mono">
          {status?.manifestVersion ?? ""}
        </span>
        {live && !editing ? (
          <button
            type="button"
            id="btnDisconnect"
            disabled={disconnecting}
            onClick={() => void runDisconnect()}
            className="hover:text-destructive disabled:opacity-50"
          >
            {disconnecting ? "Disconnecting…" : "Disconnect"}
          </button>
        ) : (
          !live &&
          settings?.executorUrl &&
          settings?.hasCredential && (
            <button
              type="button"
              id="btnRetry"
              disabled={connecting}
              onClick={() => void handleRetryConnection()}
              className="hover:text-foreground disabled:opacity-50"
            >
              {connecting ? "Connecting…" : "Retry connection"}
            </button>
          )
        )}
      </footer>
    </main>
  );
}

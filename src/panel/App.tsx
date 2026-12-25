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
  Search01Icon,
  Settings02Icon,
  StopIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Exit, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Fragment, useEffect, useRef, useState } from "react";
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
import { normalizeHosts, tabReachFrom } from "../implementation/access-policy.ts";
import {
  agentMcpUrl,
  executorOrigin,
  hostLabel,
  keyHandoff,
  keyHelpLine,
  shortHost,
  tokensUrl,
} from "../implementation/key-help.ts";
import { Alert } from "../ui/components/alert.tsx";
import { Button } from "../ui/components/button.tsx";
import { Input } from "../ui/components/input.tsx";
import { SegmentedControl } from "../ui/components/segmented.tsx";
import { Spinner } from "../ui/components/spinner.tsx";
import { cn } from "../ui/lib/utils.ts";
import { deriveGlance, type ExtensionAtoms } from "./atoms.ts";
import { SessionSyncCard } from "./SessionSyncCard.tsx";

const CDP_OPTIONS: ReadonlyArray<{ readonly value: CdpMode; readonly label: string }> = [
  { value: "off", label: "Off" },
  { value: "session", label: "For a while" },
  { value: "always", label: "Always" },
];

const TAB_REACH_OPTIONS: ReadonlyArray<{ readonly value: TabReach; readonly label: string }> = [
  { value: "group", label: "This group" },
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
  if (mode === "always") return "Always on. Chrome shows its debugging bar.";
  if (mode === "session") return "Console, network, and scripts during a session.";
  return "Debugger off. Basic page actions still work.";
}

function tabsDescription(reach: TabReach, groupedCount: number): string {
  if (reach === "always") return "Every tab, always allowed.";
  if (reach === "session") return "Every tab, only during a timed session.";
  return groupedCount === 0
    ? "Agents open new tabs here automatically, or add your current tab."
    : "Agents can use tabs in this group or open new ones.";
}

function BreakableUrl({ url }: { readonly url: string }) {
  const parts = url.split("/");
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={`${index}-${part}`}>
          {index > 0 && (
            <>
              /<wbr />
            </>
          )}
          {part}
        </Fragment>
      ))}
    </>
  );
}

function CapabilityBadge({
  mode,
  label,
}: {
  readonly mode: "off" | "group" | "session" | "always";
  readonly label: string;
}) {
  return (
    <span
      data-mode={mode}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
        mode === "always"
          ? "border-live/30 bg-live-surface text-live"
          : mode === "session"
            ? "border-warning/35 bg-warning-surface text-warning"
            : "border-border bg-muted text-muted-foreground",
      )}
    >
      {label}
    </span>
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

  const [detectResult, runDetect] = useAtom(atoms.detectAtom, { mode: "promiseExit" });
  const runDiscoverOAuth = useAtomSet(atoms.discoverOAuthAtom, { mode: "promiseExit" });
  const [signInResult, runStartDeviceSignIn] = useAtom(atoms.startDeviceSignInAtom, {
    mode: "promiseExit",
  });
  const [cancelSignInResult, runCancelDeviceSignIn] = useAtom(atoms.cancelDeviceSignInAtom, {
    mode: "promiseExit",
  });
  const [connectResult, runConnect] = useAtom(atoms.connectAtom, { mode: "promiseExit" });
  const saveUrl = useAtomSet(atoms.saveUrlAtom, { mode: "promiseExit" });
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
  const detecting = AsyncResult.isWaiting(detectResult);
  const startingSignIn = AsyncResult.isWaiting(signInResult);
  const cancellingSignIn = AsyncResult.isWaiting(cancelSignInResult);
  const connecting = AsyncResult.isWaiting(connectResult);
  const disconnecting = AsyncResult.isWaiting(disconnectResult);

  const [urlInput, setUrlInput] = useState("");
  const [urlDirty, setUrlDirty] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [showApiKeyForm, setShowApiKeyForm] = useState(false);
  const [oauthOverride, setOauthOverride] = useState<{
    readonly url: string;
    readonly supported: boolean;
  } | null>(null);
  const [forceEdit, setForceEdit] = useState(false);
  const [connectHint, setConnectHint] = useState("");
  const [foundCandidates, setFoundCandidates] = useState<readonly string[]>([]);
  const [hostInput, setHostInput] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [settingsLabelDraft, setSettingsLabelDraft] = useState<string | null>(null);
  const [settingsGroupDraft, setSettingsGroupDraft] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsSaved, setSettingsSaved] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [handoffCopyState, setHandoffCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [now, setNow] = useState(() => Date.now());
  const bootedRef = useRef(false);
  const editAuthBaselineRef = useRef<string | null>(null);
  const statusFailed = AsyncResult.isFailure(statusResult) && status === undefined;

  const settings = status?.settings;
  const channel = status?.channel;
  const deviceSignIn = status?.deviceSignIn ?? null;
  const deviceSignInActive =
    deviceSignIn?.status === "pending" || deviceSignIn?.status === "verifying";
  const live = Boolean(channel?.mode === "reverse" && channel.running && settings?.hasCredential);
  const authSignature = settings
    ? `${settings.authMethod}:${settings.registeredAt}:${settings.executorUrl}`
    : "";
  const effectiveUrl = urlDirty ? urlInput : (settings?.executorUrl ?? urlInput);
  const oauthSupported =
    oauthOverride !== null && oauthOverride.url === effectiveUrl.trim()
      ? oauthOverride.supported
      : Boolean(status?.oauth.supported && !urlDirty);
  const allowedHosts = settings?.allowedHosts ?? [];
  const controlExpiresAt = status?.controlSession?.expiresAt ?? null;
  const sessionRunning = Boolean(controlExpiresAt && controlExpiresAt > now);

  useEffect(() => {
    const authReplaced =
      editAuthBaselineRef.current !== null &&
      authSignature !== "" &&
      authSignature !== editAuthBaselineRef.current;
    if (forceEdit && live && !deviceSignInActive && authReplaced) {
      editAuthBaselineRef.current = null;
      setForceEdit(false);
      setUrlDirty(false);
      setKeyInput("");
      setShowApiKeyForm(false);
      setConnectHint("");
    }
  }, [authSignature, deviceSignInActive, forceEdit, live]);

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

  useEffect(() => {
    if (!autoBoot || bootedRef.current || !status) return;
    bootedRef.current = true;
    const saved = status.settings.executorUrl;
    if (!saved) {
      void runDetect([]).then((exit) => {
        if (Exit.isSuccess(exit) && exit.value.ok && exit.value.url) {
          setUrlInput(exit.value.url);
          setUrlDirty(false);
          void saveUrl(exit.value.url);
        } else if (Exit.isSuccess(exit) && !exit.value.ok) {
          setConnectHint(exit.value.error || "Type a tailnet name, or the Executor URL.");
        }
      });
    } else if (
      status.settings.hasCredential &&
      status.channel.mode !== "reverse" &&
      !status.channel.authRejected &&
      !status.settings.authRejected &&
      status.executor.ok
    ) {
      void runConnect({ executorUrl: saved, reason: "auto" });
    }
  }, [autoBoot, runConnect, runDetect, saveUrl, status]);

  const busyLabel = detecting
    ? "Looking for Executor…"
    : startingSignIn
      ? "Starting sign-in…"
      : connecting
        ? "Connecting…"
        : undefined;
  const glance = deriveGlance(status, busyLabel);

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

  const origin = executorOrigin(effectiveUrl);
  const tokensLink = tokensUrl(effectiveUrl);
  const keyHelp = keyHelpLine(effectiveUrl);
  const showForm = !live || forceEdit;

  const connection = channel?.connection || settings?.connectionName || "desktop";
  const displayAddress = channel?.address || "";
  const mcpEndpoint = agentMcpUrl(settings?.executorUrl);
  const fullServerHost = hostLabel(settings?.executorUrl);
  const shortServerHost = shortHost(settings?.executorUrl);
  const activityList: readonly ActivityEntry[] = status?.activity ?? [];
  const latestActivity = channel?.activeUse?.summary || activityList[0]?.summary || "Idle";

  const probeOAuthForUrl = async (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) return;
    const exit = await runDiscoverOAuth(trimmed);
    if (Exit.isSuccess(exit)) {
      setOauthOverride({ url: trimmed, supported: exit.value.supported });
    }
  };

  const resolveTargetUrl = async (raw: string): Promise<string | null> => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setConnectHint("Type the Executor address first");
      return null;
    }
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    setConnectHint("Looking for Executor…");
    const detected = await runDetect([trimmed]);
    if (Exit.isSuccess(detected) && detected.value.ok && detected.value.url) {
      setUrlInput(detected.value.url);
      setUrlDirty(false);
      setFoundCandidates([]);
      return detected.value.url;
    }
    setFoundCandidates(Exit.isSuccess(detected) ? (detected.value.tried ?? []) : []);
    setConnectHint(
      Exit.isSuccess(detected) && detected.value.error
        ? detected.value.error
        : "No Executor found at that name. Try a full URL.",
    );
    return null;
  };

  const handleFind = async () => {
    setConnectHint("Looking for Executor…");
    const typed = effectiveUrl.trim();
    const saved = settings?.executorUrl ?? "";
    const exit = await runDetect(typed ? [typed] : []);
    if (Exit.isFailure(exit)) {
      setConnectHint("Could not search for Executor");
      return;
    }
    const res = exit.value;
    const keepSaved =
      Boolean(saved) && (!typed || typed === saved) && status?.executor.verdict === "unreachable";
    if (res.ok && res.url && !keepSaved) {
      setUrlInput(res.url);
      setUrlDirty(false);
      setFoundCandidates([]);
      setConnectHint(`Found ${hostLabel(res.url)}`);
      await saveUrl(res.url);
      await probeOAuthForUrl(res.url);
      const sameOrigin = Boolean(saved) && executorOrigin(res.url) === executorOrigin(saved);
      if (settings?.hasCredential && sameOrigin && !keyInput.trim()) {
        const authExit = await runConnect({
          executorUrl: res.url,
        });
        if (Exit.isSuccess(authExit) && authExit.value.ok) {
          setForceEdit(false);
          setConnectHint("");
        }
      }
      return;
    }
    setFoundCandidates(res.tried ?? []);
    setConnectHint(
      keepSaved
        ? "Saved address is offline. Pick another only if you mean to switch."
        : res.error || "No Executor found. Type the tailnet name.",
    );
  };

  const handleSignIn = async () => {
    const targetUrl = await resolveTargetUrl(effectiveUrl);
    if (!targetUrl) return;
    setConnectHint("");
    const exit = await runStartDeviceSignIn(targetUrl);
    if (Exit.isFailure(exit)) {
      setConnectHint("Could not start sign-in. Try an API key instead.");
      return;
    }
    if (!exit.value.ok) {
      setConnectHint(exit.value.error);
      setShowApiKeyForm(true);
    }
  };

  const handleCancelSignIn = async () => {
    await runCancelDeviceSignIn();
    setConnectHint("");
  };

  const handleConnect = async () => {
    const key = keyInput.trim();
    if (!effectiveUrl.trim()) {
      setConnectHint("Type the Executor address first");
      return;
    }
    if (!key && !settings?.hasCredential) {
      setConnectHint("Paste the API key");
      return;
    }

    const targetUrl = await resolveTargetUrl(effectiveUrl);
    if (!targetUrl) return;

    setConnectHint("Connecting…");
    const exit = await runConnect({
      executorUrl: targetUrl,
      executorApiKey: key || undefined,
    });
    if (Exit.isFailure(exit)) {
      setConnectHint("Could not connect");
      return;
    }
    if (exit.value.ok) {
      editAuthBaselineRef.current = null;
      setKeyInput("");
      setUrlDirty(false);
      setForceEdit(false);
      setShowApiKeyForm(false);
      setConnectHint("");
    } else {
      setConnectHint(exit.value.error || "Could not connect");
    }
  };

  const handleRetryConnection = async () => {
    const saved = settings?.executorUrl?.trim();
    if (saved && settings?.hasCredential) {
      await runConnect({ executorUrl: saved });
      return;
    }
    refreshStatus();
  };

  const handleDisconnect = async () => {
    await runDisconnect();
    editAuthBaselineRef.current = null;
    setKeyInput("");
    setShowApiKeyForm(false);
    setForceEdit(false);
    setConnectHint("");
  };

  const handleOpenEdit = () => {
    editAuthBaselineRef.current = authSignature;
    setShowApiKeyForm(false);
    setConnectHint("");
    setForceEdit(true);
  };

  const handleCancelEdit = () => {
    if (deviceSignInActive) {
      void runCancelDeviceSignIn();
    }
    editAuthBaselineRef.current = null;
    setForceEdit(false);
    setUrlDirty(false);
    setKeyInput("");
    setShowApiKeyForm(false);
    setConnectHint("");
    setFoundCandidates([]);
  };

  const handleSelectCandidate = async (candidate: string) => {
    const previousUrl = settings?.executorUrl ?? "";
    setUrlInput(candidate);
    setUrlDirty(false);
    setFoundCandidates([]);
    await saveUrl(candidate);
    await probeOAuthForUrl(candidate);
    const sameOrigin =
      Boolean(previousUrl) && executorOrigin(candidate) === executorOrigin(previousUrl);
    if ((settings?.hasCredential && sameOrigin) || keyInput.trim()) {
      const exit = await runConnect({
        executorUrl: candidate,
        executorApiKey: keyInput.trim() || undefined,
      });
      if (Exit.isSuccess(exit) && exit.value.ok) {
        setKeyInput("");
        setForceEdit(false);
        setConnectHint("");
      }
    }
  };

  const handleCopyAgentInfo = async () => {
    if (!mcpEndpoint || !connection) return;
    try {
      await navigator.clipboard.writeText(
        `Use the Executor Browser MCP at ${mcpEndpoint} with connection "${connection}" (for example: tabs.list with {"connection": "${connection}"}).`,
      );
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    setTimeout(() => setCopyState("idle"), 1500);
  };

  const handleCopyHandoff = async () => {
    const text = keyHandoff(effectiveUrl);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setHandoffCopyState("copied");
    } catch {
      setHandoffCopyState("failed");
    }
    setTimeout(() => setHandoffCopyState("idle"), 1500);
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

  const handleToggleSettings = () => {
    setShowSettings((open) => {
      if (open) {
        setSettingsLabelDraft(null);
        setSettingsGroupDraft(null);
        setSettingsSaved("");
        setSettingsError("");
      }
      return !open;
    });
  };

  const handleSaveInlineSettings = async () => {
    if (!status || savingSettings) return;
    const labelValue = (settingsLabelDraft ?? (settings?.connectionLabel || "")).trim();
    const groupValue = (settingsGroupDraft ?? (settings?.groupTitle || "Executor")).trim();
    setSavingSettings(true);
    setSettingsSaved("");
    setSettingsError("");
    const exit = await saveSettingsAsync({
      connectionLabel: labelValue,
      groupTitle: groupValue || "Executor",
    });
    setSavingSettings(false);
    if (Exit.isSuccess(exit)) {
      setSettingsLabelDraft(null);
      setSettingsGroupDraft(null);
      setSettingsSaved("Saved.");
    } else {
      setSettingsError("Could not save settings.");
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
    <main className="mx-auto flex min-h-full w-full max-w-[400px] flex-col gap-3.5 px-4 py-4">
      <header className="flex items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex items-center gap-2 font-mono text-[14px] font-medium tracking-[-0.03em]">
          <img src="./icons/icon48.png" alt="" className="size-5 rounded-[4px]" />
          <span>tank</span>
          <span className="rounded border border-border px-1.5 py-px font-sans text-[11px] font-normal text-muted-foreground">
            browser
          </span>
        </div>
        <Button
          type="button"
          variant={showSettings ? "secondary" : "ghost"}
          size="icon-xs"
          aria-label={showSettings ? "Close settings" : "Settings"}
          aria-expanded={showSettings}
          title={showSettings ? "Close settings" : "Settings"}
          onClick={handleToggleSettings}
        >
          <HugeiconsIcon
            icon={showSettings ? Cancel01Icon : Settings02Icon}
            size={15}
            strokeWidth={1.8}
            aria-hidden
          />
        </Button>
      </header>

      {showSettings && (
        <form
          aria-label="Settings"
          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSaveInlineSettings();
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-medium text-foreground">Settings</h2>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-muted-foreground hover:text-foreground"
              onClick={handleToggleSettings}
            >
              Done
            </Button>
          </div>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="inlineConnectionLabel"
              className="text-xs font-medium text-muted-foreground"
            >
              Browser name
            </label>
            <Input
              id="inlineConnectionLabel"
              type="text"
              placeholder="Auto (platform + browser)"
              autoComplete="off"
              disabled={!status}
              value={settingsLabelDraft ?? (settings?.connectionLabel || "")}
              onChange={(event) => {
                setSettingsLabelDraft(event.target.value);
                if (settingsSaved) setSettingsSaved("");
                if (settingsError) setSettingsError("");
              }}
            />
            <p className="text-[11px] text-muted-foreground">
              Leave blank to use your platform and browser automatically. Reconnects if live.
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="inlineGroupTitle" className="text-xs font-medium text-muted-foreground">
              Tab group title
            </label>
            <Input
              id="inlineGroupTitle"
              type="text"
              autoComplete="off"
              disabled={!status}
              value={settingsGroupDraft ?? (settings?.groupTitle || "Executor")}
              onChange={(event) => {
                setSettingsGroupDraft(event.target.value);
                if (settingsSaved) setSettingsSaved("");
                if (settingsError) setSettingsError("");
              }}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <Button type="submit" size="sm" disabled={!status} loading={savingSettings}>
              Save
            </Button>
            {settingsSaved && (
              <span
                role="status"
                aria-live="polite"
                className="inline-flex items-center gap-1 text-xs text-live"
              >
                <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2.2} aria-hidden />
                {settingsSaved}
              </span>
            )}
            {settingsError && (
              <span role="alert" className="text-xs text-destructive">
                {settingsError}
              </span>
            )}
          </div>
        </form>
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
        ) : live && !forceEdit ? (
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
                        placeholder="Auto (e.g. chrome-linux)"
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
                      className="min-w-0 truncate text-left text-[26px] leading-tight font-semibold tracking-[-0.04em] hover:opacity-80"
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
                onClick={handleOpenEdit}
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
                  title={`Open Executor (${fullServerHost})`}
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
                  : `${status?.tabs.length ?? 0} ${(status?.tabs.length ?? 0) === 1 ? "tab" : "tabs"} in ${settings?.groupTitle || "Executor"}`}
              </span>
            </div>

            {channel?.activeUse && (
              <div className="flex items-center gap-2 rounded-md border border-live/30 bg-live-surface px-2.5 py-1.5 text-xs text-live">
                <Spinner className="size-3.5 shrink-0 text-live" />
                <span className="truncate font-medium">{channel.activeUse.summary}</span>
              </div>
            )}
          </div>
        ) : (
          <form
            id="connectForm"
            className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleConnect();
            }}
          >
            <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
              <p
                id="glance"
                role="status"
                data-state={glance.state}
                className={cn(
                  "flex min-w-0 items-center gap-2 text-xs leading-snug font-medium",
                  glance.state === "connected" && "text-live",
                  glance.state === "attention" && "text-foreground",
                  glance.state === "checking" && "text-muted-foreground",
                  (glance.state === "offline" || glance.state === "failed") && "text-destructive",
                )}
              >
                {glance.state === "checking" ? (
                  <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      glance.state === "connected" && "bg-live",
                      glance.state === "attention" && "bg-muted-foreground/60",
                      (glance.state === "offline" || glance.state === "failed") && "bg-destructive",
                    )}
                    aria-hidden
                  />
                )}
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                  <span className="truncate">{glance.text}</span>
                  {live && settings?.authMethod && settings.authMethod !== "none" && (
                    <>
                      <span className="font-normal text-muted-foreground" aria-hidden>
                        ·
                      </span>
                      <span className="font-normal text-muted-foreground">
                        {settings.authMethod === "oauth" ? "Executor sign-in" : "API key"}
                      </span>
                    </>
                  )}
                </span>
              </p>
              {(settings?.hasCredential || (live && forceEdit)) && (
                <div className="flex shrink-0 items-center gap-1">
                  {settings?.hasCredential && (
                    <Button
                      type="button"
                      id="btnDisconnect"
                      variant="ghost"
                      size="xs"
                      disabled={disconnecting}
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => void handleDisconnect()}
                    >
                      {disconnecting ? "Disconnecting…" : "Disconnect"}
                    </Button>
                  )}
                  {live && forceEdit && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={handleCancelEdit}
                    >
                      Cancel
                    </Button>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="executorUrl" className="text-xs font-medium text-muted-foreground">
                Executor
              </label>
              <div className="flex gap-1.5">
                <Input
                  id="executorUrl"
                  type="text"
                  inputMode="url"
                  placeholder="workshop, or a full URL"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-xs"
                  value={effectiveUrl}
                  onChange={(event) => {
                    setUrlInput(event.target.value);
                    setUrlDirty(true);
                    if (connectHint) setConnectHint("");
                  }}
                  onBlur={(event) => void probeOAuthForUrl(event.target.value)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="size-9 shrink-0"
                  aria-label="Find Executor"
                  title="Find local or tailnet Executor"
                  loading={detecting}
                  onClick={() => void handleFind()}
                >
                  <HugeiconsIcon icon={Search01Icon} size={15} strokeWidth={1.8} aria-hidden />
                </Button>
              </div>
            </div>

            {foundCandidates.length > 0 && (
              <ul className="flex flex-col gap-1.5">
                {foundCandidates.slice(0, 6).map((candidate) => (
                  <li key={candidate}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="w-full justify-start font-mono text-xs"
                      onClick={() => void handleSelectCandidate(candidate)}
                    >
                      {candidate}
                    </Button>
                  </li>
                ))}
              </ul>
            )}

            {deviceSignInActive ? (
              <div
                id="deviceSignInBox"
                role="status"
                aria-live="polite"
                className="flex flex-col gap-3 rounded-md border border-border bg-muted p-3 text-xs"
              >
                {deviceSignIn?.userCode && (
                  <div className="flex flex-col items-center gap-1 rounded-md border border-border bg-background py-2.5">
                    <span className="text-[11px] text-muted-foreground">
                      Confirm this code in Executor
                    </span>
                    <span
                      id="deviceUserCode"
                      className="font-mono text-lg font-semibold tracking-[0.14em] text-foreground"
                    >
                      {deviceSignIn.userCode}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  {(deviceSignIn?.verificationUriComplete || deviceSignIn?.verificationUri) && (
                    <a
                      href={deviceSignIn.verificationUriComplete || deviceSignIn.verificationUri}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4"
                    >
                      <span>Open approval page</span>
                      <HugeiconsIcon
                        icon={ArrowUpRight01Icon}
                        size={12}
                        strokeWidth={2}
                        aria-hidden
                      />
                    </a>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    loading={cancellingSignIn}
                    onClick={() => void handleCancelSignIn()}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {oauthSupported && (
                  <div className="flex flex-col gap-1.5">
                    <Button
                      type="button"
                      id="btnSignIn"
                      loading={startingSignIn}
                      className="w-full"
                      onClick={() => void handleSignIn()}
                    >
                      {settings?.hasCredential &&
                      executorOrigin(effectiveUrl) === executorOrigin(settings.executorUrl)
                        ? settings.authMethod === "oauth"
                          ? "Sign in again"
                          : "Switch to Executor sign-in"
                        : "Sign in with Executor"}
                    </Button>
                    <p className="text-[11px] text-muted-foreground">
                      {settings?.hasCredential &&
                      executorOrigin(effectiveUrl) === executorOrigin(settings.executorUrl) &&
                      settings.authMethod === "oauth"
                        ? "Replaces the current sign-in to pick a different account or grant."
                        : "Opens a browser tab. Grant All apps access."}
                    </p>
                  </div>
                )}

                {oauthSupported ? (
                  <details
                    open={showApiKeyForm || keyInput.length > 0}
                    onToggle={(event) => setShowApiKeyForm(event.currentTarget.open)}
                    className="group border-t border-border pt-2.5"
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
                      <span>Or use an API key</span>
                      <HugeiconsIcon
                        icon={ArrowDown01Icon}
                        size={13}
                        strokeWidth={1.8}
                        className="transition-transform group-open:rotate-180"
                        aria-hidden
                      />
                    </summary>
                    <div className="mt-2.5 flex flex-col gap-3">
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor="executorApiKey"
                          className="text-xs font-medium text-muted-foreground"
                        >
                          API key
                        </label>
                        <div className="relative flex items-center">
                          <Input
                            id="executorApiKey"
                            type={showKey ? "text" : "password"}
                            placeholder={
                              settings?.hasApiKey ? "Saved. Paste to replace." : "Personal API key"
                            }
                            autoComplete="off"
                            className="pr-9"
                            value={keyInput}
                            onChange={(event) => {
                              setKeyInput(event.target.value);
                              if (connectHint) setConnectHint("");
                            }}
                          />
                          <button
                            type="button"
                            aria-label={showKey ? "Hide API key" : "Show API key"}
                            onClick={() => setShowKey((prev) => !prev)}
                            className="absolute right-2 flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                          >
                            <HugeiconsIcon
                              icon={showKey ? ViewOffIcon : ViewIcon}
                              size={14}
                              strokeWidth={1.8}
                              aria-hidden
                            />
                          </button>
                        </div>
                      </div>

                      {origin && showForm && (
                        <div
                          id="keyHelp"
                          className="flex flex-col gap-2 rounded-md border border-border bg-muted px-3 py-2.5 text-xs text-muted-foreground"
                        >
                          <p>{keyHelp}</p>
                          <div className="flex flex-wrap items-center gap-3">
                            {tokensLink && (
                              <a
                                id="keyLink"
                                href={tokensLink}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4"
                              >
                                <span>Create a key</span>
                                <HugeiconsIcon
                                  icon={ArrowUpRight01Icon}
                                  size={12}
                                  strokeWidth={2}
                                  aria-hidden
                                />
                              </a>
                            )}
                            <button
                              type="button"
                              id="btnCopyHandoff"
                              onClick={() => void handleCopyHandoff()}
                              className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                            >
                              <HugeiconsIcon
                                icon={handoffCopyState === "copied" ? Tick02Icon : Copy01Icon}
                                size={12}
                                strokeWidth={1.8}
                                aria-hidden
                              />
                              <span>
                                {handoffCopyState === "copied"
                                  ? "Copied"
                                  : handoffCopyState === "failed"
                                    ? "Could not copy"
                                    : "Copy instructions"}
                              </span>
                            </button>
                          </div>
                        </div>
                      )}

                      <Button
                        type="submit"
                        id="btnConnect"
                        variant="outline"
                        loading={connecting}
                        className="w-full"
                      >
                        Connect with key
                      </Button>
                    </div>
                  </details>
                ) : (
                  <>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor="executorApiKey"
                        className="text-xs font-medium text-muted-foreground"
                      >
                        API key
                      </label>
                      <div className="relative flex items-center">
                        <Input
                          id="executorApiKey"
                          type={showKey ? "text" : "password"}
                          placeholder={
                            settings?.hasApiKey
                              ? "Saved. Paste to replace."
                              : tokensLink
                                ? "Personal API key"
                                : "Server API key"
                          }
                          autoComplete="off"
                          className="pr-9"
                          value={keyInput}
                          onChange={(event) => {
                            setKeyInput(event.target.value);
                            if (connectHint) setConnectHint("");
                          }}
                        />
                        <button
                          type="button"
                          aria-label={showKey ? "Hide API key" : "Show API key"}
                          onClick={() => setShowKey((prev) => !prev)}
                          className="absolute right-2 flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                        >
                          <HugeiconsIcon
                            icon={showKey ? ViewOffIcon : ViewIcon}
                            size={14}
                            strokeWidth={1.8}
                            aria-hidden
                          />
                        </button>
                      </div>
                    </div>

                    {origin && showForm && (
                      <div
                        id="keyHelp"
                        className="flex flex-col gap-2 rounded-md border border-border bg-muted px-3 py-2.5 text-xs text-muted-foreground"
                      >
                        <p>{keyHelp}</p>
                        <div className="flex flex-wrap items-center gap-3">
                          {tokensLink && (
                            <a
                              id="keyLink"
                              href={tokensLink}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4"
                            >
                              <span>Create a key</span>
                              <HugeiconsIcon
                                icon={ArrowUpRight01Icon}
                                size={12}
                                strokeWidth={2}
                                aria-hidden
                              />
                            </a>
                          )}
                          <button
                            type="button"
                            id="btnCopyHandoff"
                            onClick={() => void handleCopyHandoff()}
                            className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                          >
                            <HugeiconsIcon
                              icon={handoffCopyState === "copied" ? Tick02Icon : Copy01Icon}
                              size={12}
                              strokeWidth={1.8}
                              aria-hidden
                            />
                            <span>
                              {handoffCopyState === "copied"
                                ? "Copied"
                                : handoffCopyState === "failed"
                                  ? "Could not copy"
                                  : "Copy instructions"}
                            </span>
                          </button>
                        </div>
                      </div>
                    )}

                    <Button type="submit" id="btnConnect" loading={connecting} className="w-full">
                      Connect
                    </Button>
                  </>
                )}
              </>
            )}

            {(connectHint || (deviceSignIn?.status === "error" && deviceSignIn.error)) && (
              <p
                id="connectHint"
                role="status"
                aria-live="polite"
                className={cn(
                  "text-xs",
                  deviceSignIn?.status === "error" && !connectHint
                    ? "text-destructive"
                    : "text-muted-foreground",
                )}
              >
                {connectHint || deviceSignIn?.error}
              </p>
            )}
          </form>
        )}
      </section>

      {live && !forceEdit && settings && (
        <SessionSyncCard atoms={atoms} settings={settings} receipts={status?.receiptsByWorkspace} />
      )}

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
                    className="shrink-0 text-emerald-500"
                    aria-hidden
                  />
                  <span className="truncate">
                    Current tab is in {settings?.groupTitle || "Executor"}
                  </span>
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
              <Button type="button" variant="outline" size="sm" disabled className="mt-0.5 w-full">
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
                Add current tab to {settings?.groupTitle || "Executor"}
              </Button>
            ))}

          {tabReach === "group" && (
            <div className="mt-1 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="allowedHosts" className="text-xs text-muted-foreground">
                  Sites in the group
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
                    : "Any site (type a domain to restrict)"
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
                        <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={2} aria-hidden />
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
          <h2 className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <span>Developer tools</span>
            <span className="rounded border border-border bg-muted px-1 py-px font-mono text-[10px] tracking-wider text-muted-foreground">
              CDP
            </span>
          </h2>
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
                Always on for every tab. Anyone with this server&apos;s key can run JavaScript in
                every tab.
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
            className="mt-0.5 accent-foreground"
            checked={settings?.allowSensitiveScreenshots ?? false}
            onChange={(event) => saveSettings({ allowSensitiveScreenshots: event.target.checked })}
          />
          <span>
            Allow sensitive screenshots
            <span className="block text-muted-foreground">
              Pages with a password field in use, and excluded sites. Never the paired server, or a
              page that can&apos;t be checked in full.
            </span>
          </span>
        </label>

        {showWindowShared && renderWindowControls("How long to allow both", false)}
      </section>

      {live && (
        <details id="advanced" className="group rounded-lg border border-border bg-card">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-foreground select-none [&::-webkit-details-marker]:hidden">
            <span>What agents can do</span>
            <HugeiconsIcon
              icon={ArrowDown01Icon}
              size={14}
              strokeWidth={1.8}
              className="text-muted-foreground transition-transform group-open:rotate-180"
              aria-hidden
            />
          </summary>
          <div className="flex flex-col gap-3 border-t border-border px-3.5 py-3">
            <ul className="flex flex-col gap-2">
              <li className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">Open pages, click, and type</span>
                <CapabilityBadge
                  mode={tabReach === "group" ? "group" : tabReach}
                  label={
                    tabReach === "always"
                      ? "Always"
                      : tabReach === "session"
                        ? "For a while"
                        : "This group"
                  }
                />
              </li>
              <li className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">Page scripts, console, and network</span>
                <CapabilityBadge
                  mode={cdpMode}
                  label={
                    cdpMode === "always" ? "Always" : cdpMode === "session" ? "For a while" : "Off"
                  }
                />
              </li>
            </ul>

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
                        <BreakableUrl url={mcpEndpoint || BRIDGE_MCP_PATH} />
                      </code>
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-[11px] text-muted-foreground">Connection</dt>
                    <dd className="font-mono text-[11px] text-foreground">
                      <code>{connection}</code>
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-[11px] text-muted-foreground">Shown as</dt>
                    <dd className="truncate font-mono text-[11px] text-foreground">
                      <code>{displayAddress}</code>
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
              <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[10px]">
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
                      <HugeiconsIcon icon={Delete02Icon} size={12} strokeWidth={1.8} aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </details>

      <footer className="mt-auto flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
        <span id="versionLabel" className="font-mono">
          {status?.manifestVersion ?? ""}
        </span>
        {live && !forceEdit ? (
          <button
            type="button"
            id="btnDisconnect"
            disabled={disconnecting}
            onClick={() => void handleDisconnect()}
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

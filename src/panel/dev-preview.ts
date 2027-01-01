import { Effect, Layer, Match } from "effect";
import { version } from "../../package.json";
import { BROWSER_TOOL_NAMES } from "../contracts/protocol.ts";
import { DEFAULT_GROUP_TITLE } from "../contracts/settings.ts";
import type { ExtensionStatus, RuntimeRequest, RuntimeResponses } from "../contracts/rpc.ts";
import {
  SESSION_SYNC_DEFAULTS,
  type SyncBinding,
  type SyncChoice,
  type SyncReceipt,
  type SyncSite,
  type SyncedSite,
} from "../contracts/session-sync.ts";
import {
  applySessionSyncPatch,
  meetsHardwarePolicy,
  policyAllows,
  normalizeSessionSyncPolicy,
  patchProblem,
  sameBinding,
  syncBinding,
} from "../implementation/session-policy.ts";
import { isSyncKey } from "../implementation/session-seal.ts";
import { ExtensionClient } from "./client.ts";

export type DevPreset =
  | "connected"
  | "active-call"
  | "paused"
  | "needs-key-hosted"
  | "signing-in"
  | "needs-key-local"
  | "offline"
  | "unsupported"
  | "wide-open"
  | "timed-session"
  | "sync-unsupported"
  | "sync-empty"
  | "sync-partial"
  | "sync-no-cookies"
  | "sync-unconfirmed"
  | "sync-damaged";

function buildPreset(preset: DevPreset): ExtensionStatus {
  const now = Date.now();
  const base: ExtensionStatus = {
    settings: {
      executorUrl: "https://app.executor.sh",
      credentialGeneration: 1,
      hasApiKey: false,
      authMethod: "oauth",
      hasCredential: true,
      authRejected: false,
      disconnectReason: "",
      registeredAt: now - 300_000,
      mode: "existing",
      groupTitle: DEFAULT_GROUP_TITLE,
      groupColor: "blue",
      connectionLabel: "",
      connectionName: "chrome-linux",
      knownExecutorUrls: [
        "https://app.executor.sh",
        "https://api.executor.sh",
        "http://127.0.0.1:4312",
      ],
      protectedExecutorOrigins: ["https://app.executor.sh", "https://api.executor.sh"],
      accessMode: "limited",
      allowedHosts: [],
      advancedMode: false,
      cdpMode: "off",
      fullAccess: "session",
      sessionMinutes: 30,
      allowSensitiveScreenshots: false,
      agentsPaused: false,
      sessionSync: SESSION_SYNC_DEFAULTS,
    },
    executor: {
      ok: true,
      verdict: "executor",
      status: 401,
      ms: 18,
      url: "https://app.executor.sh",
    },
    oauth: {
      supported: true,
      registrationEndpoint: "https://api.executor.sh/api/auth/oauth2/register",
      deviceAuthorizationEndpoint: "https://api.executor.sh/api/auth/oauth2/device-authorization",
      tokenEndpoint: "https://api.executor.sh/api/auth/oauth2/token",
      revocationEndpoint: "https://api.executor.sh/api/auth/oauth2/revoke",
      resource: "https://api.executor.sh/api",
    },
    deviceSignIn: null,
    channel: {
      running: true,
      sessionId: "bbs_preview_1",
      mode: "reverse",
      lastError: null,
      lastOkAt: now - 3_000,
      tools: [...BROWSER_TOOL_NAMES],
      transport: "extension-reverse",
      activeUse: null,
      lastUse: {
        id: "use-1",
        t: now - 45_000,
        kind: "browser-use",
        actor: "Claude",
        actorClaimed: true,
        principal: "usr_demo",
        tool: "snapshot",
        summary: "Inspected page structure",
        detail: "42 accessible nodes",
        target: {
          id: 12,
          title: "UsefulSoftwareCo/executor",
          url: "https://github.com/UsefulSoftwareCo/executor",
        },
        outcome: "ok",
        error: "",
        message: "Claude: Inspected page structure",
      },
      connection: "chrome-linux",
      address: "tools.browser.user.chrome-linux",
      browser: "Chrome",
    },
    driveReady: true,
    access: {
      mode: "limited",
      fullAccess: "session",
      sessionActive: false,
      cdpMode: "off",
      advanced: false,
      allowedHosts: [],
      expiresAt: null,
    },
    controlSession: null,
    tabs: [
      {
        id: 12,
        title: "UsefulSoftwareCo/executor",
        url: "https://github.com/UsefulSoftwareCo/executor",
        active: true,
        windowId: 1,
        groupId: 9,
      },
    ],
    activeTab: {
      id: 12,
      title: "UsefulSoftwareCo/executor",
      url: "https://github.com/UsefulSoftwareCo/executor",
      inGroup: true,
      canAdd: false,
    },
    activity: [
      {
        id: "use-1",
        t: now - 45_000,
        kind: "browser-use",
        actor: "Claude",
        actorClaimed: true,
        principal: "usr_demo",
        tool: "snapshot",
        summary: "Inspected page structure",
        detail: "42 accessible nodes",
        target: {
          id: 12,
          title: "UsefulSoftwareCo/executor",
          url: "https://github.com/UsefulSoftwareCo/executor",
        },
        outcome: "ok",
        error: "",
        message: "Claude: Inspected page structure",
      },
      {
        id: "use-2",
        t: now - 140_000,
        kind: "browser-use",
        actor: "Codex",
        actorClaimed: true,
        principal: "usr_demo",
        tool: "navigate",
        summary: "Navigated a controlled tab",
        detail: "https://github.com/UsefulSoftwareCo/executor",
        target: {
          id: 12,
          title: "UsefulSoftwareCo/executor",
          url: "https://github.com/UsefulSoftwareCo/executor",
        },
        outcome: "ok",
        error: "",
        message: "Codex: Navigated a controlled tab",
      },
    ],
    manifestVersion: version,
  };

  if (preset === "needs-key-hosted") {
    return {
      ...base,
      settings: { ...base.settings, hasApiKey: false, authMethod: "none", hasCredential: false },
      channel: { ...base.channel, running: false, mode: "idle", sessionId: null },
      activeTab: {
        id: 12,
        title: "UsefulSoftwareCo/executor",
        url: "https://github.com/UsefulSoftwareCo/executor",
        inGroup: false,
        canAdd: true,
      },
      driveReady: false,
    };
  }
  if (preset === "signing-in") {
    return {
      ...base,
      settings: { ...base.settings, hasApiKey: false, authMethod: "none", hasCredential: false },
      deviceSignIn: {
        status: "pending",
        executorUrl: "https://app.executor.sh",
        userCode: "BCDF-GHJK",
        verificationUri: "https://app.executor.sh/device",
        verificationUriComplete: "https://app.executor.sh/device?user_code=BCDF-GHJK",
        expiresAt: now + 9 * 60_000,
      },
      channel: { ...base.channel, running: false, mode: "idle", sessionId: null },
      driveReady: false,
    };
  }
  if (preset === "needs-key-local") {
    return {
      ...base,
      settings: {
        ...base.settings,
        executorUrl: "http://127.0.0.1:4312",
        hasApiKey: false,
        authMethod: "none",
        hasCredential: false,
      },
      executor: { ...base.executor, url: "http://127.0.0.1:4312" },
      oauth: { supported: false },
      channel: { ...base.channel, running: false, mode: "idle", sessionId: null },
      driveReady: false,
    };
  }
  if (preset === "offline") {
    return {
      ...base,
      executor: {
        ok: false,
        verdict: "unreachable",
        error: "Can't reach it. Check the address and your network.",
        url: base.settings.executorUrl,
      },
      oauth: { supported: false },
      channel: { ...base.channel, running: false, mode: "error", lastError: "Connection lost" },
      driveReady: false,
    };
  }
  if (preset === "unsupported") {
    return {
      ...base,
      executor: {
        ok: false,
        verdict: "bridge-missing",
        error: "Browser control is not turned on for this server",
        url: base.settings.executorUrl,
      },
      channel: { ...base.channel, running: false, mode: "unsupported" },
      driveReady: false,
    };
  }
  if (preset === "wide-open") {
    return {
      ...base,
      settings: {
        ...base.settings,
        cdpMode: "always",
        advancedMode: true,
        accessMode: "full",
        fullAccess: "always",
      },
      access: {
        ...base.access,
        mode: "full",
        fullAccess: "always",
        cdpMode: "always",
        advanced: true,
      },
    };
  }
  if (preset === "timed-session") {
    const expiresAt = now + 24 * 60_000;
    return {
      ...base,
      settings: { ...base.settings, cdpMode: "session", advancedMode: true },
      controlSession: {
        id: "ctrl_1",
        mode: "limited",
        actor: "User",
        startedAt: now - 6 * 60_000,
        expiresAt,
      },
      access: {
        ...base.access,
        cdpMode: "session",
        sessionActive: true,
        advanced: true,
        expiresAt,
      },
    };
  }
  if (preset === "sync-unconfirmed") {
    const sessionSync = { ...base.settings.sessionSync, sharedAccessConfirmed: false };
    return { ...base, settings: { ...base.settings, sessionSync } };
  }
  if (preset === "sync-damaged") {
    return {
      ...base,
      settings: {
        ...base.settings,
        sessionSync: normalizeSessionSyncPolicy({ ...SESSION_SYNC_DEFAULTS, workspaceId: "gone" }),
      },
    };
  }
  if (preset === "paused") {
    return { ...base, settings: { ...base.settings, agentsPaused: true } };
  }
  if (preset === "active-call") {
    return {
      ...base,
      channel: {
        ...base.channel,
        activeUse: {
          startedAt: now - 1_200,
          actor: "Claude",
          tool: "click",
          summary: "Claude is clicking…",
        },
      },
    };
  }
  return base;
}

const site = (host: string, signedIn: boolean, open: boolean): SyncSite => ({
  origin: `https://${host}`,
  host,
  signedIn,
  open,
});
const PREVIEW_CHOICE = "preview";
const PREVIEW_SITES = [
  site("github.com", true, true),
  site("linear.app", true, false),
  site("news.example", false, true),
];
/** 32 zero bytes: a key with the right form that protects nothing. */
const PREVIEW_KEY = `tank-sync-1.${"A".repeat(43)}`;
const refuse = (error: string) => ({ ok: false as const, error });

export function createDevPreviewLayer(initial: DevPreset = "connected") {
  let preset = initial;
  let state = buildPreset(initial);
  let syncKey = PREVIEW_KEY;
  /** The key that the pretended server's sessions are sealed with. */
  let sealedWith = PREVIEW_KEY;
  /** What the pretended Tank has, by workspace. */
  let onTank = new Map<string, readonly SyncedSite[]>();
  /** Workspaces whose update from Tank was already brought back. */
  let upToDate = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  /** Why nothing may start under these settings, as the background would say it. */
  const settingsRefusal = (binding: SyncBinding) => {
    if (!state.settings.sessionSync.enabled) return refuse("Session sync is paused.");
    return sameBinding(binding, syncBinding(state.settings))
      ? null
      : refuse("Sync settings changed. Review and try again.");
  };

  /** Sending and bringing back also need the server; finding sites does not. */
  const syncRefusal = (binding: SyncBinding) =>
    settingsRefusal(binding) ??
    (preset === "sync-unsupported"
      ? refuse("This server does not support session sync yet.")
      : null);

  const choiceOf = (sites: readonly SyncedSite[]): SyncChoice => ({
    origins: sites.map(({ origin }) => origin),
    choiceId: PREVIEW_CHOICE,
  });

  const setOnTank = (workspaceId: string, sites: readonly SyncedSite[]) => {
    onTank.set(workspaceId, sites);
    state = { ...state, chosenSites: choiceOf(sites) };
    notify();
  };

  const keepReceipt = (receipt: SyncReceipt) => {
    state = {
      ...state,
      receiptsByWorkspace: { ...state.receiptsByWorkspace, [receipt.workspaceId]: receipt },
    };
    notify();
    return { ok: true as const, receipt };
  };

  const setPreset = (next: DevPreset) => {
    preset = next;
    state = buildPreset(next);
    syncKey = PREVIEW_KEY;
    sealedWith = PREVIEW_KEY;
    upToDate = new Set();
    onTank = new Map();
    notify();
  };

  const layer = Layer.succeed(ExtensionClient, {
    call: <K extends RuntimeRequest["_tag"]>(request: Extract<RuntimeRequest, { _tag: K }>) =>
      Effect.sync(() => {
        const response = Match.value(request as RuntimeRequest).pipe(
          Match.tagsExhaustive({
            GetStatus: () => state,
            SaveSettings: ({ settings }) => {
              state = {
                ...state,
                settings: {
                  ...state.settings,
                  ...settings,
                },
              };
              notify();
              return { ok: true as const, settings: state.settings };
            },
            SaveSecrets: ({ executorUrl, executorApiKey }) => {
              const hasApiKey =
                executorApiKey !== undefined ? Boolean(executorApiKey) : state.settings.hasApiKey;
              state = {
                ...state,
                settings: {
                  ...state.settings,
                  ...(executorUrl !== undefined ? { executorUrl } : {}),
                  hasApiKey,
                  authMethod: hasApiKey ? "api-key" : state.settings.authMethod,
                  hasCredential: hasApiKey || state.settings.authMethod === "oauth",
                },
              };
              notify();
              return { ok: true as const, hasApiKey: state.settings.hasApiKey };
            },
            DisconnectExecutor: () => {
              state = {
                ...state,
                settings: {
                  ...state.settings,
                  hasApiKey: false,
                  authMethod: "none",
                  hasCredential: false,
                },
                deviceSignIn: null,
                channel: { ...state.channel, running: false, mode: "idle", sessionId: null },
                driveReady: false,
              };
              notify();
              return { ok: true as const, hasApiKey: false };
            },
            DetectExecutor: () => ({
              ok: true,
              url: "http://127.0.0.1:4312",
              ms: 9,
              status: 401,
              tried: ["http://127.0.0.1:4312"],
            }),
            ProbeExecutor: () => state.executor,
            DiscoverOAuth: ({ url }) =>
              url.includes("127.0.0.1") || url.includes("localhost")
                ? { supported: false }
                : state.oauth,
            StartDeviceSignIn: ({ executorUrl }) => {
              const pending = {
                status: "pending" as const,
                executorUrl,
                userCode: "BCDF-GHJK",
                verificationUri: `${executorUrl.replace(/\/$/, "")}/device`,
                verificationUriComplete: `${executorUrl.replace(/\/$/, "")}/device?user_code=BCDF-GHJK`,
                expiresAt: Date.now() + 600_000,
              };
              state = { ...state, deviceSignIn: pending };
              notify();
              return { ok: true as const, state: pending };
            },
            CancelDeviceSignIn: () => {
              state = { ...state, deviceSignIn: null };
              notify();
              return { ok: true as const };
            },
            VerifyExecutorAuth: () => {
              state = buildPreset("connected");
              notify();
              return { ok: true, invalid: false, status: 200 };
            },
            StartControlSession: () => {
              const now = Date.now();
              const session = {
                id: "ctrl_preview",
                mode: state.settings.accessMode,
                actor: "User",
                startedAt: now,
                expiresAt: now + state.settings.sessionMinutes * 60_000,
              };
              state = { ...state, controlSession: session };
              notify();
              return { ok: true as const, session };
            },
            EndControlSession: () => {
              state = { ...state, controlSession: null };
              notify();
              return { ok: true as const };
            },
            OpenAgentTab: () => ({ ok: true as const, tabId: 99 }),
            RemoveAgentTab: () => ({ ok: true as const, removed: true }),
            RemoveActivity: ({ id }) => {
              const activity = state.activity.filter((entry) => entry.id !== id);
              state = { ...state, activity };
              notify();
              return { ok: true as const, activity };
            },
            ClearActivity: () => {
              state = { ...state, activity: [] };
              notify();
              return { ok: true as const };
            },
            PatchSessionSync: ({ patch }) => {
              const problem = patchProblem(state.settings.sessionSync, patch);
              if (problem) return refuse(problem);
              const sessionSync = applySessionSyncPatch(state.settings.sessionSync, patch);
              state = {
                ...state,
                settings: { ...state.settings, sessionSync },
                chosenSites: choiceOf(onTank.get(sessionSync.workspaceId) ?? []),
              };
              notify();
              return { ok: true as const };
            },
            DiscoverSyncSites: (binding) => {
              const { sessionSync } = state.settings;
              return (
                settingsRefusal(binding) ?? {
                  ok: true as const,
                  ...syncBinding(state.settings),
                  choiceId: PREVIEW_CHOICE,
                  sites:
                    preset === "sync-empty"
                      ? []
                      : PREVIEW_SITES.filter(({ origin }) => policyAllows(origin, sessionSync)),
                }
              );
            },
            PushSessions: ({ origins, choiceId: _choice, ...binding }) => {
              const refusal = syncRefusal(binding);
              if (refusal) return refusal;
              const { sessionSync } = state.settings;
              const allowed = origins.filter((origin) => policyAllows(origin, sessionSync));
              if (allowed.length === 0) return refuse("None of these sites may be synced.");
              if (!sessionSync.sharedAccessConfirmed) {
                return refuse("Confirm first who may open what you sync.");
              }
              if (!meetsHardwarePolicy(sessionSync, { verifiedConfidential: false })) {
                return refuse(
                  "This Tank does not say that it runs on verified hardware, so the sync stopped.",
                );
              }
              sealedWith = syncKey;
              setOnTank(
                sessionSync.workspaceId,
                allowed.map((origin, index) => ({
                  id: `bsess_${String(index).padStart(32, "0")}`,
                  version:
                    (onTank.get(sessionSync.workspaceId)?.find((item) => item.origin === origin)
                      ?.version ?? 0) + 1,
                  origin,
                  host: new URL(origin).host,
                  updatedAt: Date.now(),
                  bytes: 2_048,
                  from: "Chrome",
                  ownKey: true,
                })),
              );
              const tooLarge = preset === "sync-partial" && allowed.length > 1 ? 1 : 0;
              return keepReceipt({
                direction: "push",
                workspaceId: sessionSync.workspaceId,
                origins: allowed.length - tooLarge,
                partial: 0,
                deferred: 0,
                skipped: origins.length - allowed.length,
                failed: 0,
                ...(tooLarge > 0 ? { tooLarge } : {}),
                digest: `sha256:${"0".repeat(64)}`,
                at: Date.now(),
              });
            },
            ApplySessions: (request) => {
              const refusal = syncRefusal(request);
              if (refusal) return refusal;
              if (syncKey !== sealedWith) {
                return refuse("Tank uses another sync key. Use the same key here.");
              }
              const { workspaceId } = state.settings.sessionSync;
              if (upToDate.has(workspaceId)) return refuse("There is nothing newer to apply.");
              const partial = preset === "sync-partial" ? 1 : 0;
              upToDate.add(workspaceId);
              return keepReceipt({
                direction: "apply",
                workspaceId,
                origins: 2 - partial,
                partial,
                deferred: 0,
                skipped: 0,
                failed: 0,
                digest: `sha256:${"0".repeat(64)}`,
                at: Date.now(),
              });
            },
            BringBack: ({ id, version, workspaceId, ...rest }) => {
              const refusal = syncRefusal({ ...rest, workspaceId });
              if (refusal) return refusal;
              const copy = onTank.get(workspaceId)?.find((item) => item.id === id);
              if (copy?.version !== version) {
                return refuse("Another browser changed this session in Tank meanwhile.");
              }
              return keepReceipt({
                direction: "apply",
                workspaceId,
                origins: 1,
                partial: 0,
                deferred: 0,
                skipped: 0,
                failed: 0,
                digest: `sha256:${"0".repeat(64)}`,
                at: Date.now(),
              });
            },
            ListSynced: (binding) => {
              if (preset === "sync-unsupported") {
                return refuse("This server does not support session sync yet.");
              }
              const { _tag, ...given } = binding;
              return {
                ok: true as const,
                ...given,
                sites: onTank.get(binding.workspaceId) ?? [],
                otherWorkspaces: [...onTank]
                  .filter(([id, sites]) => id !== binding.workspaceId && sites.length > 0)
                  .map(([id, sites]) => ({ id, count: sites.length })),
              };
            },
            RemoveSynced: ({ id, version, origin, workspaceId }) => {
              const sites = onTank.get(workspaceId) ?? [];
              const there = sites.find((item) => item.origin === origin);
              if (!there) return { ok: true as const, outcome: "absent" as const };
              if (there.id !== id || there.version !== version) {
                return { ok: true as const, outcome: "replaced" as const };
              }
              setOnTank(
                workspaceId,
                sites.filter((item) => item !== there),
              );
              return { ok: true as const, outcome: "removed" as const };
            },
            ClearSynced: ({ workspaceId }) => {
              const count = onTank.get(workspaceId)?.length ?? 0;
              const { [workspaceId]: _gone, ...receiptsByWorkspace } =
                state.receiptsByWorkspace ?? {};
              state = { ...state, receiptsByWorkspace };
              setOnTank(workspaceId, []);
              return { ok: true as const, count };
            },
            SetAgentsPaused: ({ paused }) => {
              state = {
                ...state,
                settings: { ...state.settings, agentsPaused: paused },
                channel: { ...state.channel, activeUse: null },
              };
              notify();
              return { ok: true as const };
            },
            GetSyncKey: () => ({ ok: true as const, syncKey }),
            SetSyncKey: (request) => {
              if (!isSyncKey(request.syncKey)) return refuse("That is not a sync key.");
              syncKey = request.syncKey.trim();
              return { ok: true as const };
            },
          }),
        );
        return response as RuntimeResponses[K];
      }),
    requestCookieAccess: () => Effect.sync(() => preset !== "sync-no-cookies"),
    openOptionsPage: () => Effect.void,
    openSidePanel: () => Effect.void,
    readShortcut: () => Effect.succeed("Alt+Shift+P"),
    // The sessions of the preview all have the key in use.
    onSyncKeyChange: () => () => undefined,
    onStorageChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });

  return { layer, setPreset };
}

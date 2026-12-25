import { Effect, Layer, Match } from "effect";
import { version } from "../../package.json";
import { BROWSER_TOOL_NAMES } from "../contracts/protocol.ts";
import type { ExtensionStatus, RuntimeRequest, RuntimeResponses } from "../contracts/rpc.ts";
import { SESSION_SYNC_DEFAULTS } from "../contracts/session-sync.ts";
import { ExtensionClient } from "./client.ts";

export type DevPreset =
  | "connected"
  | "active-call"
  | "needs-key-hosted"
  | "signing-in"
  | "needs-key-local"
  | "offline"
  | "unsupported"
  | "wide-open"
  | "timed-session";

function buildPreset(preset: DevPreset): ExtensionStatus {
  const now = Date.now();
  const base: ExtensionStatus = {
    settings: {
      executorUrl: "https://app.executor.sh",
      hasApiKey: false,
      authMethod: "oauth",
      hasCredential: true,
      authRejected: false,
      disconnectReason: "",
      registeredAt: now - 300_000,
      mode: "existing",
      groupTitle: "Executor",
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
        error: "Unreachable, check the URL, or join the tailnet",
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
        error: "Executor is here, but browser control is not enabled on it",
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
  if (preset === "active-call") {
    return {
      ...base,
      channel: {
        ...base.channel,
        activeUse: {
          startedAt: now - 1_200,
          actor: "Claude",
          tool: "click",
          summary: "Claude is running click…",
        },
      },
    };
  }
  return base;
}

export function createDevPreviewLayer(initial: DevPreset = "connected") {
  let state = buildPreset(initial);
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const setPreset = (preset: DevPreset) => {
    state = buildPreset(preset);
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
            DiscoverSyncSites: () => ({
              ok: true as const,
              sites: [
                {
                  origin: "https://github.com",
                  host: "github.com",
                  signedIn: true,
                  open: true,
                },
                {
                  origin: "https://linear.app",
                  host: "linear.app",
                  signedIn: true,
                  open: false,
                },
                {
                  origin: "https://news.example",
                  host: "news.example",
                  signedIn: false,
                  open: true,
                },
              ],
            }),
            PushSessions: ({ origins }) => {
              const receipt = {
                direction: "push" as const,
                workspaceId: state.settings.sessionSync.workspaceId,
                origins: origins.length,
                skipped: 0,
                digest: `sha256:${"0".repeat(64)}`,
                at: Date.now(),
                targets: ["browser-tee" as const],
              };
              state = { ...state, syncReceipt: receipt };
              notify();
              return { ok: true as const, receipt };
            },
            ApplySessions: () => ({
              ok: false as const,
              error: "There is nothing newer to apply.",
            }),
            GetSyncKey: () => ({ ok: true as const, syncKey: "tank-sync-1.preview" }),
            SetSyncKey: () => ({ ok: true as const }),
          }),
        );
        return response as RuntimeResponses[K];
      }),
    openOptionsPage: () => Effect.void,
    openSidePanel: () => Effect.void,
    onStorageChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });

  return { layer, setPreset };
}

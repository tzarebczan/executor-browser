import { Effect, Layer, Match } from "effect";
import { BROWSER_TOOL_NAMES } from "../contracts/protocol.ts";
import type { ExtensionStatus, RuntimeRequest, RuntimeResponses } from "../contracts/rpc.ts";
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
      executorUrl: "https://executor.example:8445",
      hasApiKey: true,
      authMethod: "api-key",
      hasCredential: true,
      authRejected: false,
      disconnectReason: "",
      registeredAt: now - 300_000,
      mode: "existing",
      groupTitle: "Executor",
      groupColor: "blue",
      connectionLabel: "",
      connectionName: "desktop",
      knownExecutorUrls: ["https://executor.example:8445", "http://127.0.0.1:4312"],
      protectedExecutorOrigins: ["https://executor.example:8445"],
      accessMode: "limited",
      allowedHosts: [],
      advancedMode: false,
      cdpMode: "off",
      fullAccess: "session",
      sessionMinutes: 30,
    },
    executor: {
      ok: true,
      verdict: "executor",
      status: 401,
      ms: 14,
      url: "https://executor.example:8445",
    },
    oauth: {
      supported: true,
      registrationEndpoint: "https://executor.example:8445/api/auth/oauth2/register",
      deviceAuthorizationEndpoint:
        "https://executor.example:8445/api/auth/oauth2/device-authorization",
      tokenEndpoint: "https://executor.example:8445/api/auth/oauth2/token",
      revocationEndpoint: "https://executor.example:8445/api/auth/oauth2/revoke",
      resource: "https://executor.example:8445/api",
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
        target: { id: 12, title: "Executor Dashboard", url: "https://executor.example/apps" },
        outcome: "ok",
        error: "",
        message: "Claude: Inspected page structure",
      },
      connection: "desktop",
      address: "tools.browser.user.desktop",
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
        title: "Executor Dashboard",
        url: "https://executor.example/apps",
        active: true,
        windowId: 1,
        groupId: 9,
      },
    ],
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
        target: { id: 12, title: "Executor Dashboard", url: "https://executor.example/apps" },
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
        detail: "https://executor.example/apps",
        target: { id: 12, title: "Executor Dashboard", url: "https://executor.example/apps" },
        outcome: "ok",
        error: "",
        message: "Codex: Navigated a controlled tab",
      },
    ],
    manifestVersion: "0.12.1",
  };

  if (preset === "needs-key-hosted") {
    return {
      ...base,
      settings: { ...base.settings, hasApiKey: false, authMethod: "none", hasCredential: false },
      channel: { ...base.channel, running: false, mode: "idle", sessionId: null },
      driveReady: false,
    };
  }
  if (preset === "signing-in") {
    return {
      ...base,
      settings: { ...base.settings, hasApiKey: false, authMethod: "none", hasCredential: false },
      deviceSignIn: {
        status: "pending",
        executorUrl: "https://executor.example:8445",
        userCode: "BCDF-GHJK",
        verificationUri: "https://executor.example:8445/device",
        verificationUriComplete: "https://executor.example:8445/device?user_code=BCDF-GHJK",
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

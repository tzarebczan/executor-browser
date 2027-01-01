// @vitest-environment happy-dom
import { RegistryProvider } from "@effect/atom-react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Effect, Layer, Match } from "effect";
import { afterEach, describe, expect, test } from "vitest";
import { BROWSER_TOOL_NAMES } from "../src/contracts/protocol.ts";
import { ExtensionRpcError } from "../src/contracts/errors.ts";
import type { ExtensionStatus, RuntimeRequest, RuntimeResponses } from "../src/contracts/rpc.ts";
import {
  SESSION_SYNC_DEFAULTS,
  type SessionSyncPatch,
  type SyncBinding,
  type SyncChoice,
  type SyncErrorCode,
  type SyncReceipt,
  type SyncedSite,
} from "../src/contracts/session-sync.ts";
import {
  applySessionSyncPatch,
  normalizeSessionSyncPolicy,
  patchProblem,
  syncBinding,
} from "../src/implementation/session-policy.ts";
import { createSyncKey } from "../src/implementation/session-seal.ts";
import { OptionsApp } from "../src/options/OptionsApp.tsx";
import { PanelApp } from "../src/panel/App.tsx";
import { receiptNotice } from "../src/panel/SessionSyncCard.tsx";
import { createExtensionAtoms, deriveGlance } from "../src/panel/atoms.ts";
import { ExtensionClient, ExtensionClientLive } from "../src/panel/client.ts";
import { createDevPreviewLayer, type DevPreset } from "../src/panel/dev-preview.ts";

afterEach(() => {
  cleanup();
});

function makeStatus(overrides?: Partial<ExtensionStatus>): ExtensionStatus {
  const now = Date.now();
  return {
    settings: {
      executorUrl: "https://executor.example:8445",
      credentialGeneration: 3,
      hasApiKey: true,
      authMethod: "api-key",
      hasCredential: true,
      authRejected: false,
      disconnectReason: "",
      registeredAt: now - 60_000,
      mode: "existing",
      groupTitle: "Executor",
      groupColor: "blue",
      connectionLabel: "",
      connectionName: "desktop",
      knownExecutorUrls: ["https://executor.example:8445"],
      protectedExecutorOrigins: ["https://executor.example:8445"],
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
      ms: 12,
      url: "https://executor.example:8445",
    },
    oauth: {
      supported: true,
      registrationEndpoint: "https://executor.example:8445/api/auth/oauth2/register",
      deviceAuthorizationEndpoint:
        "https://executor.example:8445/api/auth/oauth2/device-authorization",
      tokenEndpoint: "https://executor.example:8445/api/auth/oauth2/token",
      resource: "https://executor.example:8445/api",
    },
    deviceSignIn: null,
    channel: {
      running: true,
      sessionId: "bbs_1",
      mode: "reverse",
      lastError: null,
      lastOkAt: now,
      tools: [...BROWSER_TOOL_NAMES],
      transport: "extension-reverse",
      activeUse: null,
      lastUse: null,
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
        id: 1,
        title: "Example",
        url: "https://example.test",
        active: true,
        windowId: 1,
        groupId: 4,
      },
    ],
    activity: [
      {
        id: "act-1",
        t: now - 15_000,
        kind: "browser-use",
        actor: "Claude",
        summary: "Inspected page structure",
        detail: "12 accessible nodes",
        outcome: "ok",
        message: "Claude: Inspected page structure",
      },
    ],
    manifestVersion: "0.1.0",
    ...overrides,
  };
}

type Refusal = { readonly error: string; readonly code?: SyncErrorCode | "no_answer" };

const chosen = (origins: readonly string[]): SyncChoice => ({ origins, choiceId: "choice" });

const emptyReceipt = {
  direction: "push" as const,
  workspaceId: "default",
  origins: 0,
  partial: 0,
  deferred: 0,
  skipped: 0,
  failed: 0,
  digest: `sha256:${"0".repeat(64)}`,
  at: 1,
};

function makeTestHarness(initial: ExtensionStatus) {
  let current = initial;
  let changed = () => {};
  let keyChanged = () => {};
  const calls: RuntimeRequest[] = [];
  const control = {
    /** Holds back the answer to a request until it settles. */
    gates: {} as Partial<Record<RuntimeRequest["_tag"], Promise<void>>>,
    saveError: "",
    /** Makes a save end in a way that no answer can. */
    saveCrash: false,
    pushTooLarge: 0,
    /** What else a receipt of a sync says. */
    pushLeaves: {} as Partial<SyncReceipt>,
    applyFailure: null as Refusal | null,
    backFailure: null as Refusal | null,
    backInPart: false,
    /** Another sign-in, made elsewhere. */
    signInAgain: () => {
      const { settings } = current;
      current = {
        ...current,
        settings: { ...settings, credentialGeneration: settings.credentialGeneration + 1 },
      };
      changed();
    },
    synced: [] as SyncedSite[],
    /** In workspaces that have a list of their own. */
    syncedElsewhere: {} as Record<string, SyncedSite[]>,
    listError: "",
    clearAnswerLost: false,
    statusFails: false,
    /** Something is stored, so every panel asks for the status again. */
    changed: () => changed(),
    /** Another panel sends these sites. */
    chooseElsewhere: (origins: readonly string[]) => {
      choose(origins);
      changed();
    },
    otherWorkspaces: [] as Array<{ id: string; count: number }>,
    pauseFails: false,
    /** What the background says about a workspace that it could only forget in part. */
    cleanupWarning: "",
    /** A second panel takes another sync key. */
    useKeyElsewhere: () => {
      control.synced = control.synced.map((site) => ({ ...site, ownKey: !site.ownKey }));
      keyChanged();
    },
    /** What a removal finds in Tank. */
    removal: "removed" as "removed" | "absent" | "replaced",
    removalError: null as string | null,
    /** What the browser says about the shortcut: "" for none, null when it can't tell. */
    shortcut: "Alt+Shift+P" as string | null,
    /** Another press of the shortcut, or of the button in a second window. */
    pauseElsewhere: (agentsPaused: boolean, pauseProblem?: string) => {
      const { pauseProblem: _before, ...rest } = current;
      current = {
        ...rest,
        settings: { ...current.settings, agentsPaused },
        ...(pauseProblem ? { pauseProblem } : {}),
      };
      changed();
    },
    found: "",
    pushError: "",
    /** The same, before the choice is saved. */
    pushErrorEarly: "",
    pushCode: undefined as Refusal["code"],
    cookieAccess: true,
    /** The background finds the access to cookies gone, although Chrome had just confirmed it. */
    cookiesLost: false,
    cookieQuestions: 0,
    discoveredUnder: null as SyncBinding | null,
    /** A change made elsewhere, such as in a second window. */
    patchElsewhere: (patch: SessionSyncPatch) => {
      const sessionSync = applySessionSyncPatch(current.settings.sessionSync, patch);
      current = { ...current, settings: { ...current.settings, sessionSync } };
      changed();
    },
  };
  const choiceId = () => current.chosenSites?.choiceId ?? "";
  /** The choice has a new id once a site is taken out. */
  const choose = (origins: readonly string[]) => {
    const isLess = current.chosenSites?.origins.some((origin) => !origins.includes(origin));
    const id = isLess ? `${choiceId()}+` : choiceId();
    current = { ...current, chosenSites: { origins, choiceId: id } };
  };
  /** As the background does before Tank is asked. This one knows the choice of the workspace in use. */
  const forget = (workspaceId: string, gone: (origin: string) => boolean) => {
    if (workspaceId !== current.settings.sessionSync.workspaceId) return;
    choose((current.chosenSites?.origins ?? []).filter((origin) => !gone(origin)));
  };
  const layer = Layer.succeed(ExtensionClient, {
    call: <K extends RuntimeRequest["_tag"]>(request: Extract<RuntimeRequest, { _tag: K }>) =>
      Effect.gen(function* () {
        calls.push(request);
        if (control.saveCrash && request._tag === "PatchSessionSync") {
          // A failure that can't even be read rejects the panel's own promise.
          return yield* Effect.fail({
            get message(): string {
              throw new Error("unreadable");
            },
          } as ExtensionRpcError);
        }
        const gate = control.gates[request._tag];
        const early = gate ? syncBinding(current.settings) : null;
        if (control.statusFails && request._tag === "GetStatus") {
          return yield* new ExtensionRpcError({ message: "No answer." });
        }
        // A status says how things were when it was asked for.
        const status = current;
        if (gate) yield* Effect.promise(() => gate);
        if (request._tag === "DiscoverSyncSites" && early) control.discoveredUnder = early;
        if (
          control.cookiesLost &&
          ["DiscoverSyncSites", "PushSessions", "ApplySessions"].includes(request._tag)
        ) {
          return {
            ok: false,
            error: "Chrome has not allowed access to cookies.",
            code: "no_cookie_access",
          } as RuntimeResponses[K];
        }
        const result = Match.value(request as RuntimeRequest).pipe(
          Match.tagsExhaustive({
            GetStatus: () => status,
            SaveSettings: ({ settings }) => {
              current = {
                ...current,
                settings: { ...current.settings, ...settings },
              };
              return { ok: true as const, settings: current.settings };
            },
            SaveSecrets: ({ executorUrl, executorApiKey }) => {
              const hasApiKey =
                executorApiKey !== undefined ? Boolean(executorApiKey) : current.settings.hasApiKey;
              current = {
                ...current,
                settings: {
                  ...current.settings,
                  ...(executorUrl !== undefined ? { executorUrl } : {}),
                  hasApiKey,
                  authMethod: hasApiKey ? "api-key" : current.settings.authMethod,
                  hasCredential: hasApiKey || current.settings.authMethod === "oauth",
                },
              };
              return { ok: true as const, hasApiKey: current.settings.hasApiKey };
            },
            DisconnectExecutor: () => {
              current = {
                ...current,
                settings: {
                  ...current.settings,
                  hasApiKey: false,
                  authMethod: "none",
                  hasCredential: false,
                },
                deviceSignIn: null,
                channel: { ...current.channel, running: false, mode: "idle", sessionId: null },
              };
              return { ok: true as const, hasApiKey: false };
            },
            DetectExecutor: () =>
              control.found
                ? { ok: true, verdict: "executor", url: control.found, tried: [control.found] }
                : { ok: false, verdict: "unreachable", tried: [] },
            ProbeExecutor: () => current.executor,
            DiscoverOAuth: () => current.oauth,
            StartDeviceSignIn: ({ executorUrl }) => {
              const pending = {
                status: "pending" as const,
                executorUrl,
                userCode: "BCDF-GHJK",
                verificationUri: `${executorUrl}/device`,
                verificationUriComplete: `${executorUrl}/device?user_code=BCDF-GHJK`,
                expiresAt: Date.now() + 600_000,
              };
              current = { ...current, deviceSignIn: pending };
              return { ok: true as const, state: pending };
            },
            CancelDeviceSignIn: () => {
              current = { ...current, deviceSignIn: null };
              return { ok: true as const };
            },
            VerifyExecutorAuth: () => ({ ok: true, invalid: false, status: 200 }),
            StartControlSession: () => {
              const now = Date.now();
              const session = {
                id: "ctrl_1",
                mode: current.settings.accessMode,
                actor: "User",
                startedAt: now,
                expiresAt: now + current.settings.sessionMinutes * 60_000,
              };
              current = { ...current, controlSession: session };
              return { ok: true as const, session };
            },
            EndControlSession: () => {
              current = { ...current, controlSession: null };
              return { ok: true as const };
            },
            OpenAgentTab: () => ({ ok: true as const, tabId: 5 }),
            RemoveAgentTab: () => ({ ok: true as const, removed: true }),
            RemoveActivity: ({ id }) => {
              const activity = current.activity.filter((entry) => entry.id !== id);
              current = { ...current, activity };
              return { ok: true as const, activity };
            },
            ClearActivity: () => {
              current = { ...current, activity: [] };
              return { ok: true as const };
            },
            PatchSessionSync: ({ patch }) => {
              if (control.saveError) return { ok: false as const, error: control.saveError };
              const problem = patchProblem(current.settings.sessionSync, patch);
              if (problem) return { ok: false as const, error: problem };
              const sessionSync = applySessionSyncPatch(current.settings.sessionSync, patch);
              current = { ...current, settings: { ...current.settings, sessionSync } };
              if (patch.removeWorkspace !== undefined && control.cleanupWarning) {
                return { ok: true as const, warning: control.cleanupWarning };
              }
              return { ok: true as const };
            },
            DiscoverSyncSites: () => ({
              ok: true as const,
              ...(control.discoveredUnder ?? syncBinding(current.settings)),
              choiceId: choiceId(),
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
            PushSessions: ({ origins, workspaceId, choiceId: seen }) => {
              if (seen !== choiceId()) {
                const error = "The chosen sites changed meanwhile. Review them again.";
                return { ok: false as const, error, code: "choice_changed" as const };
              }
              const fails = (error: string) => ({
                ok: false as const,
                error,
                ...(control.pushCode ? { code: control.pushCode } : {}),
              });
              if (control.pushErrorEarly) return fails(control.pushErrorEarly);
              choose(origins);
              if (control.pushError) return fails(control.pushError);
              const receipt = {
                ...emptyReceipt,
                workspaceId,
                origins: origins.length - control.pushTooLarge,
                ...(control.pushTooLarge > 0 ? { tooLarge: control.pushTooLarge } : {}),
                ...control.pushLeaves,
              };
              current = {
                ...current,
                receiptsByWorkspace: { ...current.receiptsByWorkspace, [workspaceId]: receipt },
              };
              return { ok: true as const, receipt };
            },
            ApplySessions: () => ({
              ok: false as const,
              ...(control.applyFailure ?? { error: "There is nothing newer to apply." }),
            }),
            BringBack: ({ workspaceId }) =>
              control.backFailure
                ? { ok: false as const, ...control.backFailure }
                : {
                    ok: true as const,
                    receipt: {
                      ...emptyReceipt,
                      direction: "apply" as const,
                      workspaceId,
                      origins: control.backInPart ? 0 : 1,
                      partial: control.backInPart ? 1 : 0,
                    },
                  },
            ListSynced: ({ _tag, ...binding }) =>
              control.listError
                ? { ok: false as const, error: control.listError }
                : {
                    ok: true as const,
                    ...binding,
                    sites: control.syncedElsewhere[binding.workspaceId] ?? control.synced,
                    otherWorkspaces: control.otherWorkspaces,
                  },
            RemoveSynced: ({ id, origin, workspaceId }) => {
              const { removal, removalError } = control;
              forget(workspaceId, (chosen) => chosen === origin);
              if (removalError) return { ok: false as const, error: removalError };
              control.synced =
                removal === "replaced"
                  ? control.synced.map((site) => (site.id === id ? { ...site, version: 5 } : site))
                  : control.synced.filter((site) => site.id !== id);
              return { ok: true as const, outcome: removal };
            },
            ClearSynced: ({ workspaceId }) => {
              forget(workspaceId, () => true);
              const count = control.synced.length;
              control.synced = [];
              return control.clearAnswerLost
                ? { ok: false as const, error: "Tank did not answer." }
                : { ok: true as const, count };
            },
            SetAgentsPaused: ({ paused }) => {
              if (control.pauseFails) {
                // As in the background: agents are out all the same, until its worker ends.
                current = {
                  ...current,
                  settings: { ...current.settings, agentsPaused: true },
                  pauseProblem: "Not saved.",
                };
                return { ok: false as const, error: "Not saved." };
              }
              current = {
                ...current,
                settings: { ...current.settings, agentsPaused: paused },
                channel: { ...current.channel, activeUse: null },
              };
              return { ok: true as const };
            },
            GetSyncKey: () => ({ ok: true as const, syncKey: "tank-sync-1.preview" }),
            SetSyncKey: () => {
              control.useKeyElsewhere();
              return { ok: true as const };
            },
          }),
        );
        return result as RuntimeResponses[K];
      }),
    requestCookieAccess: () =>
      Effect.sync(() => {
        control.cookieQuestions += 1;
        return control.cookieAccess;
      }),
    openOptionsPage: () => Effect.void,
    openSidePanel: () => Effect.void,
    readShortcut: () => Effect.sync(() => control.shortcut),
    onStorageChange: (listener) => {
      changed = listener;
      return () => undefined;
    },
    onSyncKeyChange: (listener) => {
      keyChanged = listener;
      return () => undefined;
    },
  });

  return {
    atoms: createExtensionAtoms(layer),
    calls,
    control,
    policy: () => current.settings.sessionSync,
    settings: () => current.settings,
  };
}

describe("panel UI", () => {
  test("renders a single-screen connected panel with radio groups, call details, and no tab set", async () => {
    const { atoms } = makeTestHarness(makeStatus());
    const { container } = render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Connected")).toBeTruthy();
    });

    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('[role="tab"]')).toBeNull();
    expect(container.querySelector("#previewImg")).toBeNull();
    expect(container.querySelector("#tabList")).toBeNull();

    expect(container.querySelector("#callName")?.textContent).toBe("desktop");
    const serverLink = container.querySelector("#serverLine");
    expect(serverLink?.textContent).toBe("executor.example");
    expect(serverLink?.getAttribute("href")).toBe("https://executor.example:8445/browsers");
    expect(container.querySelector("#versionLabel")?.textContent).toBe("0.1.0");
    expect(screen.getByRole("button", { name: "Add current tab to Executor" })).toBeTruthy();

    expect(screen.getByRole("radiogroup", { name: "Developer tools" })).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "Tabs" })).toBeTruthy();
    expect(screen.getByText("Connection details")).toBeTruthy();
    expect(container.querySelector("#addressRow")?.textContent).toContain(
      "tools.browser.user.desktop",
    );
    expect(container.querySelector("#addressRow")?.textContent).toContain(
      "https://executor.example:8445/api/browser-bridge/mcp",
    );
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  });

  test("adding a site in the group appends a chip and clears the input", async () => {
    const { atoms, calls } = makeTestHarness(makeStatus());
    render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    const input = (await screen.findByLabelText("Sites agents may open")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "github.com, linear.app" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(input.value).toBe("");
      expect(
        calls.some(
          (call) =>
            call._tag === "SaveSettings" &&
            JSON.stringify(call.settings.allowedHosts) ===
              JSON.stringify(["github.com", "linear.app"]),
        ),
      ).toBe(true);
      expect(screen.getByText("github.com")).toBeTruthy();
      expect(screen.getByText("linear.app")).toBeTruthy();
    });
  });

  test("shows wide-open warning when both developer tools and tabs are always on", async () => {
    const base = makeStatus();
    const { atoms } = makeTestHarness(
      makeStatus({
        settings: {
          ...base.settings,
          cdpMode: "always",
          advancedMode: true,
          accessMode: "full",
          fullAccess: "always",
        },
      }),
    );

    render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(
        /Anyone with this server's key can run JavaScript in every tab/,
      );
      expect(screen.getByText("All Chrome tabs")).toBeTruthy();
    });
  });

  test("shows timed access window controls and toggles session", async () => {
    const base = makeStatus();
    const { atoms, calls } = makeTestHarness(
      makeStatus({
        settings: { ...base.settings, cdpMode: "session", advancedMode: true },
      }),
    );

    render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    const allowButton = await screen.findByRole("button", { name: "Allow 30 min" });
    fireEvent.click(allowButton);

    await waitFor(() => {
      expect(calls.some((call) => call._tag === "StartControlSession")).toBe(true);
      expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    });
  });

  test("hosted setup offers Connect to Tank plus API key fallback; loopback shows API key directly", async () => {
    const base = makeStatus();
    const hosted = makeTestHarness(
      makeStatus({
        settings: { ...base.settings, hasApiKey: false, authMethod: "none", hasCredential: false },
        channel: { ...base.channel, running: false, mode: "idle" },
      }),
    );
    const { unmount } = render(
      <RegistryProvider>
        <PanelApp atoms={hosted.atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    const signInBtn = await screen.findByRole("button", { name: "Connect to Tank" });
    expect(signInBtn).toBeTruthy();
    const createLink = screen.getByRole("link", { name: "Create a key" });
    expect(createLink.getAttribute("href")).toBe("https://executor.example:8445/account/tokens");
    expect(screen.getByLabelText("Tank address")).toBeTruthy();
    expect(screen.getByLabelText("API key")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry connection" })).toBeNull();

    fireEvent.click(signInBtn);
    await waitFor(() => {
      expect(hosted.calls.some((call) => call._tag === "StartDeviceSignIn")).toBe(true);
      expect(screen.getByText("BCDF-GHJK")).toBeTruthy();
    });
    unmount();

    const local = makeTestHarness(
      makeStatus({
        settings: {
          ...base.settings,
          executorUrl: "http://[::1]:4312",
          hasApiKey: false,
          authMethod: "none",
          hasCredential: false,
        },
        oauth: { supported: false },
        channel: { ...base.channel, running: false, mode: "idle" },
      }),
    );
    render(
      <RegistryProvider>
        <PanelApp atoms={local.atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/own API key/)).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Connect to Tank" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Create a key" })).toBeNull();
  });

  test("shows active agent use banner and supports removing activity entries", async () => {
    const base = makeStatus();
    const { atoms, calls } = makeTestHarness(
      makeStatus({
        channel: {
          ...base.channel,
          activeUse: {
            startedAt: Date.now(),
            actor: "Claude",
            tool: "click",
            summary: "Claude is clicking…",
          },
        },
      }),
    );

    render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText("Claude is clicking…").length).toBeGreaterThan(0);
    });

    const removeBtn = screen.getByRole("button", { name: "Remove Inspected page structure" });
    fireEvent.click(removeBtn);

    await waitFor(() => {
      expect(calls.some((call) => call._tag === "RemoveActivity" && call.id === "act-1")).toBe(
        true,
      );
    });
  });

  test("options page saves browser label and tab group title", async () => {
    const { atoms, calls } = makeTestHarness(makeStatus());
    render(
      <RegistryProvider>
        <OptionsApp atoms={atoms} />
      </RegistryProvider>,
    );

    const labelInput = await screen.findByLabelText(/Browser name/);
    fireEvent.change(labelInput, { target: { value: "work" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(
        calls.some(
          (call) => call._tag === "SaveSettings" && call.settings.connectionLabel === "work",
        ),
      ).toBe(true);
    });
  });

  test("production ExtensionClientLive preserves StartDeviceSignIn error so panel reveals API key form", async () => {
    const base = makeStatus();
    const initial = makeStatus({
      settings: { ...base.settings, hasApiKey: false, authMethod: "none", hasCredential: false },
      channel: { ...base.channel, running: false, mode: "idle" },
    });
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: {
        async sendMessage(request: RuntimeRequest) {
          if (request._tag === "GetStatus") return initial;
          if (request._tag === "StartDeviceSignIn") {
            return {
              ok: false,
              error: "Device authorization rejected by server (400).",
            };
          }
          return { ok: true };
        },
        openOptionsPage() {},
      },
      storage: {
        onChanged: {
          addListener() {},
          removeListener() {},
        },
      },
    };
    try {
      const atoms = createExtensionAtoms(ExtensionClientLive);
      const { unmount } = render(
        <RegistryProvider>
          <PanelApp atoms={atoms} autoBoot={false} />
        </RegistryProvider>,
      );

      const signInBtn = await screen.findByRole("button", { name: "Connect to Tank" });
      fireEvent.click(signInBtn);

      await waitFor(() => {
        expect(screen.getByText("Device authorization rejected by server (400).")).toBeTruthy();
      });
      const apiKeyDetails = screen.getByText("Use an API key instead").closest("details");
      expect(apiKeyDetails?.open).toBe(true);
      unmount();
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  test("switching from API key to Connect to Tank while connected exits edit mode and offers Disconnect in header", async () => {
    const base = makeStatus();
    let current = base;
    const listenerBox: { current: (() => void) | null } = { current: null };
    const layer = Layer.succeed(ExtensionClient, {
      call: <K extends RuntimeRequest["_tag"]>(request: Extract<RuntimeRequest, { _tag: K }>) =>
        Effect.sync(() => {
          const result = Match.value(request as RuntimeRequest).pipe(
            Match.tagsExhaustive({
              GetStatus: () => current,
              SaveSettings: ({ settings }) => ({
                ok: true as const,
                settings: { ...current.settings, ...settings },
              }),
              SaveSecrets: () => ({ ok: true as const, hasApiKey: current.settings.hasApiKey }),
              DisconnectExecutor: () => {
                current = {
                  ...current,
                  settings: {
                    ...current.settings,
                    hasApiKey: false,
                    authMethod: "none",
                    hasCredential: false,
                  },
                  channel: { ...current.channel, running: false, mode: "idle", sessionId: null },
                };
                return { ok: true as const, hasApiKey: false };
              },
              DetectExecutor: () => ({ ok: false, verdict: "unreachable", tried: [] }),
              ProbeExecutor: () => current.executor,
              DiscoverOAuth: () => current.oauth,
              StartDeviceSignIn: ({ executorUrl }) => {
                const pending = {
                  status: "pending" as const,
                  executorUrl,
                  userCode: "WXYZ-1234",
                  verificationUri: `${executorUrl}/device`,
                  verificationUriComplete: `${executorUrl}/device?user_code=WXYZ-1234`,
                  expiresAt: Date.now() + 600_000,
                };
                current = { ...current, deviceSignIn: pending };
                return { ok: true as const, state: pending };
              },
              CancelDeviceSignIn: () => ({ ok: true as const }),
              VerifyExecutorAuth: () => ({ ok: true, invalid: false, status: 200 }),
              StartControlSession: () => ({
                ok: true as const,
                session: {
                  id: "s1",
                  mode: "limited",
                  actor: "User",
                  startedAt: Date.now(),
                  expiresAt: Date.now() + 60_000,
                },
              }),
              EndControlSession: () => ({ ok: true as const }),
              OpenAgentTab: () => ({ ok: true as const, tabId: 1 }),
              RemoveAgentTab: () => ({ ok: true as const, removed: true }),
              RemoveActivity: () => ({ ok: true as const, activity: [] }),
              ClearActivity: () => ({ ok: true as const }),
              DiscoverSyncSites: () => ({ ok: true as const, sites: [] }),
              PatchSessionSync: () => ({ ok: true as const }),
              PushSessions: () => ({ ok: false as const, error: "unused" }),
              ApplySessions: () => ({ ok: false as const, error: "unused" }),
              BringBack: () => ({ ok: false as const, error: "unused" }),
              ListSynced: () => ({ ok: false as const, error: "unused" }),
              RemoveSynced: () => ({ ok: true as const, outcome: "removed" as const }),
              ClearSynced: () => ({ ok: true as const, count: 0 }),
              SetAgentsPaused: () => ({ ok: true as const }),
              GetSyncKey: () => ({ ok: false as const, error: "unused" }),
              SetSyncKey: () => ({ ok: true as const }),
            }),
          );
          return result as RuntimeResponses[K];
        }),
      requestCookieAccess: () => Effect.succeed(true),
      openOptionsPage: () => Effect.void,
      openSidePanel: () => Effect.void,
      readShortcut: () => Effect.succeed(null),
      onSyncKeyChange: () => () => undefined,
      onStorageChange: (listener) => {
        listenerBox.current = listener;
        return () => {
          listenerBox.current = null;
        };
      },
    });
    const atoms = createExtensionAtoms(layer);

    render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("API key")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Switch to Tank sign-in" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    });

    // API key disclosure stays collapsed by default when OAuth is supported.
    const apiKeyDetails = screen.getByText("Use an API key instead").closest("details");
    expect(apiKeyDetails?.open).toBe(false);

    // Start OAuth device sign-in while already live on API key.
    fireEvent.click(screen.getByRole("button", { name: "Switch to Tank sign-in" }));
    await waitFor(() => {
      expect(screen.getByText("WXYZ-1234")).toBeTruthy();
    });

    // Background completes OAuth sign-in while channel stays live.
    current = {
      ...current,
      deviceSignIn: null,
      settings: {
        ...current.settings,
        hasApiKey: false,
        authMethod: "oauth",
        hasCredential: true,
        registeredAt: Date.now() + 5_000,
      },
    };
    listenerBox.current?.();

    // Panel exits edit mode automatically and drops the API key / OAuth tag when connected via OAuth.
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Switch to Tank sign-in" })).toBeNull();
      expect(screen.queryByText("API key")).toBeNull();
      expect(screen.queryByText("Executor sign-in")).toBeNull();
      expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    });
  });

  test("stays in edit mode when OAuth sign-in is denied or cancelled while already live", async () => {
    const base = makeStatus();
    let current: ExtensionStatus = makeStatus({
      settings: {
        ...base.settings,
        hasApiKey: true,
        authMethod: "api-key",
        hasCredential: true,
        registeredAt: 1_000,
      },
      oauth: { supported: true },
    });
    const listenerBox: { current: (() => void) | null } = { current: null };
    const layer = Layer.succeed(ExtensionClient, {
      call: <K extends RuntimeRequest["_tag"]>(request: Extract<RuntimeRequest, { _tag: K }>) =>
        Effect.sync(() => {
          const result = Match.value(request as RuntimeRequest).pipe(
            Match.tagsExhaustive({
              GetStatus: () => current,
              SaveSettings: () => ({ ok: true as const, settings: current.settings }),
              SaveSecrets: () => ({ ok: true as const, hasApiKey: current.settings.hasApiKey }),
              DisconnectExecutor: () => ({ ok: true as const, hasApiKey: false }),
              DetectExecutor: () => ({ ok: false, verdict: "unreachable", tried: [] }),
              ProbeExecutor: () => current.executor,
              DiscoverOAuth: () => current.oauth,
              StartDeviceSignIn: ({ executorUrl }) => {
                const pending = {
                  status: "pending" as const,
                  executorUrl,
                  userCode: "DENY-9999",
                  verificationUri: `${executorUrl}/device`,
                  expiresAt: Date.now() + 600_000,
                };
                current = { ...current, deviceSignIn: pending };
                return { ok: true as const, state: pending };
              },
              CancelDeviceSignIn: () => {
                current = { ...current, deviceSignIn: null };
                return { ok: true as const };
              },
              VerifyExecutorAuth: () => ({ ok: true, invalid: false, status: 200 }),
              StartControlSession: () => ({
                ok: true as const,
                session: {
                  id: "s1",
                  mode: "limited",
                  actor: "User",
                  startedAt: Date.now(),
                  expiresAt: Date.now() + 60_000,
                },
              }),
              EndControlSession: () => ({ ok: true as const }),
              OpenAgentTab: () => ({ ok: true as const, tabId: 1 }),
              RemoveAgentTab: () => ({ ok: true as const, removed: true }),
              RemoveActivity: () => ({ ok: true as const, activity: [] }),
              ClearActivity: () => ({ ok: true as const }),
              DiscoverSyncSites: () => ({ ok: true as const, sites: [] }),
              PatchSessionSync: () => ({ ok: true as const }),
              PushSessions: () => ({ ok: false as const, error: "unused" }),
              ApplySessions: () => ({ ok: false as const, error: "unused" }),
              BringBack: () => ({ ok: false as const, error: "unused" }),
              ListSynced: () => ({ ok: false as const, error: "unused" }),
              RemoveSynced: () => ({ ok: true as const, outcome: "removed" as const }),
              ClearSynced: () => ({ ok: true as const, count: 0 }),
              SetAgentsPaused: () => ({ ok: true as const }),
              GetSyncKey: () => ({ ok: false as const, error: "unused" }),
              SetSyncKey: () => ({ ok: true as const }),
            }),
          );
          return result as RuntimeResponses[K];
        }),
      requestCookieAccess: () => Effect.succeed(true),
      openOptionsPage: () => Effect.void,
      openSidePanel: () => Effect.void,
      readShortcut: () => Effect.succeed(null),
      onSyncKeyChange: () => () => undefined,
      onStorageChange: (listener) => {
        listenerBox.current = listener;
        return () => {
          listenerBox.current = null;
        };
      },
    });
    const atoms = createExtensionAtoms(layer);

    render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch to Tank sign-in" }));
    await waitFor(() => {
      expect(screen.getByText("DENY-9999")).toBeTruthy();
    });

    // Background reports denied sign-in without changing credentials.
    current = {
      ...current,
      deviceSignIn: {
        status: "error",
        executorUrl: current.settings.executorUrl,
        error: "Sign-in was denied.",
      },
    };
    listenerBox.current?.();

    // Panel stays in edit mode and displays the sign-in error.
    await waitFor(() => {
      expect(screen.getByText("Sign-in was denied.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Switch to Tank sign-in" })).toBeTruthy();
    });
  });

  test("autoBoot does not reconnect after service worker restart when dashboard disconnect persisted", async () => {
    const base = makeStatus();
    const { atoms, calls } = makeTestHarness(
      makeStatus({
        settings: {
          ...base.settings,
          authRejected: true,
          disconnectReason: "Disconnected from the server.",
        },
        channel: {
          ...base.channel,
          running: false,
          sessionId: null,
          mode: "idle",
          lastError: null,
        },
      }),
    );

    render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={true} />
      </RegistryProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Disconnected from the server.")).toBeTruthy();
    });
    expect(calls.some((call) => call._tag === "VerifyExecutorAuth")).toBe(false);
    expect(calls.some((call) => call._tag === "SaveSecrets")).toBe(false);

    const noUrlGlance = deriveGlance(
      makeStatus({
        settings: { ...base.settings, executorUrl: "", hasCredential: false, hasApiKey: false },
        executor: { ok: false, verdict: "unreachable", url: "" },
        channel: { ...base.channel, running: false, mode: "idle" },
      }),
    );
    expect(noUrlGlance.state).toBe("attention");
    expect(noUrlGlance.text).toMatch(/Enter your Tank address/i);
  });

  test("supports inline browser rename and inline sidebar settings without leaving the panel", async () => {
    const { atoms, calls } = makeTestHarness(makeStatus());
    render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    const renameBtn = await screen.findByRole("button", { name: "Rename browser" });
    fireEvent.click(renameBtn);
    const renameInput = screen.getByLabelText("Browser name");
    fireEvent.change(renameInput, { target: { value: "my-laptop" } });
    fireEvent.click(screen.getByRole("button", { name: "Save browser name" }));

    await waitFor(() => {
      expect(
        calls.some(
          (call) => call._tag === "SaveSettings" && call.settings.connectionLabel === "my-laptop",
        ),
      ).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const groupInput = screen.getByLabelText("Tab group name");
    fireEvent.change(groupInput, { target: { value: "Agent" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(
        calls.some((call) => call._tag === "SaveSettings" && call.settings.groupTitle === "Agent"),
      ).toBe(true);
    });
  });

  test("renders timed window controls inline under Tabs when only Tabs is set to For a while", async () => {
    const status = makeStatus({
      settings: {
        ...makeStatus().settings,
        accessMode: "full",
        fullAccess: "session",
        cdpMode: "off",
      },
    });
    const { atoms } = makeTestHarness(status);
    const { container } = render(
      <RegistryProvider>
        <PanelApp atoms={atoms} autoBoot={false} />
      </RegistryProvider>,
    );

    const sessionStatus = await waitFor(() => {
      const el = container.querySelector("#sessionStatus");
      expect(el).toBeTruthy();
      return el!;
    });
    const cdpHeading = screen.getByRole("heading", { name: /Developer tools/i });
    expect(
      Boolean(sessionStatus.compareDocumentPosition(cdpHeading) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  test("shows in-group status with Remove when current tab is already in Executor, and disables Add on non-website tabs", async () => {
    const inGroupStatus = makeStatus({
      activeTab: {
        id: 7,
        url: "about:blank",
        title: "about:blank",
        inGroup: true,
        canAdd: false,
      },
    });
    const { atoms: inGroupAtoms, calls: inGroupCalls } = makeTestHarness(inGroupStatus);
    render(
      <RegistryProvider>
        <PanelApp atoms={inGroupAtoms} autoBoot={false} />
      </RegistryProvider>,
    );

    expect(await screen.findByText("Current tab is in Executor")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add current tab to Executor" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => {
      expect(inGroupCalls.some((c) => c._tag === "RemoveAgentTab" && c.tabId === 7)).toBe(true);
    });

    cleanup();

    const blockedStatus = makeStatus({
      activeTab: {
        id: 8,
        url: "https://executor.example:8445/browsers",
        title: "Executor",
        inGroup: false,
        canAdd: false,
        reason: "Tank's own pages can't be added",
      },
    });
    const { atoms: blockedAtoms } = makeTestHarness(blockedStatus);
    render(
      <RegistryProvider>
        <PanelApp atoms={blockedAtoms} autoBoot={false} />
      </RegistryProvider>,
    );

    const disabledBtn = await screen.findByRole("button", {
      name: "Tank's own pages can't be added",
    });
    expect((disabledBtn as HTMLButtonElement).disabled).toBe(true);
  });

  const renderPanel = (status: ExtensionStatus) => {
    const harness = makeTestHarness(status);
    render(
      <RegistryProvider>
        <PanelApp atoms={harness.atoms} autoBoot={false} />
      </RegistryProvider>,
    );
    return harness;
  };
  const press = async (name: string) =>
    fireEvent.click(await screen.findByRole("button", { name }));
  const gate = () => {
    let open = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open: () => open() };
  };
  const isDisabled = (name: string) =>
    (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;
  const workspacePicker = () => screen.getByLabelText("Workspace") as HTMLSelectElement;

  test("session sync is on once paired, says that nothing was sent, and is absent before pairing", async () => {
    renderPanel(makeStatus());
    const toggle = await screen.findByRole("switch", { name: "Session sync" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Ready · Nothing sent yet")).toBeTruthy();
    cleanup();

    const paired = makeStatus();
    renderPanel(
      makeStatus({
        settings: { ...paired.settings, hasCredential: false, authMethod: "none" },
        channel: { ...paired.channel, running: false, mode: "idle" },
      }),
    );
    await screen.findByLabelText("Tank address");
    expect(screen.queryByRole("switch", { name: "Session sync" })).toBeNull();
  });

  test("names a workspace once in the summary and switch button for a long ID", async () => {
    const base = makeStatus();
    const id = "12345678-abcd-4321-bcde-123456789abc";
    const sessionSync = applySessionSyncPatch(base.settings.sessionSync, {
      addWorkspace: id,
      workspaceId: id,
    });
    const { control } = renderPanel(makeStatus({ settings: { ...base.settings, sessionSync } }));
    control.otherWorkspaces = [{ id: "87654321-abcd-4321-bcde-123456789abc", count: 1 }];
    await press("Choose sites to sync");
    const summary = await screen.findByLabelText("What will be sent");
    expect(summary.textContent).toContain("ToWorkspace 12345678, shared");
    await press("Refresh");
    expect(
      await screen.findByRole("button", { name: "Switch to workspace 87654321" }),
    ).toBeTruthy();
  });

  test("nothing is selected until the user says so, and the last step tells what goes where", async () => {
    const { calls, settings } = renderPanel(makeStatus());
    await press("Choose sites to sync");
    const github = await screen.findByRole("button", { name: "github.com" });
    expect(github.getAttribute("aria-pressed")).toBe("false");
    expect(isDisabled("Sync 0 sites")).toBe(true);
    const summary = screen.getByLabelText("What will be sent").textContent;
    expect(summary).toContain("ToWorkspace Default, shared");
    expect(summary).toContain("Every browser with your sync key and this Tank");
    expect(summary).toContain("Sign-in sessions & cookies, Open tabs, Site storage");

    await press("Select signed-in (2)");
    expect(screen.getByText("2 of 3 sites selected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "news.example" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(calls.some((call) => call._tag === "PushSessions")).toBe(false);

    fireEvent.click(github);
    await press("Sync 1 site");
    await screen.findByText("Synced · 1 site · End-to-end encrypted");
    expect(calls.find((call) => call._tag === "PushSessions")).toEqual({
      _tag: "PushSessions",
      ...syncBinding(settings()),
      origins: ["https://linear.app"],
      choiceId: "",
    });
  });

  test("a review that ends under other settings is thrown away", async () => {
    for (const patch of [{ workspaceId: "work" }, { excludedDomains: { add: ["github.com"] } }]) {
      const { calls, control } = renderPanel(makeStatus());
      const held = gate();
      control.gates.DiscoverSyncSites = held.promise;
      await press("Choose sites to sync");
      await waitFor(() => expect(calls.at(-1)?._tag).toBe("DiscoverSyncSites"));
      control.patchElsewhere(patch);
      await waitFor(() => {
        if (patch.workspaceId) expect(workspacePicker().value).toBe("work");
        else expect(screen.getByLabelText("Remove github.com")).toBeTruthy();
      });
      held.open();
      await screen.findByText("Sync settings changed meanwhile. Review the sites again.");
      expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull();
      cleanup();
    }
  });

  test("a changed list or workspace takes away what it no longer allows", async () => {
    const { control } = renderPanel(makeStatus());
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    await press("Always exclude github.com");
    await screen.findByText("1 of 2 sites selected");
    expect(screen.queryByRole("button", { name: "github.com" })).toBeNull();

    control.patchElsewhere({ allowedDomains: { workspaceId: "default", add: ["news.example"] } });
    await screen.findByText("0 of 1 site selected");
    // Allowing a site again does not select it again.
    control.patchElsewhere({
      allowedDomains: { workspaceId: "default", remove: ["news.example"] },
    });
    await waitFor(() => expect(screen.queryByLabelText("Remove news.example")).toBeNull());
    expect(screen.getByText("0 of 1 site selected")).toBeTruthy();

    control.patchElsewhere({ workspaceId: "work" });
    await screen.findByRole("button", { name: "Choose sites to sync" });
  });

  test("sync controls save only what was changed, on top of changes made elsewhere", async () => {
    const { calls, control, policy } = renderPanel(makeStatus());
    await screen.findByRole("button", { name: "Open tabs" });
    // The panel does not know of this one when the click comes.
    const held = gate();
    control.gates.GetStatus = held.promise;
    control.patchElsewhere({
      requireVerifiedHardware: false,
      excludedDomains: { add: ["x.test"] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open tabs" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove chase.com" }));
    await waitFor(() => expect(policy().excludedDomains).not.toContain("chase.com"));
    held.open();
    delete control.gates.GetStatus;
    expect(policy()).toMatchObject({
      requireVerifiedHardware: false,
      what: { cookiesAndAuth: true, openTabs: false },
    });
    expect(policy().excludedDomains).toContain("x.test");
    expect(calls.filter((call) => call._tag === "PatchSessionSync")).toEqual([
      { _tag: "PatchSessionSync", patch: { what: { openTabs: false } } },
      { _tag: "PatchSessionSync", patch: { excludedDomains: { remove: ["chase.com"] } } },
    ]);

    await waitFor(() => expect(workspacePicker().disabled).toBe(false));
    fireEvent.change(workspacePicker(), { target: { value: "work" } });
    await waitFor(() => expect(policy().workspaceId).toBe("work"));
    fireEvent.click(screen.getByRole("switch", { name: "Session sync" }));
    await screen.findByText("Paused · Nothing leaves this browser");
    expect(screen.queryByRole("button", { name: "Choose sites to sync" })).toBeNull();
    expect(policy()).toMatchObject({ enabled: false, workspaceId: "work" });
  });

  test("a setting that could not be saved is not passed over", async () => {
    const { control, policy } = renderPanel(makeStatus());
    control.saveError = "Chrome could not save that setting.";
    fireEvent.click(await screen.findByLabelText(/Only sync to verified hardware/));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Not saved. Chrome could not save that setting.",
    );
    expect(policy().requireVerifiedHardware).toBe(false);
  });

  test("each request says which server, sign-in, workspace and policy it was made for", async () => {
    const { calls, settings } = renderPanel(makeStatus());
    const shown = syncBinding(settings());
    expect(shown).toMatchObject({
      executorUrl: "https://executor.example:8445",
      credentialGeneration: 3,
      workspaceId: "default",
    });
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    await press("Sync 2 sites");
    await screen.findByText("Synced · 2 sites · End-to-end encrypted");
    await press("Bring updates back");
    await screen.findByText("There is nothing newer to apply.");
    for (const tag of ["DiscoverSyncSites", "PushSessions", "ApplySessions"] as const) {
      expect(calls.find(({ _tag }) => _tag === tag)).toMatchObject({ _tag: tag, ...shown });
    }
  });

  test("no sync setting can be changed while an operation runs", async () => {
    const { calls, control } = renderPanel(makeStatus());
    await press("Remove chase.com");
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    const names = [
      "Always exclude github.com",
      "Open tabs",
      "Remove paypal.com",
      "Exclude banking, crypto & passwords",
      "Copy sync key",
    ];
    const controls = () => [
      ...names.map((name) => screen.getByRole("button", { name })),
      screen.getByRole("switch", { name: "Session sync" }),
      screen.getByLabelText(/Only sync to verified hardware/),
      screen.getByLabelText("Only these sites in this workspace"),
      screen.getByLabelText("Excluded sites"),
      workspacePicker(),
    ];
    const off = () => controls().map((item) => (item as HTMLButtonElement).disabled);
    await waitFor(() => expect(off().some(Boolean)).toBe(false));
    const saves = () => calls.filter(({ _tag }) => _tag === "PatchSessionSync").length;
    const before = saves();

    const held = gate();
    control.gates.PushSessions = held.promise;
    await press("Sync 2 sites");
    await waitFor(() => expect(off().every(Boolean)).toBe(true));
    for (const item of controls()) fireEvent.click(item);
    expect(saves()).toBe(before);
    held.open();
    await waitFor(() => expect(workspacePicker().disabled).toBe(false));
  });

  test("a save that breaks down does not hold up the next one", async () => {
    const { control, policy } = renderPanel(makeStatus());
    control.saveCrash = true;
    await press("Open tabs");
    expect((await screen.findByRole("alert")).textContent).toContain("Not saved.");
    await waitFor(() => expect(isDisabled("Choose sites to sync")).toBe(false));
    control.saveCrash = false;
    await press("Open tabs");
    await waitFor(() => expect(policy().what.openTabs).toBe(false));
    await waitFor(() => expect(isDisabled("Choose sites to sync")).toBe(false));
  });

  test("other kinds of data or another sign-in need a new review", async () => {
    const { control } = renderPanel(makeStatus());
    for (const change of [
      () => press("Sign-in sessions & cookies"),
      () => press("Site storage"),
      async () => control.signInAgain(),
    ]) {
      await press("Choose sites to sync");
      await screen.findByRole("group", { name: "Review sites" });
      await change();
      await waitFor(() => expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull());
      await waitFor(() => expect(isDisabled("Choose sites to sync")).toBe(false));
    }
  });

  test("a review is dropped when Chrome takes the access to cookies back", async () => {
    const { calls, control } = renderPanel(makeStatus());
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    control.cookieAccess = false;
    await press("Sync 2 sites");
    await screen.findByText(/did not allow access to cookies/);
    expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull();
    expect(calls.some(({ _tag }) => _tag === "PushSessions")).toBe(false);
  });

  test("a review is dropped on every way to learn that cookies are out of reach", async () => {
    const { control } = renderPanel(makeStatus());
    const review = () => screen.queryByRole("group", { name: "Review sites" });
    for (const [lose, action] of [
      [() => (control.cookieAccess = false), "Sync 2 sites"],
      [() => (control.cookiesLost = true), "Sync 2 sites"],
    ] as const) {
      await press("Choose sites to sync");
      await press("Select signed-in (2)");
      expect(review()).toBeTruthy();
      lose();
      await press(action);
      expect((await screen.findByRole("alert")).textContent).toMatch(/access to cookies/);
      expect(review()).toBeNull();

      // Finding sites is refused in the same way, and leaves no review behind.
      await press("Choose sites to sync");
      expect((await screen.findByRole("alert")).textContent).toMatch(/access to cookies/);
      expect(review()).toBeNull();
      control.cookieAccess = true;
      control.cookiesLost = false;
      await waitFor(() => expect(isDisabled("Choose sites to sync")).toBe(false));
    }
  });

  test("the live client passes on why the background refused", async () => {
    const scope = globalThis as unknown as { chrome?: unknown };
    const before = scope.chrome;
    scope.chrome = {
      runtime: {
        sendMessage: async () => ({ ok: false, error: "No cookies.", code: "no_cookie_access" }),
      },
    };
    try {
      const error = await Effect.runPromise(
        ExtensionClient.pipe(
          Effect.flatMap((client) => client.call({ _tag: "GetSyncKey" })),
          Effect.flip,
          Effect.provide(ExtensionClientLive),
        ),
      );
      expect(error).toMatchObject({ message: "No cookies.", code: "no_cookie_access" });
    } finally {
      scope.chrome = before;
    }
  });

  test("a save that fails after a switch is not said in the other workspace", async () => {
    const { control } = renderPanel(makeStatus());
    const held = gate();
    control.gates.PatchSessionSync = held.promise;
    control.saveError = "Chrome could not save that setting.";
    await press("Open tabs");
    control.patchElsewhere({ workspaceId: "work" });
    await waitFor(() => expect(workspacePicker().value).toBe("work"));
    held.open();
    await waitFor(() => expect(isDisabled("Choose sites to sync")).toBe(false));
    expect(screen.queryByText(/Not saved/)).toBeNull();
  });

  test("what happened in one workspace is not said in another", async () => {
    const { control } = renderPanel(makeStatus());
    const text = "There is nothing newer to apply.";
    await press("Bring updates back");
    await screen.findByText(text);
    control.patchElsewhere({ workspaceId: "work" });
    await waitFor(() => expect(screen.queryByText(text)).toBeNull());

    // One that ends after the switch, too.
    const held = gate();
    control.gates.ApplySessions = held.promise;
    await press("Bring updates back");
    control.patchElsewhere({ workspaceId: "personal" });
    await waitFor(() => expect(workspacePicker().value).toBe("personal"));
    held.open();
    await waitFor(() => expect(isDisabled("Bring updates back")).toBe(false));
    expect(screen.queryByText(text)).toBeNull();
  });

  test("a push that left out a site for its size is shown as a problem", async () => {
    const { control } = renderPanel(makeStatus());
    control.pushTooLarge = 1;
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    await press("Sync 2 sites");
    expect((await screen.findByRole("alert")).textContent).toBe("1 site left out: too much data.");
  });

  test("an earlier choice of places stops everything until its loss is confirmed", async () => {
    const base = makeStatus();
    const { sharedAccessConfirmed: _new, ...earlier } = SESSION_SYNC_DEFAULTS;
    const sessionSync = normalizeSessionSyncPolicy({
      ...earlier,
      targets: { first: true, second: false, third: false, fourth: false },
    });
    const { calls, policy } = renderPanel(
      makeStatus({ settings: { ...base.settings, sessionSync } }),
    );
    const question = await screen.findByRole("group", {
      name: "Confirm who can open synced sites",
    });
    expect(question.textContent).toContain("Every browser with your sync key and access");
    expect(screen.queryByRole("button", { name: "Choose sites to sync" })).toBeNull();

    await press("Share with the whole workspace");
    await press("Choose sites to sync");
    expect(policy().sharedAccessConfirmed).toBe(true);
    expect(calls.filter(({ _tag }) => _tag === "PatchSessionSync")).toEqual([
      { _tag: "PatchSessionSync", patch: { sharedAccessConfirmed: true } },
    ]);
    const summary = await screen.findByLabelText("What will be sent");
    expect(summary.textContent).toContain("Workspace Default, shared");
    // Nothing offers a choice of places that Tank would not keep to.
    for (const name of ["Verified browser", "Local browser", "Remote browser"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  test("each reason in a receipt has its own words", () => {
    const say = (patch: Partial<SyncReceipt>) =>
      receiptNotice({ ...emptyReceipt, origins: 1, ...patch });
    expect(say({})).toBe("");
    expect(say({ tooLarge: 1 })).toBe("1 site left out: too much data.");
    for (const [patch, words] of [
      [{ interrupted: 2 }, "Not confirmed: 2 sites."],
      [{ unopened: 1 }, "does not open with your sync key"],
      [{ conflicts: 1 }, "Changed meanwhile: 1 site."],
      [{ overLimit: 1 }, "Tank is full"],
      [{ failed: 1 }, "1 site not sent."],
    ] as const) {
      expect(say(patch)).toContain(words);
      expect(say(patch)).not.toContain("too much data");
    }
    expect(say({ direction: "apply", interrupted: 1 })).toContain("1 site not reached");
  });

  test("one operation at a time: the others are off until it ends", async () => {
    const { calls, control } = renderPanel(makeStatus());
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    const key = screen.getByLabelText("Sync key from another browser") as HTMLInputElement;
    fireEvent.change(key, { target: { value: "tank-sync-1.other" } });
    expect(isDisabled("Use")).toBe(false);

    const held = gate();
    control.gates.PushSessions = held.promise;
    await press("Sync 2 sites");
    await waitFor(() => expect(workspacePicker().disabled).toBe(true));
    for (const name of ["Use", "Copy sync key", "Cancel"]) {
      expect(isDisabled(name), name).toBe(true);
    }
    expect(key.disabled).toBe(true);
    // A form can still be sent with the Enter key.
    fireEvent.submit(key.form!);
    expect(calls.some((call) => call._tag === "SetSyncKey")).toBe(false);

    held.open();
    await screen.findByText("Synced · 2 sites · End-to-end encrypted");
    expect(workspacePicker().disabled).toBe(false);
    expect(isDisabled("Bring updates back")).toBe(false);
  });

  test("asks Chrome for cookies on a click, only when they are wanted, and takes a no", async () => {
    const { calls, control } = renderPanel(makeStatus());
    await screen.findByRole("button", { name: "Choose sites to sync" });
    expect(control.cookieQuestions).toBe(0);
    control.cookieAccess = false;
    for (const name of ["Choose sites to sync", "Bring updates back"]) {
      await press(name);
      expect((await screen.findByRole("alert")).textContent).toContain(
        "Chrome did not allow access to cookies.",
      );
    }
    expect(control.cookieQuestions).toBe(2);
    expect(calls.some(({ _tag }) => _tag === "DiscoverSyncSites" || _tag === "ApplySessions")).toBe(
      false,
    );
    // The rest of the panel is not affected.
    expect(screen.getByText("Connected")).toBeTruthy();

    await press("Sign-in sessions & cookies");
    await waitFor(() => expect(isDisabled("Choose sites to sync")).toBe(false));
    await press("Choose sites to sync");
    await screen.findByRole("group", { name: "Review sites" });
    expect(control.cookieQuestions).toBe(2);
  });

  test("shows only the receipt of the workspace in use", async () => {
    const { control } = renderPanel(
      makeStatus({ receiptsByWorkspace: { default: { ...emptyReceipt, origins: 4 } } }),
    );
    await screen.findByText("Synced · 4 sites · End-to-end encrypted");
    control.patchElsewhere({ workspaceId: "work" });
    await screen.findByText("Ready · Nothing sent yet");
  });

  test("settings that can't be read ask for a workspace before sync can be on again", async () => {
    const base = makeStatus();
    const sessionSync = normalizeSessionSyncPolicy({
      ...SESSION_SYNC_DEFAULTS,
      workspaceId: "gone",
    });
    const { policy } = renderPanel(makeStatus({ settings: { ...base.settings, sessionSync } }));
    await screen.findByText("Paused · Pick a workspace");
    const toggle = screen.getByRole("switch", { name: "Session sync" }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    fireEvent.change(workspacePicker(), { target: { value: "personal" } });
    await screen.findByText("Paused · Nothing leaves this browser");
    expect(policy()).toMatchObject({ enabled: false, workspaceId: "personal" });
    fireEvent.click(toggle);
    await screen.findByText("Ready · Nothing sent yet");
  });

  test("a refused bring-back shows the reason", async () => {
    renderPanel(makeStatus());
    await press("Bring updates back");
    expect(await screen.findByText("There is nothing newer to apply.")).toBeTruthy();
  });

  const renderPreview = (preset: DevPreset) => {
    const preview = createDevPreviewLayer(preset);
    render(
      <RegistryProvider>
        <PanelApp atoms={createExtensionAtoms(preview.layer)} autoBoot={false} />
      </RegistryProvider>,
    );
  };
  const useKey = async (syncKey: string) => {
    fireEvent.change(await screen.findByLabelText("Sync key from another browser"), {
      target: { value: syncKey },
    });
    await press("Use");
  };

  test("the preview plays through workspaces, exclusions, bring-back and a replaced key", async () => {
    renderPreview("connected");
    await press("Bring updates back");
    await screen.findByText("Brought 2 sites back into Chrome.");
    await press("Bring updates back");
    await screen.findByText("There is nothing newer to apply.");

    fireEvent.change(workspacePicker(), { target: { value: "work" } });
    await screen.findByText("Ready · Nothing sent yet");
    await useKey("nonsense");
    await screen.findByText("That is not a sync key.");
    await useKey(createSyncKey());
    await screen.findByText("This browser now uses that sync key.");
    await press("Bring updates back");
    await screen.findByText("Tank uses another sync key. Use the same key here.");

    await press("Choose sites to sync");
    await press("Always exclude github.com");
    await screen.findByText("0 of 2 sites selected");
    await waitFor(() => expect(isDisabled("Cancel")).toBe(false));
    await press("Cancel");
    await waitFor(() => expect(isDisabled("Choose sites to sync")).toBe(false));
    await press("Choose sites to sync");
    await press("Select signed-in (1)");
    expect(screen.queryByRole("button", { name: "github.com" })).toBeNull();
    await press("Sync 1 site");
    await screen.findByText("Synced · 1 site · End-to-end encrypted");
    // Tank now has sessions under the new key.
    await press("Bring updates back");
    await screen.findByText("Brought 2 sites back into Chrome.");
  });

  test("the preview shows an old server, no sites, a part, no cookies and damaged settings", async () => {
    renderPreview("sync-unsupported");
    await press("Bring updates back");
    await screen.findByText("This server does not support session sync yet.");
    cleanup();
    renderPreview("sync-empty");
    await press("Choose sites to sync");
    await screen.findByText("No sites to sync. Excluded sites are not listed.");
    cleanup();
    renderPreview("sync-partial");
    await press("Bring updates back");
    await screen.findByText("Updated · 1 site · 1 only in part · End-to-end encrypted");
    cleanup();
    renderPreview("sync-unconfirmed");
    await press("Share with the whole workspace");
    await screen.findByRole("button", { name: "Choose sites to sync" });
    cleanup();
    renderPreview("sync-no-cookies");
    await press("Choose sites to sync");
    await screen.findByText(/did not allow access to cookies/);
    cleanup();
    renderPreview("sync-damaged");
    await screen.findByText("Paused · Pick a workspace");
  });

  test("take over is one click, says who works, and gives the browser back on another", async () => {
    const base = makeStatus();
    const { calls } = renderPanel(
      makeStatus({
        channel: {
          ...base.channel,
          activeUse: {
            startedAt: Date.now(),
            actor: "Claude",
            tool: "click",
            summary: "Claude is clicking…",
          },
        },
      }),
    );
    const control = await screen.findByRole("region", { name: "Agent control" });
    expect(control.textContent).toContain("Agent active");
    expect(control.textContent).toContain("Claude is clicking…");
    await press("Take over");
    await screen.findByText("You're in control");
    expect(control.dataset.state).toBe("paused");
    await press("Let agents continue");
    await screen.findByText("Agents ready");
    const asked = calls.filter((call) => call._tag === "SetAgentsPaused");
    expect(asked.map((call) => call.paused)).toEqual([true, false]);
  });

  test("a pause that could not be saved is shown as one, beside the reason", async () => {
    const { control } = renderPanel(makeStatus());
    control.pauseFails = true;
    await press("Pause");
    await screen.findByText("You're in control");
    expect(screen.queryByText("Agents ready")).toBeNull();
    const alerts = () => screen.queryAllByRole("alert").map((item) => item.textContent);
    expect(alerts()).toEqual(["Not saved."]);
    expect(isDisabled("Let agents continue")).toBe(false);

    // Settled with the shortcut, so the reason is gone too.
    act(() => control.pauseElsewhere(false));
    await screen.findByText("Agents ready");
    await waitFor(() => expect(alerts()).toEqual([]));
  });

  test("a pause by the shortcut that could not be saved says so in the panel", async () => {
    const { control } = renderPanel(makeStatus());
    await screen.findByText("Agents ready");
    act(() => control.pauseElsewhere(true, "Chrome could not save it."));
    expect((await screen.findByRole("alert")).textContent).toBe("Chrome could not save it.");
    expect(screen.getByText("You're in control")).toBeTruthy();
  });

  test("the shortcut that is shown is the one the browser has", async () => {
    const first = renderPanel(makeStatus());
    const pause = () => screen.findByRole("button", { name: "Pause" });
    await waitFor(async () => expect((await pause()).title).toBe("Alt+Shift+P"));
    // Changed on Chrome's own page, and the user comes back.
    first.control.shortcut = "Ctrl+Shift+1";
    act(() => first.control.pauseElsewhere(false));
    await waitFor(async () => expect((await pause()).title).toBe("Ctrl+Shift+1"));
    cleanup();

    for (const [shortcut, shown, text] of [
      ["Ctrl+Shift+1", ["Ctrl+Shift+1"], /You can change it at/],
      ["", [], /No shortcut is set\. Set one at/],
      [null, [], /You can set the shortcut at/],
    ] as const) {
      const harness = makeTestHarness(makeStatus());
      harness.control.shortcut = shortcut;
      render(
        <RegistryProvider>
          <OptionsApp atoms={harness.atoms} />
        </RegistryProvider>,
      );
      const section = await screen.findByRole("region", { name: "Keyboard shortcut" });
      await waitFor(() => expect(section.textContent).toMatch(text));
      expect([...section.querySelectorAll("kbd")].map((key) => key.textContent)).toEqual(shown);
      expect(section.textContent).not.toContain("Alt+Shift+P");
      cleanup();
      const other = renderPanel(makeStatus());
      other.control.shortcut = shortcut;
      act(() => other.control.pauseElsewhere(false));
      await waitFor(async () => expect((await pause()).title).toBe(shortcut ?? ""));
      cleanup();
    }
  });

  const onTank = (patch: Partial<SyncedSite> = {}): SyncedSite => ({
    id: "bsess_1",
    version: 4,
    origin: "https://github.com",
    host: "github.com",
    updatedAt: Date.now(),
    bytes: 10,
    from: "Laptop",
    ownKey: true,
    ...patch,
  });

  test("clearing names the workspace by its exact id", async () => {
    const workspaceId = "3f0c1c9e-7f35-4c1e-9d0a-0d6f5b1f2a11";
    for (const id of ["work", "Work", workspaceId]) {
      const base = makeStatus();
      const sessionSync = applySessionSyncPatch(SESSION_SYNC_DEFAULTS, {
        addWorkspace: id,
        workspaceId: id,
      });
      const { control } = renderPanel(makeStatus({ settings: { ...base.settings, sessionSync } }));
      control.synced = [onTank()];
      await press("Clear synced sessions");
      const question = await screen.findByRole("group", { name: "Confirm clearing" });
      expect(question.querySelector("code")?.textContent).toBe(id);
      cleanup();
    }
  });

  test.each([
    ["absent", "github.com was already gone from Tank.", "status", []],
    ["replaced", "github.com was synced again meanwhile, so it is still in Tank.", "alert", [5]],
  ] as const)("a removal that finds the site %s says so", async (removal, text, role, left) => {
    const { calls, control } = renderPanel(
      makeStatus({ chosenSites: chosen(["https://github.com"]) }),
    );
    control.synced = [onTank()];
    control.removal = removal;
    await press("Refresh");
    await press("Remove github.com from Tank");
    const said = await screen.findByText((content) => content.startsWith(text));
    expect(said.getAttribute("role")).toBe(role);
    expect(screen.queryByText("Removed github.com from Tank.")).toBeNull();
    expect(control.synced.map(({ version }) => version)).toEqual(left);
    // The new list is on screen: the next press is about what is there now.
    if (removal === "replaced") {
      control.removal = "removed";
      // It is out of what this browser sends, whatever Tank had.
      expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
      await press("Remove github.com from Tank");
      await screen.findByText("Removed github.com from Tank.");
      const asked = calls.filter((call) => call._tag === "RemoveSynced");
      // Each press names the version that was on screen.
      expect(asked.map(({ id, version }) => [id, version])).toEqual([
        ["bsess_1", 4],
        ["bsess_1", 5],
      ]);
    }
  });

  test("a double click on Remove is one press, whatever is under the pointer by then", async () => {
    const { calls, control } = renderPanel(makeStatus());
    const remove = (host: string) =>
      screen.getByRole("button", { name: `Remove ${host} from Tank` });
    const removals = () => calls.filter((call) => call._tag === "RemoveSynced").length;
    const linear = onTank({ id: "bsess_2", origin: "https://linear.app", host: "linear.app" });
    control.synced = [onTank(), linear];
    control.removal = "replaced";
    await press("Refresh");
    await screen.findByText("github.com");
    fireEvent.click(remove("github.com"), { detail: 1 });
    await screen.findByText(/github\.com was synced again meanwhile/);
    await waitFor(() => expect(isDisabled("Remove github.com from Tank")).toBe(false));
    // The newer copy is in the same row now.
    fireEvent.click(remove("github.com"), { detail: 2 });
    control.removal = "removed";
    fireEvent.click(remove("github.com"), { detail: 1 });
    await screen.findByText("Removed github.com from Tank.");
    await waitFor(() => expect(isDisabled("Remove linear.app from Tank")).toBe(false));
    // The next site has moved up.
    fireEvent.click(remove("linear.app"), { detail: 2 });
    expect(removals()).toBe(2);
    expect(control.synced).toEqual([linear]);
    // The keyboard has no count of clicks.
    fireEvent.click(remove("linear.app"), { detail: 0 });
    await screen.findByText("Removed linear.app from Tank.");
  });

  test("a removal without a clear answer leaves the site out of Sync now, and shows what is there", async () => {
    const { control } = renderPanel(makeStatus({ chosenSites: chosen(["https://github.com"]) }));
    control.synced = [onTank()];
    control.removalError = "Not confirmed. Tank did not answer.";
    await press("Refresh");
    control.synced = [onTank({ version: 5, from: "Desktop" })];
    await press("Remove github.com from Tank");
    expect((await screen.findByText(control.removalError)).getAttribute("role")).toBe("alert");
    await screen.findByText(/Desktop/);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull());
  });

  test("Bring back asks first, names the browser and the time, and asks for the copy on screen", async () => {
    const { calls, control } = renderPanel(makeStatus());
    const back = () => calls.filter((call) => call._tag === "BringBack");
    control.synced = [onTank({ updatedAt: Date.now() - 3 * 3_600_000 })];
    await press("Refresh");
    await press("Bring back github.com…");
    const question = await screen.findByRole("group", { name: "Bring back github.com" });
    expect(question.textContent).toContain("sent by Laptop 3 h ago?");
    expect(question.textContent).toContain("It replaces what this browser has");
    await press("Cancel");
    expect(back()).toEqual([]);
    await press("Bring back github.com…");
    await press("Bring back");
    await screen.findByText("Brought github.com back into Chrome.");
    expect(back()).toMatchObject([{ id: "bsess_1", version: 4, origin: "https://github.com" }]);
    expect(control.cookieQuestions).toBe(1);
    expect(screen.queryByRole("group", { name: "Bring back github.com" })).toBeNull();
  });

  test("the question of Bring back goes when another copy of the site is listed", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [onTank()];
    await press("Refresh");
    await press("Bring back github.com…");
    await screen.findByRole("group", { name: "Bring back github.com" });
    control.synced = [onTank({ version: 5, from: "Desktop" })];
    await press("Refresh");
    await screen.findByText(/Desktop/);
    expect(screen.queryByRole("group", { name: "Bring back github.com" })).toBeNull();
  });

  test("Bring back says what came back only in part, and shows the new copy after a change", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [onTank()];
    control.backInPart = true;
    await press("Refresh");
    await press("Bring back github.com…");
    await press("Bring back");
    await screen.findByText(/^In part: github.com\. Some of it did not come back\./);
    control.backFailure = { error: "Another browser changed it meanwhile.", code: "conflict" };
    control.synced = [onTank({ version: 5, from: "Desktop" })];
    await press("Bring back github.com…");
    await press("Bring back");
    await screen.findByText("Another browser changed it meanwhile.");
    await screen.findByText(/Desktop/);
  });

  test("a copy that this key can't open, or a paused sync, offers no Bring back", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [onTank({ ownKey: false })];
    await press("Refresh");
    await screen.findByText("github.com");
    expect(screen.queryByRole("button", { name: "Bring back github.com…" })).toBeNull();
    control.synced = [onTank()];
    await press("Refresh");
    await screen.findByRole("button", { name: "Bring back github.com…" });
    control.patchElsewhere({ enabled: false });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Bring back github.com…" })).toBeNull(),
    );
  });

  test.each([
    [{ interrupted: 1 }, /^Not confirmed: 1 site\./],
    [{ conflicts: 1 }, /^Changed meanwhile: 1 site\./],
  ] as const)(
    "a sync that leaves a site open (%o) shows what is in Tank",
    async (leaves, words) => {
      const { control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB]) }));
      control.pushLeaves = leaves;
      control.synced = [onTank({ from: "Desktop" })];
      await press("Sync now");
      expect((await screen.findByText(words)).getAttribute("role")).toBe("alert");
      const row = await screen.findByText(/Desktop/);
      expect(row.closest("details")?.open).toBe(true);
    },
  );

  test("a sync that fails reads the choice and the list again", async () => {
    const { calls, control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB]) }));
    control.pushError = "Tank did not answer.";
    control.synced = [onTank({ from: "Desktop" })];
    await press("Sync now");
    await screen.findByText("Tank did not answer.");
    await screen.findByText(/Desktop/);
    const after = calls.slice(calls.findIndex((call) => call._tag === "PushSessions"));
    expect(after.map((call) => call._tag)).toEqual(
      expect.arrayContaining(["ListSynced", "GetStatus"]),
    );
  });

  test("a first send that fails closes the review, and the same sites go with one more press", async () => {
    const { calls, control } = renderPanel(makeStatus({ chosenSites: chosen([]) }));
    control.pushError = "Tank did not answer.";
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    await press("Sync 2 sites");
    await screen.findByText("Tank did not answer.");
    expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull();
    control.pushError = "";
    await press("Sync now");
    await screen.findByText(/^Synced · 2 sites/);
    expect(calls.filter((call) => call._tag === "PushSessions")).toHaveLength(2);
    expect(screen.queryByText(/changed meanwhile/)).toBeNull();
  });

  test.each(["cut_off", "no_answer"] as const)(
    "a copy that is counted as taken but did not come back (%s) is offered in the list, which opens",
    async (code) => {
      const { control } = renderPanel(makeStatus());
      control.synced = [onTank()];
      const error = "It stopped." + (code === "no_answer" ? "" : " Press Bring back in the list.");
      control.applyFailure = control.backFailure = { error, code };
      await press("Bring updates back");
      await screen.findByText("It stopped. Press Bring back in the list.");
      expect((await screen.findByText("github.com")).closest("details")?.open).toBe(true);
      control.synced = [onTank({ version: 5, from: "Desktop" })];
      await press("Bring back github.com…");
      await press("Bring back");
      await screen.findByText(/Desktop/);
      await screen.findByText("It stopped. Press Bring back in the list.");
    },
  );

  test("a send that fails before its choice is saved keeps the review, and what was taken out of it", async () => {
    const both = [GITHUB, "https://linear.app"];
    const { calls, control } = renderPanel(makeStatus({ chosenSites: chosen(both) }));
    control.pushErrorEarly = "It stopped.";
    control.pushCode = "no_answer";
    await press("Change sites");
    await press("linear.app");
    await press("Sync 1 site");
    // Nothing was sent, as far as anybody knows, so nothing is promised about "Sync now".
    await screen.findByText("It stopped.");
    expect(screen.queryByRole("group", { name: "Review sites" })).not.toBeNull();
    control.pushErrorEarly = "";
    control.pushError = "It stopped.";
    await press("Sync 1 site");
    await screen.findByText(/^Not confirmed: 1 site\. It stopped\./);
    expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull();
    control.pushError = "";
    await press("Sync now");
    await screen.findByText(/^Synced · 1 site/);
    const sent = calls.flatMap((call) => (call._tag === "PushSessions" ? [call.origins] : []));
    expect(sent).toEqual([[GITHUB], [GITHUB], [GITHUB]]);
  });

  test("a Clear without an answer reads the list again, and leaves no review open", async () => {
    const { control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB]) }));
    control.synced = [onTank()];
    control.clearAnswerLost = true;
    await press("Change sites");
    await press("Clear synced sessions");
    await press("Clear");
    await screen.findByText("Tank did not answer.");
    await waitFor(() => expect(screen.queryByText("Laptop", { exact: false })).toBeNull());
    expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull();
  });

  test("a worker that Chrome ended is named in our own words", async () => {
    const stub = globalThis as unknown as { chrome?: unknown };
    const before = stub.chrome;
    const sendMessage = () =>
      Promise.reject(new Error("The message port closed before a response"));
    stub.chrome = { runtime: { sendMessage } };
    const asked = ExtensionClient.pipe(
      Effect.flatMap((client) => client.call({ _tag: "GetStatus" })),
      Effect.flip,
      Effect.provide(ExtensionClientLive),
    );
    expect(await Effect.runPromise(asked)).toMatchObject({
      message: "The extension stopped before it answered.",
      code: "no_answer",
    });
    stub.chrome = before;
  });

  test("a review of a choice that changed elsewhere is not sent, and closes", async () => {
    const { control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB]) }));
    await press("Change sites");
    await screen.findByRole("group", { name: "Review sites" });
    control.chooseElsewhere([]);
    await press("Sync 1 site");
    await screen.findByText("The chosen sites changed meanwhile. Review them again.");
    expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull();
  });

  test("a browser that lost its history is sent to the list, which opens", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [onTank()];
    control.applyFailure = { error: "Nothing newer was found.", code: "history_lost" };
    await press("Bring updates back");
    await screen.findByText("Nothing newer was found.");
    expect((await screen.findByText("github.com")).closest("details")?.open).toBe(true);
  });

  test.each(["Remove", "Clear"])(
    "%s in one workspace takes no choice away in the one that is opened meanwhile",
    async (what) => {
      const { calls, control } = renderPanel(
        makeStatus({ chosenSites: chosen(["https://github.com"]) }),
      );
      control.synced = [onTank()];
      const held = gate();
      if (what === "Remove") {
        await press("Refresh");
        control.gates.RemoveSynced = held.promise;
        await press("Remove github.com from Tank");
      } else {
        await press("Clear synced sessions");
        control.gates.ClearSynced = held.promise;
        await press("Clear");
      }
      await waitFor(() => expect(calls.at(-1)?._tag).toBe(`${what}Synced`));
      control.patchElsewhere({ addWorkspace: "work", workspaceId: "work" });
      await waitFor(() => expect(workspacePicker().value).toBe("work"));
      held.open();
      await waitFor(() => expect(isDisabled("Sync now")).toBe(false));
      await press("Sync now");
      await waitFor(() =>
        expect(calls.find((call) => call._tag === "PushSessions")).toMatchObject({
          workspaceId: "work",
          origins: ["https://github.com"],
        }),
      );
    },
  );

  test("another sync key marks the listed sessions anew, without a refresh", async () => {
    const { calls, control } = renderPanel(makeStatus());
    const listed = () => calls.filter((call) => call._tag === "ListSynced").length;
    const useKey = async () => {
      fireEvent.change(await screen.findByLabelText("Sync key from another browser"), {
        target: { value: createSyncKey() },
      });
      fireEvent.submit(screen.getByLabelText("Sync key from another browser").closest("form")!);
      await screen.findByText(/This browser now uses that sync key\./);
    };
    await useKey();
    // Nothing was listed yet, so there is nothing to ask Tank for.
    expect(listed()).toBe(0);
    control.synced = [onTank()];
    await press("Refresh");
    await screen.findByText("github.com");
    expect(screen.queryByText(/Another sync key/)).toBeNull();
    await useKey();
    await screen.findByText(/Another sync key/);
    expect(listed()).toBe(2);
    expect(screen.getByText(/This browser now uses that sync key\./)).toBeTruthy();
  });

  test("a sync key taken in another panel marks the sessions listed here anew", async () => {
    const { calls, control } = renderPanel(makeStatus());
    const listed = () => calls.filter((call) => call._tag === "ListSynced").length;
    await screen.findByRole("switch", { name: "Session sync" });
    act(() => control.useKeyElsewhere());
    expect(listed()).toBe(0);
    control.synced = [onTank()];
    await press("Refresh");
    await screen.findByText("github.com");
    act(() => control.useKeyElsewhere());
    await screen.findByText(/Another sync key/);
    expect(listed()).toBe(2);

    // It also comes while the list is being read with the old key.
    const held = gate();
    control.gates.ListSynced = held.promise;
    await waitFor(() => expect(isDisabled("Refresh")).toBe(false));
    await press("Refresh");
    act(() => control.useKeyElsewhere());
    held.open();
    await waitFor(() => expect(listed()).toBe(4));
    await waitFor(() => expect(screen.queryByText(/Another sync key/)).toBeNull());
    expect(screen.getByText("github.com")).toBeTruthy();
  });

  test("the live client hears of the sync key, and of nothing else, on that line", () => {
    const listeners = new Set<(changes: Record<string, unknown>, area: string) => void>();
    const had = Object.getOwnPropertyDescriptor(globalThis, "chrome");
    const onChanged = {
      addListener: (listener: never) => listeners.add(listener),
      removeListener: (listener: never) => listeners.delete(listener),
    };
    Object.defineProperty(globalThis, "chrome", {
      value: { storage: { onChanged } },
      configurable: true,
    });
    try {
      let heard = 0;
      const stop = Effect.runSync(
        Effect.gen(function* () {
          return (yield* ExtensionClient).onSyncKeyChange(() => (heard += 1));
        }).pipe(Effect.provide(ExtensionClientLive)),
      );
      const fire = (key: string, area: string) =>
        [...listeners].forEach((listener) => listener({ [key]: { newValue: "x" } }, area));
      fire("settings", "local");
      fire("sessionSyncKey", "session");
      expect(heard).toBe(0);
      fire("sessionSyncKey", "local");
      expect(heard).toBe(1);
      stop();
      expect(listeners.size).toBe(0);
    } finally {
      if (had) Object.defineProperty(globalThis, "chrome", had);
      else Reflect.deleteProperty(globalThis, "chrome");
    }
  });

  test("the setting for sensitive screenshots says that it is about PDFs too", async () => {
    renderPanel(makeStatus());
    const box = await screen.findByRole("checkbox", {
      name: /Allow sensitive screenshots and PDFs/,
    });
    expect(box.closest("label")?.textContent).toMatch(/never captured or printed/);
  });

  test("a 33rd workspace is refused where it was typed, and by the switch to one", async () => {
    const base = makeStatus();
    const sessionSync = Array.from({ length: 31 }, (_, index) => `w${index}`).reduce(
      (policy, id) => applySessionSyncPatch(policy, { addWorkspace: id }),
      SESSION_SYNC_DEFAULTS,
    );
    const { calls, control, policy } = renderPanel(
      makeStatus({ settings: { ...base.settings, sessionSync } }),
    );
    await screen.findByRole("switch", { name: "Session sync" });
    fireEvent.change(workspacePicker(), { target: { value: "+" } });
    const field = screen.getByLabelText("Workspace ID") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "one-more" } });
    fireEvent.submit(field.closest("form")!);
    expect((await screen.findByRole("alert")).textContent).toMatch(/32 workspaces/);
    expect(field.value).toBe("one-more");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(calls.some((call) => call._tag === "PatchSessionSync")).toBe(false);
    fireEvent.change(field, { target: { value: "w3" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.submit(field.closest("form")!);
    await waitFor(() => expect(policy().workspaceId).toBe("w3"));

    control.otherWorkspaces = [{ id: "elsewhere", count: 2 }];
    await waitFor(() => expect(isDisabled("Refresh")).toBe(false));
    await press("Refresh");
    await press("Switch to workspace Elsewhere");
    expect((await screen.findByRole("alert")).textContent).toMatch(/32 workspaces/);
    expect(policy().workspaceId).toBe("w3");
  });

  test("a workspace that was forgotten only in part says so, also after the switch", async () => {
    const base = makeStatus();
    const sessionSync = applySessionSyncPatch(SESSION_SYNC_DEFAULTS, {
      addWorkspace: "elsewhere",
      workspaceId: "elsewhere",
    });
    // The panel may hear of the new settings before the answer arrives, or after it.
    for (const settingsFirst of [false, true]) {
      const { control } = renderPanel(makeStatus({ settings: { ...base.settings, sessionSync } }));
      control.cleanupWarning = "Some local sync data could not be removed.";
      const held = gate();
      if (settingsFirst) control.gates.PatchSessionSync = held.promise;
      await press("Forget this workspace here");
      if (settingsFirst) {
        act(() => control.patchElsewhere({ removeWorkspace: "elsewhere", workspaceId: "default" }));
        await waitFor(() => expect(workspacePicker().value).toBe("default"));
        held.open();
      }
      await waitFor(() => expect(workspacePicker().value).toBe("default"));
      const said = await screen.findByText("Some local sync data could not be removed.");
      expect(said.getAttribute("role")).toBe("alert");
      expect(screen.queryByText(/Not saved/)).toBeNull();

      // Still there when the settings are read again, and gone with the next answer.
      act(() => control.patchElsewhere({ workspaceId: "work" }));
      await waitFor(() => expect(workspacePicker().value).toBe("work"));
      expect(screen.getByRole("alert").textContent).toBe(control.cleanupWarning);
      await press("Refresh");
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      cleanup();
    }
  });

  test("the display address has a line of its own, and breaks only between its parts", async () => {
    renderPanel(makeStatus());
    const address = await screen.findByText(
      (_, element) =>
        element?.tagName === "CODE" && element.textContent === "tools.browser.user.desktop",
    );
    expect(address.querySelectorAll("wbr")).toHaveLength(3);
    const row = address.closest("div")!;
    expect(row.className).toContain("flex-col");
    expect(address.closest("dd")!.className).not.toContain("break-all");
  });

  test("Sync now sends the sites of the last time, without another review", async () => {
    const { calls } = renderPanel(makeStatus({ chosenSites: chosen(["https://github.com"]) }));
    await press("Sync now");
    await screen.findByText("Synced · 1 site · End-to-end encrypted");
    const sent = calls.filter((call) => call._tag === "PushSessions");
    expect(sent.map((call) => call.origins)).toEqual([["https://github.com"]]);
    expect(calls.some((call) => call._tag === "DiscoverSyncSites")).toBe(false);
    cleanup();
    renderPanel(makeStatus());
    await screen.findByRole("button", { name: "Choose sites to sync" });
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
  });

  test("clearing asks first, and only a yes reaches Tank", async () => {
    const { calls, control } = renderPanel(makeStatus());
    const cleared = () => calls.filter((call) => call._tag === "ClearSynced").length;
    control.synced = [
      {
        id: "bsess_1",
        version: 4,
        origin: "https://github.com",
        host: "github.com",
        updatedAt: Date.now(),
        bytes: 10,
        from: "Laptop",
        ownKey: true,
      },
    ];
    await press("Clear synced sessions");
    await press("Keep");
    expect(cleared()).toBe(0);
    await press("Clear synced sessions");
    await press("Clear");
    await waitFor(() => expect(cleared()).toBe(1));
    await waitFor(() => expect(control.synced).toEqual([]));
  });

  const unpaired = () => {
    const base = makeStatus();
    return makeStatus({
      settings: { ...base.settings, hasApiKey: false, authMethod: "none", hasCredential: false },
      channel: { ...base.channel, running: false, mode: "idle" },
    });
  };
  const keysSent = (calls: readonly RuntimeRequest[]) =>
    calls.flatMap((call) =>
      call._tag === "SaveSecrets" && call.executorApiKey ? [call.executorUrl] : [],
    );

  test("a pasted key goes to a server that was found only after another press", async () => {
    const { calls, control } = renderPanel(unpaired());
    control.found = "https://other.example";
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: "secret" } });
    fireEvent.change(screen.getByLabelText("Tank address"), { target: { value: "" } });
    await press("Find Tank");
    await screen.findByText(/Found other\.example\. Press Connect/);
    expect(keysSent(calls)).toEqual([]);
    await waitFor(() => expect(isDisabled("Connect to Tank")).toBe(false));
    await press("Connect to Tank");
    await waitFor(() => expect(keysSent(calls)).toEqual(["https://other.example"]));
  });

  test("while it connects, another press sends nothing", async () => {
    const { calls, control } = renderPanel(unpaired());
    const held = gate();
    control.gates.SaveSecrets = held.promise;
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: "secret" } });
    await press("Connect to Tank");
    expect(isDisabled("Connect to Tank")).toBe(true);
    fireEvent.submit(document.querySelector("#connectForm")!);
    held.open();
    await waitFor(() => expect(keysSent(calls)).toHaveLength(1));
  });

  test("one site under an excluded domain does not lift the exclusion of all of it", async () => {
    const at = (url: string) =>
      makeStatus({ activeTab: { id: 1, title: "", url, inGroup: false, canAdd: true } });
    renderPanel(at("https://login.chase.com/"));
    await screen.findByText(/Excluded by chase\.com/);
    expect(screen.queryByRole("button", { name: /Allow sync of/ })).toBeNull();
    cleanup();
    const { control, policy } = renderPanel(at("https://chase.com/"));
    await press("Allow sync of chase.com");
    await waitFor(() => expect(policy().excludedDomains).not.toContain("chase.com"));
    expect(control.saveError).toBeFalsy();
  });

  test("what was cleared is not still picked in an open review", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [
      {
        id: "bsess_1",
        version: 4,
        origin: "https://github.com",
        host: "github.com",
        updatedAt: Date.now(),
        bytes: 10,
        from: "Laptop",
        ownKey: true,
      },
    ];
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    await press("Clear synced sessions");
    await press("Clear");
    await waitFor(() => expect(control.synced).toEqual([]));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull());
  });

  test("a name with a key does not send the key to another port of that name", async () => {
    const { calls, control } = renderPanel(unpaired());
    control.found = "https://tank.example:8443";
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: "secret" } });
    fireEvent.change(screen.getByLabelText("Tank address"), { target: { value: "tank.example" } });
    await press("Connect to Tank");
    await screen.findByText(/Found tank\.example:8443\. Press Connect/);
    expect(keysSent(calls)).toEqual([]);
  });

  const GITHUB = "https://github.com";
  const LINEAR = "https://linear.app";
  const pushed = (calls: readonly RuntimeRequest[]) =>
    calls.flatMap((call) => (call._tag === "PushSessions" ? [call.origins] : []));

  test.each(["Remove", "Clear"] as const)(
    "after %s, Sync now waits for a status that was asked for after it",
    async (what) => {
      const { calls, control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB, LINEAR]) }));
      control.synced = [onTank()];
      await press("Refresh");
      await screen.findByText("github.com");
      if (what === "Clear") await press("Clear synced sessions");
      // One from before is still on its way, and names both sites.
      const before = gate();
      control.gates.GetStatus = before.promise;
      act(() => control.changed());
      const after = gate();
      control.gates.GetStatus = after.promise;
      await press(what === "Remove" ? "Remove github.com from Tank" : "Clear");
      // The row goes at once.
      await waitFor(() => expect(screen.queryByText("github.com")).toBeNull());
      before.open();
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(isDisabled("Sync now")).toBe(true);
      after.open();
      await screen.findByText(/^Removed /);
      if (what === "Clear") return void expect(screen.queryByText("Sync now")).toBeNull();
      await press("Sync now");
      await waitFor(() => expect(pushed(calls)).toEqual([[LINEAR]]));
    },
  );

  test("a site that is chosen again in another panel is in Sync now again", async () => {
    const { calls, control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB]) }));
    control.synced = [onTank()];
    await press("Refresh");
    await press("Remove github.com from Tank");
    await screen.findByText("Removed github.com from Tank.");
    expect(screen.queryByText("Sync now")).toBeNull();
    act(() => control.chooseElsewhere([GITHUB]));
    await press("Sync now");
    await waitFor(() => expect(pushed(calls)).toEqual([[GITHUB]]));
  });

  test("without a status after a removal nothing is offered to sync now", async () => {
    const { control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB, LINEAR]) }));
    control.synced = [onTank()];
    await press("Refresh");
    await screen.findByText("github.com");
    control.statusFails = true;
    await press("Remove github.com from Tank");
    await screen.findByText("Removed github.com from Tank.");
    await waitFor(() => expect(isDisabled("Refresh")).toBe(false));
    expect(screen.queryByText("Sync now")).toBeNull();
    control.statusFails = false;
    act(() => control.changed());
    await screen.findByText("Sync now");
  });

  test("a removal closes an open review, so nothing that was picked before it is sent", async () => {
    const { calls, control } = renderPanel(makeStatus());
    control.synced = [onTank()];
    await press("Refresh");
    await press("Choose sites to sync");
    await press("Select signed-in (2)");
    await press("Remove github.com from Tank");
    await waitFor(() => expect(screen.queryByRole("group", { name: "Review sites" })).toBeNull());
    expect(pushed(calls)).toEqual([]);
  });

  test("after a sync, Sync now sends the new choice", async () => {
    const { calls, control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB, LINEAR]) }));
    await press("Change sites");
    await press("linear.app");
    const held = gate();
    control.gates.GetStatus = held.promise;
    await press("Sync 1 site");
    await waitFor(() => expect(isDisabled("Sync now")).toBe(true));
    held.open();
    await waitFor(() => expect(isDisabled("Sync now")).toBe(false));
    await press("Sync now");
    await waitFor(() => expect(pushed(calls)).toEqual([[GITHUB], [GITHUB]]));
  });

  test.each(["Remove", "Clear"] as const)(
    "%s never puts the sites of another workspace on screen",
    async (what) => {
      const { calls, control } = renderPanel(makeStatus());
      control.synced = [onTank()];
      control.syncedElsewhere.work = [onTank({ origin: LINEAR, host: "linear.app" })];
      await press("Refresh");
      await screen.findByText("github.com");
      if (what === "Clear") await press("Clear synced sessions");
      const removal = gate();
      control.gates[`${what}Synced`] = removal.promise;
      await press(what === "Remove" ? "Remove github.com from Tank" : "Clear");
      const list = gate();
      control.gates.ListSynced = list.promise;
      control.patchElsewhere({ addWorkspace: "work", workspaceId: "work" });
      await waitFor(() => expect(workspacePicker().value).toBe("work"));
      removal.open();
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      control.patchElsewhere({ workspaceId: "default" });
      await waitFor(() => expect(workspacePicker().value).toBe("default"));
      list.open();
      await waitFor(() => expect(isDisabled("Refresh")).toBe(false));
      expect(screen.queryByText("linear.app")).toBeNull();
      const asked = calls.flatMap((call) => (call._tag === "ListSynced" ? [call.workspaceId] : []));
      expect(new Set(asked)).toEqual(new Set(["default"]));
    },
  );

  test("a list that comes after a switch is not shown in the other workspace", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [onTank()];
    const list = gate();
    control.gates.ListSynced = list.promise;
    await press("Refresh");
    control.patchElsewhere({ addWorkspace: "work", workspaceId: "work" });
    await waitFor(() => expect(workspacePicker().value).toBe("work"));
    list.open();
    await waitFor(() => expect(isDisabled("Refresh")).toBe(false));
    expect(screen.queryByText("github.com")).toBeNull();
    await screen.findByText("Not read yet");
  });

  test("the question of Clear is not asked in a workspace that is opened meanwhile", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [onTank()];
    control.syncedElsewhere.work = [onTank({ origin: LINEAR, host: "linear.app" })];
    const list = gate();
    control.gates.ListSynced = list.promise;
    await press("Clear synced sessions");
    control.patchElsewhere({ addWorkspace: "work", workspaceId: "work" });
    await waitFor(() => expect(workspacePicker().value).toBe("work"));
    list.open();
    await waitFor(() => expect(isDisabled("Refresh")).toBe(false));
    await press("Refresh");
    await screen.findByText("linear.app");
    expect(screen.queryByRole("group", { name: "Confirm clearing" })).toBeNull();
  });

  test("after a Clear whose answer is lost, Sync now does not offer the old choice", async () => {
    const { control } = renderPanel(makeStatus({ chosenSites: chosen([GITHUB, LINEAR]) }));
    control.synced = [onTank()];
    control.clearAnswerLost = true;
    await press("Clear synced sessions");
    const status = gate();
    control.gates.GetStatus = status.promise;
    await press("Clear");
    await waitFor(() => expect(control.synced).toEqual([]));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(isDisabled("Sync now")).toBe(true);
    status.open();
    expect((await screen.findByText("Tank did not answer.")).getAttribute("role")).toBe("alert");
    expect(screen.queryByRole("button", { name: "Sync now" })).toBeNull();
  });

  test("a newer copy that is gone by the time the list is read is not said to be in Tank", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [onTank()];
    control.removal = "replaced";
    await press("Refresh");
    await screen.findByText("github.com");
    const list = gate();
    control.gates.ListSynced = list.promise;
    await press("Remove github.com from Tank");
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    // Cleared in another panel.
    control.synced = [];
    list.open();
    const said = await screen.findByText(
      "github.com was synced again meanwhile, so it was not removed.",
    );
    expect(said.getAttribute("role")).toBe("status");
    expect(screen.queryByText(/still in Tank/)).toBeNull();
  });

  test.each(["Remove", "Clear"] as const)(
    "%s takes the row away also when the list can't be read again, and says both",
    async (what) => {
      const { control } = renderPanel(makeStatus());
      control.synced = [onTank()];
      await press("Refresh");
      await screen.findByText("github.com");
      if (what === "Clear") await press("Clear synced sessions");
      await screen.findByRole("button", { name: what === "Clear" ? "Clear" : "Refresh" });
      control.listError = "Tank did not answer.";
      await press(what === "Remove" ? "Remove github.com from Tank" : "Clear");
      const said = await screen.findByText(
        what === "Remove" ? "Removed github.com from Tank." : "Removed 1 site from Tank.",
      );
      expect(said.getAttribute("role")).toBe("status");
      expect((await screen.findByRole("alert")).textContent).toBe(
        "The list could not be read again: Tank did not answer.",
      );
      expect(screen.queryByText("github.com")).toBeNull();
      // The next list takes its place.
      control.listError = "";
      await press("Refresh");
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    },
  );

  test("a newer copy stays in its row when the list can't be read again", async () => {
    const { control } = renderPanel(makeStatus());
    control.synced = [onTank()];
    control.removal = "replaced";
    await press("Refresh");
    await screen.findByText("github.com");
    control.listError = "Tank did not answer.";
    await press("Remove github.com from Tank");
    await screen.findByText("github.com was synced again meanwhile, so it was not removed.");
    await screen.findByText("The list could not be read again: Tank did not answer.");
    expect(screen.queryByText("github.com")).toBeTruthy();
  });
});

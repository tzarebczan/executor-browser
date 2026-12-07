import { Duration, Effect, Fiber, Layer, ManagedRuntime, Match, Option, Ref, Schema } from "effect";
import type { IconState } from "../contracts/activity.ts";
import {
  BRIDGE_PROBE_PATH,
  type CredentialCheckResult,
  type ProbeResult,
} from "../contracts/protocol.ts";
import { RuntimeRequest, type ExtensionStatus } from "../contracts/rpc.ts";
import { ChromeAction, ChromeRuntime, HttpFetch } from "../contracts/services.ts";
import { redactSettings } from "../contracts/settings.ts";
import {
  accessAdvertisement,
  endControlSession,
  getAccessState,
  startControlSession,
} from "../implementation/access-policy.ts";
import { BrowserTools, BrowserToolsLive } from "../implementation/browser-tools.ts";
import { CdpToolsLive } from "../implementation/cdp-tools.ts";
import {
  BrowserChannel,
  BrowserChannelLive,
  type UseStateEvent,
} from "../implementation/channel.ts";
import {
  ChromeActionLive,
  ChromeRuntimeLive,
  ChromeStorageLive,
  HttpFetchLive,
} from "../implementation/chrome-live.ts";
import {
  candidatesFromTabs,
  detectExecutor,
  expandUserInput,
  interpretCredentialCheck,
  localCandidates,
  probeExecutor,
} from "../implementation/discovery.ts";
import { SettingsStore, SettingsStoreLive } from "../implementation/settings-store.ts";

const REMEMBERED_LIMIT = 5;

const RESTING_TITLES: Readonly<Record<Exclude<IconState, "active">, string>> = {
  live: "Executor Browser, agents can control this browser",
  error: "Executor Browser, set up, but not connected",
  off: "Executor Browser, not set up yet",
};

const BaseLive = Layer.mergeAll(
  ChromeStorageLive,
  ChromeRuntimeLive,
  ChromeActionLive,
  HttpFetchLive,
);

const CoreLive = Layer.mergeAll(SettingsStoreLive.pipe(Layer.provide(BaseLive)), CdpToolsLive).pipe(
  Layer.provideMerge(BaseLive),
);

const ToolsLive = BrowserToolsLive.pipe(Layer.provideMerge(CoreLive));
const BackgroundLive = BrowserChannelLive.pipe(Layer.provideMerge(ToolsLive));

const appRuntime = ManagedRuntime.make(BackgroundLive);
const indicatorFiberRef = Ref.makeUnsafe<Fiber.Fiber<void, never> | null>(null);

const updateOwnedGroup = (active: boolean) =>
  Effect.gen(function* () {
    const settingsStore = yield* SettingsStore;
    const tools = yield* BrowserTools;
    const [settings, tabs] = yield* Effect.all([
      settingsStore.getSettings().pipe(Effect.catch(() => Effect.succeed(null))),
      tools.listAgentTabs(),
    ]);
    const groupId = tabs.find(
      (tab): tab is typeof tab & { groupId: number } =>
        typeof tab.groupId === "number" && Number.isInteger(tab.groupId),
    )?.groupId;
    if (groupId === undefined) return;
    const title = settings?.groupTitle || "Executor";
    const color = (settings?.groupColor || "blue") as chrome.tabGroups.Color;
    yield* Effect.tryPromise({
      try: () =>
        chrome.tabGroups.update(groupId, {
          title: active ? `${title} [ACTIVE]` : title,
          color: active ? "yellow" : color,
          collapsed: false,
        }),
      catch: () => undefined,
    }).pipe(Effect.ignore);
  });

const setReadyIndicators = Effect.gen(function* () {
  const channel = yield* BrowserChannel;
  const settingsStore = yield* SettingsStore;
  const action = yield* ChromeAction;
  const status = yield* channel.getStatus();
  const state: Exclude<IconState, "active"> =
    status.mode === "reverse"
      ? "live"
      : yield* settingsStore.getSettings().pipe(
          Effect.map((settings) =>
            settings.executorUrl && settings.executorApiKey ? ("error" as const) : ("off" as const),
          ),
          Effect.catch(() => Effect.succeed("off" as const)),
        );
  yield* action.clearBadge();
  yield* action.paintIcon(state);
  yield* action.setTitle(RESTING_TITLES[state]);
  yield* updateOwnedGroup(false);
});

const cancelPendingIndicatorReset = Effect.gen(function* () {
  const previous = yield* Ref.getAndSet(indicatorFiberRef, null);
  if (previous !== null) {
    yield* Fiber.interrupt(previous).pipe(Effect.ignore);
  }
});

const onUseState = (event: UseStateEvent) =>
  Effect.gen(function* () {
    const action = yield* ChromeAction;
    if (event.active) {
      yield* cancelPendingIndicatorReset;
      yield* action.clearBadge();
      yield* action.paintIcon("active");
      yield* action.setTitle(
        `Executor Browser, ${event.activeUse?.actor || "an agent"} is using ${event.activeUse?.tool || "the browser"}`,
      );
      yield* updateOwnedGroup(true);
      return;
    }

    yield* cancelPendingIndicatorReset;
    const fiber = yield* Effect.forkDetach(
      Effect.sleep(Duration.millis(1800)).pipe(Effect.andThen(setReadyIndicators)),
    );
    yield* Ref.set(indicatorFiberRef, fiber);
  });

const rememberExecutorUrl = (url: string | undefined) =>
  Effect.gen(function* () {
    if (!url) return;
    const settingsStore = yield* SettingsStore;
    const settings = yield* settingsStore.getSettings();
    const next = [url, ...settings.knownExecutorUrls.filter((known) => known !== url)].slice(
      0,
      REMEMBERED_LIMIT,
    );
    if (
      next.length === settings.knownExecutorUrls.length &&
      next.every((value, index) => value === settings.knownExecutorUrls[index])
    ) {
      return;
    }
    yield* settingsStore.setSettings({ knownExecutorUrls: next });
  }).pipe(Effect.ignore);

const detectionCandidates = (fromCaller: readonly string[]) =>
  Effect.gen(function* () {
    const settingsStore = yield* SettingsStore;
    const settings = yield* settingsStore.getSettings();
    const typed = fromCaller.flatMap((value) => expandUserInput(value));
    const saved = settings.executorUrl ? [settings.executorUrl] : [];
    const fromTabs = yield* Effect.tryPromise({
      try: () => chrome.tabs.query({}),
      catch: () => [] as chrome.tabs.Tab[],
    }).pipe(
      Effect.map((tabs) => candidatesFromTabs(tabs.map((tab) => tab.url))),
      Effect.catch(() => Effect.succeed([] as string[])),
    );
    return [...typed, ...saved, ...settings.knownExecutorUrls, ...fromTabs, ...localCandidates()];
  });

const startChannel = Effect.gen(function* () {
  const channel = yield* BrowserChannel;
  const action = yield* ChromeAction;
  const settingsStore = yield* SettingsStore;
  const tools = yield* BrowserTools;
  const indicatorEnv = Layer.mergeAll(
    Layer.succeed(ChromeAction, action),
    Layer.succeed(SettingsStore, settingsStore),
    Layer.succeed(BrowserTools, tools),
    Layer.succeed(BrowserChannel, channel),
  );
  const status = yield* channel.start((event) =>
    onUseState(event).pipe(Effect.provide(indicatorEnv)),
  );
  yield* setReadyIndicators;
  return status;
});

const verifyExecutorAuth = Effect.gen(function* () {
  const settingsStore = yield* SettingsStore;
  const channel = yield* BrowserChannel;
  const http = yield* HttpFetch;
  const settings = yield* settingsStore.getSettings();
  if (!settings.executorUrl) {
    return {
      ok: false,
      invalid: false,
      status: 0,
      error: "Set Executor base URL",
    } satisfies CredentialCheckResult;
  }
  if (!settings.executorApiKey) {
    return {
      ok: false,
      invalid: false,
      status: 0,
      error: "Paste personal API key",
    } satisfies CredentialCheckResult;
  }
  const url = `${settings.executorUrl.replace(/\/$/, "")}${BRIDGE_PROBE_PATH}`;
  return yield* http
    .fetch(url, {
      method: "GET",
      cache: "no-store",
      headers: {
        authorization: `Bearer ${settings.executorApiKey}`,
        accept: "application/json",
      },
    })
    .pipe(
      Effect.flatMap((response) =>
        Effect.tryPromise({
          try: () => response.text(),
          catch: () => "",
        }).pipe(
          Effect.catch(() => Effect.succeed("")),
          Effect.map((text) => interpretCredentialCheck(response.status, text)),
        ),
      ),
      Effect.tap((verdict) =>
        Effect.gen(function* () {
          if (verdict.invalid) {
            yield* settingsStore.setSettings({ registeredAt: 0 }).pipe(Effect.ignore);
            yield* channel.stop();
            yield* setReadyIndicators;
          } else if (verdict.ok) {
            yield* settingsStore.setSettings({ registeredAt: Date.now() }).pipe(Effect.ignore);
            yield* settingsStore
              .pushActivity({ kind: "executor", message: "API key verified with Executor" })
              .pipe(Effect.ignore);
            yield* startChannel;
          }
        }),
      ),
      Effect.catch((error) =>
        Effect.succeed({
          ok: false,
          invalid: false,
          status: 0,
          error: error.message,
        } satisfies CredentialCheckResult),
      ),
    );
});

const handleRequest = (request: RuntimeRequest) =>
  Match.value(request).pipe(
    Match.tagsExhaustive({
      GetStatus: () =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const tools = yield* BrowserTools;
          const channel = yield* BrowserChannel;
          const runtime = yield* ChromeRuntime;
          const [settings, tabs, channelStatus, access, accessState, activity] = yield* Effect.all([
            settingsStore.getSettings(),
            tools.listAgentTabs(),
            channel.getStatus(),
            accessAdvertisement,
            getAccessState,
            settingsStore.getActivity(),
          ]);
          const executor: ProbeResult = settings.executorUrl
            ? yield* probeExecutor(settings.executorUrl)
            : { ok: false, verdict: "no-url", error: "No Executor URL" };
          return {
            settings: redactSettings(settings),
            executor,
            channel: channelStatus,
            driveReady:
              channelStatus.mode === "reverse" && channelStatus.running && tabs.length > 0,
            access,
            controlSession: accessState.session,
            tabs: [...tabs],
            activity: [...activity],
            manifestVersion: runtime.manifestVersion(),
          } satisfies ExtensionStatus;
        }),
      SaveSettings: ({ settings: patch }) =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const channel = yield* BrowserChannel;
          const current = yield* settingsStore.getSettings();
          const accessKeys = [
            "accessMode",
            "fullAccess",
            "allowedHosts",
            "advancedMode",
            "cdpMode",
            "sessionMinutes",
          ] as const;
          const accessChanged = accessKeys.some(
            (key) =>
              Object.hasOwn(patch, key) &&
              JSON.stringify(patch[key]) !== JSON.stringify(current[key]),
          );
          const labelChanged =
            patch.connectionLabel !== undefined &&
            patch.connectionLabel !== current.connectionLabel;
          const next = yield* settingsStore.setSettings(
            labelChanged ? { ...patch, connectionName: "" } : patch,
          );
          if (labelChanged) {
            const currentStatus = yield* channel.getStatus();
            if (currentStatus.mode === "reverse" || currentStatus.running) {
              yield* channel.stop({ notifyServer: true });
              yield* startChannel;
            }
          } else if (accessChanged) {
            yield* channel.refreshAdvertisedAccess();
          }
          if (patch.groupTitle !== undefined && patch.groupTitle !== current.groupTitle) {
            yield* updateOwnedGroup(false);
          }
          return { ok: true as const, settings: redactSettings(next) };
        }),
      SaveSecrets: ({ executorUrl, executorApiKey }) =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const patch = {
            ...(executorUrl !== undefined ? { executorUrl } : {}),
            ...(executorApiKey !== undefined ? { executorApiKey } : {}),
          };
          const next = yield* settingsStore.setSettings(patch);
          return { ok: true as const, hasApiKey: next.executorApiKey.length > 0 };
        }),
      DisconnectExecutor: () =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const channel = yield* BrowserChannel;
          yield* channel.stop({ notifyServer: true });
          const next = yield* settingsStore.setSettings({
            executorApiKey: "",
            registeredAt: 0,
          });
          yield* setReadyIndicators;
          return { ok: true as const, hasApiKey: next.executorApiKey.length > 0 };
        }),
      DetectExecutor: ({ candidates }) =>
        Effect.gen(function* () {
          const found = yield* detectExecutor(yield* detectionCandidates(candidates));
          if (found.ok) yield* rememberExecutorUrl(found.url);
          return found;
        }),
      ProbeExecutor: ({ url }) =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const settings = yield* settingsStore.getSettings();
          const probe = yield* probeExecutor(url || settings.executorUrl);
          if (probe.ok) yield* rememberExecutorUrl(probe.url);
          return probe;
        }),
      VerifyExecutorAuth: () => verifyExecutorAuth,
      StartControlSession: () =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const channel = yield* BrowserChannel;
          const session = yield* startControlSession("User");
          yield* settingsStore
            .pushActivity({
              kind: "session",
              message: `${session.mode === "full" ? "All Chrome tabs" : "Executor tabs"} access window started`,
            })
            .pipe(Effect.ignore);
          yield* channel.refreshAdvertisedAccess();
          return { ok: true as const, session };
        }),
      EndControlSession: () =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const channel = yield* BrowserChannel;
          yield* endControlSession;
          yield* settingsStore
            .pushActivity({ kind: "session", message: "Control session ended" })
            .pipe(Effect.ignore);
          yield* channel.refreshAdvertisedAccess();
          return { ok: true as const };
        }),
      OpenAgentTab: ({ url }) =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const tools = yield* BrowserTools;
          const target = url || "about:blank";
          const tab = yield* Effect.tryPromise({
            try: () => chrome.tabs.create({ url: target, active: true }),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (tab?.id != null) {
            yield* tools.ensureAgentTabGroup([tab.id]);
            yield* settingsStore
              .pushActivity({ kind: "tab", message: `Opened ${target}` })
              .pipe(Effect.ignore);
          }
          return { ok: true as const, tabId: tab?.id ?? null };
        }),
      RemoveActivity: ({ id }) =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const activity = yield* settingsStore.removeActivityEntry(id);
          return { ok: true as const, activity };
        }),
      ClearActivity: () =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          yield* settingsStore.clearActivity();
          return { ok: true as const };
        }),
    }),
  );

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.alarms?.create("bridge-keepalive", { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name !== "bridge-keepalive") return;
  appRuntime
    .runPromise(
      Effect.gen(function* () {
        const settingsStore = yield* SettingsStore;
        const channel = yield* BrowserChannel;
        const settings = yield* settingsStore.getSettings();
        if (settings.executorApiKey && settings.executorUrl) {
          const status = yield* channel.getStatus();
          if (
            !status.running ||
            status.mode === "idle" ||
            status.mode === "error" ||
            status.mode === "unsupported"
          ) {
            yield* startChannel;
            return;
          }
        }
        yield* setReadyIndicators;
      }).pipe(Effect.ignore),
    )
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const decoded = Schema.decodeUnknownOption(RuntimeRequest)(message);
  if (Option.isNone(decoded)) {
    sendResponse({ ok: false, error: "Invalid extension request" });
    return false;
  }
  appRuntime.runPromise(handleRequest(decoded.value)).then(
    (response) => sendResponse(response),
    (error) => sendResponse({ ok: false, error: String(error) }),
  );
  return true;
});

appRuntime
  .runPromise(
    Effect.gen(function* () {
      const settingsStore = yield* SettingsStore;
      const settings = yield* settingsStore.getSettings();
      if (settings.executorApiKey && settings.executorUrl) {
        yield* startChannel;
      } else {
        yield* setReadyIndicators;
      }
    }).pipe(Effect.ignore),
  )
  .catch(() => {});

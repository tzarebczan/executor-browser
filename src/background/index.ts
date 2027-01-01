import {
  Clock,
  Duration,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Match,
  Option,
  Ref,
  Schema,
  Semaphore,
} from "effect";
import { AGENT_USE_KEY, type ActiveUse, type IconState } from "../contracts/activity.ts";
import { NO_ANSWER } from "../contracts/errors.ts";
import {
  BRIDGE_PROBE_PATH,
  type CredentialCheckResult,
  type DeviceSignInState,
  type OAuthDiscovery,
  type ProbeResult,
} from "../contracts/protocol.ts";
import { RuntimeRequest, type ActiveTabState, type ExtensionStatus } from "../contracts/rpc.ts";
import { ChromeAction, ChromeRuntime, ChromeStorage, HttpFetch } from "../contracts/services.ts";
import type { SessionSyncError } from "../contracts/session-sync.ts";
import {
  activeAuthMethod,
  DEFAULT_GROUP_TITLE,
  activeBearerToken,
  originOf,
  redactSettings,
  type ExtensionSettings,
} from "../contracts/settings.ts";
import { siteOf } from "../implementation/activity.ts";
import {
  accessAdvertisement,
  endControlSession,
  getAccessState,
  isAllowedPageUrl,
  isExecutorOrigin,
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
  isAllowedExecutorOrigin,
  localCandidates,
  probeExecutor,
} from "../implementation/discovery.ts";
import {
  discoverOAuth,
  discoverProtectedOrigins,
  pollDeviceTokenOnce,
  revokeOAuthToken,
  startDeviceAuthorization,
  type StartedDeviceAuthorization,
} from "../implementation/oauth.ts";
import { SessionSync, SessionSyncLive } from "../implementation/session-sync.ts";
import { SettingsStore, SettingsStoreLive } from "../implementation/settings-store.ts";
import { signInReturns } from "../implementation/sign-in-return.ts";

const REMEMBERED_LIMIT = 5;
const OAUTH_DISCOVERY_OK_CACHE_MS = 60_000;
const OAUTH_DISCOVERY_FAIL_CACHE_MS = 3_000;
const PROBE_CACHE_MS = 10_000;
const PROBE_BEARER_TIMEOUT_MS = 10_000;
const STALE_POLL_WATCHDOG_MS = 120_000;
const DEVICE_SIGNIN_SESSION_KEY = "executorPendingDeviceSignIn";

interface PersistedDeviceSignIn {
  readonly targetUrl: string;
  readonly started: StartedDeviceAuthorization;
  readonly state: DeviceSignInState;
}

const RESTING_TITLES: Readonly<Record<Exclude<IconState, "active">, string>> = {
  live: "Tank Browser: agents can use this browser",
  paused: "Tank Browser: agents are paused",
  error: "Tank Browser: not connected",
  off: "Tank Browser: not set up yet",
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
const ChannelLive = BrowserChannelLive.pipe(Layer.provideMerge(ToolsLive));
const BackgroundLive = SessionSyncLive.pipe(Layer.provideMerge(ChannelLive));

const appRuntime = ManagedRuntime.make(BackgroundLive);
const indicatorFiberRef = Ref.makeUnsafe<Fiber.Fiber<void, never> | null>(null);
const deviceSignInRef = Ref.makeUnsafe<DeviceSignInState | null>(null);
const deviceSignInFiberRef = Ref.makeUnsafe<Fiber.Fiber<void, never> | null>(null);
const deviceSignInGenRef = Ref.makeUnsafe(0);
const oauthDiscoveryCacheRef = Ref.makeUnsafe<
  ReadonlyMap<string, { readonly checkedAt: number; readonly discovery: OAuthDiscovery }>
>(new Map());
const probeCacheRef = Ref.makeUnsafe<
  ReadonlyMap<string, { readonly checkedAt: number; readonly result: ProbeResult }>
>(new Map());

const clearOAuthFields = {
  oauthAccessToken: "",
  oauthRefreshToken: "",
  oauthExpiresAt: 0,
  oauthClientId: "",
  oauthTokenEndpoint: "",
  oauthRevocationEndpoint: "",
  oauthResource: "",
} as const;

const writeSessionDeviceSignIn = (value: PersistedDeviceSignIn | null): Effect.Effect<void> =>
  Effect.tryPromise({
    try: async () => {
      if (typeof chrome === "undefined" || !chrome.storage?.session) return;
      if (value === null) {
        await chrome.storage.session.remove(DEVICE_SIGNIN_SESSION_KEY);
      } else {
        await chrome.storage.session.set({ [DEVICE_SIGNIN_SESSION_KEY]: value });
      }
    },
    catch: () => undefined,
  }).pipe(Effect.ignore);

const readSessionDeviceSignIn: Effect.Effect<PersistedDeviceSignIn | null> = Effect.tryPromise({
  try: async () => {
    if (typeof chrome === "undefined" || !chrome.storage?.session) return null;
    const stored = await chrome.storage.session.get(DEVICE_SIGNIN_SESSION_KEY);
    const raw = stored[DEVICE_SIGNIN_SESSION_KEY];
    if (!raw || typeof raw !== "object") return null;
    return raw as PersistedDeviceSignIn;
  },
  catch: () => null,
}).pipe(Effect.catch(() => Effect.succeed(null)));

const cancelDeviceSignIn = Effect.gen(function* () {
  yield* Ref.update(deviceSignInGenRef, (gen) => gen + 1);
  const fiber = yield* Ref.getAndSet(deviceSignInFiberRef, null);
  if (fiber !== null) {
    yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
  }
  yield* Ref.set(deviceSignInRef, null);
  yield* writeSessionDeviceSignIn(null);
});

const cachedDiscoverOAuth = (url: string) =>
  Effect.gen(function* () {
    const trimmed = url.trim();
    const origin = originOf(trimmed);
    if (!origin) return { supported: false } satisfies OAuthDiscovery;
    const now = yield* Clock.currentTimeMillis;
    const cached = (yield* Ref.get(oauthDiscoveryCacheRef)).get(origin);
    if (cached) {
      const ttl = cached.discovery.supported
        ? OAUTH_DISCOVERY_OK_CACHE_MS
        : OAUTH_DISCOVERY_FAIL_CACHE_MS;
      if (now - cached.checkedAt < ttl) {
        return cached.discovery;
      }
    }
    const discovery = yield* discoverOAuth(trimmed);
    yield* Ref.update(oauthDiscoveryCacheRef, (map) => {
      const next = new Map(map);
      next.set(origin, { checkedAt: now, discovery });
      return next;
    });
    return discovery;
  });

const cachedProbeExecutor = (url: string, force = false) =>
  Effect.gen(function* () {
    const trimmed = url.trim().replace(/\/$/, "");
    if (!trimmed) {
      return { ok: false, verdict: "no-url", error: "No Tank address yet" } satisfies ProbeResult;
    }
    const now = yield* Clock.currentTimeMillis;
    if (!force) {
      const cached = (yield* Ref.get(probeCacheRef)).get(trimmed);
      if (cached && now - cached.checkedAt < PROBE_CACHE_MS) {
        return cached.result;
      }
    }
    const result = yield* probeExecutor(trimmed);
    yield* Ref.update(probeCacheRef, (map) => {
      const next = new Map(map);
      next.set(trimmed, { checkedAt: now, result });
      return next;
    });
    return result;
  });

/** Only a sign that something changed. The panel asks the worker what it is. */
const announceUse = (activeUse: ActiveUse | null) =>
  Effect.tryPromise({
    try: async () => {
      await chrome.storage?.session?.set({ [AGENT_USE_KEY]: activeUse?.startedAt ?? 0 });
    },
    catch: () => undefined,
  }).pipe(Effect.ignore);

/** For a change that is not in the settings. */
const announceChange = Effect.tryPromise({
  try: async () => {
    await chrome.storage?.session?.set({ [AGENT_USE_KEY]: -Date.now() });
  },
  catch: () => undefined,
}).pipe(Effect.ignore);

/** A setting that can't be read counts as a pause, as it does for the calls themselves. */
const areAgentsPaused = Effect.gen(function* () {
  const channel = yield* BrowserChannel;
  const settingsStore = yield* SettingsStore;
  return yield* settingsStore.getSettings().pipe(
    Effect.map((settings) => settings.agentsPaused || channel.agentsHeld()),
    Effect.catch(() => Effect.succeed(true)),
  );
});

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
    const title = settings?.groupTitle || DEFAULT_GROUP_TITLE;
    const color = (settings?.groupColor || "blue") as chrome.tabGroups.Color;
    const paused = settings?.agentsPaused === true || (yield* BrowserChannel).agentsHeld();
    yield* Effect.tryPromise({
      try: () =>
        chrome.tabGroups.update(groupId, {
          title: paused ? `${title} · Paused` : active ? `${title} · Agent active` : title,
          color: paused ? "grey" : active ? "orange" : color,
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
  const agentsPaused = yield* areAgentsPaused;
  const state: Exclude<IconState, "active"> =
    status.mode === "reverse"
      ? agentsPaused
        ? "paused"
        : "live"
      : yield* settingsStore.getSettings().pipe(
          Effect.map((settings) =>
            settings.executorUrl && activeAuthMethod(settings) !== "none"
              ? ("error" as const)
              : ("off" as const),
          ),
          Effect.catch(() => Effect.succeed("off" as const)),
        );
  yield* action.clearBadge();
  const problem = state === "paused" ? pauseProblem : null;
  yield* action.paintIcon(problem === null ? state : "error");
  yield* action.setTitle(problem === null ? RESTING_TITLES[state] : `Tank Browser: ${problem}`);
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
    yield* announceUse(event.activeUse ?? null);
    if (event.active) {
      // Only a question about the status is answered now, and the user is in control.
      if (yield* areAgentsPaused) return;
      yield* cancelPendingIndicatorReset;
      yield* action.clearBadge();
      yield* action.paintIcon("active");
      yield* action.setTitle(
        `Tank Browser: ${event.activeUse?.summary ?? "an agent is using this browser"} Click to take over.`,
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

const rememberProtectedOrigins = (origins: readonly string[] | undefined, replace = false) =>
  Effect.gen(function* () {
    if (!origins || origins.length === 0) return;
    const settingsStore = yield* SettingsStore;
    const settings = yield* settingsStore.getSettings();
    const cleaned = origins.map((item) => originOf(item)).filter((item) => item.length > 0);
    if (cleaned.length === 0) return;
    const next = Array.from(
      // Newest first, like rememberExecutorUrl, so the cap drops the oldest origins.
      new Set(replace ? cleaned : [...cleaned, ...settings.protectedExecutorOrigins]),
    ).slice(0, 16);
    if (
      next.length === settings.protectedExecutorOrigins.length &&
      next.every((value, index) => value === settings.protectedExecutorOrigins[index])
    ) {
      return;
    }
    yield* settingsStore.setSettings({ protectedExecutorOrigins: next });
  }).pipe(Effect.ignore);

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
    const typed = fromCaller.flatMap((value) => expandUserInput(value));
    if (typed.length > 0) return typed;
    const settingsStore = yield* SettingsStore;
    const settings = yield* settingsStore.getSettings();
    const saved = settings.executorUrl ? [settings.executorUrl] : [];
    const fromTabs = yield* Effect.tryPromise({
      try: () => chrome.tabs.query({}),
      catch: () => [] as chrome.tabs.Tab[],
    }).pipe(
      Effect.map((tabs) => candidatesFromTabs(tabs.map((tab) => tab.url))),
      Effect.catch(() => Effect.succeed([] as string[])),
    );
    return [...saved, ...settings.knownExecutorUrls, ...fromTabs, ...localCandidates()];
  });

const FIRST_GROUP_KEY = "executorFirstGroupCreated";
const firstRunGroupLock = Semaphore.makeUnsafe(1);

const ensureFirstRunGroup = firstRunGroupLock.withPermits(1)(
  Effect.gen(function* () {
    const storage = yield* ChromeStorage;
    const settingsStore = yield* SettingsStore;
    const tools = yield* BrowserTools;
    const stored = yield* storage
      .get(FIRST_GROUP_KEY)
      .pipe(Effect.catch(() => Effect.succeed({} as Record<string, unknown>)));
    if (stored[FIRST_GROUP_KEY]) return;
    const settings = yield* settingsStore.getSettings();
    if (settings.accessMode !== "limited") return;
    const existing = yield* tools.listAgentTabs();
    if (existing.length > 0) {
      yield* storage.set({ [FIRST_GROUP_KEY]: true }).pipe(Effect.ignore);
      return;
    }
    const created = yield* Effect.tryPromise({
      try: () => chrome.tabs.create({ url: "about:blank", active: false }),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    if (created?.id != null) {
      const groupId = yield* tools.ensureAgentTabGroup([created.id]);
      if (groupId == null) {
        yield* Effect.tryPromise({
          try: () => chrome.tabs.remove(created.id!),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }
      yield* storage.set({ [FIRST_GROUP_KEY]: true }).pipe(Effect.ignore);
    }
  }),
);

const startChannel = (reason: "auto" | "manual" = "manual") =>
  Effect.gen(function* () {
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
    const status = yield* channel.start(
      (event) => onUseState(event).pipe(Effect.provide(indicatorEnv)),
      { reason },
    );
    if (reason === "manual" && status.mode === "reverse" && status.running) {
      yield* ensureFirstRunGroup.pipe(Effect.ignore);
    }
    yield* setReadyIndicators;
    return status;
  });

const probeBearer = (executorUrl: string, bearer: string) =>
  Effect.gen(function* () {
    if (!isAllowedExecutorOrigin(executorUrl)) {
      return {
        ok: false,
        invalid: false,
        status: 0,
        error:
          "Use https:// for a server on another computer (http:// is only allowed on localhost).",
      } satisfies CredentialCheckResult;
    }
    const http = yield* HttpFetch;
    const url = `${executorUrl.trim().replace(/\/$/, "")}${BRIDGE_PROBE_PATH}`;
    const controller = new AbortController();
    const exchange = Effect.gen(function* () {
      const response = yield* http.fetch(url, {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json",
        },
      });
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () => "",
      }).pipe(Effect.catch(() => Effect.succeed("")));
      return interpretCredentialCheck(response.status, text);
    });
    const settled = yield* exchange.pipe(
      Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
      Effect.timeoutOption(Duration.millis(PROBE_BEARER_TIMEOUT_MS)),
      Effect.catch((error) =>
        Effect.succeed(
          Option.some({
            ok: false,
            invalid: false,
            status: 0,
            error: error.message,
          } satisfies CredentialCheckResult),
        ),
      ),
    );
    if (Option.isNone(settled)) {
      controller.abort();
      return {
        ok: false,
        invalid: false,
        status: 0,
        error: "Credential verification timed out.",
      } satisfies CredentialCheckResult;
    }
    return settled.value;
  });

const clearCurrentCredentials = Effect.gen(function* () {
  const settingsStore = yield* SettingsStore;
  const channel = yield* BrowserChannel;
  const tools = yield* BrowserTools;
  const current = yield* settingsStore.getSettings();
  yield* channel.stop({ notifyServer: true });
  yield* tools.detachAll();
  yield* endControlSession;
  if (activeAuthMethod(current) === "oauth") {
    yield* revokeOAuthToken(current).pipe(Effect.ignore);
  }
  return yield* settingsStore.setSettings({
    executorApiKey: "",
    authMethod: "none",
    credentialOrigin: "",
    credentialGeneration: current.credentialGeneration + 1,
    authRejectedGeneration: -1,
    disconnectReason: "",
    ...clearOAuthFields,
    registeredAt: 0,
  });
});

const verifyExecutorAuth = (reason: "auto" | "manual" = "manual") =>
  Effect.gen(function* () {
    const settingsStore = yield* SettingsStore;
    const channel = yield* BrowserChannel;
    const tools = yield* BrowserTools;
    const initial = yield* settingsStore.getSettings();
    if (!initial.executorUrl) {
      return {
        ok: false,
        invalid: false,
        status: 0,
        error: "Enter your Tank address first",
      } satisfies CredentialCheckResult;
    }
    const method = activeAuthMethod(initial);
    if (method === "none") {
      return {
        ok: false,
        invalid: false,
        status: 0,
        error: "Sign in or paste an API key",
      } satisfies CredentialCheckResult;
    }
    const snapshotGen = initial.credentialGeneration;
    if (reason === "auto" && initial.authRejectedGeneration === snapshotGen) {
      return {
        ok: false,
        invalid: true,
        status: 410,
        error: initial.disconnectReason || "Disconnected.",
      } satisfies CredentialCheckResult;
    }
    if (reason === "manual") {
      yield* settingsStore
        .setSettingsIfGeneration(snapshotGen, { authRejectedGeneration: -1, disconnectReason: "" })
        .pipe(Effect.ignore);
    }

    const fresh = yield* channel.ensureFreshSettings(false);
    if (!fresh.ok) {
      if (fresh.invalid) {
        yield* channel.stop();
        yield* tools.detachAll();
        yield* endControlSession;
        yield* setReadyIndicators;
      }
      return {
        ok: false,
        invalid: fresh.invalid,
        status: fresh.invalid ? 401 : 0,
        error: fresh.error,
      } satisfies CredentialCheckResult;
    }
    let settings = fresh.settings;
    if (settings.credentialGeneration !== snapshotGen) {
      return {
        ok: false,
        invalid: false,
        status: 0,
        error: "The connection changed while it was checked.",
      } satisfies CredentialCheckResult;
    }
    let bearer = activeBearerToken(settings);
    if (!bearer) {
      return {
        ok: false,
        invalid: false,
        status: 0,
        error: "Sign in or paste an API key",
      } satisfies CredentialCheckResult;
    }
    let verdict = yield* probeBearer(settings.executorUrl, bearer);
    if (verdict.status === 401 && method === "oauth" && settings.oauthRefreshToken) {
      const forced = yield* channel.ensureFreshSettings(true);
      if (forced.ok && forced.settings.credentialGeneration === snapshotGen) {
        settings = forced.settings;
        bearer = activeBearerToken(settings);
        if (bearer) {
          verdict = yield* probeBearer(settings.executorUrl, bearer);
        }
      } else if (!forced.ok && forced.invalid) {
        yield* channel.stop();
        yield* tools.detachAll();
        yield* endControlSession;
        yield* setReadyIndicators;
        return {
          ok: false,
          invalid: true,
          status: 401,
          error: forced.error,
        } satisfies CredentialCheckResult;
      } else if (!forced.ok) {
        return {
          ok: false,
          invalid: false,
          status: 0,
          error: forced.error,
        } satisfies CredentialCheckResult;
      }
    }

    const latest = yield* settingsStore.getSettings();
    if (latest.credentialGeneration !== snapshotGen) {
      return {
        ok: false,
        invalid: false,
        status: 0,
        error: "The connection changed while it was checked.",
      } satisfies CredentialCheckResult;
    }

    if (verdict.invalid) {
      yield* settingsStore
        .setSettingsIfGeneration(snapshotGen, {
          registeredAt: 0,
          authRejectedGeneration: snapshotGen,
        })
        .pipe(Effect.ignore);
      yield* channel.stop();
      yield* tools.detachAll();
      yield* endControlSession;
      yield* setReadyIndicators;
    } else if (verdict.ok) {
      const saved = yield* settingsStore
        .setSettingsIfGeneration(snapshotGen, {
          registeredAt: yield* Clock.currentTimeMillis,
          credentialOrigin: originOf(settings.executorUrl),
          ...(reason === "manual" ? { authRejectedGeneration: -1, disconnectReason: "" } : {}),
        })
        .pipe(Effect.catch(() => Effect.succeed({ applied: false as const, settings })));
      if (saved.applied) {
        yield* settingsStore
          .pushActivity({
            kind: "executor",
            message: method === "oauth" ? "Signed in" : "API key accepted",
          })
          .pipe(Effect.ignore);
        yield* startChannel(reason);
      }
    }
    return verdict;
  });

const runDevicePollFiber = (
  generation: number,
  targetUrl: string,
  started: StartedDeviceAuthorization,
  pendingState: DeviceSignInState,
) =>
  Effect.gen(function* () {
    const settingsStore = yield* SettingsStore;
    const channel = yield* BrowserChannel;
    let intervalSec = started.intervalSec;
    while (true) {
      yield* Effect.sleep(Duration.seconds(intervalSec));
      if ((yield* Ref.get(deviceSignInGenRef)) !== generation) return;
      const now = yield* Clock.currentTimeMillis;
      if (now >= started.expiresAt) {
        yield* Ref.set(deviceSignInRef, {
          status: "error",
          executorUrl: targetUrl,
          error: "Sign-in code expired. Try again.",
        });
        yield* writeSessionDeviceSignIn(null);
        return;
      }
      const outcome = yield* pollDeviceTokenOnce(started);
      if ((yield* Ref.get(deviceSignInGenRef)) !== generation) return;
      if (outcome.kind === "pending") continue;
      if (outcome.kind === "slow_down") {
        intervalSec = Math.max(intervalSec + 5, outcome.retryAfterSec ?? intervalSec + 5);
        continue;
      }
      if (outcome.kind === "denied") {
        yield* Ref.set(deviceSignInRef, {
          status: "error",
          executorUrl: targetUrl,
          error: "Sign-in was denied.",
        });
        yield* writeSessionDeviceSignIn(null);
        return;
      }
      if (outcome.kind === "expired") {
        yield* Ref.set(deviceSignInRef, {
          status: "error",
          executorUrl: targetUrl,
          error: "Sign-in code expired. Try again.",
        });
        yield* writeSessionDeviceSignIn(null);
        return;
      }
      if (outcome.kind === "error") {
        yield* Ref.set(deviceSignInRef, {
          status: "error",
          executorUrl: targetUrl,
          error: outcome.message,
        });
        yield* writeSessionDeviceSignIn(null);
        return;
      }

      const candidateRevocation = {
        oauthAccessToken: outcome.accessToken,
        oauthRefreshToken: outcome.refreshToken,
        oauthClientId: started.clientId,
        oauthRevocationEndpoint: started.revocationEndpoint ?? "",
      };

      let committed = false;
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* Ref.set(deviceSignInRef, {
            ...pendingState,
            status: "verifying" as const,
          });

          const verdict = yield* restore(probeBearer(targetUrl, outcome.accessToken));
          if ((yield* Ref.get(deviceSignInGenRef)) !== generation) return;

          if (!verdict.ok) {
            yield* Ref.set(deviceSignInRef, {
              status: "error",
              executorUrl: targetUrl,
              error: verdict.error || "Could not complete the sign-in.",
            });
            yield* writeSessionDeviceSignIn(null);
            return;
          }

          const previous = yield* settingsStore.getSettings();
          const tools = yield* BrowserTools;
          yield* channel.stop({ notifyServer: true });
          yield* tools.detachAll();
          yield* endControlSession;
          if (activeAuthMethod(previous) === "oauth") {
            yield* revokeOAuthToken(previous).pipe(Effect.ignore);
          }

          const signedInAt = yield* Clock.currentTimeMillis;
          yield* settingsStore.setSettings({
            executorUrl: targetUrl,
            credentialOrigin: originOf(targetUrl),
            credentialGeneration: previous.credentialGeneration + 1,
            authRejectedGeneration: -1,
            disconnectReason: "",
            executorApiKey: "",
            authMethod: "oauth",
            oauthAccessToken: outcome.accessToken,
            oauthRefreshToken: outcome.refreshToken,
            oauthExpiresAt: outcome.expiresAt,
            oauthClientId: started.clientId,
            oauthTokenEndpoint: started.tokenEndpoint,
            oauthRevocationEndpoint: started.revocationEndpoint ?? "",
            oauthResource: started.resource,
            registeredAt: signedInAt,
          });
          committed = true;

          yield* rememberExecutorUrl(targetUrl);
          yield* settingsStore
            .pushActivity({
              kind: "executor",
              message: "Signed in",
            })
            .pipe(Effect.ignore);
          yield* Ref.set(deviceSignInRef, null);
          yield* writeSessionDeviceSignIn(null);
          yield* startChannel("manual");
        }),
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            committed ? Effect.void : revokeOAuthToken(candidateRevocation).pipe(Effect.ignore),
          ),
        ),
      );
      return;
    }
  }).pipe(Effect.ignore);

const queryActiveTab = Effect.gen(function* () {
  const fromFocused = yield* Effect.tryPromise({
    try: () => chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    catch: () => [] as chrome.tabs.Tab[],
  }).pipe(Effect.catch(() => Effect.succeed([] as chrome.tabs.Tab[])));
  if (fromFocused[0]) return fromFocused[0];
  const fromCurrent = yield* Effect.tryPromise({
    try: () => chrome.tabs.query({ active: true, currentWindow: true }),
    catch: () => [] as chrome.tabs.Tab[],
  }).pipe(Effect.catch(() => Effect.succeed([] as chrome.tabs.Tab[])));
  return fromCurrent[0] ?? null;
});

const describeActiveTab = (
  active: chrome.tabs.Tab | null,
  settings: ExtensionSettings,
  agentTabs: readonly { readonly id: number }[],
): ActiveTabState | null => {
  if (!active || active.id == null) return null;
  const url = active.url ?? active.pendingUrl ?? "";
  const title = active.title ?? "";
  const inGroup = agentTabs.some((item) => item.id === active.id);
  if (inGroup) {
    return { id: active.id, url, title, inGroup: true, canAdd: false };
  }
  const blockedExecutor = isExecutorOrigin(url, settings);
  if (blockedExecutor) {
    return {
      id: active.id,
      url,
      title,
      inGroup: false,
      canAdd: false,
      reason: "Tank's own pages can't be added",
    };
  }
  if (!isAllowedPageUrl(url)) {
    return {
      id: active.id,
      url,
      title,
      inGroup: false,
      canAdd: false,
      reason: "Open a website tab to add it",
    };
  }
  return { id: active.id, url, title, inGroup: false, canAdd: true };
};

/** Sync failures are fixed sentences without any session data, so the panel may show them. */
const answerSync = <A extends object>(
  run: (sync: SessionSync["Service"]) => Effect.Effect<A, SessionSyncError>,
) =>
  SessionSync.pipe(
    Effect.flatMap(run),
    Effect.map((value) => ({ ok: true as const, ...value })),
    Effect.catch((error) =>
      Effect.succeed({ ok: false as const, error: error.message, code: error.code }),
    ),
  );

/** The tab that the agent works in: the one it named, or else the one in front of its group. */
const showAgentTab = (activeUse: ActiveUse | null) =>
  Effect.gen(function* () {
    const tools = yield* BrowserTools;
    const tabs = yield* tools.listAgentTabs();
    const tabId = activeUse?.tabId ?? (tabs.find((tab) => tab.active) ?? tabs[0])?.id;
    if (tabId === undefined) return;
    yield* Effect.tryPromise({
      try: async () => {
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (tab?.windowId !== undefined) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
      },
      catch: () => undefined,
    }).pipe(Effect.ignore);
  });

/** So that a slow change can tell whether the user has pressed again meanwhile. */
let pauseChanges = 0;
/** Why the last change of the pause does not hold as it should. The toolbar and the panel show it. */
let pauseProblem: string | null = null;

/**
 * Taking over works at once and also when Chrome can't store it: the running call ends, Tank lets go
 * of the tabs, and only then does the answer wait for the storage. Letting agents continue does not
 * work without the storage: then they stay out.
 */
const setAgentsPaused = (paused: boolean, showTab: boolean) =>
  Effect.gen(function* () {
    const change = ++pauseChanges;
    const settingsStore = yield* SettingsStore;
    const channel = yield* BrowserChannel;
    const tools = yield* BrowserTools;
    const { activeUse } = yield* channel.getStatus();
    if (paused) {
      yield* channel.holdAgents(true);
    }
    // Side by side: the debugger goes at once, and the settings are still written in the order of
    // the presses.
    const [, saved] = yield* Effect.all(
      [
        paused ? tools.detachAll() : Effect.void,
        settingsStore.setSettings({ agentsPaused: paused }).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        ),
      ],
      { concurrency: "unbounded" },
    );
    if (paused) {
      yield* tools.clearSnapshots();
      if (showTab) yield* showAgentTab(activeUse);
    }
    const problem = saved
      ? null
      : paused
        ? "Agents are paused, but Chrome could not save it. The pause lasts only while the extension stays awake. Let agents continue and pause again to save it."
        : "Chrome could not save that, so agents are still paused. Try again.";
    // An earlier press that took longer says nothing about how things are now.
    if (change === pauseChanges) pauseProblem = problem;
    if (saved) {
      // Somebody may have taken over again while this was stored.
      if (!paused && change === pauseChanges) yield* channel.holdAgents(false);
      yield* settingsStore
        .pushActivity({
          kind: "session",
          message: paused ? "You took over" : "You let agents continue",
        })
        .pipe(Effect.ignore);
    }
    yield* cancelPendingIndicatorReset;
    yield* setReadyIndicators;
    // Nothing in the settings changed, so an open panel would not hear of it.
    if (problem !== null) yield* announceChange;
    return problem === null ? { ok: true as const } : { ok: false as const, error: problem };
  });

/** For the activity list. An address or a title can hold a secret; the name of the site can't. */
const siteLabel = (url: string | undefined): string => siteOf(url) || "a tab";

const handleRequest = (request: RuntimeRequest) =>
  Match.value(request).pipe(
    Match.tagsExhaustive({
      GetStatus: () =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const tools = yield* BrowserTools;
          const channel = yield* BrowserChannel;
          const runtime = yield* ChromeRuntime;
          const sessionSync = yield* SessionSync;
          const [
            settings,
            tabs,
            activeRaw,
            channelStatus,
            access,
            accessState,
            activity,
            deviceSignIn,
            receiptsByWorkspace,
          ] = yield* Effect.all([
            settingsStore.getSettings(),
            tools.listAgentTabs(),
            queryActiveTab,
            channel.getStatus(),
            accessAdvertisement,
            getAccessState,
            settingsStore.getActivity(),
            Ref.get(deviceSignInRef),
            sessionSync.receipts(),
          ]);
          // For the very settings shown here, or a switch in between would mix two workspaces.
          const chosenSites = yield* sessionSync.chosenSites(settings);
          const activeTab = describeActiveTab(activeRaw, settings, tabs);
          const signInActive =
            deviceSignIn?.status === "pending" || deviceSignIn?.status === "verifying";
          const executor: ProbeResult = settings.executorUrl
            ? channelStatus.mode === "reverse" && channelStatus.running
              ? { ok: true, verdict: "executor", url: settings.executorUrl }
              : signInActive
                ? { ok: true, verdict: "executor", url: settings.executorUrl }
                : yield* cachedProbeExecutor(settings.executorUrl)
            : { ok: false, verdict: "no-url", error: "No Tank address yet" };
          const oauth: OAuthDiscovery =
            settings.executorUrl && executor.ok
              ? yield* cachedDiscoverOAuth(settings.executorUrl)
              : { supported: false };
          return {
            settings: {
              ...redactSettings(settings),
              agentsPaused: settings.agentsPaused || channel.agentsHeld(),
            },
            executor,
            oauth,
            deviceSignIn,
            channel: channelStatus,
            driveReady:
              channelStatus.mode === "reverse" && channelStatus.running && tabs.length > 0,
            access,
            controlSession: accessState.session,
            tabs: [...tabs],
            activeTab,
            activity: [...activity],
            receiptsByWorkspace,
            chosenSites,
            manifestVersion: runtime.manifestVersion(),
            ...(pauseProblem !== null ? { pauseProblem } : {}),
          } satisfies ExtensionStatus;
        }),
      SaveSettings: ({ settings: patch }) =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const channel = yield* BrowserChannel;
          const tools = yield* BrowserTools;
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
          if (
            next.cdpMode === "off" ||
            next.cdpMode !== current.cdpMode ||
            next.accessMode !== current.accessMode ||
            next.fullAccess !== current.fullAccess ||
            JSON.stringify(next.allowedHosts) !== JSON.stringify(current.allowedHosts)
          ) {
            yield* tools.detachAll();
            yield* tools.clearSnapshots();
          }
          if (labelChanged) {
            const currentStatus = yield* channel.getStatus();
            if (currentStatus.mode === "reverse" || currentStatus.running) {
              yield* channel.stop({ notifyServer: true });
              yield* startChannel("auto");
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
          const channel = yield* BrowserChannel;
          const tools = yield* BrowserTools;
          const beforeCancel = yield* settingsStore.getSettings();
          const hasNewKey = executorApiKey !== undefined && executorApiKey.length > 0;
          const tentativeUrl = executorUrl !== undefined ? executorUrl : beforeCancel.executorUrl;
          const tentativePrevOrigin =
            beforeCancel.credentialOrigin || originOf(beforeCancel.executorUrl);
          const tentativeOriginChanged =
            executorUrl !== undefined &&
            tentativePrevOrigin.length > 0 &&
            originOf(tentativeUrl) !== tentativePrevOrigin;

          if (hasNewKey || tentativeOriginChanged) {
            yield* cancelDeviceSignIn;
          }

          const current = yield* settingsStore.getSettings();
          const nextUrl = executorUrl !== undefined ? executorUrl : current.executorUrl;
          const previousOrigin = current.credentialOrigin || originOf(current.executorUrl);
          const nextOrigin = originOf(nextUrl);
          const originChanged =
            executorUrl !== undefined && previousOrigin.length > 0 && nextOrigin !== previousOrigin;

          let latest = current;
          const clearingApiKey =
            executorApiKey !== undefined && !hasNewKey && activeAuthMethod(current) === "api-key";
          if (originChanged) {
            latest = yield* clearCurrentCredentials;
          } else {
            if (hasNewKey || clearingApiKey) {
              yield* channel.stop({ notifyServer: true });
              yield* tools.detachAll();
              yield* endControlSession;
            }
            if (hasNewKey && activeAuthMethod(current) === "oauth") {
              yield* revokeOAuthToken(current).pipe(Effect.ignore);
            }
          }

          const patch = {
            ...(executorUrl !== undefined ? { executorUrl } : {}),
            ...(originChanged ? { protectedExecutorOrigins: [] as string[] } : {}),
            ...(executorApiKey !== undefined
              ? {
                  executorApiKey,
                  ...(hasNewKey
                    ? {
                        authMethod: "api-key" as const,
                        credentialOrigin: nextOrigin,
                        credentialGeneration: latest.credentialGeneration + 1,
                        authRejectedGeneration: -1,
                        disconnectReason: "",
                        ...clearOAuthFields,
                      }
                    : clearingApiKey
                      ? {
                          authMethod: "none" as const,
                          credentialOrigin: "",
                          credentialGeneration: latest.credentialGeneration + 1,
                          authRejectedGeneration: -1,
                          disconnectReason: "",
                          registeredAt: 0,
                        }
                      : {}),
                }
              : {}),
          };
          const next = yield* settingsStore.setSettings(patch);
          if (nextUrl) {
            const discovered = yield* discoverProtectedOrigins(nextUrl).pipe(
              Effect.catch(() => Effect.succeed([] as readonly string[])),
            );
            yield* rememberProtectedOrigins(discovered, originChanged);
          }
          yield* setReadyIndicators;
          return { ok: true as const, hasApiKey: next.executorApiKey.length > 0 };
        }),
      DisconnectExecutor: () =>
        Effect.gen(function* () {
          yield* cancelDeviceSignIn;
          const next = yield* clearCurrentCredentials;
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
          const probe = yield* cachedProbeExecutor(url || settings.executorUrl, true);
          if (probe.ok) yield* rememberExecutorUrl(probe.url);
          return probe;
        }),
      DiscoverOAuth: ({ url }) => cachedDiscoverOAuth(url),
      StartDeviceSignIn: ({ executorUrl }) =>
        Effect.gen(function* () {
          const targetUrl = executorUrl.trim();
          yield* cancelDeviceSignIn;
          const generation = yield* Ref.get(deviceSignInGenRef);

          const discovery = yield* discoverOAuth(targetUrl);
          if ((yield* Ref.get(deviceSignInGenRef)) !== generation) {
            return { ok: false as const, error: "Sign-in was cancelled." };
          }
          if (!discovery.supported) {
            return {
              ok: false as const,
              error: "This server has no browser sign-in. Paste an API key instead.",
            };
          }
          const start = yield* startDeviceAuthorization(discovery);
          if ((yield* Ref.get(deviceSignInGenRef)) !== generation) {
            return { ok: false as const, error: "Sign-in was cancelled." };
          }
          if (!start.ok) {
            return { ok: false as const, error: start.error };
          }
          const { started } = start;
          const settingsStore = yield* SettingsStore;
          const currentBeforeSignIn = yield* settingsStore.getSettings();
          const replaceProtected =
            !currentBeforeSignIn.executorUrl ||
            originOf(currentBeforeSignIn.executorUrl) !== originOf(targetUrl);
          yield* rememberExecutorUrl(targetUrl);
          yield* rememberProtectedOrigins(discovery.protectedOrigins, replaceProtected);
          if ((yield* Ref.get(deviceSignInGenRef)) !== generation) {
            return { ok: false as const, error: "Sign-in was cancelled." };
          }

          const pendingState: DeviceSignInState = {
            status: "pending",
            executorUrl: targetUrl,
            userCode: started.userCode,
            verificationUri: started.verificationUri,
            ...(started.verificationUriComplete
              ? { verificationUriComplete: started.verificationUriComplete }
              : {}),
            expiresAt: started.expiresAt,
          };
          yield* Ref.set(deviceSignInRef, pendingState);
          yield* writeSessionDeviceSignIn({ targetUrl, started, state: pendingState });
          if ((yield* Ref.get(deviceSignInGenRef)) !== generation) {
            yield* writeSessionDeviceSignIn(null);
            return { ok: false as const, error: "Sign-in was cancelled." };
          }

          const approvalUrl = started.verificationUriComplete ?? started.verificationUri;
          yield* Effect.tryPromise({
            try: () => chrome.tabs.create({ url: approvalUrl, active: true }),
            catch: () => undefined,
          }).pipe(Effect.ignore);

          const pollFiber = yield* Effect.forkDetach(
            runDevicePollFiber(generation, targetUrl, started, pendingState),
          );
          yield* Ref.set(deviceSignInFiberRef, pollFiber);
          return { ok: true as const, state: pendingState };
        }),
      CancelDeviceSignIn: () =>
        Effect.gen(function* () {
          yield* cancelDeviceSignIn;
          return { ok: true as const };
        }),
      VerifyExecutorAuth: ({ reason }) => verifyExecutorAuth(reason ?? "manual"),
      StartControlSession: () =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const channel = yield* BrowserChannel;
          const tools = yield* BrowserTools;
          yield* tools.detachAll();
          const session = yield* startControlSession("User");
          chrome.alarms?.create("control-session-expire", { when: session.expiresAt });
          yield* settingsStore
            .pushActivity({
              kind: "session",
              message: `${session.mode === "full" ? "All Chrome tabs" : "Agent tabs"} access window started`,
            })
            .pipe(Effect.ignore);
          yield* channel.refreshAdvertisedAccess();
          return { ok: true as const, session };
        }),
      EndControlSession: () =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const channel = yield* BrowserChannel;
          const tools = yield* BrowserTools;
          yield* endControlSession;
          chrome.alarms?.clear("control-session-expire").catch(() => {});
          yield* tools.detachAll();
          yield* settingsStore
            .pushActivity({ kind: "session", message: "Control session ended" })
            .pipe(Effect.ignore);
          yield* channel.refreshAdvertisedAccess();
          return { ok: true as const };
        }),
      OpenAgentTab: ({ url, mode }) =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const tools = yield* BrowserTools;
          if (mode === "current" && !url) {
            const [active, settings, existingAgentTabs] = yield* Effect.all([
              queryActiveTab,
              settingsStore.getSettings(),
              tools.listAgentTabs(),
            ]);
            const inspected = describeActiveTab(active, settings, existingAgentTabs);
            if (!inspected || active?.id == null) {
              return { ok: false as const, error: "No active browser tab found" };
            }
            if (inspected.inGroup) {
              return { ok: true as const, tabId: inspected.id, alreadyInGroup: true };
            }
            if (!inspected.canAdd) {
              return {
                ok: false as const,
                error: inspected.reason ?? "This tab can't be added to the group",
              };
            }
            const solePlaceholderId =
              existingAgentTabs.length === 1 &&
              !existingAgentTabs[0]!.active &&
              (existingAgentTabs[0]!.url === "" || existingAgentTabs[0]!.url === "about:blank")
                ? existingAgentTabs[0]!.id
                : null;
            const groupId = yield* tools.ensureAgentTabGroup([active.id]);
            if (groupId != null && solePlaceholderId != null) {
              const [joined, placeholder] = yield* Effect.all([
                Effect.tryPromise({
                  try: () => chrome.tabs.get(active.id!),
                  catch: () => null,
                }).pipe(Effect.catch(() => Effect.succeed(null))),
                Effect.tryPromise({
                  try: () => chrome.tabs.get(solePlaceholderId),
                  catch: () => null,
                }).pipe(Effect.catch(() => Effect.succeed(null))),
              ]);
              if (
                joined?.groupId === groupId &&
                placeholder != null &&
                placeholder.groupId === groupId &&
                !placeholder.active &&
                !placeholder.pendingUrl &&
                (!placeholder.url || placeholder.url === "about:blank")
              ) {
                yield* Effect.tryPromise({
                  try: () => chrome.tabs.remove(solePlaceholderId),
                  catch: () => undefined,
                }).pipe(Effect.ignore);
              }
            }
            yield* settingsStore
              .pushActivity({
                kind: "tab",
                message: `Added ${siteLabel(active.url)} to ${settings.groupTitle || DEFAULT_GROUP_TITLE}`,
              })
              .pipe(Effect.ignore);
            return { ok: true as const, tabId: active.id };
          }
          const target = url || "about:blank";
          const tab = yield* Effect.tryPromise({
            try: () => chrome.tabs.create({ url: target, active: true }),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (tab?.id != null) {
            yield* tools.ensureAgentTabGroup([tab.id]);
            yield* settingsStore
              .pushActivity({ kind: "tab", message: `Opened ${siteLabel(target)}` })
              .pipe(Effect.ignore);
          }
          return { ok: true as const, tabId: tab?.id ?? null };
        }),
      RemoveAgentTab: ({ tabId }) =>
        Effect.gen(function* () {
          const settingsStore = yield* SettingsStore;
          const tools = yield* BrowserTools;
          const [active, settings, existingAgentTabs] = yield* Effect.all([
            queryActiveTab,
            settingsStore.getSettings(),
            tools.listAgentTabs(),
          ]);
          const targetId = tabId ?? active?.id ?? null;
          if (targetId == null || !existingAgentTabs.some((item) => item.id === targetId)) {
            return { ok: true as const, removed: false };
          }
          yield* tools.detachTab(targetId);
          yield* tools.clearSnapshots();
          const ungrouped = yield* Effect.tryPromise({
            try: async () => {
              await chrome.tabs.ungroup(targetId);
              return true;
            },
            catch: () => false,
          }).pipe(Effect.catch(() => Effect.succeed(false)));
          if (ungrouped) {
            const label = siteLabel(existingAgentTabs.find((item) => item.id === targetId)?.url);
            yield* settingsStore
              .pushActivity({
                kind: "tab",
                message: `Removed ${label} from ${settings.groupTitle || DEFAULT_GROUP_TITLE}`,
              })
              .pipe(Effect.ignore);
          }
          return { ok: true as const, removed: ungrouped };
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
      DiscoverSyncSites: ({ _tag, ...binding }) =>
        answerSync((sync) => sync.discoverSites(binding)),
      PatchSessionSync: ({ patch }) =>
        Effect.gen(function* () {
          const store = yield* SettingsStore;
          const { removeWorkspace } = patch;
          yield* store.patchSessionSync(patch);
          if (removeWorkspace === undefined) return { ok: true as const };
          // Only now: a change that was refused or not saved must take nothing away.
          return yield* (yield* SessionSync).forgetWorkspace(removeWorkspace).pipe(
            Effect.as({ ok: true as const }),
            Effect.catch(() =>
              Effect.succeed({
                ok: true as const,
                warning:
                  "The workspace is forgotten, but some local sync data for it could not be removed.",
              }),
            ),
          );
        }).pipe(
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              error:
                error._tag === "PolicyPatchRefused"
                  ? error.message
                  : "Chrome could not save that setting.",
            }),
          ),
        ),
      PushSessions: ({ _tag, origins, choiceId, ...binding }) =>
        answerSync((sync) =>
          sync
            .pushSessions(binding, { origins, choiceId })
            .pipe(Effect.map((receipt) => ({ receipt }))),
        ),
      ApplySessions: ({ _tag, ...binding }) =>
        answerSync((sync) =>
          sync.applySessions(binding).pipe(Effect.map((receipt) => ({ receipt }))),
        ),
      BringBack: ({ _tag, id, version, origin, ...binding }) =>
        answerSync((sync) =>
          sync
            .bringBack(binding, { id, version, origin })
            .pipe(Effect.map((receipt) => ({ receipt }))),
        ),
      ListSynced: ({ _tag, ...binding }) => answerSync((sync) => sync.listSynced(binding)),
      RemoveSynced: ({ _tag, id, version, origin, ...binding }) =>
        answerSync((sync) =>
          sync
            .removeSynced(binding, { id, version, origin })
            .pipe(Effect.map((outcome) => ({ outcome }))),
        ),
      ClearSynced: ({ _tag, ...binding }) =>
        answerSync((sync) => sync.clearSynced(binding).pipe(Effect.map((count) => ({ count })))),
      SetAgentsPaused: ({ paused, showTab }) => setAgentsPaused(paused, showTab === true),
      GetSyncKey: () =>
        answerSync((sync) => sync.getSyncKey().pipe(Effect.map((syncKey) => ({ syncKey })))),
      SetSyncKey: ({ syncKey }) =>
        answerSync((sync) => sync.setSyncKey(syncKey).pipe(Effect.as({}))),
    }),
  );

// Sign-ins and the sync key are kept there, and what runs in a page must never read them.
chrome.storage?.local?.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});

/**
 * The same as the button in the panel, for when the panel is closed. Nobody waits for the answer
 * here: `setAgentsPaused` puts what went wrong on the toolbar icon, and the panel shows it too.
 */
chrome.commands?.onCommand?.addListener((command) => {
  if (command !== "toggle-agents") return;
  appRuntime
    .runPromise(
      Effect.gen(function* () {
        const settingsStore = yield* SettingsStore;
        const channel = yield* BrowserChannel;
        // Whoever presses it while the setting can't be read wants agents out.
        const agentsPaused = yield* settingsStore.getSettings().pipe(
          Effect.map((settings) => settings.agentsPaused || channel.agentsHeld()),
          Effect.catch(() => Effect.succeed(channel.agentsHeld())),
        );
        yield* setAgentsPaused(!agentsPaused, false);
      }),
    )
    .catch(() => {});
});

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.tabs?.onRemoved?.addListener((tabId) => {
  appRuntime
    .runPromise(
      Effect.gen(function* () {
        const tools = yield* BrowserTools;
        yield* tools.detachTab(tabId);
      }).pipe(Effect.ignore),
    )
    .catch(() => {});
});

chrome.tabs?.onUpdated?.addListener((tabId, _changeInfo, tab) => {
  appRuntime
    .runPromise(
      Effect.gen(function* () {
        const tools = yield* BrowserTools;
        if (!tools.hasAttachedTab(tabId)) return;
        const allowed = yield* tools.checkTabScope(tab);
        if (!allowed) {
          yield* tools.detachTab(tabId);
        }
      }).pipe(Effect.ignore),
    )
    .catch(() => {});
});

if (chrome.storage?.session) {
  const signInReturn = signInReturns({
    desks: (import.meta.env.DESK_ORIGINS ?? "").split(",").filter(Boolean),
    storage: chrome.storage.session,
    go: (tabId, url) => chrome.tabs.update(tabId, { url }),
    now: Date.now,
  });
  chrome.tabs?.onUpdated?.addListener((tabId, { url }) => void signInReturn(tabId, url));
}

chrome.tabs?.onDetached?.addListener((tabId) => {
  appRuntime
    .runPromise(
      Effect.gen(function* () {
        const tools = yield* BrowserTools;
        if (tools.hasAttachedTab(tabId)) {
          yield* tools.detachTab(tabId);
        }
      }).pipe(Effect.ignore),
    )
    .catch(() => {});
});

chrome.alarms?.create("bridge-keepalive", { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name !== "bridge-keepalive" && alarm.name !== "control-session-expire") return;
  appRuntime
    .runPromise(
      Effect.gen(function* () {
        const settingsStore = yield* SettingsStore;
        const channel = yield* BrowserChannel;
        const tools = yield* BrowserTools;
        const access = yield* getAccessState;
        if (
          access.settings.cdpMode === "off" ||
          (access.settings.cdpMode === "session" && !access.sessionActive)
        ) {
          yield* tools.detachAll();
        }
        const settings = yield* settingsStore.getSettings();
        if (
          settings.executorUrl &&
          activeAuthMethod(settings) !== "none" &&
          settings.authRejectedGeneration !== settings.credentialGeneration
        ) {
          const status = yield* channel.getStatus();
          if (status.authRejected) {
            yield* setReadyIndicators;
            return;
          }
          const now = yield* Clock.currentTimeMillis;
          if (status.running && status.mode === "reverse") {
            // Expiry and a failed earlier PATCH both need reconciliation on idle sockets.
            yield* channel.refreshAdvertisedAccess();
          }
          const progressAt = status.lastProgressAt ?? status.lastOkAt;
          const stalePoll =
            status.running &&
            status.mode === "reverse" &&
            !status.activeUse &&
            progressAt > 0 &&
            now - progressAt > STALE_POLL_WATCHDOG_MS;
          if (stalePoll) {
            yield* channel.stop({ notifyServer: false });
            yield* startChannel("auto");
            return;
          }
          if (
            !status.running ||
            status.mode === "idle" ||
            status.mode === "error" ||
            status.mode === "unsupported"
          ) {
            yield* startChannel("auto");
            return;
          }
        }
        yield* setReadyIndicators;
      }).pipe(Effect.ignore),
    )
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    sender.id !== chrome.runtime.id ||
    (sender.url !== undefined && !sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`))
  ) {
    return false;
  }
  const decoded = Schema.decodeUnknownOption(RuntimeRequest)(message);
  if (Option.isNone(decoded)) {
    sendResponse({ ok: false, error: "Invalid extension request" });
    return false;
  }
  appRuntime.runPromise(handleRequest(decoded.value)).then(
    (response) => sendResponse(response),
    // Its own words are technical.
    () => sendResponse({ ok: false, error: NO_ANSWER, code: "no_answer" }),
  );
  return true;
});

appRuntime
  .runPromise(
    Effect.gen(function* () {
      const settingsStore = yield* SettingsStore;
      const persistedSignIn = yield* readSessionDeviceSignIn;
      const now = yield* Clock.currentTimeMillis;
      if (persistedSignIn && persistedSignIn.started.expiresAt > now) {
        const generation = yield* Ref.updateAndGet(deviceSignInGenRef, (gen) => gen + 1);
        yield* Ref.set(deviceSignInRef, persistedSignIn.state);
        const fiber = yield* Effect.forkDetach(
          runDevicePollFiber(
            generation,
            persistedSignIn.targetUrl,
            persistedSignIn.started,
            persistedSignIn.state,
          ),
        );
        yield* Ref.set(deviceSignInFiberRef, fiber);
      } else if (persistedSignIn) {
        yield* writeSessionDeviceSignIn(null);
      }

      const settings = yield* settingsStore.getSettings();
      if (
        settings.executorUrl &&
        activeAuthMethod(settings) !== "none" &&
        settings.authRejectedGeneration !== settings.credentialGeneration
      ) {
        yield* startChannel("auto");
      } else {
        yield* setReadyIndicators;
      }
    }).pipe(Effect.ignore),
  )
  .catch(() => {});

import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Semaphore,
} from "effect";
import type { ActiveUse, ActivityEntry } from "../contracts/activity.ts";
import { TOOL_CODES } from "../contracts/errors.ts";
import {
  BRIDGE_TRANSPORT,
  BROWSER_TOOLS_META,
  JOB_ID_HEADER,
  TOOL_PREFIX_RE,
  type ChannelMode,
  type ChannelStatus,
  type WireJob,
} from "../contracts/protocol.ts";
import {
  ChromeRuntime,
  ChromeStorage,
  HttpFetch,
  WebSocketConnector,
  type BridgeSocket,
} from "../contracts/services.ts";
import {
  activeAuthMethod,
  activeBearerToken,
  originOf,
  type ExtensionSettings,
} from "../contracts/settings.ts";
import { accessAdvertisement, endControlSession } from "./access-policy.ts";
import { browserActivityEntry, buildActiveUse } from "./activity.ts";
import { localToolAddress, resolveClientIdentity } from "./browser-identity.ts";
import { BrowserTools } from "./browser-tools.ts";
import { effectiveToolCall } from "./cua-tools.ts";
import { isAllowedExecutorOrigin, parseBridgeError } from "./discovery.ts";
import { refreshOAuthToken } from "./oauth.ts";
import { SettingsStore } from "./settings-store.ts";

const CAPABILITY_REFRESH_MS = 5_000;
const DELETE_SESSION_TIMEOUT_MS = 2_000;
const OPEN_SESSION_TIMEOUT_MS = 15_000;
const POLL_FETCH_TIMEOUT_MS = 35_000;
const POST_RESULT_TIMEOUT_MS = 20_000;
const TOKEN_REFRESH_LEAD_MS = 60_000;
const REFRESH_BACKOFF_INITIAL_MS = 2_000;
const REFRESH_BACKOFF_MAX_MS = 60_000;
const MAX_CONSECUTIVE_404_RECONNECTS = 3;
const WS_OPEN_TIMEOUT_MS = 10_000;
const WS_PING_INTERVAL_MS = 20_000;
const WS_IDLE_TIMEOUT_MS = 65_000;
const WS_DEFAULT_MAX_AGE_MS = 30 * 60_000;
const WS_REFRESH_LEAD_MS = 180_000;
const WS_LEGACY_QUIET_MS = 250;
const WS_RETRY_INITIAL_MS = 1_000;
const WS_RETRY_MAX_MS = 30_000;
const MAX_CONSECUTIVE_WS_RETRIES = 5;
/** The dashboard disconnected this browser (parity with HTTP 410 session_disconnected). */
const WS_CLOSE_DISCONNECTED = 4100;
/** The server wants a fresh session (re-authenticated) after the socket's maximum age. */
const WS_CLOSE_REFRESH_REQUIRED = 4001;
/** The credential authorizing this browser session was revoked. */
const WS_CLOSE_CREDENTIAL_REVOKED = 4003;

interface WebSocketOffer {
  readonly path: string;
  readonly ticket: string;
  readonly maxAgeMs: number;
  readonly drain: boolean;
}

type OpenedSession = {
  readonly ok: true;
  readonly sessionId: string;
  readonly ws: WebSocketOffer | null;
};

type WsTerminalEvent =
  | { readonly type: "close"; readonly code: number; readonly reason: string }
  | { readonly type: "error" }
  | { readonly type: "timeout" }
  | { readonly type: "refresh" }
  | { readonly type: "stop" }
  | { readonly type: "auth_rejected"; readonly error: string };

type PostResultOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: string;
      readonly authRejected: boolean;
      readonly status?: number;
    };

type WsOutcome = "fallback" | "reopen" | "retry" | "stop";

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

function decodeWebSocketOffer(payload: Record<string, unknown>): WebSocketOffer | null {
  const path = payload.wsPath;
  const ticket = payload.wsTicket;
  if (typeof path !== "string" || typeof ticket !== "string" || ticket.length === 0) return null;
  if (
    !path.startsWith("/api/browser-bridge/") ||
    path.includes("//") ||
    path.includes("..") ||
    path.includes("?") ||
    path.includes("#") ||
    path.includes("\\")
  ) {
    return null;
  }
  const maxAge = payload.wsMaxAgeMs;
  return {
    path,
    ticket,
    drain: payload.wsDrain === true,
    maxAgeMs:
      typeof maxAge === "number" && Number.isFinite(maxAge) && maxAge > 0
        ? maxAge
        : WS_DEFAULT_MAX_AGE_MS,
  };
}

/** Build the socket URL on the bound origin: wss for https, ws only for loopback http. */
export function webSocketUrl(
  base: string,
  offer: Pick<WebSocketOffer, "path" | "ticket">,
): string | null {
  let url: URL;
  let origin: URL;
  try {
    origin = new URL(base);
    url = new URL(offer.path, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin.origin) return null;
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:" && isLoopbackHost(url.hostname)) url.protocol = "ws:";
  else return null;
  url.search = `?ticket=${encodeURIComponent(offer.ticket)}`;
  url.hash = "";
  return url.toString();
}

const nativeWebSocketConnector: Context.Service.Shape<typeof WebSocketConnector> = {
  connect: (url, handlers) => {
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => handlers.onOpen());
    socket.addEventListener("message", (event: MessageEvent) =>
      handlers.onMessage(typeof event.data === "string" ? event.data : ""),
    );
    socket.addEventListener("close", (event: CloseEvent) =>
      handlers.onClose(event.code, event.reason),
    );
    socket.addEventListener("error", () => handlers.onError());
    return {
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
    };
  },
};

const CDP_TOOL_NAMES = new Set([
  "evaluate",
  "console.list",
  "network.list",
  "dialog.handle",
  "pdf",
  "viewport.set",
  "clickAt",
  "drag",
  "hotkey",
]);

/** These only say how things are, or end access. An agent may use them to see that it is paused. */
const RUNS_WHILE_PAUSED: ReadonlySet<string> = new Set([
  "ping",
  "session.status",
  "session_status",
  "session.stop",
  "session_stop",
  "session.sync.status",
]);
const PAUSED_RESULT: Record<string, unknown> = Object.freeze({
  ok: false,
  code: TOOL_CODES.userPaused,
  error:
    "The user has taken over this browser. Stop and tell them what you still need. Check session.status before you go on; `paused` is false once they let agents continue.",
});
const INTERRUPTED_RESULT: Record<string, unknown> = Object.freeze({
  ...PAUSED_RESULT,
  error: `${String(PAUSED_RESULT.error)} This action was stopped while it ran, so a part of it may be done.`,
});

function normalizeToolName(tool: string): string {
  const bare = String(tool || "").replace(TOOL_PREFIX_RE, "");
  if (bare === "open") return "navigate";
  if (bare === "open_tab" || bare === "openTab") return "tabs.open";
  return bare;
}

function isCdpToolCall(rawTool: string, rawArgs: Record<string, unknown>): boolean {
  const { tool: name, args } = effectiveToolCall(normalizeToolName(rawTool), rawArgs);
  return CDP_TOOL_NAMES.has(name) || (name === "screenshot" && Boolean(args.fullPage));
}

export function toolExecutionTimeoutMs(rawTool: string, rawArgs: Record<string, unknown>): number {
  const { tool: name, args } = effectiveToolCall(normalizeToolName(rawTool), rawArgs);
  if (name === "wait") {
    const requested = typeof args.timeoutMs === "number" ? args.timeoutMs : 10_000;
    const clamped = Math.min(Math.max(requested, 100), 120_000);
    return clamped + 2_000;
  }
  if (
    name === "navigate" ||
    name === "tabs.open" ||
    name === "pdf" ||
    name === "screenshot" ||
    (name === "snapshot" && args.screenshot === true)
  ) {
    return 115_000;
  }
  return 42_000;
}

const CLEAR_REVOKED_OAUTH = {
  authMethod: "none" as const,
  credentialOrigin: "",
  oauthAccessToken: "",
  oauthRefreshToken: "",
  oauthExpiresAt: 0,
  oauthClientId: "",
  oauthTokenEndpoint: "",
  oauthRevocationEndpoint: "",
  oauthResource: "",
  registeredAt: 0,
};

export interface UseStateEvent {
  readonly active: boolean;
  readonly activeUse?: ActiveUse | undefined;
  readonly entry?: ActivityEntry | undefined;
}

export type UseStateListener = (event: UseStateEvent) => Effect.Effect<void>;

export type FreshSettingsOutcome =
  | { readonly ok: true; readonly settings: ExtensionSettings }
  | {
      readonly ok: false;
      readonly settings: ExtensionSettings;
      readonly invalid: boolean;
      readonly error: string;
    };

interface ChannelState {
  readonly running: boolean;
  readonly sessionId: string | null;
  readonly mode: ChannelMode;
  readonly lastError: string | null;
  readonly lastOkAt: number;
  readonly lastProgressAt: number;
  readonly activeUse: ActiveUse | null;
  readonly lastUse: ActivityEntry | null;
  readonly advertisedAccess: string | null;
  readonly transport: string;
  readonly connection: string | null;
  readonly browser: string | null;
  readonly authRejected: boolean;
  readonly generation: number;
  readonly pollFiber: Fiber.Fiber<void, never> | null;
}

const initialState: ChannelState = {
  running: false,
  sessionId: null,
  mode: "idle",
  lastError: null,
  lastOkAt: 0,
  lastProgressAt: 0,
  activeUse: null,
  lastUse: null,
  advertisedAccess: null,
  transport: BRIDGE_TRANSPORT,
  connection: null,
  browser: null,
  authRejected: false,
  generation: 0,
  pollFiber: null,
};

function baseUrl(settings: Pick<ExtensionSettings, "executorUrl">): string {
  return settings.executorUrl.trim().replace(/\/$/, "");
}

function authHeaders(
  settings: Pick<
    ExtensionSettings,
    | "executorUrl"
    | "credentialOrigin"
    | "authMethod"
    | "executorApiKey"
    | "oauthAccessToken"
    | "oauthRefreshToken"
  >,
  extra?: Record<string, string>,
): Record<string, string> {
  const token = activeBearerToken(settings);
  return {
    "content-type": "application/json",
    accept: "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

function formatForbiddenMessage(bodyText: string): string {
  const { code, error } = parseBridgeError(bodyText);
  if (code === "limited_grant") {
    return "This sign-in only allows selected apps. Sign in again and choose All apps.";
  }
  if (code === "forbidden") {
    return error || "This account does not have access to this organization's browser channel.";
  }
  return error || "The server refused browser access (403).";
}

function decodeWireJobs(body: Record<string, unknown>): readonly WireJob[] {
  const rawList: readonly unknown[] = Array.isArray(body.jobs)
    ? body.jobs
    : Array.isArray(body.items)
      ? body.items
      : body.job !== undefined
        ? [body.job]
        : [];
  const valid: WireJob[] = [];
  for (const item of rawList) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const rawArgs = record.args ?? record.arguments ?? record.params;
    const args =
      rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    valid.push({
      ...(typeof record.id === "string" ? { id: record.id } : {}),
      ...(typeof record.jobId === "string" ? { jobId: record.jobId } : {}),
      ...(typeof record.tool === "string" ? { tool: record.tool } : {}),
      ...(typeof record.name === "string" ? { name: record.name } : {}),
      ...(typeof record.method === "string" ? { method: record.method } : {}),
      args,
      ...(record.caller !== null &&
      typeof record.caller === "object" &&
      !Array.isArray(record.caller)
        ? { caller: record.caller as WireJob["caller"] }
        : {}),
    });
  }
  return valid;
}

function toPublicStatus(state: ChannelState): ChannelStatus {
  return {
    running: state.running,
    sessionId: state.sessionId,
    mode: state.mode,
    lastError: state.lastError,
    lastOkAt: state.lastOkAt,
    lastProgressAt: state.lastProgressAt,
    tools: [...BROWSER_TOOLS_META.tools],
    transport: state.transport,
    activeUse: state.activeUse,
    lastUse: state.lastUse,
    connection: state.connection,
    address: state.connection ? localToolAddress(state.connection) : null,
    browser: state.browser,
    ...(state.authRejected ? { authRejected: true } : {}),
  };
}

export class BrowserChannel extends Context.Service<
  BrowserChannel,
  {
    readonly getStatus: () => Effect.Effect<ChannelStatus>;
    readonly start: (
      onUseState?: UseStateListener,
      options?: { readonly reason?: "auto" | "manual" },
    ) => Effect.Effect<ChannelStatus>;
    readonly stop: (options?: { readonly notifyServer?: boolean }) => Effect.Effect<void>;
    readonly refreshAdvertisedAccess: () => Effect.Effect<boolean>;
    /**
     * Keeps agents out from this moment, before anything is stored, and ends what runs now. It holds
     * until it is taken back or the service worker ends; the stored setting covers the time after.
     */
    readonly holdAgents: (held: boolean) => Effect.Effect<void>;
    readonly agentsHeld: () => boolean;
    readonly ensureFreshSettings: (force?: boolean) => Effect.Effect<FreshSettingsOutcome>;
  }
>()("executor-browser/BrowserChannel") {}

export const BrowserChannelLive = Layer.effect(
  BrowserChannel,
  Effect.gen(function* () {
    const storage = yield* ChromeStorage;
    const runtime = yield* ChromeRuntime;
    const http = yield* HttpFetch;
    const settingsStore = yield* SettingsStore;
    const browserTools = yield* BrowserTools;
    const connector = Option.getOrElse(
      yield* Effect.serviceOption(WebSocketConnector),
      () => nativeWebSocketConnector,
    );
    const stateRef = yield* Ref.make<ChannelState>(initialState);
    const refreshLock = yield* Semaphore.make(1);
    const runningJobs = new Set<Deferred.Deferred<void>>();
    let held = false;
    const holdAgents = (hold: boolean) =>
      Effect.suspend(() => {
        held = hold;
        return hold
          ? Effect.forEach([...runningJobs], (job) => Deferred.succeed(job, undefined), {
              discard: true,
            })
          : Effect.void;
      });

    const storageEnv = Layer.mergeAll(
      Layer.succeed(ChromeStorage, storage),
      Layer.succeed(ChromeRuntime, runtime),
    );
    const httpEnv = Layer.succeed(HttpFetch, http);

    const markAuthRejected = (credentialGeneration: number, disconnectReason = "") =>
      Effect.gen(function* () {
        yield* settingsStore
          .setSettingsIfGeneration(credentialGeneration, {
            authRejectedGeneration: credentialGeneration,
            ...(disconnectReason ? { disconnectReason } : {}),
          })
          .pipe(Effect.ignore);
        yield* endControlSession.pipe(Effect.provide(storageEnv), Effect.ignore);
      });

    const ensureFreshSettings = (force = false): Effect.Effect<FreshSettingsOutcome> =>
      refreshLock.withPermits(1)(
        Effect.gen(function* () {
          const settings = yield* settingsStore.getSettings();
          if (activeAuthMethod(settings) !== "oauth" || !settings.oauthRefreshToken) {
            return { ok: true as const, settings };
          }
          const now = yield* Clock.currentTimeMillis;
          const needsRefresh =
            force ||
            !settings.oauthAccessToken ||
            (settings.oauthExpiresAt > 0 && settings.oauthExpiresAt <= now + TOKEN_REFRESH_LEAD_MS);
          if (!needsRefresh) {
            return { ok: true as const, settings };
          }
          const snapshotGen = settings.credentialGeneration;
          const refreshed = yield* refreshOAuthToken(settings).pipe(Effect.provide(httpEnv));
          if (!refreshed.ok) {
            if (refreshed.invalid) {
              const cleared = yield* settingsStore
                .setSettingsIfGeneration(snapshotGen, {
                  ...CLEAR_REVOKED_OAUTH,
                  credentialGeneration: snapshotGen + 1,
                  authRejectedGeneration: -1,
                })
                .pipe(
                  Effect.map((result) => result.settings),
                  Effect.catch(() => Effect.succeed(settings)),
                );
              return {
                ok: false as const,
                settings: cleared,
                invalid: true,
                error: refreshed.error,
              };
            }
            return {
              ok: false as const,
              settings,
              invalid: false,
              error: refreshed.error,
            };
          }
          const saved = yield* settingsStore.setSettingsIfGeneration(snapshotGen, {
            authMethod: "oauth",
            credentialOrigin: settings.credentialOrigin || originOf(settings.executorUrl),
            oauthAccessToken: refreshed.accessToken,
            oauthRefreshToken: refreshed.refreshToken,
            oauthExpiresAt: refreshed.expiresAt,
          });
          if (!saved.applied) {
            return {
              ok: false as const,
              settings: saved.settings,
              invalid: false,
              error: "The sign-in changed meanwhile",
            };
          }
          return { ok: true as const, settings: saved.settings };
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const fallback = yield* settingsStore
                .getSettings()
                .pipe(Effect.catch(() => Effect.die(error)));
              return {
                ok: false as const,
                settings: fallback,
                invalid: false,
                error: error.message,
              };
            }),
          ),
        ),
      );

    const fetchExchange = (url: string, init: RequestInit, timeoutMs: number) =>
      Effect.gen(function* () {
        const controller = new AbortController();
        const exchange = Effect.gen(function* () {
          const response = yield* http.fetch(url, {
            ...init,
            credentials: "omit",
            redirect: "error",
            signal: controller.signal,
          });
          const text = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: () => "",
          }).pipe(Effect.catch(() => Effect.succeed("")));
          return { response, text };
        });
        const settled = yield* exchange.pipe(
          Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
          Effect.timeoutOption(Duration.millis(timeoutMs)),
        );
        if (Option.isNone(settled)) {
          controller.abort();
        }
        return settled;
      });

    const getStatus = () => Ref.get(stateRef).pipe(Effect.map(toPublicStatus));

    const capabilityLock = yield* Semaphore.make(1);
    const refreshAdvertisedAccess = () =>
      capabilityLock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(stateRef);
          if (!current.sessionId || current.mode !== "reverse") return false;
          const sessionId = current.sessionId;
          const work = Effect.gen(function* () {
            const fresh = yield* ensureFreshSettings(false);
            if (!fresh.ok) return false;
            const settings = fresh.settings;
            const base = baseUrl(settings);
            if (!base || !activeBearerToken(settings)) return false;
            const access = yield* accessAdvertisement.pipe(Effect.provide(storageEnv));
            if (JSON.stringify(access) === current.advertisedAccess) return true;
            const settled = yield* fetchExchange(
              `${base}/api/browser-bridge/session/${encodeURIComponent(sessionId)}`,
              {
                method: "PATCH",
                headers: authHeaders(settings),
                body: JSON.stringify({ capabilities: { ...BROWSER_TOOLS_META, access } }),
              },
              CAPABILITY_REFRESH_MS,
            );
            if (Option.isSome(settled) && settled.value.response.ok) {
              const encoded = JSON.stringify(access);
              yield* Ref.update(stateRef, (state) =>
                state.sessionId === sessionId ? { ...state, advertisedAccess: encoded } : state,
              );
              return true;
            }
            return false;
          }).pipe(Effect.catch(() => Effect.succeed(false)));
          return yield* work;
        }),
      );

    const postResult = (
      boundOrigin: string,
      boundCredentialGen: number,
      sessionId: string,
      jobId: string,
      result: Record<string, unknown>,
    ) =>
      Effect.gen(function* () {
        if (!sessionId || !jobId) {
          return {
            ok: false as const,
            error: "Missing session or job id",
            authRejected: false,
          } satisfies PostResultOutcome;
        }
        const payload = { ...result };
        let refreshedOnce = false;
        let lastError = "Could not return browser tool result";

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const fresh = yield* ensureFreshSettings(false).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (!fresh || !fresh.ok) {
            lastError = fresh?.error || "Could not renew the sign-in";
            break;
          }
          let settings = fresh.settings;
          if (
            settings.credentialGeneration !== boundCredentialGen ||
            originOf(settings.executorUrl) !== boundOrigin ||
            !activeBearerToken(settings)
          ) {
            lastError = "The connection changed before the result was sent";
            break;
          }
          const base = baseUrl(settings);
          const sendOnce = (current: ExtensionSettings, body: unknown) =>
            fetchExchange(
              `${base}/api/browser-bridge/session/${encodeURIComponent(sessionId)}/result`,
              {
                method: "POST",
                headers: authHeaders(current, { [JOB_ID_HEADER]: jobId }),
                body: JSON.stringify(body),
              },
              POST_RESULT_TIMEOUT_MS,
            ).pipe(
              Effect.map((maybe) =>
                Option.isSome(maybe)
                  ? { ok: true as const, response: maybe.value.response }
                  : { ok: false as const, error: "Result upload timed out" },
              ),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.message })),
            );

          let outcome = yield* sendOnce(settings, { jobId, result: payload });

          if (
            outcome.ok &&
            outcome.response.status === 401 &&
            !refreshedOnce &&
            activeAuthMethod(settings) === "oauth" &&
            settings.oauthRefreshToken
          ) {
            refreshedOnce = true;
            const forced = yield* ensureFreshSettings(true).pipe(
              Effect.catch(() => Effect.succeed(null)),
            );
            if (
              forced?.ok &&
              forced.settings.credentialGeneration === boundCredentialGen &&
              originOf(forced.settings.executorUrl) === boundOrigin
            ) {
              settings = forced.settings;
              outcome = yield* sendOnce(settings, { jobId, result: payload });
            }
          }

          if (outcome.ok) {
            if (outcome.response.ok) return { ok: true as const } satisfies PostResultOutcome;
            if (outcome.response.status === 404) {
              return {
                ok: false as const,
                error: "Result dropped (session ended)",
                authRejected: false,
                status: 404,
              } satisfies PostResultOutcome;
            }
            if (outcome.response.status === 413) {
              yield* sendOnce(settings, {
                jobId,
                result: {
                  ok: false,
                  error: "Result exceeded the 6 MB browser channel size limit.",
                  code: "result_too_large",
                },
              }).pipe(Effect.ignore);
              return { ok: true as const } satisfies PostResultOutcome;
            }
            if (outcome.response.status === 401 || outcome.response.status === 403) {
              const message =
                outcome.response.status === 403
                  ? "Your credential no longer has access to browser control."
                  : activeAuthMethod(settings) === "oauth"
                    ? "Your sign-in was rejected. Sign in again."
                    : "Invalid API key.";
              yield* Ref.update(stateRef, (state) => ({ ...state, lastError: message }));
              return {
                ok: false as const,
                error: message,
                authRejected: true,
                status: outcome.response.status,
              } satisfies PostResultOutcome;
            }
            lastError = `result ${outcome.response.status}`;
          } else {
            lastError = outcome.error;
          }

          yield* Ref.update(stateRef, (state) => ({ ...state, lastError }));
          if (attempt === 0) yield* Effect.sleep(Duration.millis(500));
        }
        return {
          ok: false as const,
          error: lastError,
          authRejected: false,
        } satisfies PostResultOutcome;
      });

    const openRemoteSession = (
      generation: number,
      initialSettings: ExtensionSettings,
      boundOrigin: string,
      boundCredentialGen: number,
      reason: "auto" | "manual" = "manual",
    ): Effect.Effect<OpenedSession | { readonly ok: false; readonly retryable: boolean }> =>
      Effect.gen(function* () {
        let settings = initialSettings;
        const base = baseUrl(settings);
        if (!isAllowedExecutorOrigin(base)) {
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "error",
                  lastError:
                    "Use https:// for a server on another computer (http:// is only allowed on localhost).",
                }
              : state,
          );
          return { ok: false as const, retryable: false };
        }
        const access = yield* accessAdvertisement.pipe(Effect.provide(storageEnv));
        const identity = yield* resolveClientIdentity(settings).pipe(Effect.provide(storageEnv));
        yield* Ref.update(stateRef, (state) =>
          state.generation === generation ? { ...state, browser: identity.browser } : state,
        );

        const openRequest = (current: ExtensionSettings) =>
          fetchExchange(
            `${base}/api/browser-bridge/session`,
            {
              method: "POST",
              headers: authHeaders(current),
              body: JSON.stringify({
                kind: "chrome-extension",
                transport: BRIDGE_TRANSPORT,
                reason,
                client: identity.client,
                capabilities: { ...BROWSER_TOOLS_META, access },
                connection: identity.connection,
              }),
            },
            OPEN_SESSION_TIMEOUT_MS,
          );

        let maybeExchange = yield* openRequest(settings);
        if (Option.isNone(maybeExchange)) {
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? { ...state, running: false, mode: "error", lastError: "Session open timed out" }
              : state,
          );
          return { ok: false as const, retryable: true };
        }
        let { response, text } = maybeExchange.value;

        if (
          response.status === 401 &&
          activeAuthMethod(settings) === "oauth" &&
          settings.oauthRefreshToken
        ) {
          const retried = yield* ensureFreshSettings(true);
          if (
            retried.ok &&
            retried.settings.credentialGeneration === boundCredentialGen &&
            originOf(retried.settings.executorUrl) === boundOrigin
          ) {
            settings = retried.settings;
            maybeExchange = yield* openRequest(settings);
            if (Option.isNone(maybeExchange)) {
              yield* Ref.update(stateRef, (state): ChannelState =>
                state.generation === generation
                  ? { ...state, running: false, mode: "error", lastError: "Session open timed out" }
                  : state,
              );
              return { ok: false as const, retryable: true };
            }
            response = maybeExchange.value.response;
            text = maybeExchange.value.text;
          } else if (!retried.ok && retried.invalid) {
            yield* browserTools.detachAll().pipe(Effect.ignore);
            yield* Ref.update(stateRef, (state): ChannelState =>
              state.generation === generation
                ? {
                    ...state,
                    running: false,
                    mode: "error",
                    authRejected: true,
                    lastError: retried.error,
                  }
                : state,
            );
            return { ok: false as const, retryable: false };
          } else if (!retried.ok) {
            yield* Ref.update(stateRef, (state): ChannelState =>
              state.generation === generation
                ? { ...state, running: false, mode: "error", lastError: retried.error }
                : state,
            );
            return { ok: false as const, retryable: true };
          }
        }
        const advertised = JSON.stringify(access);

        if (response.status === 410) {
          const { error } = parseBridgeError(text);
          const message = error || "Disconnected from the server.";
          yield* markAuthRejected(boundCredentialGen, message);
          yield* browserTools.detachAll().pipe(Effect.ignore);
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  sessionId: null,
                  mode: "idle",
                  authRejected: true,
                  advertisedAccess: advertised,
                  lastError: message,
                }
              : state,
          );
          yield* settingsStore.pushActivity({ kind: "bridge", message }).pipe(Effect.ignore);
          return { ok: false as const, retryable: false };
        }

        if (response.status === 404 || response.status === 501) {
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "unsupported",
                  advertisedAccess: advertised,
                  lastError:
                    "This server does not accept browser control yet. The extension is ready.",
                }
              : state,
          );
          yield* settingsStore
            .pushActivity({
              kind: "bridge",
              message: "Agent control is not available on this server",
            })
            .pipe(Effect.ignore);
          return { ok: false as const, retryable: false };
        }

        if (response.status === 403) {
          yield* markAuthRejected(boundCredentialGen);
          yield* browserTools.detachAll().pipe(Effect.ignore);
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "error",
                  authRejected: true,
                  advertisedAccess: advertised,
                  lastError: formatForbiddenMessage(text),
                }
              : state,
          );
          return { ok: false as const, retryable: false };
        }

        if (response.status === 401) {
          yield* markAuthRejected(boundCredentialGen);
          yield* browserTools.detachAll().pipe(Effect.ignore);
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "error",
                  authRejected: true,
                  advertisedAccess: advertised,
                  lastError:
                    activeAuthMethod(settings) === "oauth"
                      ? "Your sign-in was rejected. Sign in again."
                      : "Invalid API key.",
                }
              : state,
          );
          return { ok: false as const, retryable: false };
        }

        if (!response.ok) {
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "error",
                  advertisedAccess: advertised,
                  lastError: `session ${response.status}: ${text.slice(0, 120)}`,
                }
              : state,
          );
          return { ok: false as const, retryable: true };
        }

        let payload: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            payload = parsed as Record<string, unknown>;
          }
        } catch {
          payload = {};
        }

        const rawId = payload.sessionId ?? payload.id ?? payload.session_id;
        const sessionId = typeof rawId === "string" && rawId ? rawId : null;
        if (!sessionId) {
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "error",
                  lastError: "No sessionId in response",
                }
              : state,
          );
          return { ok: false as const, retryable: false };
        }

        const assignedConnection =
          typeof payload.connection === "string" && payload.connection
            ? payload.connection
            : identity.connectionName;
        const declaredProtected = Array.isArray(payload.protectedOrigins)
          ? Array.from(
              new Set(
                payload.protectedOrigins
                  .filter((item): item is string => typeof item === "string")
                  .map((item) => originOf(item))
                  .filter((item) => item.length > 0),
              ),
            ).slice(0, 16)
          : [];
        const mergedProtected =
          declaredProtected.length > 0
            ? Array.from(
                new Set([
                  ...declaredProtected,
                  ...(boundOrigin ? [boundOrigin] : []),
                  ...settings.protectedExecutorOrigins,
                ]),
              ).slice(0, 16)
            : settings.protectedExecutorOrigins;
        const protectedChanged =
          mergedProtected.length !== settings.protectedExecutorOrigins.length ||
          mergedProtected.some(
            (value, index) => value !== settings.protectedExecutorOrigins[index],
          );
        const connectionChanged =
          Boolean(assignedConnection) && assignedConnection !== settings.connectionName;
        if (connectionChanged || protectedChanged) {
          yield* settingsStore
            .setSettingsIfGeneration(boundCredentialGen, {
              ...(connectionChanged ? { connectionName: assignedConnection } : {}),
              ...(protectedChanged ? { protectedExecutorOrigins: mergedProtected } : {}),
            })
            .pipe(Effect.ignore);
        }

        const now = yield* Clock.currentTimeMillis;
        const current = yield* Ref.get(stateRef);
        if (current.generation !== generation) return { ok: false as const, retryable: false };

        if (settings.disconnectReason) {
          yield* settingsStore
            .setSettingsIfGeneration(boundCredentialGen, { disconnectReason: "" })
            .pipe(Effect.ignore);
        }

        yield* Ref.update(stateRef, (state): ChannelState =>
          state.generation === generation
            ? {
                ...state,
                sessionId,
                transport: BRIDGE_TRANSPORT,
                connection: assignedConnection,
                advertisedAccess: advertised,
                mode: "reverse",
                authRejected: false,
                lastError: null,
                lastOkAt: now,
                lastProgressAt: now,
              }
            : state,
        );
        yield* settingsStore
          .pushActivity({ kind: "bridge", message: "Agent control connected" })
          .pipe(Effect.ignore);
        return { ok: true as const, sessionId, ws: decodeWebSocketOffer(payload) };
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const current = yield* Ref.get(stateRef);
            if (current.generation !== generation) return { ok: false as const, retryable: false };
            const message =
              error && typeof error === "object" && "message" in error
                ? String((error as { message: unknown }).message)
                : String(error);
            yield* Ref.update(stateRef, (state): ChannelState =>
              state.generation === generation
                ? { ...state, running: false, mode: "error", lastError: message }
                : state,
            );
            yield* settingsStore
              .pushActivity({
                kind: "bridge",
                message: "Could not open agent control; retrying shortly",
              })
              .pipe(Effect.ignore);
            return { ok: false as const, retryable: true };
          }),
        ),
      );

    // One job at a time, shared by long-poll and WebSocket delivery: run the tool, post the
    // result (with the job id header and 413 handling), and record activity.
    const executeAndPostResult = (
      generation: number,
      boundOrigin: string,
      boundCredentialGen: number,
      sessionId: string,
      job: WireJob,
      onUseState?: UseStateListener,
    ) =>
      Effect.gen(function* () {
        const id = job.id ?? job.jobId ?? "";
        const tool = job.tool ?? job.name ?? job.method ?? "";
        const args = job.args ?? {};
        const startedAt = yield* Clock.currentTimeMillis;
        const activeUse = buildActiveUse(job.caller, tool, args, startedAt);

        // Known before the setting is read, so that no pause falls between the two.
        const takenOver = yield* Deferred.make<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() => runningJobs.add(takenOver)),
          () => Effect.sync(() => runningJobs.delete(takenOver)),
        );
        // Settings that can't be read may hold a pause, so they count as one.
        const agentsPaused =
          !RUNS_WHILE_PAUSED.has(normalizeToolName(tool)) &&
          (yield* settingsStore.getSettings().pipe(
            Effect.map((settings) => settings.agentsPaused || held),
            Effect.catch(() => Effect.succeed(true)),
          ));
        if (agentsPaused) {
          const answer = yield* postResult(
            boundOrigin,
            boundCredentialGen,
            sessionId,
            id,
            PAUSED_RESULT,
          );
          return {
            authRejected: !answer.ok && answer.authRejected,
            error: answer.ok ? "" : answer.error,
          };
        }

        yield* Ref.update(stateRef, (state) =>
          state.generation === generation ? { ...state, activeUse } : state,
        );
        if (onUseState) {
          yield* onUseState({ active: true, activeUse }).pipe(Effect.ignore);
        }

        const toolTimeoutMs = toolExecutionTimeoutMs(tool, args);
        // The pause comes first: one that is already there leaves the tool unstarted.
        const maybeResult = yield* Deferred.await(takenOver).pipe(
          Effect.as(INTERRUPTED_RESULT),
          Effect.raceFirst(browserTools.runBrowserTool(tool, args)),
          Effect.timeoutOption(Duration.millis(toolTimeoutMs)),
        );
        let result: Record<string, unknown>;
        if (Option.isNone(maybeResult)) {
          if (isCdpToolCall(tool, args)) {
            const targetTabId = typeof args.tabId === "number" ? args.tabId : undefined;
            if (targetTabId !== undefined) {
              yield* browserTools.detachTab(targetTabId).pipe(Effect.ignore);
            } else {
              yield* browserTools.detachAll().pipe(Effect.ignore);
            }
          }
          result = {
            ok: false,
            code: TOOL_CODES.timeout,
            error: `${tool || "browser tool"} timed out after ${Math.round(toolTimeoutMs / 1000)}s.`,
          };
        } else {
          result = maybeResult.value;
        }
        // A pause that could not be stored is one all the same.
        if (held && "paused" in result) result = { ...result, paused: true };
        const delivery = yield* postResult(boundOrigin, boundCredentialGen, sessionId, id, result);
        if (!delivery.ok) {
          result = {
            ok: false,
            code: "RESULT_NOT_RETURNED",
            error: `Could not return result: ${delivery.error}`,
          };
        }

        if (normalizeToolName(tool) === "session.stop" && result.ok === true) {
          yield* refreshAdvertisedAccess();
        }
        const endedAt = yield* Clock.currentTimeMillis;
        const entry = browserActivityEntry(job, result, startedAt, endedAt);
        yield* Ref.update(stateRef, (state) =>
          state.generation === generation
            ? { ...state, lastUse: entry, activeUse: null, lastProgressAt: endedAt }
            : state,
        );
        yield* settingsStore.pushActivity(entry).pipe(Effect.ignore);
        if (onUseState) {
          yield* onUseState({ active: false, entry }).pipe(Effect.ignore);
        }
        return {
          authRejected: !delivery.ok && delivery.authRejected,
          error: delivery.ok ? "" : delivery.error,
        };
      }).pipe(
        Effect.scoped,
        Effect.catch(() =>
          Ref.update(stateRef, (state) =>
            state.generation === generation ? { ...state, activeUse: null } : state,
          ).pipe(Effect.as({ authRejected: false, error: "" })),
        ),
      );

    const runPollLoop = (
      generation: number,
      initialSessionId: string,
      boundOrigin: string,
      boundCredentialGen: number,
      onUseState?: UseStateListener,
    ) =>
      Effect.gen(function* () {
        let pollSessionId = initialSessionId;
        let refreshedFor401 = false;
        let consecutive404s = 0;
        let refreshBackoffMs = REFRESH_BACKOFF_INITIAL_MS;

        while (true) {
          const current = yield* Ref.get(stateRef);
          if (!current.running || current.generation !== generation) break;

          const iterStartedAt = yield* Clock.currentTimeMillis;
          yield* Ref.update(stateRef, (state) =>
            state.generation === generation ? { ...state, lastProgressAt: iterStartedAt } : state,
          );

          const iterResult = yield* Effect.gen(function* () {
            const fresh = yield* ensureFreshSettings(false);
            if (!fresh.ok) {
              if (fresh.invalid) {
                yield* browserTools.detachAll().pipe(Effect.ignore);
                yield* Ref.update(stateRef, (state): ChannelState =>
                  state.generation === generation
                    ? { ...state, mode: "error", authRejected: true, lastError: fresh.error }
                    : state,
                );
                return "break" as const;
              }
              yield* Ref.update(stateRef, (state) =>
                state.generation === generation ? { ...state, lastError: fresh.error } : state,
              );
              const sleepMs = refreshBackoffMs;
              refreshBackoffMs = Math.min(refreshBackoffMs * 2, REFRESH_BACKOFF_MAX_MS);
              yield* Effect.sleep(Duration.millis(sleepMs));
              return "continue" as const;
            }
            refreshBackoffMs = REFRESH_BACKOFF_INITIAL_MS;
            const settings = fresh.settings;
            if (
              settings.credentialGeneration !== boundCredentialGen ||
              originOf(settings.executorUrl) !== boundOrigin ||
              !activeBearerToken(settings)
            ) {
              return "break" as const;
            }
            const base = baseUrl(settings);
            const maybeExchange = yield* fetchExchange(
              `${base}/api/browser-bridge/session/${encodeURIComponent(pollSessionId)}/jobs?waitMs=25000`,
              {
                method: "GET",
                headers: authHeaders(settings),
              },
              POLL_FETCH_TIMEOUT_MS,
            );

            if (Option.isNone(maybeExchange)) {
              yield* Ref.update(stateRef, (state) =>
                state.generation === generation
                  ? { ...state, lastError: "Poll timed out; reconnecting" }
                  : state,
              );
              yield* Effect.sleep(Duration.millis(1000));
              return "continue" as const;
            }
            const { response, text } = maybeExchange.value;

            if (response.status === 403) {
              yield* markAuthRejected(boundCredentialGen);
              yield* browserTools.detachAll().pipe(Effect.ignore);
              yield* Ref.update(stateRef, (state): ChannelState =>
                state.generation === generation
                  ? {
                      ...state,
                      mode: "error",
                      authRejected: true,
                      lastError: formatForbiddenMessage(text),
                    }
                  : state,
              );
              return "break" as const;
            }

            if (response.status === 401) {
              if (
                !refreshedFor401 &&
                activeAuthMethod(settings) === "oauth" &&
                settings.oauthRefreshToken
              ) {
                refreshedFor401 = true;
                const retryRefresh = yield* ensureFreshSettings(true);
                if (retryRefresh.ok) {
                  yield* Effect.sleep(Duration.millis(500));
                  return "continue" as const;
                }
                if (retryRefresh.invalid) {
                  yield* browserTools.detachAll().pipe(Effect.ignore);
                  yield* Ref.update(stateRef, (state): ChannelState =>
                    state.generation === generation
                      ? {
                          ...state,
                          mode: "error",
                          authRejected: true,
                          lastError: retryRefresh.error,
                        }
                      : state,
                  );
                  return "break" as const;
                }
                refreshedFor401 = false;
                yield* Ref.update(stateRef, (state) =>
                  state.generation === generation
                    ? { ...state, lastError: retryRefresh.error }
                    : state,
                );
                const sleepMs = refreshBackoffMs;
                refreshBackoffMs = Math.min(refreshBackoffMs * 2, REFRESH_BACKOFF_MAX_MS);
                yield* Effect.sleep(Duration.millis(sleepMs));
                return "continue" as const;
              }
              yield* markAuthRejected(boundCredentialGen);
              yield* browserTools.detachAll().pipe(Effect.ignore);
              yield* Ref.update(stateRef, (state): ChannelState =>
                state.generation === generation
                  ? {
                      ...state,
                      mode: "error",
                      authRejected: true,
                      lastError:
                        activeAuthMethod(settings) === "oauth"
                          ? "Your sign-in expired or was rejected. Sign in again."
                          : "Auth failed on poll",
                    }
                  : state,
              );
              return "break" as const;
            }

            if (response.status === 410) {
              const { error } = parseBridgeError(text);
              const message = error || "Disconnected from the server.";
              yield* markAuthRejected(boundCredentialGen, message);
              yield* browserTools.detachAll().pipe(Effect.ignore);
              yield* Ref.update(stateRef, (state): ChannelState =>
                state.generation === generation
                  ? {
                      ...state,
                      sessionId: null,
                      mode: "idle",
                      authRejected: true,
                      lastError: message,
                    }
                  : state,
              );
              yield* settingsStore
                .pushActivity({
                  kind: "bridge",
                  message,
                })
                .pipe(Effect.ignore);
              return "break" as const;
            }

            if (response.status === 404) {
              consecutive404s += 1;
              if (consecutive404s <= MAX_CONSECUTIVE_404_RECONNECTS) {
                yield* Ref.update(stateRef, (state) =>
                  state.generation === generation
                    ? { ...state, sessionId: null, mode: "polling" as const }
                    : state,
                );
                yield* Effect.sleep(Duration.millis(1500));
                const latest = yield* ensureFreshSettings(false).pipe(
                  Effect.catch(() => Effect.succeed(null)),
                );
                if (
                  latest?.ok &&
                  latest.settings.credentialGeneration === boundCredentialGen &&
                  originOf(latest.settings.executorUrl) === boundOrigin &&
                  activeBearerToken(latest.settings)
                ) {
                  const reopened = yield* openRemoteSession(
                    generation,
                    latest.settings,
                    boundOrigin,
                    boundCredentialGen,
                    "auto",
                  );
                  if (reopened.ok) {
                    pollSessionId = reopened.sessionId;
                    refreshedFor401 = false;
                    return "continue" as const;
                  }
                  const afterReopen = yield* Ref.get(stateRef);
                  if (afterReopen.generation === generation && afterReopen.authRejected) {
                    return "break" as const;
                  }
                }
              }
              yield* Ref.update(stateRef, (state): ChannelState =>
                state.generation === generation
                  ? { ...state, mode: "error", lastError: "The server ended the session." }
                  : state,
              );
              return "break" as const;
            }

            if (!response.ok) {
              yield* Ref.update(stateRef, (state) =>
                state.generation === generation
                  ? { ...state, lastError: `poll ${response.status}` }
                  : state,
              );
              yield* Effect.sleep(Duration.millis(2000));
              return "continue" as const;
            }

            refreshedFor401 = false;
            consecutive404s = 0;

            let body: Record<string, unknown> = {};
            try {
              const parsed: unknown = JSON.parse(text);
              if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                body = parsed as Record<string, unknown>;
              }
            } catch {
              body = {};
            }

            const jobs = decodeWireJobs(body);

            const now = yield* Clock.currentTimeMillis;
            yield* Ref.update(stateRef, (state) =>
              state.generation === generation
                ? { ...state, lastError: null, lastOkAt: now, lastProgressAt: now }
                : state,
            );

            const afterPoll = yield* Ref.get(stateRef);
            if (!afterPoll.running || afterPoll.generation !== generation) return "break" as const;

            const refreshFiber = yield* Effect.forkChild(refreshAdvertisedAccess());
            const batchOutcome = yield* Effect.gen(function* () {
              for (const job of jobs) {
                const loopState = yield* Ref.get(stateRef);
                if (!loopState.running || loopState.generation !== generation) break;

                const execOutcome = yield* executeAndPostResult(
                  generation,
                  boundOrigin,
                  boundCredentialGen,
                  pollSessionId,
                  job,
                  onUseState,
                );
                if (execOutcome.authRejected) {
                  yield* markCredentialRejected(
                    generation,
                    boundCredentialGen,
                    execOutcome.error || "Your credential was rejected.",
                  );
                  return "break" as const;
                }
              }
              return "continue" as const;
            }).pipe(
              Effect.onInterrupt(() => Fiber.interrupt(refreshFiber)),
              Effect.onError(() => Fiber.interrupt(refreshFiber)),
            );
            yield* Fiber.await(refreshFiber).pipe(
              Effect.onInterrupt(() => Fiber.interrupt(refreshFiber)),
              Effect.ignore,
            );

            return batchOutcome;
          }).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                const state = yield* Ref.get(stateRef);
                if (!state.running || state.generation !== generation) return "break" as const;
                const message =
                  error && typeof error === "object" && "message" in error
                    ? String((error as { message: unknown }).message)
                    : String(error);
                yield* Ref.update(stateRef, (prev) =>
                  prev.generation === generation ? { ...prev, lastError: message } : prev,
                );
                yield* Effect.sleep(Duration.millis(3000));
                return "continue" as const;
              }),
            ),
          );

          if (iterResult === "break") break;
        }
      }).pipe(
        Effect.ensuring(
          Ref.update(stateRef, (state) =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  activeUse: null,
                  mode: state.mode === "reverse" ? "idle" : state.mode,
                  pollFiber: null,
                }
              : state,
          ),
        ),
      );

    const markDashboardDisconnect = (
      generation: number,
      boundCredentialGen: number,
      message: string,
    ) =>
      Effect.gen(function* () {
        yield* markAuthRejected(boundCredentialGen, message);
        yield* browserTools.detachAll().pipe(Effect.ignore);
        yield* Ref.update(stateRef, (state): ChannelState =>
          state.generation === generation
            ? { ...state, sessionId: null, mode: "idle", authRejected: true, lastError: message }
            : state,
        );
        yield* settingsStore.pushActivity({ kind: "bridge", message }).pipe(Effect.ignore);
      });

    const markCredentialRejected = (
      generation: number,
      boundCredentialGen: number,
      message: string,
    ) =>
      Effect.gen(function* () {
        yield* markAuthRejected(boundCredentialGen, message);
        yield* browserTools.detachAll().pipe(Effect.ignore);
        yield* Ref.update(stateRef, (state): ChannelState =>
          state.generation === generation
            ? { ...state, sessionId: null, mode: "error", authRejected: true, lastError: message }
            : state,
        );
        yield* settingsStore.pushActivity({ kind: "bridge", message }).pipe(Effect.ignore);
      });

    // Jobs arrive pushed over one WebSocket and run one at a time; terminal events (close, error,
    // idle timeout, auth rejection) bypass the job queue so disconnect stops work immediately.
    const runWebSocketLoop = (
      generation: number,
      sessionId: string,
      offer: WebSocketOffer,
      settings: ExtensionSettings,
      boundOrigin: string,
      boundCredentialGen: number,
      onUseState?: UseStateListener,
    ): Effect.Effect<{ readonly outcome: WsOutcome; readonly healthy: boolean }> =>
      Effect.gen(function* () {
        const url = webSocketUrl(baseUrl(settings), offer);
        if (url === null) return { outcome: "fallback" as const, healthy: false };
        const opened = yield* Queue.bounded<boolean>(1);
        const terminal = yield* Queue.bounded<WsTerminalEvent>(1);
        // A drain acknowledgement is ordered after all already-dispatched jobs.
        // Disconnects still use the separate terminal queue and interrupt immediately.
        const jobQueue = yield* Queue.unbounded<WireJob | "drained" | "refreshWhenIdle">();
        let isOpen = false;
        let closed = false;
        let terminated = false;
        let healthy = false;
        let drainRequested = false;
        let lastReceivedAt = yield* Clock.currentTimeMillis;

        const signalTerminal = (event: WsTerminalEvent) => {
          terminated = true;
          Queue.offerUnsafe(terminal, event);
        };

        const socket = yield* Effect.sync((): BridgeSocket | null => {
          try {
            return connector.connect(url, {
              onOpen: () => {
                isOpen = true;
                lastReceivedAt = Date.now();
                Queue.offerUnsafe(opened, true);
              },
              onMessage: (data) => {
                lastReceivedAt = Date.now();
                if (terminated) return;
                if (data === "pong") {
                  healthy = true;
                  return;
                }
                let frame: Record<string, unknown> = {};
                try {
                  const parsed: unknown = JSON.parse(data);
                  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                    frame = parsed as Record<string, unknown>;
                  }
                } catch {
                  return;
                }
                if (frame.type === "drained" && drainRequested) {
                  Queue.offerUnsafe(jobQueue, "drained");
                  return;
                }
                if (frame.type !== "job") return;
                const [job] = decodeWireJobs({ jobs: [frame.job] });
                if (job === undefined) return;
                healthy = true;
                Queue.offerUnsafe(jobQueue, job);
              },
              onClose: (code, reason) => {
                closed = true;
                if (!isOpen) Queue.offerUnsafe(opened, false);
                signalTerminal({ type: "close", code, reason });
              },
              onError: () => {
                if (!isOpen) Queue.offerUnsafe(opened, false);
                signalTerminal({ type: "error" });
              },
            });
          } catch {
            return null;
          }
        });
        if (socket === null) return { outcome: "fallback" as const, healthy: false };
        const closeSocket = (code: number, reason: string) =>
          Effect.sync(() => {
            if (closed) return;
            closed = true;
            try {
              socket.close(code, reason);
            } catch {
              void 0;
            }
          });
        const send = (data: string) =>
          Effect.sync(() => {
            if (closed || terminated) return;
            try {
              socket.send(data);
            } catch {
              signalTerminal({ type: "error" });
            }
          });

        return yield* Effect.gen(function* () {
          const openOutcome = yield* Queue.take(opened).pipe(
            Effect.timeoutOption(Duration.millis(WS_OPEN_TIMEOUT_MS)),
          );
          if (Option.isNone(openOutcome) || !openOutcome.value) {
            yield* closeSocket(1000, "fallback");
            yield* settingsStore
              .pushActivity({
                kind: "bridge",
                message: "WebSocket unavailable; using long-poll",
              })
              .pipe(Effect.ignore);
            return { outcome: "fallback" as const, healthy: false };
          }

          const openedAt = yield* Clock.currentTimeMillis;
          lastReceivedAt = openedAt;
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  mode: "reverse",
                  lastError: null,
                  transport: "websocket",
                  lastOkAt: openedAt,
                  lastProgressAt: openedAt,
                }
              : state,
          );

          const workerFiber = yield* Effect.forkScoped(
            Effect.gen(function* () {
              while (!terminated) {
                const job = yield* Queue.take(jobQueue);
                if (terminated) break;
                const loopState = yield* Ref.get(stateRef);
                if (!loopState.running || loopState.generation !== generation) {
                  signalTerminal({ type: "stop" });
                  break;
                }
                if (job === "refreshWhenIdle") {
                  // Older servers can push the next job while the last result POST completes.
                  yield* Effect.sleep(Duration.millis(WS_LEGACY_QUIET_MS));
                  if ((yield* Queue.size(jobQueue)) > 0) {
                    yield* Queue.offer(jobQueue, "refreshWhenIdle");
                    continue;
                  }
                }
                if (job === "drained" || job === "refreshWhenIdle") {
                  signalTerminal({ type: "refresh" });
                  break;
                }
                const execOutcome = yield* Effect.gen(function* () {
                  const now = yield* Clock.currentTimeMillis;
                  yield* Ref.update(stateRef, (state) =>
                    state.generation === generation
                      ? { ...state, lastError: null, lastOkAt: now, lastProgressAt: now }
                      : state,
                  );
                  const refreshFiber = yield* Effect.forkChild(refreshAdvertisedAccess());
                  const outcome = yield* executeAndPostResult(
                    generation,
                    boundOrigin,
                    boundCredentialGen,
                    sessionId,
                    job,
                    onUseState,
                  ).pipe(Effect.onInterrupt(() => Fiber.interrupt(refreshFiber)));
                  yield* Fiber.await(refreshFiber).pipe(
                    Effect.onInterrupt(() => Fiber.interrupt(refreshFiber)),
                    Effect.ignore,
                  );
                  return outcome;
                });
                if (execOutcome.authRejected) {
                  signalTerminal({ type: "auth_rejected", error: execOutcome.error });
                  break;
                }
              }
            }),
          );

          yield* Effect.forkScoped(
            Effect.forever(
              Effect.sleep(Duration.millis(WS_PING_INTERVAL_MS)).pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    const loopState = yield* Ref.get(stateRef);
                    if (!loopState.running || loopState.generation !== generation) {
                      signalTerminal({ type: "stop" });
                      return;
                    }
                    const now = yield* Clock.currentTimeMillis;
                    const seenAt = lastReceivedAt;
                    if (seenAt > loopState.lastProgressAt) {
                      yield* Ref.update(stateRef, (state) =>
                        state.generation === generation
                          ? { ...state, lastOkAt: seenAt, lastProgressAt: seenAt }
                          : state,
                      );
                    }
                    if (now - seenAt > WS_IDLE_TIMEOUT_MS) {
                      signalTerminal({ type: "timeout" });
                      return;
                    }
                    yield* send("ping");
                  }),
                ),
              ),
            ),
          );

          const refreshDelayMs = Math.max(1_000, offer.maxAgeMs - WS_REFRESH_LEAD_MS);
          yield* Effect.forkScoped(
            Effect.gen(function* () {
              yield* Effect.sleep(Duration.millis(refreshDelayMs));
              if (offer.drain) {
                drainRequested = true;
                yield* send(JSON.stringify({ type: "drain" }));
                // A lost acknowledgement must not keep a stale socket alive forever.
                yield* Effect.sleep(Duration.millis(WS_OPEN_TIMEOUT_MS));
              }
              if (!terminated) yield* Queue.offer(jobQueue, "refreshWhenIdle");
            }),
          );

          const event = yield* Queue.take(terminal);
          terminated = true;
          yield* Fiber.interrupt(workerFiber).pipe(Effect.ignore);

          if (event.type === "stop") {
            yield* closeSocket(1000, "stopped");
            return { outcome: "stop" as const, healthy };
          }
          if (event.type === "refresh") {
            yield* closeSocket(1000, "refresh");
            return { outcome: "reopen" as const, healthy: true };
          }
          if (event.type === "auth_rejected") {
            yield* closeSocket(1000, "auth_rejected");
            yield* markCredentialRejected(
              generation,
              boundCredentialGen,
              event.error || "Your credential was rejected.",
            );
            return { outcome: "stop" as const, healthy };
          }
          if (event.type === "timeout" || event.type === "error") {
            yield* closeSocket(1000, event.type);
            return { outcome: "retry" as const, healthy };
          }
          if (event.code === WS_CLOSE_DISCONNECTED) {
            yield* markDashboardDisconnect(
              generation,
              boundCredentialGen,
              "Disconnected from the server.",
            );
            return { outcome: "stop" as const, healthy };
          }
          if (event.code === WS_CLOSE_CREDENTIAL_REVOKED) {
            const refreshed = yield* ensureFreshSettings(true).pipe(
              Effect.catch(() =>
                Effect.succeed({
                  ok: false as const,
                  invalid: false,
                  error: "Your credential was revoked.",
                  settings,
                }),
              ),
            );
            if (!refreshed.ok && refreshed.invalid) {
              yield* markCredentialRejected(
                generation,
                boundCredentialGen,
                refreshed.error || "Your credential was revoked.",
              );
              return { outcome: "stop" as const, healthy };
            }
            if (activeAuthMethod(refreshed.settings) !== "oauth") {
              yield* markCredentialRejected(
                generation,
                boundCredentialGen,
                "Your API key was revoked.",
              );
              return { outcome: "stop" as const, healthy };
            }
            return { outcome: "reopen" as const, healthy: true };
          }
          if (event.code === WS_CLOSE_REFRESH_REQUIRED) {
            return { outcome: "reopen" as const, healthy: true };
          }
          return { outcome: "retry" as const, healthy };
        }).pipe(Effect.ensuring(closeSocket(1000, "closed")), Effect.scoped);
      });

    // Prefer the WebSocket the server offered; fall back to long-poll when it cannot open.
    const runSession = (
      generation: number,
      opened: OpenedSession,
      boundOrigin: string,
      boundCredentialGen: number,
      onUseState?: UseStateListener,
    ) =>
      Effect.gen(function* () {
        let session = opened;
        let retries = 0;
        let retryBackoffMs = WS_RETRY_INITIAL_MS;
        while (true) {
          const current = yield* Ref.get(stateRef);
          if (!current.running || current.generation !== generation) return;
          const offer = session.ws;
          if (offer === null) {
            return yield* runPollLoop(
              generation,
              session.sessionId,
              boundOrigin,
              boundCredentialGen,
              onUseState,
            );
          }
          const fresh = yield* ensureFreshSettings(false);
          const settings = fresh.settings;
          if (
            !fresh.ok ||
            settings.credentialGeneration !== boundCredentialGen ||
            originOf(settings.executorUrl) !== boundOrigin ||
            !activeBearerToken(settings)
          ) {
            return yield* runPollLoop(
              generation,
              session.sessionId,
              boundOrigin,
              boundCredentialGen,
              onUseState,
            );
          }
          const { outcome, healthy } = yield* runWebSocketLoop(
            generation,
            session.sessionId,
            offer,
            settings,
            boundOrigin,
            boundCredentialGen,
            onUseState,
          );
          if (outcome === "stop") return;
          if (outcome === "fallback") {
            return yield* runPollLoop(
              generation,
              session.sessionId,
              boundOrigin,
              boundCredentialGen,
              onUseState,
            );
          }
          if (healthy) {
            retries = 0;
            retryBackoffMs = WS_RETRY_INITIAL_MS;
          }
          if (outcome === "retry") {
            retries += 1;
            if (retries > MAX_CONSECUTIVE_WS_RETRIES) {
              yield* Ref.update(stateRef, (state): ChannelState =>
                state.generation === generation
                  ? { ...state, mode: "error", lastError: "Connection lost. Trying again." }
                  : state,
              );
              return;
            }
            yield* Ref.update(stateRef, (state): ChannelState =>
              state.generation === generation
                ? { ...state, sessionId: null, mode: "polling", lastError: "Reconnecting" }
                : state,
            );
            yield* Effect.sleep(Duration.millis(retryBackoffMs));
            retryBackoffMs = Math.min(retryBackoffMs * 2, WS_RETRY_MAX_MS);
          }
          const latest = yield* ensureFreshSettings(false);
          if (
            !latest.ok ||
            latest.settings.credentialGeneration !== boundCredentialGen ||
            originOf(latest.settings.executorUrl) !== boundOrigin ||
            !activeBearerToken(latest.settings)
          ) {
            return;
          }
          const reopened = yield* openRemoteSession(
            generation,
            latest.settings,
            boundOrigin,
            boundCredentialGen,
            "auto",
          );
          if (!reopened.ok) return;
          session = reopened;
        }
      }).pipe(
        Effect.ensuring(
          Ref.update(stateRef, (state) =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  activeUse: null,
                  mode: state.mode === "reverse" || state.mode === "polling" ? "idle" : state.mode,
                  pollFiber: null,
                }
              : state,
          ),
        ),
      );

    const stop = (options?: { readonly notifyServer?: boolean }) =>
      Effect.gen(function* () {
        const previous = yield* Ref.modify(stateRef, (state) => [
          state,
          {
            ...initialState,
            generation: state.generation + 1,
          },
        ]);
        if (previous.pollFiber !== null) {
          yield* Fiber.interrupt(previous.pollFiber).pipe(Effect.ignore);
        }
        if (options?.notifyServer && previous.sessionId) {
          const settings = yield* settingsStore
            .getSettings()
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const base = settings ? baseUrl(settings) : "";
          if (settings && base && activeBearerToken(settings)) {
            yield* fetchExchange(
              `${base}/api/browser-bridge/session/${encodeURIComponent(previous.sessionId)}`,
              {
                method: "DELETE",
                headers: authHeaders(settings),
              },
              DELETE_SESSION_TIMEOUT_MS,
            ).pipe(Effect.ignore);
          }
        }
      });

    const start = (
      onUseState?: UseStateListener,
      options?: { readonly reason?: "auto" | "manual" },
    ) =>
      Effect.gen(function* () {
        const existing = yield* Ref.get(stateRef);
        if (existing.running) return toPublicStatus(existing);

        const generation = existing.generation + 1;
        yield* Ref.set(stateRef, {
          ...initialState,
          running: true,
          mode: "polling" as const,
          generation,
        });

        const fresh = yield* ensureFreshSettings(false).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (fresh && !fresh.ok) {
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "error",
                  authRejected: fresh.invalid,
                  lastError: fresh.error,
                }
              : state,
          );
          return yield* getStatus();
        }
        const initialSettings = fresh?.settings ?? null;
        const base = initialSettings ? baseUrl(initialSettings) : "";
        const boundOrigin = originOf(base);
        if (!initialSettings || !base || !boundOrigin || !activeBearerToken(initialSettings)) {
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "error",
                  lastError: "Enter your Tank address and sign in",
                }
              : state,
          );
          return yield* getStatus();
        }
        const boundCredentialGen = initialSettings.credentialGeneration;

        const opened = yield* openRemoteSession(
          generation,
          initialSettings,
          boundOrigin,
          boundCredentialGen,
          options?.reason ?? "manual",
        );
        if (opened.ok) {
          const fiber = yield* Effect.forkDetach(
            runSession(generation, opened, boundOrigin, boundCredentialGen, onUseState),
          );
          yield* Ref.update(stateRef, (state) =>
            state.generation === generation ? { ...state, pollFiber: fiber } : state,
          );
        }

        return yield* getStatus();
      });

    return {
      getStatus,
      start,
      stop,
      refreshAdvertisedAccess,
      holdAgents,
      agentsHeld: () => held,
      ensureFreshSettings,
    };
  }),
);

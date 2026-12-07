import { Clock, Context, Duration, Effect, Fiber, Layer, Option, Ref, Semaphore } from "effect";
import type { ActiveUse, ActivityEntry } from "../contracts/activity.ts";
import {
  BRIDGE_TRANSPORT,
  BROWSER_TOOLS_META,
  type ChannelMode,
  type ChannelStatus,
  type WireJob,
} from "../contracts/protocol.ts";
import { ChromeRuntime, ChromeStorage, HttpFetch } from "../contracts/services.ts";
import {
  activeAuthMethod,
  activeBearerToken,
  type ExtensionSettings,
} from "../contracts/settings.ts";
import { accessAdvertisement } from "./access-policy.ts";
import { browserActivityEntry, buildActiveUse } from "./activity.ts";
import { localToolAddress, resolveClientIdentity } from "./browser-identity.ts";
import { BrowserTools } from "./browser-tools.ts";
import { refreshOAuthToken } from "./oauth.ts";
import { SettingsStore } from "./settings-store.ts";

const CAPABILITY_REFRESH_MS = 5_000;
const DELETE_SESSION_TIMEOUT_MS = 2_000;
const TOKEN_REFRESH_LEAD_MS = 60_000;

export interface UseStateEvent {
  readonly active: boolean;
  readonly activeUse?: ActiveUse | undefined;
  readonly entry?: ActivityEntry | undefined;
}

export type UseStateListener = (event: UseStateEvent) => Effect.Effect<void>;

interface ChannelState {
  readonly running: boolean;
  readonly sessionId: string | null;
  readonly mode: ChannelMode;
  readonly lastError: string | null;
  readonly lastOkAt: number;
  readonly activeUse: ActiveUse | null;
  readonly lastUse: ActivityEntry | null;
  readonly advertisedAccess: string | null;
  readonly connection: string | null;
  readonly browser: string | null;
  readonly generation: number;
  readonly pollFiber: Fiber.Fiber<void, never> | null;
}

const initialState: ChannelState = {
  running: false,
  sessionId: null,
  mode: "idle",
  lastError: null,
  lastOkAt: 0,
  activeUse: null,
  lastUse: null,
  advertisedAccess: null,
  connection: null,
  browser: null,
  generation: 0,
  pollFiber: null,
};

function baseUrl(settings: Pick<ExtensionSettings, "executorUrl">): string {
  return settings.executorUrl.trim().replace(/\/$/, "");
}

function authHeaders(
  settings: Pick<
    ExtensionSettings,
    "authMethod" | "executorApiKey" | "oauthAccessToken" | "oauthRefreshToken"
  >,
): Record<string, string> {
  const token = activeBearerToken(settings);
  return {
    "content-type": "application/json",
    accept: "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

function toPublicStatus(state: ChannelState): ChannelStatus {
  return {
    running: state.running,
    sessionId: state.sessionId,
    mode: state.mode,
    lastError: state.lastError,
    lastOkAt: state.lastOkAt,
    tools: [...BROWSER_TOOLS_META.tools],
    transport: "extension-reverse",
    activeUse: state.activeUse,
    lastUse: state.lastUse,
    connection: state.connection,
    address: state.connection ? localToolAddress(state.connection) : null,
    browser: state.browser,
  };
}

export class BrowserChannel extends Context.Service<
  BrowserChannel,
  {
    readonly getStatus: () => Effect.Effect<ChannelStatus>;
    readonly start: (onUseState?: UseStateListener) => Effect.Effect<ChannelStatus>;
    readonly stop: (options?: { readonly notifyServer?: boolean }) => Effect.Effect<void>;
    readonly refreshAdvertisedAccess: () => Effect.Effect<boolean>;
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
    const stateRef = yield* Ref.make<ChannelState>(initialState);
    const refreshLock = yield* Semaphore.make(1);

    const storageEnv = Layer.mergeAll(
      Layer.succeed(ChromeStorage, storage),
      Layer.succeed(ChromeRuntime, runtime),
    );
    const httpEnv = Layer.succeed(HttpFetch, http);

    const ensureFreshSettings = (force = false) =>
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
          const refreshed = yield* refreshOAuthToken(settings).pipe(Effect.provide(httpEnv));
          if (!refreshed.ok) {
            return {
              ok: false as const,
              settings,
              invalid: refreshed.invalid,
              error: refreshed.error,
            };
          }
          const updated = yield* settingsStore.setSettings({
            authMethod: "oauth",
            oauthAccessToken: refreshed.accessToken,
            oauthRefreshToken: refreshed.refreshToken,
            oauthExpiresAt: refreshed.expiresAt,
          });
          return { ok: true as const, settings: updated };
        }),
      );

    const fetchAbortable = (url: string, init: RequestInit = {}) =>
      Effect.gen(function* () {
        const controller = new AbortController();
        return yield* http
          .fetch(url, { ...init, signal: controller.signal })
          .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())));
      });

    const getStatus = () => Ref.get(stateRef).pipe(Effect.map(toPublicStatus));

    const refreshAdvertisedAccess = () =>
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        if (!current.sessionId || current.mode !== "reverse") return false;
        const sessionId = current.sessionId;
        const work = Effect.gen(function* () {
          const settings = yield* settingsStore.getSettings();
          const base = baseUrl(settings);
          if (!base) return false;
          const access = yield* accessAdvertisement.pipe(Effect.provide(storageEnv));
          const response = yield* fetchAbortable(
            `${base}/api/browser-bridge/session/${encodeURIComponent(sessionId)}`,
            {
              method: "PATCH",
              headers: authHeaders(settings),
              body: JSON.stringify({ capabilities: { ...BROWSER_TOOLS_META, access } }),
            },
          );
          if (response.ok) {
            const encoded = JSON.stringify(access);
            yield* Ref.update(stateRef, (state) =>
              state.sessionId === sessionId ? { ...state, advertisedAccess: encoded } : state,
            );
          }
          return response.ok;
        }).pipe(
          Effect.timeoutOption(Duration.millis(CAPABILITY_REFRESH_MS)),
          Effect.map(Option.getOrElse(() => false)),
          Effect.catch(() => Effect.succeed(false)),
        );
        return yield* work;
      });

    const reconcileAdvertisedAccess = Effect.gen(function* () {
      const current = yield* Ref.get(stateRef);
      const access = yield* accessAdvertisement.pipe(
        Effect.provide(storageEnv),
        Effect.catch(() => Effect.succeed(null)),
      );
      if (!access) return false;
      const next = JSON.stringify(access);
      if (next === current.advertisedAccess) return false;
      return yield* refreshAdvertisedAccess();
    });

    const postResult = (
      settings: ExtensionSettings,
      sessionId: string,
      jobId: string,
      result: Record<string, unknown>,
    ) =>
      Effect.gen(function* () {
        if (!sessionId || !jobId) return;
        const base = baseUrl(settings);
        const payload = { ...result };
        let lastError = "Could not return browser tool result";
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const outcome = yield* fetchAbortable(
            `${base}/api/browser-bridge/session/${encodeURIComponent(sessionId)}/result`,
            {
              method: "POST",
              headers: authHeaders(settings),
              body: JSON.stringify({ jobId, result: payload }),
            },
          ).pipe(
            Effect.map((response) => ({ ok: true as const, response })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.message })),
          );

          if (outcome.ok) {
            if (outcome.response.ok) return;
            if (outcome.response.status === 404) return;
            lastError = `result ${outcome.response.status}`;
          } else {
            lastError = outcome.error;
          }

          yield* Ref.update(stateRef, (state) => ({ ...state, lastError }));
          if (attempt === 0) yield* Effect.sleep(Duration.millis(500));
        }
        return yield* Effect.fail(new Error(lastError));
      });

    const runPollLoop = (
      generation: number,
      pollSessionId: string,
      onUseState?: UseStateListener,
    ) =>
      Effect.gen(function* () {
        while (true) {
          const current = yield* Ref.get(stateRef);
          if (!current.running || current.generation !== generation) break;

          const iterResult = yield* Effect.gen(function* () {
            const fresh = yield* ensureFreshSettings(false);
            if (!fresh.ok) {
              if (fresh.invalid) {
                yield* Ref.update(stateRef, (state): ChannelState =>
                  state.generation === generation
                    ? { ...state, mode: "error", lastError: fresh.error }
                    : state,
                );
                return "break" as const;
              }
              yield* Ref.update(stateRef, (state) =>
                state.generation === generation ? { ...state, lastError: fresh.error } : state,
              );
              yield* Effect.sleep(Duration.millis(2000));
              return "continue" as const;
            }
            const settings = fresh.settings;
            const base = baseUrl(settings);
            const response = yield* fetchAbortable(
              `${base}/api/browser-bridge/session/${encodeURIComponent(pollSessionId)}/jobs?waitMs=25000`,
              {
                method: "GET",
                headers: authHeaders(settings),
              },
            );

            if (response.status === 401 || response.status === 403) {
              if (activeAuthMethod(settings) === "oauth" && settings.oauthRefreshToken) {
                const retryRefresh = yield* ensureFreshSettings(true);
                if (retryRefresh.ok) {
                  return "continue" as const;
                }
              }
              yield* Ref.update(stateRef, (state): ChannelState =>
                state.generation === generation
                  ? {
                      ...state,
                      mode: "error",
                      lastError:
                        activeAuthMethod(settings) === "oauth"
                          ? "Sign-in expired or restricted to selected apps. Sign in again with All apps."
                          : "Auth failed on poll",
                    }
                  : state,
              );
              return "break" as const;
            }
            if (response.status === 404) {
              yield* Ref.update(stateRef, (state): ChannelState =>
                state.generation === generation
                  ? { ...state, mode: "unsupported", lastError: "Executor ended the session." }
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

            const body = yield* Effect.tryPromise({
              try: () => response.json() as Promise<Record<string, unknown>>,
              catch: () => ({}) as Record<string, unknown>,
            }).pipe(Effect.catch(() => Effect.succeed({} as Record<string, unknown>)));

            const jobs: readonly WireJob[] = Array.isArray(body.jobs)
              ? (body.jobs as WireJob[])
              : Array.isArray(body.items)
                ? (body.items as WireJob[])
                : body.job && typeof body.job === "object"
                  ? [body.job as WireJob]
                  : [];

            const now = yield* Clock.currentTimeMillis;
            yield* Ref.update(stateRef, (state) =>
              state.generation === generation ? { ...state, lastOkAt: now } : state,
            );

            const afterPoll = yield* Ref.get(stateRef);
            if (!afterPoll.running || afterPoll.generation !== generation) return "break" as const;

            const refreshFiber = yield* Effect.forkChild(reconcileAdvertisedAccess);
            const batchOutcome = yield* Effect.gen(function* () {
              for (const job of jobs) {
                const loopState = yield* Ref.get(stateRef);
                if (!loopState.running || loopState.generation !== generation) break;

                const id = job.id ?? job.jobId ?? "";
                const tool = job.tool ?? job.name ?? job.method ?? "";
                const args = job.args ?? job.arguments ?? job.params ?? {};
                const startedAt = yield* Clock.currentTimeMillis;
                const activeUse = buildActiveUse(job.caller, tool, startedAt);

                yield* Ref.update(stateRef, (state) =>
                  state.generation === generation ? { ...state, activeUse } : state,
                );
                if (onUseState) {
                  yield* onUseState({ active: true, activeUse }).pipe(Effect.ignore);
                }

                let result = yield* browserTools.runBrowserTool(tool, args);
                const delivery = yield* postResult(settings, pollSessionId, id, result).pipe(
                  Effect.as<Error | null>(null),
                  Effect.catch((error) => Effect.succeed(error)),
                );
                if (delivery !== null) {
                  result = { ok: false, error: `Could not return result: ${delivery.message}` };
                }

                const endedAt = yield* Clock.currentTimeMillis;
                const entry = browserActivityEntry(job, result, startedAt, endedAt);
                yield* Ref.update(stateRef, (state) =>
                  state.generation === generation
                    ? { ...state, lastUse: entry, activeUse: null }
                    : state,
                );
                yield* settingsStore.pushActivity(entry).pipe(Effect.ignore);
                if (onUseState) {
                  yield* onUseState({ active: false, entry }).pipe(Effect.ignore);
                }
                if (delivery !== null) return yield* Effect.fail(delivery);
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
            yield* fetchAbortable(
              `${base}/api/browser-bridge/session/${encodeURIComponent(previous.sessionId)}`,
              {
                method: "DELETE",
                headers: authHeaders(settings),
              },
            ).pipe(Effect.timeoutOption(Duration.millis(DELETE_SESSION_TIMEOUT_MS)), Effect.ignore);
          }
        }
      });

    const start = (onUseState?: UseStateListener) =>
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
                  lastError: fresh.error,
                }
              : state,
          );
          return yield* getStatus();
        }
        const initialSettings = fresh?.settings ?? null;
        const base = initialSettings ? baseUrl(initialSettings) : "";
        if (!initialSettings || !base || !activeBearerToken(initialSettings)) {
          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  running: false,
                  mode: "error",
                  lastError: "Need Executor URL and sign-in",
                }
              : state,
          );
          return yield* getStatus();
        }

        const opened = yield* Effect.gen(function* () {
          let settings = initialSettings;
          const access = yield* accessAdvertisement.pipe(Effect.provide(storageEnv));
          const identity = yield* resolveClientIdentity(settings).pipe(Effect.provide(storageEnv));
          yield* Ref.update(stateRef, (state) =>
            state.generation === generation ? { ...state, browser: identity.browser } : state,
          );

          const openRequest = (current: ExtensionSettings) =>
            fetchAbortable(`${base}/api/browser-bridge/session`, {
              method: "POST",
              headers: authHeaders(current),
              body: JSON.stringify({
                kind: "chrome-extension",
                transport: BRIDGE_TRANSPORT,
                client: identity.client,
                capabilities: { ...BROWSER_TOOLS_META, access },
                connection: identity.connection,
              }),
            });

          let response = yield* openRequest(settings);
          if (
            response.status === 401 &&
            activeAuthMethod(settings) === "oauth" &&
            settings.oauthRefreshToken
          ) {
            const retried = yield* ensureFreshSettings(true);
            if (retried.ok) {
              settings = retried.settings;
              response = yield* openRequest(settings);
            }
          }
          const advertised = JSON.stringify(access);

          if (response.status === 404 || response.status === 501) {
            yield* Ref.update(stateRef, (state): ChannelState =>
              state.generation === generation
                ? {
                    ...state,
                    running: false,
                    mode: "unsupported",
                    advertisedAccess: advertised,
                    lastError:
                      "This Executor cannot accept browser control yet; the extension is ready and waiting on the server",
                  }
                : state,
            );
            yield* settingsStore
              .pushActivity({
                kind: "bridge",
                message: "Agent control unavailable on this Executor",
              })
              .pipe(Effect.ignore);
            return null;
          }

          if (!response.ok) {
            const text = yield* Effect.tryPromise({
              try: () => response.text(),
              catch: () => "",
            }).pipe(Effect.catch(() => Effect.succeed("")));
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
            return null;
          }

          const payload = yield* Effect.tryPromise({
            try: () => response.json() as Promise<Record<string, unknown>>,
            catch: () => ({}) as Record<string, unknown>,
          }).pipe(Effect.catch(() => Effect.succeed({} as Record<string, unknown>)));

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
            return null;
          }

          const assignedConnection =
            typeof payload.connection === "string" && payload.connection
              ? payload.connection
              : identity.connectionName;
          if (assignedConnection && assignedConnection !== settings.connectionName) {
            yield* settingsStore
              .setSettings({ connectionName: assignedConnection })
              .pipe(Effect.ignore);
          }

          const now = yield* Clock.currentTimeMillis;
          const current = yield* Ref.get(stateRef);
          if (current.generation !== generation) return null;

          yield* Ref.update(stateRef, (state): ChannelState =>
            state.generation === generation
              ? {
                  ...state,
                  sessionId,
                  connection: assignedConnection,
                  advertisedAccess: advertised,
                  mode: "reverse",
                  lastOkAt: now,
                }
              : state,
          );
          yield* settingsStore
            .pushActivity({ kind: "bridge", message: "Agent control connected" })
            .pipe(Effect.ignore);
          return sessionId;
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const current = yield* Ref.get(stateRef);
              if (current.generation !== generation) return null;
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
              return null;
            }),
          ),
        );

        if (opened !== null) {
          const fiber = yield* Effect.forkDetach(runPollLoop(generation, opened, onUseState));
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
    };
  }),
);

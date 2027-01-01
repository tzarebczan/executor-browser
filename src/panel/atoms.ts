import { Effect, Layer } from "effect";
import { Atom } from "effect/reactivity";
import { ExtensionRpcError } from "../contracts/errors.ts";
import type { ExtensionStatus, RuntimeRequest } from "../contracts/rpc.ts";
import type {
  SessionSyncPatch,
  SyncBinding,
  SyncChoice,
  SyncedCopy,
  SyncErrorCode,
} from "../contracts/session-sync.ts";
import { ExtensionClient } from "./client.ts";

export interface ConnectInput {
  readonly executorUrl: string;
  readonly executorApiKey?: string | undefined;
  readonly reason?: "auto" | "manual" | undefined;
}

/** An answer the background refused, as a failure with its reason. */
const accepted = <T extends { readonly ok: true }>(
  answer: T | { readonly ok: false; readonly error: string; readonly code?: SyncErrorCode },
): Effect.Effect<T, ExtensionRpcError> =>
  answer.ok
    ? Effect.succeed(answer)
    : Effect.fail(
        new ExtensionRpcError({
          message: answer.error,
          ...(answer.code !== undefined ? { code: answer.code } : {}),
        }),
      );

export function createExtensionAtoms(clientLayer: Layer.Layer<ExtensionClient>) {
  const runtime = Atom.runtime(clientLayer);

  const statusAtom = runtime
    .atom(
      Effect.gen(function* () {
        const client = yield* ExtensionClient;
        return yield* client.call({ _tag: "GetStatus" });
      }),
    )
    .pipe(Atom.keepAlive);

  /**
   * Waits for the status that was asked for last. A refresh gives up the request before it, so after a
   * change this is never an answer from before the change.
   */
  const statusReadAtom = runtime.fn((_: void, get) =>
    get.result(statusAtom, { suspendOnWaiting: true }).pipe(Effect.asVoid),
  );

  const detectAtom = runtime.fn((candidates: readonly string[], get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const result = yield* client.call({
        _tag: "DetectExecutor",
        candidates: [...candidates],
      });
      get.refresh(statusAtom);
      return result;
    }),
  );

  const discoverOAuthAtom = runtime.fn((url: string) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      return yield* client.call({ _tag: "DiscoverOAuth", url });
    }),
  );

  const startDeviceSignInAtom = runtime.fn((executorUrl: string, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const result = yield* client.call({ _tag: "StartDeviceSignIn", executorUrl });
      get.refresh(statusAtom);
      return result;
    }),
  );

  const cancelDeviceSignInAtom = runtime.fn((_: void, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({ _tag: "CancelDeviceSignIn" });
      get.refresh(statusAtom);
    }),
  );

  const connectAtom = runtime.fn((input: ConnectInput, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      if (input.reason !== "auto") {
        yield* client.call({
          _tag: "SaveSecrets",
          executorUrl: input.executorUrl,
          ...(input.executorApiKey ? { executorApiKey: input.executorApiKey } : {}),
        });
      }
      const verdict = yield* client.call({
        _tag: "VerifyExecutorAuth",
        ...(input.reason ? { reason: input.reason } : {}),
      });
      get.refresh(statusAtom);
      return verdict;
    }),
  );

  const saveUrlAtom = runtime.fn((executorUrl: string, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({ _tag: "SaveSecrets", executorUrl });
      get.refresh(statusAtom);
    }),
  );

  const disconnectAtom = runtime.fn((_: void, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({ _tag: "DisconnectExecutor" });
      get.refresh(statusAtom);
    }),
  );

  const saveSettingsAtom = runtime.fn(
    (settings: Extract<RuntimeRequest, { _tag: "SaveSettings" }>["settings"], get) =>
      Effect.gen(function* () {
        const client = yield* ExtensionClient;
        yield* client.call({ _tag: "SaveSettings", settings });
        get.refresh(statusAtom);
      }),
  );

  const startSessionAtom = runtime.fn((_: void, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({ _tag: "StartControlSession" });
      get.refresh(statusAtom);
    }),
  );

  const endSessionAtom = runtime.fn((_: void, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({ _tag: "EndControlSession" });
      get.refresh(statusAtom);
    }),
  );

  const openAgentTabAtom = runtime.fn(
    (input: { readonly url?: string; readonly mode?: "new" | "current" } | undefined, get) =>
      Effect.gen(function* () {
        const client = yield* ExtensionClient;
        yield* client.call({
          _tag: "OpenAgentTab",
          ...(input?.url !== undefined ? { url: input.url } : {}),
          ...(input?.mode !== undefined ? { mode: input.mode } : {}),
        });
        get.refresh(statusAtom);
      }),
  );

  const removeAgentTabAtom = runtime.fn((tabId: number | undefined, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({
        _tag: "RemoveAgentTab",
        ...(tabId !== undefined ? { tabId } : {}),
      });
      get.refresh(statusAtom);
    }),
  );

  const removeActivityAtom = runtime.fn((id: string, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({ _tag: "RemoveActivity", id });
      get.refresh(statusAtom);
    }),
  );

  const clearActivityAtom = runtime.fn((_: void, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({ _tag: "ClearActivity" });
      get.refresh(statusAtom);
    }),
  );

  const discoverSyncSitesAtom = runtime.fn((binding: SyncBinding) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      return yield* accepted(yield* client.call({ _tag: "DiscoverSyncSites", ...binding }));
    }),
  );

  const requestCookieAccessAtom = runtime.fn(() =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      return yield* client.requestCookieAccess();
    }),
  );

  const patchSessionSyncAtom = runtime.fn((patch: SessionSyncPatch, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const { warning } = yield* accepted(yield* client.call({ _tag: "PatchSessionSync", patch }));
      get.refresh(statusAtom);
      return warning;
    }),
  );

  const pushSessionsAtom = runtime.fn((input: SyncBinding & SyncChoice, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const result = yield* accepted(yield* client.call({ _tag: "PushSessions", ...input }));
      return result.receipt;
      // Also after a failure: the choice of sites is kept before anything is sent.
    }).pipe(Effect.ensuring(Effect.sync(() => get.refresh(statusAtom)))),
  );

  const applySessionsAtom = runtime.fn((binding: SyncBinding, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const result = yield* accepted(yield* client.call({ _tag: "ApplySessions", ...binding }));
      get.refresh(statusAtom);
      return result.receipt;
    }),
  );

  const bringBackAtom = runtime.fn((input: SyncBinding & SyncedCopy, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const result = yield* accepted(yield* client.call({ _tag: "BringBack", ...input }));
      get.refresh(statusAtom);
      return result.receipt;
    }),
  );

  const listSyncedAtom = runtime.fn((binding: SyncBinding) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      return yield* accepted(yield* client.call({ _tag: "ListSynced", ...binding }));
    }),
  );

  const removeSyncedAtom = runtime.fn((input: SyncBinding & SyncedCopy, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const { outcome } = yield* accepted(yield* client.call({ _tag: "RemoveSynced", ...input }));
      return outcome;
      // Also after a failure: the site leaves the choice before Tank is asked.
    }).pipe(Effect.ensuring(Effect.sync(() => get.refresh(statusAtom)))),
  );

  const clearSyncedAtom = runtime.fn((binding: SyncBinding, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const { count } = yield* accepted(yield* client.call({ _tag: "ClearSynced", ...binding }));
      return count;
      // Also after a failure: the choice of sites is forgotten before Tank is asked.
    }).pipe(Effect.ensuring(Effect.sync(() => get.refresh(statusAtom)))),
  );

  const setAgentsPausedAtom = runtime.fn(
    (input: { readonly paused: boolean; readonly showTab?: boolean }, get) =>
      Effect.gen(function* () {
        const client = yield* ExtensionClient;
        yield* accepted(yield* client.call({ _tag: "SetAgentsPaused", ...input }));
        // Also after a failure: a pause that could not be saved holds all the same.
      }).pipe(Effect.ensuring(Effect.sync(() => get.refresh(statusAtom)))),
  );

  const getSyncKeyAtom = runtime.fn(() =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const result = yield* accepted(yield* client.call({ _tag: "GetSyncKey" }));
      return result.syncKey;
    }),
  );

  const setSyncKeyAtom = runtime.fn((syncKey: string) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* accepted(yield* client.call({ _tag: "SetSyncKey", syncKey }));
    }),
  );

  const openSidePanelAtom = runtime.fn(() =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.openSidePanel();
    }),
  );

  const shortcutAtom = runtime.atom(
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      return yield* client.readShortcut();
    }),
  );

  /** Counts the changes of the sync key, wherever they were made. */
  const syncKeyChangesAtom = Atom.make(0);

  const subscribeStorageAtom = runtime.atom((get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const unsubscribe = client.onStorageChange(() => {
        get.refresh(statusAtom);
        // Also runs when the user comes back, such as from Chrome's page for shortcuts.
        get.refresh(shortcutAtom);
      });
      get.addFinalizer(unsubscribe);
      let changes = 0;
      get.addFinalizer(client.onSyncKeyChange(() => get.set(syncKeyChangesAtom, ++changes)));
      return true;
    }),
  );

  return {
    statusAtom,
    statusReadAtom,
    detectAtom,
    discoverOAuthAtom,
    startDeviceSignInAtom,
    cancelDeviceSignInAtom,
    connectAtom,
    saveUrlAtom,
    disconnectAtom,
    saveSettingsAtom,
    startSessionAtom,
    endSessionAtom,
    openAgentTabAtom,
    removeAgentTabAtom,
    removeActivityAtom,
    clearActivityAtom,
    discoverSyncSitesAtom,
    requestCookieAccessAtom,
    patchSessionSyncAtom,
    pushSessionsAtom,
    applySessionsAtom,
    bringBackAtom,
    listSyncedAtom,
    removeSyncedAtom,
    clearSyncedAtom,
    setAgentsPausedAtom,
    getSyncKeyAtom,
    setSyncKeyAtom,
    openSidePanelAtom,
    shortcutAtom,
    syncKeyChangesAtom,
    subscribeStorageAtom,
  };
}

export type ExtensionAtoms = ReturnType<typeof createExtensionAtoms>;

export type PanelGlanceState = "checking" | "connected" | "attention" | "offline" | "failed";

export function deriveGlance(
  status: ExtensionStatus | undefined,
  busyLabel?: string | null,
): { readonly state: PanelGlanceState; readonly text: string } {
  if (busyLabel) return { state: "checking", text: busyLabel };
  if (!status) return { state: "checking", text: "Looking for Tank…" };

  const { settings, executor, channel, deviceSignIn, oauth } = status;
  if (deviceSignIn?.status === "pending") {
    return { state: "checking", text: "Waiting for your approval…" };
  }
  if (deviceSignIn?.status === "verifying") {
    return { state: "checking", text: "Finishing sign-in…" };
  }
  if (!settings.executorUrl && !executor.ok) {
    return { state: "attention", text: "Enter your Tank address" };
  }
  if (!executor.ok) {
    return {
      state: executor.verdict === "bridge-missing" ? "failed" : "offline",
      text: executor.error || "Tank can't be reached",
    };
  }
  if (!settings.hasCredential) {
    return {
      state: "attention",
      text: oauth.supported ? "Server found · Sign in to connect" : "Server found · Add API key",
    };
  }
  if (channel.mode === "reverse" && channel.running) {
    if (
      !channel.activeUse &&
      channel.lastError &&
      channel.lastOkAt > 0 &&
      Date.now() - channel.lastOkAt > 75_000
    ) {
      return { state: "checking", text: "Reconnecting…" };
    }
    return { state: "connected", text: "Connected" };
  }
  if (channel.mode === "unsupported") {
    return { state: "failed", text: "Browser control is not turned on for this server" };
  }
  if (channel.lastError) {
    return { state: "failed", text: channel.lastError };
  }
  if (settings.authRejected) {
    return {
      state: "failed",
      text: settings.disconnectReason || "Disconnected. Reconnect to go on.",
    };
  }
  return { state: "checking", text: "Connecting…" };
}

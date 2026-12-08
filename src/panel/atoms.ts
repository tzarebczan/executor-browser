import { Effect, Layer } from "effect";
import { Atom } from "effect/reactivity";
import type { ExtensionStatus, RuntimeRequest } from "../contracts/rpc.ts";
import { ExtensionClient } from "./client.ts";

export interface ConnectInput {
  readonly executorUrl: string;
  readonly executorApiKey?: string | undefined;
  readonly reason?: "auto" | "manual" | undefined;
}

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

  const openAgentTabAtom = runtime.fn((url: string | undefined, get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.call({
        _tag: "OpenAgentTab",
        ...(url !== undefined ? { url } : {}),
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

  const openOptionsAtom = runtime.fn(() =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.openOptionsPage();
    }),
  );

  const openSidePanelAtom = runtime.fn(() =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      yield* client.openSidePanel();
    }),
  );

  const subscribeStorageAtom = runtime.atom((get) =>
    Effect.gen(function* () {
      const client = yield* ExtensionClient;
      const unsubscribe = client.onStorageChange(() => {
        get.refresh(statusAtom);
      });
      get.addFinalizer(unsubscribe);
      return true;
    }),
  );

  return {
    statusAtom,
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
    removeActivityAtom,
    clearActivityAtom,
    openOptionsAtom,
    openSidePanelAtom,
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
  if (!status) return { state: "checking", text: "Looking for Executor…" };

  const { settings, executor, channel, deviceSignIn, oauth } = status;
  if (deviceSignIn?.status === "pending") {
    return { state: "checking", text: "Waiting for approval in Executor…" };
  }
  if (deviceSignIn?.status === "verifying") {
    return { state: "checking", text: "Finishing sign-in…" };
  }
  if (!settings.executorUrl && !executor.ok) {
    return { state: "checking", text: "Looking for Executor…" };
  }
  if (!executor.ok) {
    return {
      state: executor.verdict === "bridge-missing" ? "failed" : "offline",
      text: executor.error || "Executor is not reachable",
    };
  }
  if (!settings.hasCredential) {
    const target = settings.executorUrl || executor.url || "";
    let host = target;
    try {
      host = new URL(target).host;
    } catch {
      /* keep raw */
    }
    return {
      state: "attention",
      text: oauth.supported
        ? `Found ${host}. Sign in to connect.`
        : `Found ${host}. Add the API key.`,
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
    return { state: "failed", text: "This Executor has no browser control" };
  }
  if (channel.lastError) {
    return { state: "failed", text: channel.lastError };
  }
  if (settings.authRejected) {
    return {
      state: "failed",
      text: settings.disconnectReason || "Disconnected from Executor. Reconnect to resume.",
    };
  }
  return { state: "checking", text: "Connecting…" };
}

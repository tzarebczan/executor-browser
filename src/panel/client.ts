import { Context, Effect, Layer } from "effect";
import { ExtensionRpcError } from "../contracts/errors.ts";
import { AGENT_USE_KEY } from "../contracts/activity.ts";
import type { RuntimeRequest, RuntimeResponses } from "../contracts/rpc.ts";
import { SYNC_KEY_STORAGE_KEY } from "../contracts/session-sync.ts";

export class ExtensionClient extends Context.Service<
  ExtensionClient,
  {
    readonly call: <K extends RuntimeRequest["_tag"]>(
      request: Extract<RuntimeRequest, { _tag: K }>,
    ) => Effect.Effect<RuntimeResponses[K], ExtensionRpcError>;
    /** Must run from a click: Chrome may ask the user. True when cookies may be read. */
    readonly requestCookieAccess: () => Effect.Effect<boolean>;
    readonly openOptionsPage: () => Effect.Effect<void>;
    readonly openSidePanel: () => Effect.Effect<void>;
    /** What the user set, or Chrome gave: "" for none, null when Chrome can't tell. */
    readonly readShortcut: () => Effect.Effect<string | null>;
    /** Also for a key that was taken in another panel. */
    readonly onSyncKeyChange: (listener: () => void) => () => void;
    readonly onStorageChange: (listener: () => void) => () => void;
  }
>()("executor-browser/ExtensionClient") {}

export const hasChromeRuntime = (): boolean =>
  typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function";

export const ExtensionClientLive = Layer.succeed(ExtensionClient, {
  call: <K extends RuntimeRequest["_tag"]>(request: Extract<RuntimeRequest, { _tag: K }>) =>
    Effect.tryPromise({
      try: async () => {
        const response = (await chrome.runtime.sendMessage(request)) as
          | RuntimeResponses[K]
          | { ok?: false; error?: string; code?: string }
          | undefined;
        if (response === undefined) {
          throw new Error("no answer");
        }
        if (
          request._tag !== "StartDeviceSignIn" &&
          request._tag !== "OpenAgentTab" &&
          typeof response === "object" &&
          response !== null &&
          "ok" in response &&
          response.ok === false &&
          !("verdict" in response) &&
          !("invalid" in response)
        ) {
          const { error, code } = response as { error?: unknown; code?: unknown };
          throw new ExtensionRpcError({
            message: String(error ?? "Request failed"),
            ...(typeof code === "string" ? { code } : {}),
          });
        }
        return response as RuntimeResponses[K];
      },
      catch: (error) =>
        error instanceof ExtensionRpcError
          ? error
          : new ExtensionRpcError({
              // Chrome ended the worker, or could not reach it. Its own words are technical.
              message: "The extension stopped before it answered.",
              code: "no_answer",
            }),
    }),
  requestCookieAccess: () =>
    Effect.tryPromise({
      try: () => chrome.permissions.request({ permissions: ["cookies"] }),
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false))),
  openOptionsPage: () =>
    Effect.sync(() => {
      chrome.runtime.openOptionsPage?.();
    }),
  openSidePanel: () =>
    Effect.tryPromise({
      try: async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.windowId != null && chrome.sidePanel?.open) {
          await chrome.sidePanel.open({ windowId: tab.windowId });
        }
      },
      catch: () => undefined,
    }).pipe(Effect.ignore),
  readShortcut: () =>
    Effect.tryPromise({
      try: async () => {
        const commands = await chrome.commands.getAll();
        return commands.find(({ name }) => name === "toggle-agents")?.shortcut ?? null;
      },
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null))),
  onSyncKeyChange: (listener) => {
    const { onChanged } = chrome.storage;
    const handler = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && changes[SYNC_KEY_STORAGE_KEY]) listener();
    };
    onChanged.addListener(handler);
    return () => onChanged.removeListener(handler);
  },
  onStorageChange: (listener) => {
    const cleanups: Array<() => void> = [];
    let tabTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleTabRefresh = () => {
      if (tabTimer !== undefined) clearTimeout(tabTimer);
      tabTimer = setTimeout(() => {
        tabTimer = undefined;
        listener();
      }, 200);
    };

    if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
      const handler = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
        if (area === "session" ? !changes[AGENT_USE_KEY] : area !== "local") return;
        if (
          changes[AGENT_USE_KEY] ||
          changes.settings ||
          changes.activity ||
          changes.browserControlSession
        ) {
          listener();
        }
      };
      chrome.storage.onChanged.addListener(handler);
      cleanups.push(() => {
        if (typeof chrome !== "undefined") {
          chrome.storage?.onChanged?.removeListener(handler);
        }
      });
    }

    if (typeof chrome !== "undefined" && chrome.tabs) {
      const onCreated = () => scheduleTabRefresh();
      const onRemoved = () => scheduleTabRefresh();
      const onActivated = () => scheduleTabRefresh();
      const onUpdated = (
        _id: number,
        info: { groupId?: number; status?: string; url?: string },
      ) => {
        if (info.groupId !== undefined || info.status === "complete" || info.url !== undefined) {
          scheduleTabRefresh();
        }
      };
      chrome.tabs.onCreated?.addListener(onCreated);
      chrome.tabs.onRemoved?.addListener(onRemoved);
      chrome.tabs.onActivated?.addListener(onActivated);
      chrome.tabs.onUpdated?.addListener(onUpdated);
      cleanups.push(() => {
        if (tabTimer !== undefined) clearTimeout(tabTimer);
        if (typeof chrome !== "undefined") {
          chrome.tabs?.onCreated?.removeListener(onCreated);
          chrome.tabs?.onRemoved?.removeListener(onRemoved);
          chrome.tabs?.onActivated?.removeListener(onActivated);
          chrome.tabs?.onUpdated?.removeListener(onUpdated);
        }
      });
    }

    if (typeof window !== "undefined") {
      const onFocus = () => listener();
      const onVisibility = () => {
        if (document.visibilityState === "visible") listener();
      };
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onVisibility);
      cleanups.push(() => {
        window.removeEventListener("focus", onFocus);
        document.removeEventListener("visibilitychange", onVisibility);
      });
    }

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  },
});

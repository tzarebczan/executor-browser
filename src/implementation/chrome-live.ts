import { Effect, Layer } from "effect";
import type { IconState } from "../contracts/activity.ts";
import { ChromeApiError, TransportError } from "../contracts/errors.ts";
import { ChromeAction, ChromeRuntime, ChromeStorage, HttpFetch } from "../contracts/services.ts";

export const ChromeStorageLive = Layer.succeed(ChromeStorage, {
  get: (keys) =>
    Effect.tryPromise({
      try: () => chrome.storage.local.get(keys as string | string[]),
      catch: (error) => new ChromeApiError({ api: "storage.local.get", message: String(error) }),
    }),
  set: (items) =>
    Effect.tryPromise({
      try: () => chrome.storage.local.set(items),
      catch: (error) => new ChromeApiError({ api: "storage.local.set", message: String(error) }),
    }),
  remove: (keys) =>
    Effect.tryPromise({
      try: () => chrome.storage.local.remove(keys as string | string[]),
      catch: (error) => new ChromeApiError({ api: "storage.local.remove", message: String(error) }),
    }),
});

export const ChromeRuntimeLive = Layer.succeed(ChromeRuntime, {
  manifestVersion: () => chrome.runtime.getManifest().version,
  userAgent: () => globalThis.navigator?.userAgent ?? "",
  platform: () => {
    const nav = globalThis.navigator as
      | { userAgentData?: { platform?: string }; platform?: string }
      | undefined;
    return nav?.userAgentData?.platform || nav?.platform || "";
  },
  isBrave: () => Boolean((globalThis.navigator as { brave?: unknown } | undefined)?.brave),
  randomUuid: () => crypto.randomUUID(),
});

export const ChromeActionLive = Layer.succeed(ChromeAction, {
  paintIcon: (state: IconState) =>
    Effect.tryPromise({
      try: () =>
        chrome.action.setIcon({
          path: {
            16: `icons/icon16-${state}.png`,
            48: `icons/icon48-${state}.png`,
          },
        }),
      catch: () => undefined,
    }).pipe(Effect.ignore),
  clearBadge: () =>
    Effect.tryPromise({
      try: () => chrome.action.setBadgeText({ text: "" }),
      catch: () => undefined,
    }).pipe(Effect.ignore),
  setTitle: (title: string) =>
    Effect.tryPromise({
      try: () => chrome.action.setTitle({ title }),
      catch: () => undefined,
    }).pipe(Effect.ignore),
});

export const HttpFetchLive = Layer.succeed(HttpFetch, {
  fetch: (input, init) =>
    Effect.tryPromise({
      try: () => globalThis.fetch(input, init),
      catch: (error) =>
        new TransportError({
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
});

import { Effect, Layer } from "effect";
import { TransportError } from "../src/contracts/errors.ts";
import { ChromeRuntime, ChromeStorage, HttpFetch } from "../src/contracts/services.ts";

export function makeMemoryStorageLayer(
  store: Record<string, unknown>,
  options?: { readonly asyncTick?: boolean },
) {
  const tick = options?.asyncTick ? Effect.promise(() => Promise.resolve()) : Effect.void;
  return Layer.succeed(ChromeStorage, {
    get: (keys) =>
      tick.pipe(
        Effect.map(() => {
          const names = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const name of names) {
            if (name in store) out[name] = store[name];
          }
          return out;
        }),
      ),
    set: (items) =>
      tick.pipe(
        Effect.map(() => {
          Object.assign(store, items);
        }),
      ),
    remove: (keys) =>
      tick.pipe(
        Effect.map(() => {
          const names = Array.isArray(keys) ? keys : [keys];
          for (const name of names) delete store[name];
        }),
      ),
  });
}

export function makeRuntimeLayer(options?: {
  readonly version?: string;
  readonly userAgent?: string;
  readonly platform?: string;
  readonly isBrave?: boolean;
  readonly uuid?: string;
  readonly randomUuid?: () => string;
}) {
  return Layer.succeed(ChromeRuntime, {
    manifestVersion: () => options?.version ?? "0.1.0",
    userAgent: () => options?.userAgent ?? "Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36",
    platform: () => options?.platform ?? "",
    isBrave: () => options?.isBrave ?? false,
    randomUuid:
      options?.randomUuid ?? (() => options?.uuid ?? "00000000-0000-4000-8000-000000000001"),
  });
}

export function makeFetchLayer(
  handler: (input: string, init?: RequestInit) => Promise<Response> | Response,
) {
  return Layer.succeed(HttpFetch, {
    fetch: (input, init) =>
      Effect.tryPromise({
        try: () => Promise.resolve(handler(input, init)),
        catch: (error) =>
          new TransportError({
            message: error instanceof Error ? error.message : String(error),
          }),
      }),
  });
}

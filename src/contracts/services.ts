import { Context, type Effect } from "effect";
import type { IconState } from "./activity.ts";
import type { ChromeApiError, TransportError } from "./errors.ts";

export class ChromeStorage extends Context.Service<
  ChromeStorage,
  {
    readonly get: (
      keys: string | readonly string[],
    ) => Effect.Effect<Record<string, unknown>, ChromeApiError>;
    readonly set: (items: Record<string, unknown>) => Effect.Effect<void, ChromeApiError>;
    readonly remove: (keys: string | readonly string[]) => Effect.Effect<void, ChromeApiError>;
  }
>()("executor-browser/ChromeStorage") {}

export class ChromeRuntime extends Context.Service<
  ChromeRuntime,
  {
    readonly manifestVersion: () => string;
    readonly userAgent: () => string;
    readonly platform: () => string;
    readonly isBrave: () => boolean;
    readonly randomUuid: () => string;
  }
>()("executor-browser/ChromeRuntime") {}

export class ChromeAction extends Context.Service<
  ChromeAction,
  {
    readonly paintIcon: (state: IconState) => Effect.Effect<void>;
    readonly clearBadge: () => Effect.Effect<void>;
    readonly setTitle: (title: string) => Effect.Effect<void>;
  }
>()("executor-browser/ChromeAction") {}

export class HttpFetch extends Context.Service<
  HttpFetch,
  {
    readonly fetch: (input: string, init?: RequestInit) => Effect.Effect<Response, TransportError>;
  }
>()("executor-browser/HttpFetch") {}

/** A WebSocket the channel can write to and close. */
export interface BridgeSocket {
  readonly send: (data: string) => void;
  readonly close: (code?: number, reason?: string) => void;
}

/** Callbacks a {@link WebSocketConnector} invokes for one socket's lifetime. */
export interface BridgeSocketHandlers {
  readonly onOpen: () => void;
  readonly onMessage: (data: string) => void;
  readonly onClose: (code: number, reason: string) => void;
  readonly onError: () => void;
}

export class WebSocketConnector extends Context.Service<
  WebSocketConnector,
  {
    readonly connect: (url: string, handlers: BridgeSocketHandlers) => BridgeSocket;
  }
>()("executor-browser/WebSocketConnector") {}

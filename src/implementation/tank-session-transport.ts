import { Duration, Effect, Option } from "effect";
import type { TransportError } from "../contracts/errors.ts";
import { SessionSyncError, type SyncErrorCode } from "../contracts/session-sync.ts";
import {
  BROWSER_SESSIONS_PATH,
  BROWSER_SESSION_ID,
  base64ByteLength,
  decodeTank,
  type TankSessionClearAnswer,
  type TankSessionClearFilter,
  type TankSessionGetAnswer,
  type TankSessionListAnswer,
  type TankSessionListFilter,
  type TankSessionPut,
  type TankSessionPutAnswer,
  type TankSessionRemoveAnswer,
} from "../contracts/tank-browser-sessions.ts";
import { isAllowedExecutorOrigin } from "./discovery.ts";

const REQUEST_TIMEOUT_MS = 30_000;
/** 200 summaries of the longest fields. */
const MAX_LIST_BYTES = 512_000;
/** One ciphertext of 512 KiB as base64, and room for the rest. */
const MAX_RECORD_BYTES = 800_000;
const MAX_SMALL_BYTES = 64_000;

type Fetch = (input: string, init?: RequestInit) => Effect.Effect<Response, TransportError>;
type Answer<A> = Effect.Effect<A, SessionSyncError>;

/**
 * Tank's `/v1/computer/browser-sessions`. It gets sealed bundles only and never a sync key. Its errors
 * are fixed sentences: none quotes a bundle, the token, or the words of the server.
 */
export interface TankSessionTransport {
  /** Newest first, without the envelopes. */
  readonly list: (filter?: TankSessionListFilter) => Answer<TankSessionListAnswer>;
  readonly get: (id: string) => Answer<TankSessionGetAnswer>;
  /**
   * Use 0 to create a record and its current version to replace it. A mismatch means `conflict`.
   * Older servers can reuse a version after deleting a record.
   */
  readonly put: (input: TankSessionPut) => Answer<TankSessionPutAnswer>;
  /** Removes it only while it still has this version. */
  readonly remove: (id: string, expectedVersion: number) => Answer<TankSessionRemoveAnswer>;
  readonly clear: (filter: TankSessionClearFilter) => Answer<TankSessionClearAnswer>;
}

const syncError = (code: SyncErrorCode, message: string) => new SessionSyncError({ code, message });

const notConnected = () => syncError("not_connected", "Connect to Tank first.");
const notAnOrigin = () =>
  syncError(
    "not_connected",
    "Session sync needs a server address without a login, path, query or fragment, such as https://tank.example.",
  );
const invalidRequest = () => syncError("invalid", "That is not a valid request to Tank.");
const invalidAnswer = () =>
  syncError("invalid_response", "The server's answer is not one that this extension knows.");

/** A scheme, a host with or without a port, and at most one slash. */
const ORIGIN_ONLY = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\\@\s]+\/?$/i;

/**
 * The address, when it is https, or http on this computer, and nothing but an origin. Anything more is
 * refused and not cut off: a Tank under a path is not the one at the root of its host.
 */
function tankOrigin(address: string): string | null {
  const text = address.trim();
  // Looked at as it was typed: `new URL` makes `/tank/..` and `/%2e` the root, and then nothing shows.
  if (!ORIGIN_ONLY.test(text) || !isAllowedExecutorOrigin(text)) return null;
  const url = new URL(text);
  return url.href === `${url.origin}/` ? url.origin : null;
}

/** The text of an answer, or null as soon as it is larger than `limit`. */
async function readBounded(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (Number(response.headers.get("content-length") ?? 0) > limit) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const codeOf = (body: unknown): unknown =>
  body !== null && typeof body === "object" && "code" in body ? body.code : undefined;

/**
 * With these the server says that it did not do what was asked, whatever the body adds. A 5xx is not
 * among them: a proxy may send one after Tank has stored a bundle.
 */
const REFUSED: ReadonlySet<number> = new Set([400, 401, 403, 404, 405, 409, 413, 415, 422, 429]);

/**
 * By the status and, where one status has two meanings, by Tank's own code. The words fit a list, a
 * removal and a sync alike.
 */
function refusalOf(status: number, code: unknown, removesOne: boolean): SessionSyncError {
  if (code === "browser_sessions.version_conflict" && status === 409) {
    return syncError("conflict", "Another browser changed this session in Tank meanwhile.");
  }
  if (code === "browser_sessions.not_found" && status === 404) {
    return syncError("not_found", "Tank does not have this session any more.");
  }
  if (code === "browser_sessions.limit" && status === 429) {
    return syncError("limit", "Tank has no room for more synced sites.");
  }
  if (code === "connect.origin_refused" && status === 403) {
    return syncError("forbidden", "This Tank does not accept requests from the extension yet.");
  }
  if (code === "browser_sessions.store_unavailable") {
    return syncError("store_unavailable", "Tank can't read or save its sessions right now.");
  }
  // What is asked is exact, so a Tank that takes it for a wrong request does not know the version.
  if (removesOne && [400, 404, 405, 501].includes(status)) {
    return syncError(
      "unsupported",
      "This Tank can't remove one site yet. Update Tank, then try again.",
    );
  }
  switch (status) {
    case 401:
      return syncError("not_connected", "Tank did not accept this sign-in. Connect again.");
    case 403:
      return syncError("forbidden", "Tank does not let this sign-in use its sessions.");
    case 404:
    case 405:
    case 501:
      return syncError("unsupported", "This server does not support session sync yet.");
    case 413:
      return syncError("too_large", "This session is too large for Tank.");
    default:
      return status >= 500
        ? syncError("store_unavailable", `The server could not do that (${status}).`)
        : syncError("failed", `The server refused that (${status}).`);
  }
}

export function makeTankSessionTransport(
  fetch: Fetch,
  tank: { readonly address: string; readonly token: string },
): Answer<TankSessionTransport> {
  const origin = tankOrigin(tank.address);
  if (origin === null) return Effect.fail(tank.address.trim() ? notAnOrigin() : notConnected());
  // Anything else could not be a header, and an error about it could quote it.
  if (!/^[\x21-\x7e]+$/.test(tank.token)) return Effect.fail(notConnected());

  const send = <A>(
    request: {
      readonly method: "GET" | "PUT" | "DELETE";
      readonly path: string;
      readonly body?: string;
      readonly maxAnswer: number;
    },
    decode: (body: unknown) => Option.Option<A>,
    /** An answer about something else than what was asked is no answer. */
    about: (answer: A) => boolean,
  ): Answer<A> => {
    const controller = new AbortController();
    /** The status of a refusal, known before its body, which may break off or never end. */
    let refused: number | null = null;
    const removesOne = request.method === "DELETE" && request.path.includes("/bsess_");
    const unread = (message: string) =>
      refused === null
        ? syncError("unreachable", message)
        : refusalOf(refused, undefined, removesOne);
    const exchange = Effect.gen(function* () {
      const response = yield* fetch(origin + request.path, {
        method: request.method,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${tank.token}`,
          accept: "application/json",
          ...(request.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(request.body === undefined ? {} : { body: request.body }),
      }).pipe(Effect.mapError(() => syncError("unreachable", "The server could not be reached.")));
      if (REFUSED.has(response.status)) refused = response.status;
      const text = yield* Effect.tryPromise({
        try: (signal) =>
          readBounded(response, response.ok ? request.maxAnswer : MAX_SMALL_BYTES, signal),
        catch: () => unread("The server's answer could not be read."),
      });
      if (!response.ok) {
        return yield* refusalOf(
          response.status,
          text === null ? undefined : codeOf(parseJson(text)),
          removesOne,
        );
      }
      if (text === null) {
        // About the answer, not the session: Tank may well have stored what was sent.
        return yield* syncError("invalid_response", "The server's answer is too large to be read.");
      }
      const answer = Option.getOrNull(decode(parseJson(text)));
      if (response.status !== 200 || answer === null || !about(answer)) {
        return yield* invalidAnswer();
      }
      return answer;
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())));
    return exchange.pipe(
      Effect.timeoutOption(Duration.millis(REQUEST_TIMEOUT_MS)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(unread("The server did not answer.")),
          onSome: Effect.succeed,
        }),
      ),
    );
  };

  const isId = (id: unknown): id is string => typeof id === "string" && BROWSER_SESSION_ID.test(id);
  const query = (fields: Record<string, string>): string => {
    const text = new URLSearchParams(fields).toString();
    return text && `?${text}`;
  };

  return Effect.succeed({
    list: (given = {}) => {
      const filter = Option.getOrNull(decodeTank.listFilter(given));
      if (!filter) return Effect.fail(invalidRequest());
      return send(
        {
          method: "GET",
          path: BROWSER_SESSIONS_PATH + query({ ...filter }),
          maxAnswer: MAX_LIST_BYTES,
        },
        decodeTank.listAnswer,
        ({ bundles }) =>
          bundles.every(
            (bundle) =>
              (filter.workspaceId === undefined || bundle.workspaceId === filter.workspaceId) &&
              (filter.origin === undefined || bundle.origin === filter.origin),
          ),
      );
    },
    get: (id) =>
      isId(id)
        ? send(
            { method: "GET", path: `${BROWSER_SESSIONS_PATH}/${id}`, maxAnswer: MAX_RECORD_BYTES },
            decodeTank.getAnswer,
            ({ bundle }) => bundle.id === id,
          )
        : Effect.fail(invalidRequest()),
    put: (given) => {
      const input = Option.getOrNull(decodeTank.put(given));
      if (!input) return Effect.fail(invalidRequest());
      const { envelope, expectedVersion } = input;
      return send(
        {
          method: "PUT",
          path: BROWSER_SESSIONS_PATH,
          body: JSON.stringify(input),
          maxAnswer: MAX_SMALL_BYTES,
        },
        decodeTank.putAnswer,
        ({ bundle }) =>
          bundle.workspaceId === envelope.workspaceId &&
          bundle.origin === envelope.origin &&
          bundle.byteLength === base64ByteLength(envelope.ciphertextB64) &&
          bundle.keyFingerprint === input.keyFingerprint &&
          bundle.sourceDevice === input.sourceDevice &&
          bundle.hardwarePosture === input.hardwarePosture &&
          (expectedVersion === 0 || bundle.version === expectedVersion + 1),
      );
    },
    remove: (id, expectedVersion) =>
      isId(id) && Number.isSafeInteger(expectedVersion) && expectedVersion > 0
        ? send(
            {
              method: "DELETE",
              path: `${BROWSER_SESSIONS_PATH}/${id}?expectedVersion=${expectedVersion}`,
              maxAnswer: MAX_SMALL_BYTES,
            },
            decodeTank.removeAnswer,
            (answer) => answer.id === id,
          )
        : Effect.fail(invalidRequest()),
    clear: (given) => {
      const filter = Option.getOrNull(decodeTank.clearFilter(given));
      // The decoder also reads inherited fields, and this one may delete everything.
      const own = filter && Object.keys(filter).every((key) => Object.hasOwn(given, key));
      if (!own) return Effect.fail(invalidRequest());
      return send(
        {
          method: "DELETE",
          path:
            BROWSER_SESSIONS_PATH +
            query("all" in filter ? { all: "true" } : { workspaceId: filter.workspaceId }),
          maxAnswer: MAX_SMALL_BYTES,
        },
        decodeTank.clearAnswer,
        () => true,
      );
    },
  });
}

import { Effect, Fiber, Layer } from "effect";
import { describe, expect, test, vi } from "vitest";
import { JOB_ID_HEADER } from "../src/contracts/protocol.ts";
import { WebSocketConnector, type BridgeSocketHandlers } from "../src/contracts/services.ts";
import { BrowserTools } from "../src/implementation/browser-tools.ts";
import {
  BrowserChannel,
  BrowserChannelLive,
  toolExecutionTimeoutMs,
} from "../src/implementation/channel.ts";
import { SettingsStore, SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { makeFetchLayer, makeMemoryStorageLayer, makeRuntimeLayer } from "./helpers.ts";

interface FakeSocket {
  readonly url: string;
  readonly handlers: BridgeSocketHandlers;
  readonly sent: string[];
  closed: { readonly code: number | undefined; readonly reason: string | undefined } | null;
}

function makeFakeConnector(onConnect: (socket: FakeSocket) => void) {
  const sockets: FakeSocket[] = [];
  const layer = Layer.succeed(WebSocketConnector, {
    connect: (url, handlers) => {
      const socket: FakeSocket = { url, handlers, sent: [], closed: null };
      sockets.push(socket);
      queueMicrotask(() => onConnect(socket));
      return {
        send: (data) => {
          socket.sent.push(data);
        },
        close: (code, reason) => {
          socket.closed ??= { code, reason };
        },
      };
    },
  });
  return { sockets, layer };
}

const wsSessionResponse = (sessionId: string) =>
  new Response(
    JSON.stringify({
      sessionId,
      connection: "desktop",
      wsPath: `/api/browser-bridge/session/${sessionId}/ws`,
      wsTicket: "tk+1/=",
      wsMaxAgeMs: 1_800_000,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const neverSettles = (init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    if (init.signal?.aborted) abort();
    else init.signal?.addEventListener("abort", abort, { once: true });
  });

function makeChannelLayer(
  store: Record<string, unknown>,
  fetchHandler: (url: string, init?: RequestInit) => Promise<Response> | Response,
  options?: {
    readonly connector?: Layer.Layer<WebSocketConnector>;
    readonly onDetachAll?: () => void;
    readonly onTool?: (name: string) => void;
    readonly runTool?: (name: string) => Effect.Effect<Record<string, unknown>>;
  },
) {
  const storageLayer = makeMemoryStorageLayer(store);
  const base = Layer.mergeAll(
    storageLayer,
    makeRuntimeLayer(),
    makeFetchLayer(fetchHandler),
    ...(options?.connector ? [options.connector] : []),
  );
  const settings = SettingsStoreLive.pipe(Layer.provideMerge(base));
  const tools = Layer.succeed(BrowserTools, {
    listAgentTabs: () => Effect.succeed([]),
    ensureAgentTabGroup: () => Effect.succeed(null),
    detachAll: () =>
      Effect.sync(() => {
        options?.onDetachAll?.();
      }),
    detachTab: () => Effect.void,
    clearSnapshots: () => Effect.void,
    hasAttachedTab: () => false,
    checkTabScope: () => Effect.succeed(true),
    runBrowserTool: (tool) =>
      options?.runTool?.(tool) ??
      Effect.sync(() => {
        options?.onTool?.(tool);
        return { ok: true, tool, mode: "extension-reverse" };
      }),
  });
  return BrowserChannelLive.pipe(Layer.provideMerge(Layer.mergeAll(settings, tools)));
}

describe("channel", () => {
  const wsSettings = () => ({
    settings: {
      executorUrl: "https://exec.example:4400",
      executorApiKey: "exp_test",
      cdpMode: "off",
      accessMode: "limited",
    },
  });

  test("runs jobs pushed over the WebSocket the server offers", async () => {
    vi.useFakeTimers();
    try {
      const store: Record<string, unknown> = wsSettings();
      const posted: Array<{ jobId: string; header: string | null }> = [];
      let polled = false;
      const connector = makeFakeConnector((socket) => socket.handlers.onOpen());
      const layer = makeChannelLayer(
        store,
        (url, init = {}) => {
          const method = init.method || "GET";
          if (method === "POST" && url.endsWith("/session")) return wsSessionResponse("bbs_ws");
          if (url.includes("/jobs")) {
            polled = true;
            return neverSettles(init);
          }
          if (method === "POST" && url.endsWith("/result")) {
            const body = JSON.parse(String(init.body)) as { jobId: string };
            posted.push({
              jobId: body.jobId,
              header: new Headers(init.headers).get(JOB_ID_HEADER),
            });
            return new Response("{}", { status: 200 });
          }
          if (method === "PATCH") return new Response("{}", { status: 200 });
          return new Response("missing", { status: 404 });
        },
        { connector: connector.layer },
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const channel = yield* BrowserChannel;
          yield* channel.start();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10));
          const socket = connector.sockets[0];
          expect(socket?.url).toBe(
            "wss://exec.example:4400/api/browser-bridge/session/bbs_ws/ws?ticket=tk%2B1%2F%3D",
          );
          expect((yield* channel.getStatus()).mode).toBe("reverse");

          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20_000));
          expect(socket?.sent).toContain("ping");
          socket?.handlers.onMessage("pong");

          socket?.handlers.onMessage(
            JSON.stringify({ type: "job", job: { id: "job_ws_1", tool: "ping", args: {} } }),
          );
          for (let step = 0; step < 50 && posted.length === 0; step += 1) {
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10));
          }
          expect(posted).toEqual([{ jobId: "job_ws_1", header: "job_ws_1" }]);
          expect(polled).toBe(false);

          yield* channel.stop();
          expect(socket?.closed?.code).toBe(1000);
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("finishes preceding socket jobs before rotating on the drain acknowledgement", async () => {
    vi.useFakeTimers();
    try {
      const posted: string[] = [];
      let finish!: () => void;
      const connector = makeFakeConnector((socket) => socket.handlers.onOpen());
      const layer = makeChannelLayer(
        wsSettings(),
        (url, init = {}) => {
          if (url.endsWith("/session")) {
            return Response.json({
              sessionId: "bbs_ws",
              wsPath: "/api/browser-bridge/session/bbs_ws/ws",
              wsTicket: "test",
              wsMaxAgeMs: 181_000,
              wsDrain: true,
            });
          }
          if (url.endsWith("/result")) {
            const { jobId } = JSON.parse(String(init.body)) as { jobId: string };
            posted.push(jobId);
            return new Promise<Response>((resolve) => {
              finish = () => resolve(Response.json({ ok: true }));
            });
          }
          return Response.json({});
        },
        { connector: connector.layer },
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const channel = yield* BrowserChannel;
          yield* channel.start();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_010));
          const socket = connector.sockets[0]!;
          expect((yield* channel.getStatus()).transport).toBe("websocket");
          expect(socket.sent).toContain(JSON.stringify({ type: "drain" }));
          expect(socket.closed).toBeNull();
          socket.handlers.onMessage(
            JSON.stringify({ type: "job", job: { id: "last", tool: "ping" } }),
          );
          socket.handlers.onMessage(JSON.stringify({ type: "drained" }));
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20));
          expect(posted).toEqual(["last"]);
          expect(socket.closed).toBeNull();
          finish();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20));
          expect(socket.closed?.reason).toBe("refresh");
          expect(connector.sockets).toHaveLength(2);
          expect(posted).toEqual(["last"]);
          yield* channel.stop();
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("finishes a legacy server's follow-up push during refresh", async () => {
    vi.useFakeTimers();
    try {
      const posted: string[] = [];
      const connector = makeFakeConnector((socket) => socket.handlers.onOpen());
      const layer = makeChannelLayer(
        wsSettings(),
        (url, init = {}) => {
          if (url.endsWith("/session"))
            return Response.json({
              sessionId: "bbs_legacy",
              wsPath: "/api/browser-bridge/session/bbs_legacy/ws",
              wsTicket: "test",
              wsMaxAgeMs: 181_000,
            });
          if (url.endsWith("/result")) {
            posted.push(JSON.parse(String(init.body)).jobId);
            if (posted.length === 1)
              return new Promise<Response>((resolve) => {
                setTimeout(() => {
                  connector.sockets[0]!.handlers.onMessage(
                    JSON.stringify({ type: "job", job: { id: "follow-up", tool: "ping" } }),
                  );
                  resolve(Response.json({ ok: true }));
                }, 11_000);
              });
          }
          return Response.json({});
        },
        { connector: connector.layer },
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const channel = yield* BrowserChannel;
          yield* channel.start();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_010));
          const socket = connector.sockets[0]!;
          expect(socket.sent).not.toContain(JSON.stringify({ type: "drain" }));
          socket.handlers.onMessage(
            JSON.stringify({ type: "job", job: { id: "legacy", tool: "ping" } }),
          );
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(12_000));
          expect(posted).toEqual(["legacy", "follow-up"]);
          expect(socket.closed?.reason).toBe("refresh");
          yield* channel.stop();
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("publishes stopped access even when a socket is idle after session.stop", async () => {
    vi.useFakeTimers();
    try {
      const store: Record<string, unknown> = {
        settings: { ...wsSettings().settings, cdpMode: "session" },
        browserControlSession: {
          id: "timed",
          mode: "limited",
          actor: "User",
          startedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          executorOrigin: "https://exec.example:4400",
        },
      };
      const updates: boolean[] = [];
      const connector = makeFakeConnector((socket) => socket.handlers.onOpen());
      const layer = makeChannelLayer(
        store,
        (url, init = {}) => {
          if (url.endsWith("/session")) return wsSessionResponse("bbs_ws");
          if (init.method === "PATCH") {
            const { capabilities } = JSON.parse(String(init.body)) as {
              capabilities: { access: { sessionActive: boolean } };
            };
            updates.push(capabilities.access.sessionActive);
          }
          return Response.json({});
        },
        {
          connector: connector.layer,
          onTool: (name) => {
            if (name === "session.stop") delete store.browserControlSession;
          },
        },
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const channel = yield* BrowserChannel;
          yield* channel.start();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20));
          connector.sockets[0]!.handlers.onMessage(
            JSON.stringify({ type: "job", job: { id: "stop", tool: "session.stop" } }),
          );
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(50));
          expect(updates).toEqual([false]);
          yield* channel.refreshAdvertisedAccess();
          expect(updates).toEqual([false]);
          yield* channel.stop();
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("a 4100 WebSocket close records the dashboard disconnect and stops reconnecting", async () => {
    vi.useFakeTimers();
    try {
      const store: Record<string, unknown> = wsSettings();
      let sessionOpens = 0;
      let detached = 0;
      const connector = makeFakeConnector((socket) => socket.handlers.onOpen());
      const layer = makeChannelLayer(
        store,
        (url, init = {}) => {
          const method = init.method || "GET";
          if (method === "POST" && url.endsWith("/session")) {
            sessionOpens += 1;
            return wsSessionResponse(`bbs_ws_${sessionOpens}`);
          }
          if (url.includes("/jobs")) return neverSettles(init);
          if (method === "PATCH") return new Response("{}", { status: 200 });
          return new Response("missing", { status: 404 });
        },
        {
          connector: connector.layer,
          onDetachAll: () => {
            detached += 1;
          },
        },
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const channel = yield* BrowserChannel;
          const settingsStore = yield* SettingsStore;
          yield* channel.start();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10));
          connector.sockets[0]?.handlers.onClose(4100, "session_disconnected");
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(120_000));

          const status = yield* channel.getStatus();
          expect(status.running).toBe(false);
          expect(status.authRejected).toBe(true);
          const settings = yield* settingsStore.getSettings();
          expect(settings.disconnectReason).toBe("Disconnected from the server.");
          expect(detached).toBeGreaterThan(0);
          expect(sessionOpens).toBe(1);
          expect(connector.sockets).toHaveLength(1);
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("falls back to long-poll when the WebSocket handshake fails", async () => {
    const store: Record<string, unknown> = wsSettings();
    const posted: string[] = [];
    let jobsServed = false;
    const connector = makeFakeConnector((socket) => {
      socket.handlers.onError();
      socket.handlers.onClose(1006, "");
    });
    const layer = makeChannelLayer(
      store,
      (url, init = {}) => {
        const method = init.method || "GET";
        if (method === "POST" && url.endsWith("/session")) return wsSessionResponse("bbs_fb");
        if (url.includes("/jobs")) {
          expect(url).toContain("/session/bbs_fb/jobs");
          if (!jobsServed) {
            jobsServed = true;
            return new Response(
              JSON.stringify({ jobs: [{ id: "job_poll_1", tool: "ping", args: {} }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return neverSettles(init);
        }
        if (method === "POST" && url.endsWith("/result")) {
          posted.push((JSON.parse(String(init.body)) as { jobId: string }).jobId);
          return new Response("{}", { status: 200 });
        }
        if (method === "PATCH") return new Response("{}", { status: 200 });
        return new Response("missing", { status: 404 });
      },
      { connector: connector.layer },
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        const deadline = Date.now() + 2000;
        while (!posted.includes("job_poll_1") && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        expect(connector.sockets).toHaveLength(1);
        expect(posted).toEqual(["job_poll_1"]);
        expect((yield* channel.getStatus()).running).toBe(true);
        yield* channel.stop();
      }).pipe(Effect.provide(layer)),
    );
  });

  test("discards a queued WebSocket job when close 4100 arrives during an active job upload", async () => {
    const store: Record<string, unknown> = wsSettings();
    const executed: string[] = [];
    let releaseFirstResult: (() => void) | null = null;
    const connector = makeFakeConnector((socket) => socket.handlers.onOpen());
    const storageLayer = makeMemoryStorageLayer(store);
    const base = Layer.mergeAll(
      storageLayer,
      makeRuntimeLayer(),
      makeFetchLayer((url, init = {}) => {
        const method = init.method || "GET";
        if (method === "POST" && url.endsWith("/session")) return wsSessionResponse("bbs_ws_race");
        if (method === "POST" && url.endsWith("/result")) {
          const body = JSON.parse(String(init.body)) as { jobId: string };
          if (body.jobId === "job_1") {
            return new Promise<Response>((resolve) => {
              releaseFirstResult = () => resolve(new Response("{}", { status: 200 }));
            });
          }
          return new Response("{}", { status: 200 });
        }
        if (method === "PATCH") return new Response("{}", { status: 200 });
        return new Response("missing", { status: 404 });
      }),
      connector.layer,
    );
    const settings = SettingsStoreLive.pipe(Layer.provideMerge(base));
    const tools = Layer.succeed(BrowserTools, {
      listAgentTabs: () => Effect.succeed([]),
      ensureAgentTabGroup: () => Effect.succeed(null),
      detachAll: () => Effect.void,
      detachTab: () => Effect.void,
      clearSnapshots: () => Effect.void,
      hasAttachedTab: () => false,
      checkTabScope: () => Effect.succeed(true),
      runBrowserTool: (tool) => {
        executed.push(tool);
        return Effect.succeed({ ok: true, tool, paused: false });
      },
    });
    const layer = BrowserChannelLive.pipe(Layer.provideMerge(Layer.mergeAll(settings, tools)));

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        const socket = connector.sockets[0]!;
        socket.handlers.onMessage(
          JSON.stringify({ type: "job", job: { id: "job_1", tool: "first_tool", args: {} } }),
        );
        const waitDeadline = Date.now() + 2000;
        while (releaseFirstResult === null && Date.now() < waitDeadline) {
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
        }
        // Queue a second job and immediately deliver dashboard disconnect 4100 before job_1 upload returns.
        socket.handlers.onMessage(
          JSON.stringify({ type: "job", job: { id: "job_2", tool: "second_tool", args: {} } }),
        );
        socket.handlers.onClose(4100, "session_disconnected");
        releaseFirstResult?.();
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));

        expect(executed).toEqual(["first_tool"]);
        const status = yield* channel.getStatus();
        expect(status.running).toBe(false);
        expect(status.authRejected).toBe(true);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("stops the WebSocket session and marks authRejected when POST /result returns 401", async () => {
    const store: Record<string, unknown> = wsSettings();
    let detached = 0;
    const connector = makeFakeConnector((socket) => socket.handlers.onOpen());
    const layer = makeChannelLayer(
      store,
      (url, init = {}) => {
        const method = init.method || "GET";
        if (method === "POST" && url.endsWith("/session")) return wsSessionResponse("bbs_ws_401");
        if (method === "POST" && url.endsWith("/result")) {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        if (method === "PATCH") return new Response("{}", { status: 200 });
        return new Response("missing", { status: 404 });
      },
      {
        connector: connector.layer,
        onDetachAll: () => {
          detached += 1;
        },
      },
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        connector.sockets[0]?.handlers.onMessage(
          JSON.stringify({ type: "job", job: { id: "job_401", tool: "ping", args: {} } }),
        );
        const deadline = Date.now() + 2000;
        while ((yield* channel.getStatus()).running && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
        }
        const status = yield* channel.getStatus();
        expect(status.running).toBe(false);
        expect(status.authRejected).toBe(true);
        expect(detached).toBeGreaterThan(0);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("a result the host already finished does not drop the rest of the batch", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://exec.example:4400",
        executorApiKey: "exp_test",
        cdpMode: "off",
        accessMode: "limited",
      },
    };
    const posted: string[] = [];
    let jobsServed = false;

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "POST" && url.endsWith("/session")) {
        return new Response(JSON.stringify({ sessionId: "bbs_1", connection: "desktop" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/jobs")) {
        if (!jobsServed) {
          jobsServed = true;
          return new Response(
            JSON.stringify({
              jobs: [
                { id: "job_1", tool: "ping", args: {} },
                { id: "job_2", tool: "ping", args: {} },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Promise((_resolve, reject) => {
          const abort = () => reject(new Error("aborted"));
          if (init.signal?.aborted) abort();
          else init.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      if (method === "POST" && url.endsWith("/result")) {
        const body = JSON.parse(String(init.body)) as { jobId: string };
        posted.push(body.jobId);
        if (body.jobId === "job_1") return new Response("job not found", { status: 404 });
        return new Response("{}", { status: 200 });
      }
      if (method === "PATCH") return new Response("{}", { status: 200 });
      return new Response("missing", { status: 404 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        const deadline = Date.now() + 1000;
        while (!posted.includes("job_2") && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        expect(posted).toEqual(["job_1", "job_2"]);
        yield* channel.stop();
      }).pipe(Effect.provide(layer)),
    );
  });

  test("a stalled capability refresh does not hold a job that already arrived", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://exec.example:4400",
        executorApiKey: "exp_test",
        cdpMode: "off",
        accessMode: "limited",
      },
    };
    let patchStarted = false;
    let patchAborted = false;
    let resultPosted = false;

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "POST" && url.endsWith("/session")) {
        return new Response(JSON.stringify({ sessionId: "bbs_1", connection: "desktop" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/jobs")) {
        store.settings = {
          ...(store.settings as Record<string, unknown>),
          cdpMode: "always",
        };
        return new Response(JSON.stringify({ jobs: [{ id: "job_1", tool: "ping", args: {} }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "PATCH") {
        patchStarted = true;
        return new Promise((_resolve, reject) => {
          const abort = () => {
            patchAborted = true;
            reject(new Error("aborted"));
          };
          if (init.signal?.aborted) abort();
          else init.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      if (method === "POST" && url.endsWith("/result")) {
        resultPosted = true;
        return new Response("{}", { status: 200 });
      }
      return new Response("missing", { status: 404 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        const deadline = Date.now() + 1000;
        while ((!resultPosted || !patchStarted) && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        expect(patchStarted).toBe(true);
        expect(resultPosted).toBe(true);
        expect(patchAborted).toBe(false);
        yield* channel.stop();
        const abortDeadline = Date.now() + 1000;
        while (!patchAborted && Date.now() < abortDeadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        expect(patchAborted).toBe(true);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("explicit disconnect notifies the host with DELETE /session/:id", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://exec.example:4400",
        executorApiKey: "exp_test",
        cdpMode: "off",
        accessMode: "limited",
      },
    };
    const deleted: string[] = [];

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "POST" && url.endsWith("/session")) {
        return new Response(JSON.stringify({ sessionId: "bbs_42", connection: "desktop" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/jobs")) {
        return new Promise((_resolve, reject) => {
          const abort = () => reject(new Error("aborted"));
          if (init.signal?.aborted) abort();
          else init.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      if (method === "DELETE") {
        deleted.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        const started = yield* channel.start();
        expect(started.mode).toBe("reverse");
        expect(started.sessionId).toBe("bbs_42");
        yield* channel.stop({ notifyServer: true });
        expect(deleted).toEqual(["https://exec.example:4400/api/browser-bridge/session/bbs_42"]);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("403 limited_grant stops cleanly without refreshing tokens in a loop", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://executor.example",
        credentialOrigin: "https://executor.example",
        authMethod: "oauth",
        oauthAccessToken: "at_live",
        oauthRefreshToken: "rt_live",
        oauthExpiresAt: Date.now() + 300_000,
        oauthClientId: "cli_1",
        oauthTokenEndpoint: "https://executor.example/api/auth/oauth2/token",
      },
    };
    let refreshCalls = 0;

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      if (url.endsWith("/token")) {
        refreshCalls += 1;
        return new Response(
          JSON.stringify({ access_token: "at_next", refresh_token: "rt_next", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.endsWith("/session")) {
        return new Response(JSON.stringify({ sessionId: "bbs_1", connection: "desktop" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/jobs")) {
        return new Response(
          JSON.stringify({ code: "limited_grant", error: "Selected apps only" }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        const deadline = Date.now() + 1000;
        let status = yield* channel.getStatus();
        while (status.running && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
          status = yield* channel.getStatus();
        }
        expect(status.running).toBe(false);
        expect(status.mode).toBe("error");
        expect(status.authRejected).toBe(true);
        expect(status.lastError).toMatch(/All apps/);
        expect(refreshCalls).toBe(0);
        const persisted = yield* (yield* SettingsStore).getSettings();
        expect(persisted.authRejectedGeneration).toBe(persisted.credentialGeneration);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("postResult sends x-executor-job-id, refreshes on 401, and falls back cleanly on 413", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://executor.example",
        credentialOrigin: "https://executor.example",
        authMethod: "oauth",
        oauthAccessToken: "at_old",
        oauthRefreshToken: "rt_1",
        oauthExpiresAt: Date.now() + 300_000,
        oauthClientId: "cli_1",
        oauthTokenEndpoint: "https://executor.example/api/auth/oauth2/token",
      },
    };
    let jobsServed = false;
    let resultCalls = 0;
    const seenResultAuth: string[] = [];
    const seenJobHeaders: Array<string | null> = [];
    const seenResultPayloads: Array<{ jobId: string; result: Record<string, unknown> }> = [];

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      const headers = new Headers(init.headers);
      if (method === "POST" && url.endsWith("/session")) {
        return new Response(JSON.stringify({ sessionId: "bbs_9", connection: "desktop" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/token")) {
        return new Response(
          JSON.stringify({ access_token: "at_fresh", refresh_token: "rt_2", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/jobs")) {
        if (!jobsServed) {
          jobsServed = true;
          return new Response(
            JSON.stringify({ jobs: [{ id: "job_big", tool: "snapshot", args: {} }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Promise((_resolve, reject) => {
          const abort = () => reject(new Error("aborted"));
          if (init.signal?.aborted) abort();
          else init.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      if (method === "POST" && url.endsWith("/result")) {
        resultCalls += 1;
        seenResultAuth.push(headers.get("authorization") ?? "");
        seenJobHeaders.push(headers.get(JOB_ID_HEADER));
        seenResultPayloads.push(
          JSON.parse(String(init.body)) as { jobId: string; result: Record<string, unknown> },
        );
        if (resultCalls === 1) return new Response("expired", { status: 401 });
        if (resultCalls === 2) return new Response("too large", { status: 413 });
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        const storeSvc = yield* SettingsStore;
        yield* channel.start();
        const deadline = Date.now() + 1000;
        while (seenResultPayloads.length < 3 && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        expect(seenJobHeaders).toEqual(["job_big", "job_big", "job_big"]);
        expect(seenResultAuth).toEqual(["Bearer at_old", "Bearer at_fresh", "Bearer at_fresh"]);
        expect(seenResultPayloads[2]?.result.code).toBe("result_too_large");
        expect((yield* storeSvc.getSettings()).oauthAccessToken).toBe("at_fresh");
        yield* channel.stop();
      }).pipe(Effect.provide(layer)),
    );
  });

  test("revoked OAuth refresh token clears stored credentials so alarms do not loop", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://executor.example",
        credentialOrigin: "https://executor.example",
        authMethod: "oauth",
        oauthAccessToken: "at_expired",
        oauthRefreshToken: "rt_revoked",
        oauthExpiresAt: Date.now() - 10_000,
        oauthClientId: "cli_1",
        oauthTokenEndpoint: "https://executor.example/api/auth/oauth2/token",
      },
    };

    const layer = makeChannelLayer(store, (url) => {
      if (url.endsWith("/token")) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        const storeSvc = yield* SettingsStore;
        const status = yield* channel.start();
        expect(status.mode).toBe("error");
        expect(status.authRejected).toBe(true);
        const after = yield* storeSvc.getSettings();
        expect(after.authMethod).toBe("none");
        expect(after.oauthRefreshToken).toBe("");
        expect(after.oauthAccessToken).toBe("");
      }).pipe(Effect.provide(layer)),
    );
  });

  test("malformed job entries do not crash the poll loop or drop valid jobs, and bridge fetches reject redirects", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://exec.example:4400",
        executorApiKey: "exp_test",
        cdpMode: "off",
        accessMode: "limited",
      },
    };
    const posted: string[] = [];
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    let jobsServed = false;

    const layer = makeChannelLayer(store, (url, init = {}) => {
      seenRedirects.push(init.redirect);
      const method = init.method || "GET";
      if (method === "POST" && url.endsWith("/session")) {
        return new Response(JSON.stringify({ sessionId: "bbs_1", connection: "desktop" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/jobs")) {
        if (!jobsServed) {
          jobsServed = true;
          return new Response(
            JSON.stringify({
              jobs: [null, "bad-entry", 42, { id: "job_good", tool: "ping", args: {} }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Promise((_resolve, reject) => {
          const abort = () => reject(new Error("aborted"));
          if (init.signal?.aborted) abort();
          else init.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      if (method === "POST" && url.endsWith("/result")) {
        const body = JSON.parse(String(init.body)) as { jobId: string };
        posted.push(body.jobId);
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        const deadline = Date.now() + 1000;
        while (!posted.includes("job_good") && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        expect(posted).toEqual(["job_good"]);
        expect(seenRedirects.length).toBeGreaterThan(0);
        expect(seenRedirects.every((mode) => mode === "error")).toBe(true);
        yield* channel.stop();
      }).pipe(Effect.provide(layer)),
    );
  });

  test("stale OAuth refresh does not overwrite credentials after disconnect or replacement", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://executor.example",
        credentialOrigin: "https://executor.example",
        credentialGeneration: 2,
        authMethod: "oauth",
        oauthAccessToken: "at_old",
        oauthRefreshToken: "rt_old",
        oauthExpiresAt: Date.now() - 10_000,
        oauthClientId: "cli_1",
        oauthTokenEndpoint: "https://executor.example/api/auth/oauth2/token",
      },
    };
    let resolveRefresh!: (response: Response) => void;

    const layer = makeChannelLayer(store, (url) => {
      if (url.endsWith("/token")) {
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        const storeSvc = yield* SettingsStore;
        const refreshFiber = yield* Effect.forkDetach(channel.ensureFreshSettings(true));
        // Wait until the refresh HTTP request is in flight.
        while (!resolveRefresh) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
        }
        // User disconnects while refresh is in flight (bumps credentialGeneration).
        yield* storeSvc.setSettings({
          authMethod: "none",
          credentialOrigin: "",
          credentialGeneration: 3,
          executorApiKey: "",
          oauthAccessToken: "",
          oauthRefreshToken: "",
          oauthExpiresAt: 0,
        });
        resolveRefresh(
          new Response(
            JSON.stringify({
              access_token: "at_stale_should_drop",
              refresh_token: "rt_stale_should_drop",
              expires_in: 3600,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
        const outcome = yield* Fiber.await(refreshFiber);
        expect(outcome._tag).toBe("Success");
        const finalSettings = yield* storeSvc.getSettings();
        expect(finalSettings.authMethod).toBe("none");
        expect(finalSettings.oauthAccessToken).toBe("");
        expect(finalSettings.credentialGeneration).toBe(3);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("410 from dashboard disconnect stops cleanly and marks credential rejected to prevent auto-reconnect", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://exec.example:4400",
        executorApiKey: "exp_test",
        credentialGeneration: 4,
      },
    };
    let reopenCalls = 0;

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "POST" && url.endsWith("/session")) {
        reopenCalls += 1;
        return new Response(JSON.stringify({ sessionId: "bbs_gone", connection: "desktop" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/jobs")) {
        return new Response(
          JSON.stringify({
            code: "session_disconnected",
            error: "Disconnected from the server.",
          }),
          { status: 410, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        const deadline = Date.now() + 1000;
        let status = yield* channel.getStatus();
        while (status.running && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
          status = yield* channel.getStatus();
        }
        expect(status.running).toBe(false);
        expect(status.mode).toBe("idle");
        expect(status.sessionId).toBeNull();
        expect(status.authRejected).toBe(true);
        expect(status.lastError).toBe("Disconnected from the server.");
        expect(reopenCalls).toBe(1);
        const persisted = yield* (yield* SettingsStore).getSettings();
        expect(persisted.authRejectedGeneration).toBe(4);
        expect(persisted.disconnectReason).toBe("Disconnected from the server.");
      }).pipe(Effect.provide(layer)),
    );
  });

  test("toolExecutionTimeoutMs aligns with server budgets and normalizes prefixed tool names", () => {
    expect(toolExecutionTimeoutMs("wait", { timeoutMs: 60_000 })).toBe(62_000);
    expect(toolExecutionTimeoutMs("wait", { timeoutMs: 120_000 })).toBe(122_000);
    expect(toolExecutionTimeoutMs("pdf", {})).toBe(115_000);
    expect(toolExecutionTimeoutMs("navigate", {})).toBe(115_000);
    expect(toolExecutionTimeoutMs("screenshot", {})).toBe(115_000);
    expect(toolExecutionTimeoutMs("evaluate", {})).toBe(42_000);
    expect(toolExecutionTimeoutMs("tools.browser.user.desktop.evaluate", {})).toBe(42_000);
    expect(toolExecutionTimeoutMs("tools.browser.user.desktop.open", {})).toBe(115_000);
  });

  test("410 on auto session open marks credential rejected and stops without retrying", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://exec.example:4400",
        executorApiKey: "exp_test",
        credentialGeneration: 2,
      },
    };
    const seenReasons: Array<unknown> = [];

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "POST" && url.endsWith("/session")) {
        const body = JSON.parse(String(init.body)) as { reason?: unknown };
        seenReasons.push(body.reason);
        return new Response(
          JSON.stringify({
            code: "session_disconnected",
            error: "Disconnected from the server.",
          }),
          { status: 410, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        const status = yield* channel.start(undefined, { reason: "auto" });
        expect(seenReasons).toEqual(["auto"]);
        expect(status.running).toBe(false);
        expect(status.mode).toBe("idle");
        expect(status.authRejected).toBe(true);
        expect(status.lastError).toBe("Disconnected from the server.");
        const persisted = yield* (yield* SettingsStore).getSettings();
        expect(persisted.authRejectedGeneration).toBe(2);
        expect(persisted.disconnectReason).toBe("Disconnected from the server.");
      }).pipe(Effect.provide(layer)),
    );
  });

  test("temporary 503 during forced refresh on 401 does not permanently reject credentials", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://executor.example",
        credentialOrigin: "https://executor.example",
        credentialGeneration: 5,
        authMethod: "oauth",
        oauthAccessToken: "at_live",
        oauthRefreshToken: "rt_live",
        oauthExpiresAt: Date.now() + 300_000,
        oauthClientId: "cli_1",
        oauthTokenEndpoint: "https://executor.example/api/auth/oauth2/token",
      },
    };
    let tokenCalls = 0;

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      if (url.endsWith("/token")) {
        tokenCalls += 1;
        return new Response("upstream unavailable", { status: 503 });
      }
      if (method === "POST" && url.endsWith("/session")) {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        const status = yield* channel.start();
        expect(tokenCalls).toBe(1);
        expect(status.running).toBe(false);
        expect(status.authRejected).toBeUndefined();
        const persisted = yield* (yield* SettingsStore).getSettings();
        expect(persisted.authRejectedGeneration).toBe(-1);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("404 reopen preserves 403 error instead of overwriting with generic session-ended message", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "https://executor.example",
        executorApiKey: "exp_test",
        credentialOrigin: "https://executor.example",
        credentialGeneration: 1,
      },
    };
    let sessionOpens = 0;

    const layer = makeChannelLayer(store, (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "POST" && url.endsWith("/session")) {
        sessionOpens += 1;
        if (sessionOpens === 1) {
          return new Response(JSON.stringify({ sessionId: "bbs_1", connection: "desktop" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ code: "limited_grant", error: "Selected apps only" }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/jobs")) {
        return new Response(JSON.stringify({ error: "session not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        yield* channel.start();
        const deadline = Date.now() + 3000;
        let status = yield* channel.getStatus();
        while (status.running && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
          status = yield* channel.getStatus();
        }
        expect(status.running).toBe(false);
        expect(status.authRejected).toBe(true);
        expect(status.lastError).toMatch(/All apps/);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("refuses to send bearer credentials over non-loopback plaintext HTTP", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "http://remote.example:4400",
        executorApiKey: "exp_secret",
        cdpMode: "off",
        accessMode: "limited",
      },
    };
    let fetchCalls = 0;
    const layer = makeChannelLayer(store, () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const channel = yield* BrowserChannel;
        const status = yield* channel.start();
        expect(status.running).toBe(false);
        expect(status.mode).toBe("error");
        expect(status.lastError).toMatch(/https:\/\//i);
        expect(fetchCalls).toBe(0);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("toolExecutionTimeoutMs normalizes hyphenated prefixed connection names", () => {
    expect(toolExecutionTimeoutMs("tools.browser.user.chrome-linux.pdf", {})).toBe(115_000);
    expect(toolExecutionTimeoutMs("tools.browser.user.brave-mac.navigate", {})).toBe(115_000);
    expect(toolExecutionTimeoutMs("tools.browser.user.chrome-linux.snapshot", {})).toBe(42_000);
  });
});

describe("pause and take over", () => {
  /** Runs jobs over a socket, and gives back what the server was told. */
  async function runJobs(
    settings: Record<string, unknown>,
    use: (world: {
      readonly send: (id: string, tool: string) => void;
      readonly answers: Map<string, Record<string, unknown>>;
      readonly ran: string[];
      readonly store: Record<string, unknown>;
      readonly tick: Effect.Effect<void>;
      readonly channel: BrowserChannel["Service"];
    }) => Effect.Effect<void>,
  ) {
    vi.useFakeTimers();
    try {
      const store: Record<string, unknown> = {
        settings: {
          executorUrl: "https://exec.example:4400",
          executorApiKey: "exp_test",
          ...settings,
        },
      };
      const answers = new Map<string, Record<string, unknown>>();
      const ran: string[] = [];
      const connector = makeFakeConnector((socket) => socket.handlers.onOpen());
      const layer = makeChannelLayer(
        store,
        (url, init = {}) => {
          if (url.endsWith("/session")) return wsSessionResponse("bbs_pause");
          if (url.endsWith("/result")) {
            const { jobId, result } = JSON.parse(String(init.body));
            answers.set(jobId, result);
          }
          return Response.json({});
        },
        {
          connector: connector.layer,
          runTool: (tool) =>
            Effect.suspend(() => {
              ran.push(tool);
              return tool === "wait"
                ? Effect.never
                : Effect.succeed({ ok: true, tool, paused: false });
            }),
        },
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const channel = yield* BrowserChannel;
          const tick = Effect.promise(() => vi.advanceTimersByTimeAsync(200)).pipe(Effect.asVoid);
          yield* channel.start();
          yield* tick;
          const send = (id: string, tool: string) =>
            connector.sockets[0]!.handlers.onMessage(
              JSON.stringify({ type: "job", job: { id, tool, args: {} } }),
            );
          yield* use({ send, answers, ran, store, tick, channel });
          yield* channel.stop();
        }).pipe(Effect.provide(layer)),
      );
    } finally {
      vi.useRealTimers();
    }
  }

  test.each([[true], ["yes"], [null]])(
    "with a stored pause of %j, page actions are refused and never start",
    async (agentsPaused) => {
      await runJobs({ agentsPaused }, ({ send, answers, ran, tick }) =>
        Effect.gen(function* () {
          send("click", "click");
          send("prefixed", "browser_evaluate");
          send("status", "session.status");
          yield* tick;
          for (const id of ["click", "prefixed"]) {
            expect(answers.get(id)).toMatchObject({ ok: false, code: "USER_PAUSED" });
          }
          expect(answers.get("status")).toMatchObject({ ok: true });
          expect(ran).toEqual(["session.status"]);
        }),
      );
    },
  );

  test("take over answers the running call at once, and the next one waits for the user", async () => {
    await runJobs({}, ({ send, answers, ran, store, tick, channel }) =>
      Effect.gen(function* () {
        send("long", "wait");
        yield* tick;
        expect((yield* channel.getStatus()).activeUse?.tool).toBe("wait");
        const settings = store.settings as Record<string, unknown>;
        store.settings = { ...settings, agentsPaused: true };
        yield* channel.holdAgents(true);
        send("next", "click");
        yield* tick;
        expect(answers.get("long")).toMatchObject({ ok: false, code: "USER_PAUSED" });
        expect(String(answers.get("long")?.error)).toContain("stopped while it ran");
        expect(answers.get("next")).toMatchObject({ code: "USER_PAUSED" });
        expect((yield* channel.getStatus()).activeUse).toBeNull();
        expect(ran).toEqual(["wait"]);

        store.settings = settings;
        send("early", "click");
        yield* tick;
        expect(answers.get("early")).toMatchObject({ code: "USER_PAUSED" });
        yield* channel.holdAgents(false);
        send("again", "click");
        yield* tick;
        expect(answers.get("again")).toMatchObject({ ok: true });
      }),
    );
  });

  test("a pause that Chrome could not store holds all the same, and the agent can see it", async () => {
    await runJobs({}, ({ send, answers, ran, tick, channel }) =>
      Effect.gen(function* () {
        yield* channel.holdAgents(true);
        send("click", "click");
        send("status", "session.status");
        yield* tick;
        expect(answers.get("click")).toMatchObject({ code: "USER_PAUSED" });
        expect(answers.get("status")).toMatchObject({ ok: true, paused: true });
        expect(ran).toEqual(["session.status"]);
      }),
    );
  });
});

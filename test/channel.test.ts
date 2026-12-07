import { Effect, Layer } from "effect";
import { describe, expect, test } from "vitest";
import { BrowserTools } from "../src/implementation/browser-tools.ts";
import { BrowserChannel, BrowserChannelLive } from "../src/implementation/channel.ts";
import { SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { makeFetchLayer, makeMemoryStorageLayer, makeRuntimeLayer } from "./helpers.ts";

function makeChannelLayer(
  store: Record<string, unknown>,
  fetchHandler: (url: string, init?: RequestInit) => Promise<Response> | Response,
) {
  const storageLayer = makeMemoryStorageLayer(store);
  const base = Layer.mergeAll(storageLayer, makeRuntimeLayer(), makeFetchLayer(fetchHandler));
  const settings = SettingsStoreLive.pipe(Layer.provideMerge(base));
  const tools = Layer.succeed(BrowserTools, {
    listAgentTabs: () => Effect.succeed([]),
    ensureAgentTabGroup: () => Effect.succeed(null),
    runBrowserTool: (tool) => Effect.succeed({ ok: true, tool, mode: "extension-reverse" }),
  });
  return BrowserChannelLive.pipe(Layer.provideMerge(Layer.mergeAll(settings, tools)));
}

describe("channel", () => {
  test("a result the host already finished does not drop the rest of the batch", async () => {
    const store: Record<string, unknown> = {
      settings: {
        executorUrl: "http://exec:4400",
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
        executorUrl: "http://exec:4400",
        executorApiKey: "exp_test",
        cdpMode: "off",
        accessMode: "limited",
      },
    };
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
        const deadline = Date.now() + 500;
        while (!resultPosted && Date.now() < deadline) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
        expect(resultPosted).toBe(true);
        expect(patchAborted).toBe(false);
        yield* channel.stop();
        const abortDeadline = Date.now() + 300;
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
        executorUrl: "http://exec:4400",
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
        expect(deleted).toEqual(["http://exec:4400/api/browser-bridge/session/bbs_42"]);
      }).pipe(Effect.provide(layer)),
    );
  });
});

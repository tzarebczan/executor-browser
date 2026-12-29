import { Effect } from "effect";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { CdpTools, CdpToolsLive } from "../src/implementation/cdp-tools.ts";

type EventListener = (source: { tabId?: number }, method: string, params?: unknown) => void;
type DetachListener = (source: { tabId?: number }) => void;

const state: {
  attached: Set<number>;
  detachedCalls: number[];
  eventListeners: Set<EventListener>;
  detachListeners: Set<DetachListener>;
  sendCommand: (method: string, params?: Record<string, unknown>) => unknown;
} = {
  attached: new Set(),
  detachedCalls: [],
  eventListeners: new Set(),
  detachListeners: new Set(),
  sendCommand: () => ({}),
};

function installFakeDebugger() {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    debugger: {
      async attach({ tabId }: { tabId: number }) {
        state.attached.add(tabId);
      },
      async detach({ tabId }: { tabId: number }) {
        state.attached.delete(tabId);
        state.detachedCalls.push(tabId);
      },
      async sendCommand(_target: unknown, method: string, params?: Record<string, unknown>) {
        return state.sendCommand(method, params);
      },
      onEvent: {
        addListener(fn: EventListener) {
          state.eventListeners.add(fn);
        },
      },
      onDetach: {
        addListener(fn: DetachListener) {
          state.detachListeners.add(fn);
        },
      },
    },
  };
}

function emitEvent(tabId: number, method: string, params: Record<string, unknown>) {
  for (const listener of state.eventListeners) {
    listener({ tabId }, method, params);
  }
}

beforeEach(() => {
  state.attached = new Set();
  state.detachedCalls = [];
  state.eventListeners = new Set();
  state.detachListeners = new Set();
  state.sendCommand = () => ({});
  installFakeDebugger();
});

describe("cdp-tools buffer isolation", () => {
  test("purges console and network buffers on top-frame navigation and on detach", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://allowed.example", sessionId: "s1", expiresAt: null };
        yield* cdp.runCdpTool("console.list", 5, {}, scope);
        expect(cdp.hasAttachedTab(5)).toBe(true);

        emitEvent(5, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ value: "secret from prior page" }],
          timestamp: 1,
        });
        emitEvent(5, "Network.requestWillBeSent", {
          requestId: "r1",
          request: { method: "GET", url: "https://allowed.example/api" },
          type: "Fetch",
          timestamp: 1,
        });

        const beforeNav = yield* cdp.runCdpTool("console.list", 5, {}, scope);
        expect((beforeNav.messages as unknown[]).length).toBe(1);

        // Top-frame navigation purges buffered records immediately.
        emitEvent(5, "Page.frameNavigated", { frame: { id: "main" } });
        const afterNavConsole = yield* cdp.runCdpTool("console.list", 5, {}, scope);
        const afterNavNet = yield* cdp.runCdpTool("network.list", 5, {}, scope);
        expect((afterNavConsole.messages as unknown[]).length).toBe(0);
        expect((afterNavNet.requests as unknown[]).length).toBe(0);

        // Detaching tab removes debugger and purges any newly buffered records.
        emitEvent(5, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ value: "before detach" }],
          timestamp: 2,
        });
        yield* cdp.detachTab(5);
        expect(cdp.hasAttachedTab(5)).toBe(false);
        expect(state.detachedCalls).toEqual([5]);

        const afterReattach = yield* cdp.runCdpTool("console.list", 5, {}, scope);
        expect((afterReattach.messages as unknown[]).length).toBe(0);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("drops events and detaches automatically once a timed access window expires", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const expiredScope = {
          origin: "https://allowed.example",
          sessionId: "s_old",
          expiresAt: Date.now() - 1_000,
        };
        yield* cdp.runCdpTool("console.list", 9, {}, expiredScope);
        expect(cdp.hasAttachedTab(9)).toBe(true);

        emitEvent(9, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ value: "collected after window expired" }],
          timestamp: 3,
        });

        expect(cdp.hasAttachedTab(9)).toBe(false);
        yield* Effect.promise(() => vi.waitFor(() => expect(state.detachedCalls).toEqual([9])));

        // Reattaching under a new access window starts with an empty buffer.
        const freshScope = {
          origin: "https://allowed.example",
          sessionId: "s_new",
          expiresAt: Date.now() + 60_000,
        };
        const fresh = yield* cdp.runCdpTool("console.list", 9, {}, freshScope);
        expect((fresh.messages as unknown[]).length).toBe(0);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("clears prior buffers when origin or sessionId changes on an attached tab", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        yield* cdp.runCdpTool(
          "console.list",
          3,
          {},
          { origin: "https://one.example", sessionId: "s1", expiresAt: null },
        );
        emitEvent(3, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ value: "origin one log" }],
          timestamp: 1,
        });

        const nextOrigin = yield* cdp.runCdpTool(
          "console.list",
          3,
          {},
          { origin: "https://two.example", sessionId: "s1", expiresAt: null },
        );
        expect((nextOrigin.messages as unknown[]).length).toBe(0);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("dialog.handle attempts Page.handleJavaScriptDialog even after buffer clear or detach", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const result = yield* cdp.runCdpTool(
          "dialog.handle",
          4,
          { accept: true },
          { origin: "https://one.example", sessionId: "s1", expiresAt: null },
        );
        expect(result).toEqual({ ok: true, handled: true });
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("purges prior buffers when credentialGeneration changes on an attached tab", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        yield* cdp.runCdpTool(
          "console.list",
          6,
          {},
          {
            origin: "https://one.example",
            sessionId: "s1",
            credentialGeneration: 1,
            expiresAt: null,
          },
        );
        emitEvent(6, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ value: "account one secret" }],
          timestamp: 1,
        });

        const afterSwitch = yield* cdp.runCdpTool(
          "console.list",
          6,
          {},
          {
            origin: "https://one.example",
            sessionId: "s1",
            credentialGeneration: 2,
            expiresAt: null,
          },
        );
        expect((afterSwitch.messages as unknown[]).length).toBe(0);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("preserves new-origin logs emitted after cross-origin Page.frameNavigated", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        yield* cdp.runCdpTool(
          "console.list",
          12,
          {},
          { origin: "https://a.example", sessionId: "s1", expiresAt: null },
        );
        emitEvent(12, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ value: "log from A" }],
          timestamp: 1,
        });

        // Cross-origin top-frame navigation purges A's logs and rebinds scope origin to B.
        emitEvent(12, "Page.frameNavigated", {
          frame: { id: "main", url: "https://b.example/dashboard" },
        });
        emitEvent(12, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ value: "log from B during load" }],
          timestamp: 2,
        });

        const afterNav = yield* cdp.runCdpTool(
          "console.list",
          12,
          {},
          { origin: "https://b.example", sessionId: "s1", expiresAt: null },
        );
        const messages = afterNav.messages as Array<{ text: string }>;
        expect(messages).toHaveLength(1);
        expect(messages[0]?.text).toBe("log from B during load");
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("evaluate fails fast behind an open JS dialog and returns full exception description", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        yield* cdp.runCdpTool("console.list", 14, {}, scope);

        emitEvent(14, "Page.javascriptDialogOpening", { type: "alert", message: "Are you sure?" });
        const blocked = yield* cdp.runCdpTool("evaluate", 14, { expression: "1 + 1" }, scope);
        expect(blocked.ok).toBe(false);
        expect(String(blocked.error)).toMatch(/dialog is open/i);

        emitEvent(14, "Page.javascriptDialogClosed", {});
        state.sendCommand = (method) =>
          method === "Runtime.evaluate"
            ? {
                exceptionDetails: {
                  text: "Uncaught",
                  exception: { description: "TypeError: foo is not a function" },
                },
              }
            : {};
        const errored = yield* cdp.runCdpTool("evaluate", 14, { expression: "foo()" }, scope);
        expect(errored.ok).toBe(false);
        expect(errored.error).toBe("TypeError: foo is not a function");
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("full-page CDP screenshot discards pixels if top-frame navigation occurs mid-capture", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        state.sendCommand = (method) => {
          if (method === "Page.getLayoutMetrics") {
            return { cssContentSize: { width: 800, height: 1200 } };
          }
          if (method === "Page.captureScreenshot") {
            emitEvent(21, "Page.frameNavigated", {
              frame: { id: "main", url: "https://private.example/secret" },
            });
            return { data: "c2VjcmV0" };
          }
          return {};
        };

        const result = yield* cdp.runCdpTool("screenshot", 21, { fullPage: true }, scope);
        expect(result.ok).toBe(false);
        expect(result.dataUrl).toBeUndefined();
        expect(String(result.error)).toMatch(/navigated|scope changed/i);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("evaluate and pdf discard returned data if top-frame navigation occurs mid-call", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        state.sendCommand = (method) => {
          if (method === "Runtime.evaluate") {
            emitEvent(22, "Page.frameNavigated", {
              frame: { id: "main", url: "https://private.example/secret" },
            });
            return { result: { value: "secret-token", type: "string" } };
          }
          if (method === "Page.printToPDF") {
            emitEvent(23, "Page.frameNavigated", {
              frame: { id: "main", url: "https://private.example/secret" },
            });
            return { data: "c2VjcmV0LXBkZg==" };
          }
          return {};
        };

        const evalResult = yield* cdp.runCdpTool(
          "evaluate",
          22,
          { expression: "document.cookie" },
          scope,
        );
        expect(evalResult.ok).toBe(false);
        expect(evalResult.value).toBeUndefined();
        expect(String(evalResult.error)).toMatch(/navigated|scope changed/i);

        const pdfResult = yield* cdp.runCdpTool("pdf", 23, {}, scope);
        expect(pdfResult.ok).toBe(false);
        expect(pdfResult.dataBase64).toBeUndefined();
        expect(String(pdfResult.error)).toMatch(/navigated|scope changed/i);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("buffers Runtime.exceptionThrown and Network.loadingFailed with clamped limits", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        yield* cdp.runCdpTool("console.list", 24, {}, scope);

        emitEvent(24, "Runtime.exceptionThrown", {
          timestamp: 100,
          exceptionDetails: {
            text: "Uncaught",
            exception: { description: "ReferenceError: x is not defined" },
          },
        });
        emitEvent(24, "Network.requestWillBeSent", {
          requestId: "req-1",
          type: "Fetch",
          timestamp: 101,
          request: { method: "GET", url: "https://a.example/api?token=secret" },
        });
        emitEvent(24, "Network.loadingFailed", {
          requestId: "req-1",
          errorText: "net::ERR_CONNECTION_REFUSED",
        });

        const logs = yield* cdp.runCdpTool("console.list", 24, { level: "error" }, scope);
        const messages = logs.messages as Array<{ level?: string; text: string }>;
        expect(messages).toHaveLength(1);
        expect(messages[0]?.level).toBe("error");
        expect(messages[0]?.text).toContain("ReferenceError: x is not defined");

        const badNet = yield* cdp.runCdpTool("network.list", 24, { limit: -5 }, scope);
        expect(badNet.ok).toBe(false);

        const net = yield* cdp.runCdpTool("network.list", 24, { limit: 1 }, scope);
        const requests = net.requests as Array<{
          url: string;
          failed?: boolean;
          errorText?: string;
        }>;
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe("https://a.example/api");
        expect(requests[0]?.failed).toBe(true);
        expect(requests[0]?.errorText).toBe("net::ERR_CONNECTION_REFUSED");
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("viewport.set resets emulation with reset: true or 0x0 and rejects invalid dimensions", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        const methods: string[] = [];
        state.sendCommand = (method) => {
          methods.push(method);
          return {};
        };

        const setRes = yield* cdp.runCdpTool(
          "viewport.set",
          30,
          { width: 390, height: 844, deviceScaleFactor: 2 },
          scope,
        );
        expect(setRes).toEqual({ ok: true, width: 390, height: 844, deviceScaleFactor: 2 });
        expect(methods).toContain("Emulation.setDeviceMetricsOverride");

        methods.length = 0;
        const resetRes = yield* cdp.runCdpTool("viewport.set", 30, { reset: true }, scope);
        expect(resetRes).toEqual({ ok: true, reset: true });
        expect(methods).toContain("Emulation.clearDeviceMetricsOverride");

        methods.length = 0;
        const zeroRes = yield* cdp.runCdpTool("viewport.set", 30, { width: 0, height: 0 }, scope);
        expect(zeroRes).toEqual({ ok: true, reset: true });
        expect(methods).toContain("Emulation.clearDeviceMetricsOverride");

        const invalidRes = yield* cdp.runCdpTool(
          "viewport.set",
          30,
          { width: -10, height: 500 },
          scope,
        );
        expect(invalidRes.ok).toBe(false);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("filters chrome-extension traffic, preserves Document request across navigation, and accepts console level warn", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        yield* cdp.runCdpTool("network.list", 31, {}, scope);

        emitEvent(31, "Network.requestWillBeSent", {
          requestId: "ext-1",
          type: "Script",
          wallTime: 1700000000,
          request: { method: "GET", url: "chrome-extension://wallet/inpage.js" },
        });
        emitEvent(31, "Network.requestWillBeSent", {
          requestId: "doc-1",
          type: "Document",
          wallTime: Date.now() / 1000,
          request: { method: "GET", url: "https://b.example/page?secret=1" },
        });
        emitEvent(31, "Network.responseReceived", {
          requestId: "doc-1",
          response: { status: 200, mimeType: "text/html" },
        });
        emitEvent(31, "Page.frameNavigated", {
          frame: { id: "main", url: "https://b.example/page?secret=1" },
        });
        emitEvent(31, "Runtime.consoleAPICalled", {
          type: "warning",
          args: [{ value: "page warning" }],
          timestamp: Date.now(),
          stackTrace: { callFrames: [{ url: "https://b.example/app.js" }] },
        });
        emitEvent(31, "Runtime.consoleAPICalled", {
          type: "warning",
          args: [{ value: "wallet noise" }],
          timestamp: Date.now(),
          stackTrace: { callFrames: [{ url: "chrome-extension://wallet/inpage.js" }] },
        });

        const net = yield* cdp.runCdpTool(
          "network.list",
          31,
          {},
          { ...scope, origin: "https://b.example" },
        );
        const requests = net.requests as Array<{
          url: string;
          resourceType?: string;
          status?: number;
        }>;
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe("https://b.example/page");
        expect(requests[0]?.resourceType).toBe("Document");
        expect(requests[0]?.status).toBe(200);

        const warnLogs = yield* cdp.runCdpTool(
          "console.list",
          31,
          { level: "warn" },
          { ...scope, origin: "https://b.example" },
        );
        const messages = warnLogs.messages as Array<{ text: string }>;
        expect(messages).toHaveLength(1);
        expect(messages[0]?.text).toBe("page warning");

        const bogusLevel = yield* cdp.runCdpTool(
          "console.list",
          31,
          { level: "bogus" },
          { ...scope, origin: "https://b.example" },
        );
        expect(bogusLevel.ok).toBe(false);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("evaluate races synchronous dialogs fast, awaits returned Promises with replMode:false, and retries top-level await", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        yield* cdp.runCdpTool("console.list", 32, {}, scope);

        // Synchronous dialog inside Runtime.evaluate resolves via dialog race immediately.
        state.sendCommand = (method) => {
          if (method === "Runtime.evaluate") {
            setTimeout(() => {
              emitEvent(32, "Page.javascriptDialogOpening", {
                type: "alert",
                message: "sync!",
              });
            }, 5);
            return new Promise(() => {});
          }
          return {};
        };
        const dialogRes = yield* cdp.runCdpTool(
          "evaluate",
          32,
          { expression: "alert('sync!'); 'after'" },
          scope,
        );
        expect(dialogRes.ok).toBe(false);
        expect(dialogRes.dialogOpen).toBe(true);
        expect(dialogRes.dialog).toEqual({ type: "alert", message: "sync!" });
        emitEvent(32, "Page.javascriptDialogClosed", {});

        // Default replMode: false so returned Promises work, plus fallback retry on top-level await.
        const evalCalls: Array<Record<string, unknown>> = [];
        state.sendCommand = (method, params) => {
          const p = params ?? {};
          if (method === "Runtime.evaluate") {
            evalCalls.push(p);
            if (p.replMode === false && String(p.expression).includes("await ")) {
              return {
                exceptionDetails: {
                  text: "Uncaught",
                  exception: {
                    description: "SyntaxError: await is only valid in async functions",
                  },
                },
              };
            }
            return { result: { value: 42, type: "number" } };
          }
          return {};
        };

        const promiseRes = yield* cdp.runCdpTool(
          "evaluate",
          32,
          { expression: "Promise.resolve(42)" },
          scope,
        );
        expect(promiseRes).toEqual({ ok: true, value: 42, type: "number" });
        expect(evalCalls[0]?.replMode).toBe(false);
        expect(evalCalls[0]?.awaitPromise).toBe(true);

        evalCalls.length = 0;
        const topAwaitRes = yield* cdp.runCdpTool(
          "evaluate",
          32,
          { expression: "await Promise.resolve(42)" },
          scope,
        );
        expect(topAwaitRes).toEqual({ ok: true, value: 42, type: "number" });
        expect(evalCalls.map((c) => c.replMode)).toEqual([false, true]);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("evaluate handles unserializable values, circular errors, oversized objects, and navigation errors", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };

        state.sendCommand = (method) =>
          method === "Runtime.evaluate"
            ? { result: { type: "number", unserializableValue: "NaN" } }
            : {};
        const nanRes = yield* cdp.runCdpTool("evaluate", 33, { expression: "NaN" }, scope);
        expect(nanRes.ok).toBe(true);
        expect(nanRes.unserializableValue).toBe("NaN");

        state.sendCommand = (method) => {
          if (method === "Runtime.evaluate") {
            throw new Error("Object reference chain is too long");
          }
          return {};
        };
        const circRes = yield* cdp.runCdpTool("evaluate", 33, { expression: "window" }, scope);
        expect(circRes.ok).toBe(false);
        expect(String(circRes.error)).toMatch(/cannot be serialized/i);

        state.sendCommand = (method) => {
          if (method === "Runtime.evaluate") {
            throw new Error("Inspected target navigated or closed");
          }
          return {};
        };
        const navRes = yield* cdp.runCdpTool("evaluate", 33, { expression: "nav()" }, scope);
        expect(navRes.ok).toBe(false);
        expect(navRes.navigated).toBe(true);

        state.sendCommand = (method) =>
          method === "Runtime.evaluate"
            ? { result: { type: "object", value: { big: "x".repeat(600_000) } } }
            : {};
        const bigRes = yield* cdp.runCdpTool("evaluate", 33, { expression: "big()" }, scope);
        expect(bigRes.ok).toBe(false);
        expect(bigRes.truncated).toBe(true);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  test("network.list preserves redirect chain and case-insensitive filter; console.list rejects limit < 1; viewport mobile toggles touch; screenshot validates quality", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        const sentMethods: Array<{ method: string; params: Record<string, unknown> }> = [];
        state.sendCommand = (method, params) => {
          sentMethods.push({ method, params: params ?? {} });
          return {};
        };
        yield* cdp.runCdpTool("network.list", 34, {}, scope);

        const nowSec = Date.now() / 1000;
        emitEvent(34, "Network.requestWillBeSent", {
          requestId: "nav-1",
          type: "Document",
          wallTime: nowSec,
          request: { method: "GET", url: "https://a.example/redirect/1" },
        });
        emitEvent(34, "Network.requestWillBeSent", {
          requestId: "nav-1",
          type: "Document",
          wallTime: nowSec + 0.05,
          redirectResponse: { status: 302, mimeType: "text/html" },
          request: { method: "GET", url: "https://a.example/FinalPage" },
        });
        emitEvent(34, "Network.responseReceived", {
          requestId: "nav-1",
          response: { status: 200, mimeType: "text/html" },
        });
        emitEvent(34, "Page.frameNavigated", {
          frame: { id: "main", url: "https://a.example/FinalPage" },
        });

        const netAll = yield* cdp.runCdpTool("network.list", 34, {}, scope);
        const allReqs = netAll.requests as Array<{ url: string; status?: number }>;
        expect(allReqs).toHaveLength(2);
        expect(allReqs[0]?.url).toBe("https://a.example/redirect/1");
        expect(allReqs[0]?.status).toBe(302);
        expect(allReqs[1]?.url).toBe("https://a.example/FinalPage");
        expect(allReqs[1]?.status).toBe(200);

        const netFiltered = yield* cdp.runCdpTool(
          "network.list",
          34,
          { filter: "finalpage" },
          scope,
        );
        expect((netFiltered.requests as unknown[]).length).toBe(1);

        const badConsoleLimit = yield* cdp.runCdpTool("console.list", 34, { limit: 0 }, scope);
        expect(badConsoleLimit.ok).toBe(false);

        const badQualityPng = yield* cdp.runCdpTool(
          "screenshot",
          34,
          { fullPage: true, quality: 200 },
          scope,
        );
        expect(badQualityPng.ok).toBe(false);

        sentMethods.length = 0;
        yield* cdp.runCdpTool("viewport.set", 34, { width: 390, height: 844, mobile: true }, scope);
        expect(
          sentMethods.some(
            (m) => m.method === "Emulation.setTouchEmulationEnabled" && m.params.enabled === true,
          ),
        ).toBe(true);

        sentMethods.length = 0;
        yield* cdp.runCdpTool("viewport.set", 34, { width: 1280, height: 800 }, scope);
        expect(
          sentMethods.some(
            (m) =>
              m.method === "Emulation.setTouchEmulationEnabled" &&
              m.params.enabled === false &&
              m.params.maxTouchPoints === undefined,
          ),
        ).toBe(true);

        sentMethods.length = 0;
        yield* cdp.runCdpTool("viewport.set", 34, { reset: true }, scope);
        expect(
          sentMethods.some(
            (m) => m.method === "Emulation.setTouchEmulationEnabled" && m.params.enabled === false,
          ),
        ).toBe(true);
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });

  const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
  type Mouse = { type: string; x: number; y: number; buttons?: number };
  /** Records mouse events; `answer` may hold one back or fail it. */
  const recordMouse = (answer: (event: Mouse, seen: Mouse[]) => unknown = () => ({})) => {
    const seen: Mouse[] = [];
    state.sendCommand = (method, params) => {
      if (method !== "Input.dispatchMouseEvent") return {};
      const event = params as unknown as Mouse;
      seen.push(event);
      return answer(event, seen);
    };
    return seen;
  };
  const gestures = [
    { kind: "click", at: { x: 1, y: 1 }, button: "right", clicks: 1 },
    { kind: "drag", from: { x: 1, y: 1 }, to: { x: 25, y: 1 } },
  ] as const;

  test("lets go of the button when a dialog opens during the press", async () => {
    for (const gesture of gestures) {
      const seen = recordMouse((event) => {
        if (event.type !== "mousePressed") return {};
        setTimeout(() => emitEvent(36, "Page.javascriptDialogOpening", { type: "alert" }), 1);
        return new Promise(() => {});
      });
      const result = await Effect.runPromise(
        CdpTools.pipe(
          Effect.flatMap((cdp) => cdp.dispatchGesture(36, gesture, scope)),
          Effect.provide(CdpToolsLive),
        ),
      );
      expect(result.dialog?.type).toBe("alert");
      expect(seen.map(({ type }) => type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    }
  });

  test("tries a failed release once more, and waits for it", async () => {
    for (const gesture of gestures) {
      let done = false;
      const seen = recordMouse(async (event, all) => {
        if (event.type !== "mouseReleased") return {};
        if (all.filter(({ type }) => type === "mouseReleased").length === 1) {
          throw new Error("release failed");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        done = true;
        return {};
      });
      const exit = await Effect.runPromiseExit(
        CdpTools.pipe(
          Effect.flatMap((cdp) => cdp.dispatchGesture(37, gesture, scope)),
          Effect.provide(CdpToolsLive),
        ),
      );
      expect(exit._tag).toBe("Failure");
      expect(seen.filter(({ type }) => type === "mouseReleased")).toHaveLength(2);
      expect(done).toBe(true);
    }
  });

  test("an interrupted gesture releases where the pointer is, even if nothing answers", async () => {
    const seen = recordMouse((event, all) =>
      event.type === "mouseReleased" || all.length < 5 ? {} : new Promise(() => {}),
    );
    const outcome = await Effect.runPromise(
      CdpTools.pipe(
        Effect.flatMap((cdp) => cdp.dispatchGesture(38, gestures[1], scope)),
        Effect.timeoutOption(50),
        Effect.provide(CdpToolsLive),
      ),
    );
    expect(outcome._tag).toBe("None");
    expect(seen.at(-1)).toMatchObject({ type: "mouseReleased", buttons: 0, x: seen.at(-2)!.x });
    expect(seen.at(-1)!.x).toBeLessThan(25);

    const stuck = recordMouse((event) =>
      event.type === "mouseMoved" ? {} : new Promise(() => {}),
    );
    const startedAt = Date.now();
    await Effect.runPromise(
      CdpTools.pipe(
        Effect.flatMap((cdp) => cdp.dispatchGesture(38, gestures[0], scope)),
        Effect.timeoutOption(50),
        Effect.provide(CdpToolsLive),
      ),
    );
    expect(stuck.at(-1)?.type).toBe("mouseReleased");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  test("an interrupted wait for the release ends soon, and sends no second one", async () => {
    for (const gesture of gestures) {
      let fail = () => {};
      const seen = recordMouse((event) =>
        event.type === "mouseReleased"
          ? new Promise((_resolve, reject) => {
              fail = () => reject(new Error("too late"));
            })
          : {},
      );
      const releases = () => seen.filter(({ type }) => type === "mouseReleased").length;
      const startedAt = Date.now();
      const outcome = await Effect.runPromise(
        CdpTools.pipe(
          Effect.flatMap((cdp) => cdp.dispatchGesture(39, gesture, scope)),
          Effect.timeoutOption(50),
          Effect.provide(CdpToolsLive),
        ),
      );
      expect(outcome._tag).toBe("None");
      // One bounded wait of 250 ms for the release, not the 500 ms given to a stuck gesture.
      expect(Date.now() - startedAt).toBeLessThan(480);
      expect(releases()).toBe(1);
      // By now the button may be down for another gesture.
      fail();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(releases()).toBe(1);
    }
  });

  test("dispatchMouse and dispatchKey race synchronous JS dialogs and return dialog info immediately", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
        yield* cdp.ensureAttached(35, scope);

        state.sendCommand = (method, params) => {
          if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
            setTimeout(() => {
              emitEvent(35, "Page.javascriptDialogOpening", {
                type: "confirm",
                message: "Confirm click?",
              });
            }, 5);
            return new Promise(() => {});
          }
          return {};
        };
        const mouseRes = yield* cdp.dispatchMouse(35, "click", 50, 50, scope);
        expect(mouseRes.dialog).toEqual({ type: "confirm", message: "Confirm click?" });
        emitEvent(35, "Page.javascriptDialogClosed", {});

        state.sendCommand = (method, params) => {
          if (method === "Input.dispatchKeyEvent" && params?.type === "keyDown") {
            setTimeout(() => {
              emitEvent(35, "Page.javascriptDialogOpening", {
                type: "alert",
                message: "Enter alert!",
              });
            }, 5);
            return new Promise(() => {});
          }
          return {};
        };
        const keyRes = yield* cdp.dispatchKey(35, "Enter", [], scope);
        expect(keyRes.dialog).toEqual({ type: "alert", message: "Enter alert!" });
        emitEvent(35, "Page.javascriptDialogClosed", {});
      }).pipe(Effect.provide(CdpToolsLive)),
    );
  });
});

describe("letting go of a tab", () => {
  const scope = { origin: "https://a.example", sessionId: "s1", expiresAt: null };
  const attached = (
    tabs: readonly number[],
    use: (cdp: CdpTools["Service"], order: string[]) => Effect.Effect<void, Error>,
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cdp = yield* CdpTools;
        for (const tabId of tabs) yield* cdp.ensureAttached(tabId, scope);
        const order: string[] = [];
        const { detach } = chrome.debugger;
        chrome.debugger.detach = (async (target: { tabId: number }) => {
          order.push(`detach ${target.tabId}`);
          await detach(target);
        }) as typeof detach;
        chrome.debugger.sendCommand = (async (target: { tabId: number }, method: string) => {
          order.push(`${method} ${target.tabId}`);
          return state.sendCommand(method);
        }) as unknown as typeof chrome.debugger.sendCommand;
        yield* use(cdp, order);
      }).pipe(Effect.provide(CdpToolsLive)),
    );

  test.each(["all", "one"] as const)(
    "asks Chrome to end the page's script first (%s)",
    async (which) => {
      await attached([7], (cdp, order) =>
        Effect.gen(function* () {
          yield* which === "all" ? cdp.detachAll() : cdp.detachTab(7);
          expect(order).toEqual(["Runtime.terminateExecution 7", "detach 7"]);
        }),
      );
    },
  );

  test("detaches also when the script can't be ended, or the page never answers", async () => {
    for (const answer of [
      // What Chrome tells an extension.
      () => Promise.reject(new Error("not allowed for untrusted clients")),
      () => new Promise(() => {}),
    ]) {
      await attached([7, 8], (cdp) =>
        Effect.gen(function* () {
          state.sendCommand = answer;
          state.detachedCalls = [];
          const startedAt = Date.now();
          yield* cdp.detachAll();
          expect(state.detachedCalls.sort()).toEqual([7, 8]);
          expect(Date.now() - startedAt).toBeLessThan(900);
        }),
      );
      state.sendCommand = () => ({});
    }
  });

  test("a new call on that tab waits until the old hold is gone", async () => {
    await attached([7], (cdp, order) =>
      Effect.gen(function* () {
        const { attach } = chrome.debugger;
        chrome.debugger.attach = (async (target: { tabId: number }, version: string) => {
          order.push(`attach ${target.tabId}`);
          await attach(target, version);
        }) as typeof attach;
        yield* Effect.all([cdp.detachAll(), cdp.ensureAttached(7, scope)], {
          concurrency: "unbounded",
        });
        expect(order.slice(0, 3)).toEqual(["Runtime.terminateExecution 7", "detach 7", "attach 7"]);
        expect(cdp.hasAttachedTab(7)).toBe(true);
      }),
    );
  });
});

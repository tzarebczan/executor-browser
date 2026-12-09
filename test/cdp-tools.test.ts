import { Effect } from "effect";
import { beforeEach, describe, expect, test } from "vitest";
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
        expect(state.detachedCalls).toEqual([9]);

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

        const net = yield* cdp.runCdpTool("network.list", 24, { limit: -5 }, scope);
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
});

import { Context, Effect, Layer } from "effect";
import { redactText, redactUrl } from "./redact.ts";

const MAX_EVENTS = 500;

interface ConsoleRecord {
  readonly level: string | undefined;
  readonly text: string;
  readonly timestamp: number | undefined;
  readonly tabId: number;
}

interface NetworkRecord {
  readonly requestId: string | undefined;
  readonly method: string | undefined;
  readonly url: string;
  readonly resourceType: string | undefined;
  readonly timestamp: number | undefined;
  readonly tabId: number;
  status?: number | undefined;
  mimeType?: string | undefined;
  failed?: boolean | undefined;
  errorText?: string | undefined;
}

interface DialogRecord {
  readonly type: string | undefined;
  readonly message: string;
}

function append<T>(map: Map<number, T[]>, tabId: number, value: T): void {
  const items = map.get(tabId) ?? [];
  items.push(value);
  if (items.length > MAX_EVENTS) items.splice(0, items.length - MAX_EVENTS);
  map.set(tabId, items);
}

function sendCdp(tabId: number, method: string, params: Record<string, unknown> = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

export interface CdpAccessScope {
  readonly origin?: string | undefined;
  readonly sessionId?: string | null | undefined;
  readonly expiresAt?: number | null | undefined;
  readonly credentialGeneration?: number | undefined;
}

export class CdpTools extends Context.Service<
  CdpTools,
  {
    readonly runCdpTool: (
      tool: string,
      tabId: number,
      args?: Record<string, unknown>,
      scope?: CdpAccessScope,
    ) => Effect.Effect<Record<string, unknown>, Error>;
    readonly detachAll: () => Effect.Effect<void>;
    readonly detachTab: (tabId: number) => Effect.Effect<void>;
    readonly hasAttachedTab: (tabId: number) => boolean;
  }
>()("executor-browser/CdpTools") {}

export const CdpToolsLive = Layer.effect(
  CdpTools,
  Effect.sync(() => {
    const attachedTabs = new Map<number, CdpAccessScope>();
    const consoleByTab = new Map<number, ConsoleRecord[]>();
    const networkByTab = new Map<number, NetworkRecord[]>();
    const dialogByTab = new Map<number, DialogRecord>();
    let globalDetachEpoch = 0;
    const tabDetachEpoch = new Map<number, number>();
    const tabNavEpoch = new Map<number, number>();

    const clearBuffers = (tabId: number): void => {
      consoleByTab.delete(tabId);
      networkByTab.delete(tabId);
      dialogByTab.delete(tabId);
    };

    const detachNow = (tabId: number): void => {
      const wasAttached = attachedTabs.delete(tabId);
      clearBuffers(tabId);
      if (wasAttached && typeof chrome !== "undefined" && chrome.debugger?.detach) {
        chrome.debugger.detach({ tabId }).catch(() => {});
      }
    };

    if (typeof chrome !== "undefined" && chrome.debugger) {
      chrome.debugger.onDetach?.addListener((source) => {
        if (source.tabId != null) {
          attachedTabs.delete(source.tabId);
          clearBuffers(source.tabId);
        }
      });

      chrome.debugger.onEvent?.addListener((source, method, rawParams) => {
        const tabId = source.tabId;
        if (tabId == null) return;
        const scope = attachedTabs.get(tabId);
        if (!scope) {
          clearBuffers(tabId);
          return;
        }
        if (scope.expiresAt != null && Date.now() > scope.expiresAt) {
          detachNow(tabId);
          return;
        }
        const params = (rawParams ?? {}) as Record<string, unknown>;
        if (method === "Page.frameNavigated") {
          const frame = (params.frame ?? {}) as { parentId?: unknown; url?: unknown };
          if (!frame.parentId) {
            tabNavEpoch.set(tabId, (tabNavEpoch.get(tabId) ?? 0) + 1);
            clearBuffers(tabId);
            if (typeof frame.url === "string" && frame.url) {
              try {
                const nextOrigin = new URL(frame.url).origin;
                if (nextOrigin && nextOrigin !== "null") {
                  attachedTabs.set(tabId, { ...scope, origin: nextOrigin });
                }
              } catch {
                /* keep existing scope origin */
              }
            }
          }
          return;
        }
        if (method === "Runtime.consoleAPICalled") {
          const args = Array.isArray(params.args)
            ? (params.args as Array<{ value?: unknown; description?: unknown; type?: unknown }>)
            : [];
          append(consoleByTab, tabId, {
            level: typeof params.type === "string" ? params.type : undefined,
            text: redactText(
              args.map((arg) => arg.value ?? arg.description ?? arg.type ?? "").join(" "),
            ),
            timestamp: typeof params.timestamp === "number" ? params.timestamp : undefined,
            tabId,
          });
        } else if (method === "Runtime.exceptionThrown") {
          const details = (params.exceptionDetails ?? {}) as {
            text?: unknown;
            exception?: { description?: unknown; value?: unknown };
          };
          const text =
            details.exception?.description ??
            details.exception?.value ??
            details.text ??
            "Uncaught exception";
          append(consoleByTab, tabId, {
            level: "error",
            text: redactText(text),
            timestamp: typeof params.timestamp === "number" ? params.timestamp : undefined,
            tabId,
          });
        } else if (method === "Log.entryAdded") {
          const entry = (params.entry ?? {}) as {
            level?: unknown;
            text?: unknown;
            timestamp?: unknown;
          };
          append(consoleByTab, tabId, {
            level: typeof entry.level === "string" ? entry.level : undefined,
            text: redactText(entry.text),
            timestamp: typeof entry.timestamp === "number" ? entry.timestamp : undefined,
            tabId,
          });
        } else if (method === "Network.requestWillBeSent") {
          const req = (params.request ?? {}) as { method?: unknown; url?: unknown };
          append(networkByTab, tabId, {
            requestId: typeof params.requestId === "string" ? params.requestId : undefined,
            method: typeof req.method === "string" ? req.method : undefined,
            url: redactUrl(req.url),
            resourceType: typeof params.type === "string" ? params.type : undefined,
            timestamp: typeof params.timestamp === "number" ? params.timestamp : undefined,
            tabId,
          });
        } else if (method === "Network.responseReceived") {
          const items = networkByTab.get(tabId) ?? [];
          const request = [...items].reverse().find((item) => item.requestId === params.requestId);
          const resp = (params.response ?? {}) as { status?: unknown; mimeType?: unknown };
          if (request) {
            if (typeof resp.status === "number") request.status = resp.status;
            if (typeof resp.mimeType === "string") request.mimeType = resp.mimeType;
          }
        } else if (method === "Network.loadingFailed") {
          const items = networkByTab.get(tabId) ?? [];
          const request = [...items].reverse().find((item) => item.requestId === params.requestId);
          if (request) {
            request.failed = true;
            if (typeof params.errorText === "string" && params.errorText) {
              request.errorText = redactText(params.errorText, 200);
            }
          }
        } else if (method === "Page.javascriptDialogOpening") {
          dialogByTab.set(tabId, {
            type: typeof params.type === "string" ? params.type : undefined,
            message: redactText(params.message, 500),
          });
        } else if (method === "Page.javascriptDialogClosed") {
          dialogByTab.delete(tabId);
        }
      });
    }

    const ensureDebugger = async (tabId: number, scope: CdpAccessScope = {}): Promise<void> => {
      if (!chrome.debugger?.attach) {
        throw new Error("Chrome debugger API is unavailable");
      }
      const existing = attachedTabs.get(tabId);
      if (existing) {
        if (
          existing.origin !== scope.origin ||
          existing.sessionId !== scope.sessionId ||
          existing.credentialGeneration !== scope.credentialGeneration ||
          (existing.expiresAt != null && Date.now() > existing.expiresAt)
        ) {
          clearBuffers(tabId);
        }
        attachedTabs.set(tabId, scope);
        return;
      }
      const globalBefore = globalDetachEpoch;
      const tabBefore = tabDetachEpoch.get(tabId) ?? 0;
      clearBuffers(tabId);
      await chrome.debugger.attach({ tabId }, "1.3");
      if (globalDetachEpoch !== globalBefore || (tabDetachEpoch.get(tabId) ?? 0) !== tabBefore) {
        await chrome.debugger.detach({ tabId }).catch(() => {});
        throw new Error("Developer tools were turned off while attaching");
      }
      try {
        await Promise.all([
          sendCdp(tabId, "Runtime.enable"),
          sendCdp(tabId, "Log.enable"),
          sendCdp(tabId, "Network.enable"),
          sendCdp(tabId, "Page.enable"),
        ]);
      } catch (error) {
        await chrome.debugger.detach({ tabId }).catch(() => {});
        throw error;
      }
      if (globalDetachEpoch !== globalBefore || (tabDetachEpoch.get(tabId) ?? 0) !== tabBefore) {
        await chrome.debugger.detach({ tabId }).catch(() => {});
        throw new Error("Developer tools were turned off while attaching");
      }
      attachedTabs.set(tabId, scope);
    };

    const beginCaptureGuard = (tabId: number, scope: CdpAccessScope) => {
      const navBefore = tabNavEpoch.get(tabId) ?? 0;
      const detachBefore = tabDetachEpoch.get(tabId) ?? 0;
      const globalBefore = globalDetachEpoch;
      return (): "ok" | "navigated" | "scope_changed" => {
        const currentScope = attachedTabs.get(tabId);
        if (
          !currentScope ||
          (tabDetachEpoch.get(tabId) ?? 0) !== detachBefore ||
          globalDetachEpoch !== globalBefore ||
          currentScope.sessionId !== scope.sessionId ||
          currentScope.credentialGeneration !== scope.credentialGeneration ||
          (currentScope.expiresAt != null && Date.now() > currentScope.expiresAt)
        ) {
          return "scope_changed";
        }
        if ((tabNavEpoch.get(tabId) ?? 0) !== navBefore || currentScope.origin !== scope.origin) {
          return "navigated";
        }
        return "ok";
      };
    };

    const execute = async (
      tool: string,
      tabId: number,
      args: Record<string, unknown> = {},
      scope: CdpAccessScope = {},
    ): Promise<Record<string, unknown>> => {
      await ensureDebugger(tabId, scope);
      if (tool === "console.list") {
        let messages = consoleByTab.get(tabId) ?? [];
        if (typeof args.level === "string" && args.level !== "all") {
          messages = messages.filter((item) => item.level === args.level);
        }
        if (args.clear) consoleByTab.set(tabId, []);
        return { ok: true, messages };
      }
      if (tool === "network.list") {
        let requests = networkByTab.get(tabId) ?? [];
        if (typeof args.filter === "string" && args.filter) {
          const filter = args.filter;
          requests = requests.filter((item) => item.url.includes(filter));
        }
        const limit = Math.max(1, Math.min(500, Math.floor(Number(args.limit) || 100)));
        requests = requests.slice(-limit);
        if (args.clear) networkByTab.set(tabId, []);
        return { ok: true, requests };
      }
      if (tool === "dialog.handle") {
        try {
          await sendCdp(tabId, "Page.handleJavaScriptDialog", {
            accept: Boolean(args.accept),
            ...(typeof args.promptText === "string" ? { promptText: args.promptText } : {}),
          });
          dialogByTab.delete(tabId);
          return { ok: true, handled: true };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            error: /no dialog/i.test(message) ? "No JavaScript dialog is open" : message,
          };
        }
      }
      if (tool === "evaluate") {
        if (dialogByTab.has(tabId)) {
          return {
            ok: false,
            error: "A JavaScript dialog is open; call dialog.handle first.",
          };
        }
        const checkGuard = beginCaptureGuard(tabId, scope);
        const result = (await sendCdp(tabId, "Runtime.evaluate", {
          expression: String(args.expression ?? ""),
          awaitPromise: args.awaitPromise !== false,
          returnByValue: true,
          userGesture: true,
          timeout: 40_000,
        })) as {
          exceptionDetails?: { text?: string; exception?: { description?: string } };
          result?: { value?: unknown; type?: string };
        };
        const guardState = checkGuard();
        if (guardState !== "ok") {
          return {
            ok: false,
            ...(guardState === "navigated" ? { navigated: true } : {}),
            error: "Tab navigated or access scope changed during evaluation",
          };
        }
        if (result?.exceptionDetails) {
          return {
            ok: false,
            error:
              result.exceptionDetails.exception?.description ||
              result.exceptionDetails.text ||
              "Evaluation failed",
          };
        }
        return { ok: true, value: result?.result?.value, type: result?.result?.type };
      }
      if (tool === "pdf") {
        const checkGuard = beginCaptureGuard(tabId, scope);
        const result = (await sendCdp(tabId, "Page.printToPDF", {
          landscape: Boolean(args.landscape),
          printBackground: args.printBackground !== false,
        })) as { data?: string };
        if (checkGuard() !== "ok") {
          return {
            ok: false,
            error: "Tab navigated or access scope changed during PDF capture",
          };
        }
        const data = result?.data ?? "";
        return {
          ok: true,
          dataBase64: data,
          bytes: Math.floor(data.length * 0.75),
          mime: "application/pdf",
        };
      }
      if (tool === "viewport.set") {
        const width = Number(args.width);
        const height = Number(args.height);
        if (args.reset === true || (width === 0 && height === 0)) {
          await sendCdp(tabId, "Emulation.clearDeviceMetricsOverride");
          return { ok: true, reset: true };
        }
        if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
          return {
            ok: false,
            error: "viewport.set requires positive width and height, or reset: true",
          };
        }
        const deviceScaleFactor = Number(args.deviceScaleFactor) || 1;
        await sendCdp(tabId, "Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor,
          mobile: false,
        });
        return { ok: true, width, height, deviceScaleFactor };
      }
      if (tool === "screenshot" && args.fullPage) {
        const checkGuard = beginCaptureGuard(tabId, scope);
        const metrics = (await sendCdp(tabId, "Page.getLayoutMetrics")) as {
          cssContentSize?: { width: number; height: number };
          contentSize?: { width: number; height: number };
        };
        const size = metrics.cssContentSize ?? metrics.contentSize ?? { width: 1280, height: 800 };
        const format = args.format === "jpeg" ? "jpeg" : "png";
        const result = (await sendCdp(tabId, "Page.captureScreenshot", {
          format,
          ...(format === "jpeg" ? { quality: Number(args.quality) || 80 } : {}),
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
        })) as { data?: string };
        if (checkGuard() !== "ok") {
          return {
            ok: false,
            error: "Tab navigated or access scope changed during screenshot capture",
          };
        }
        const data = result?.data ?? "";
        const mime = format === "jpeg" ? "image/jpeg" : "image/png";
        return {
          ok: true,
          dataUrl: `data:${mime};base64,${data}`,
          bytes: Math.floor(data.length * 0.75),
          mime,
        };
      }
      return { ok: false, error: `Unsupported Advanced tool: ${tool}` };
    };

    const detachTab = (tabId: number) =>
      Effect.gen(function* () {
        tabDetachEpoch.set(tabId, (tabDetachEpoch.get(tabId) ?? 0) + 1);
        tabNavEpoch.set(tabId, (tabNavEpoch.get(tabId) ?? 0) + 1);
        const wasAttached = attachedTabs.delete(tabId);
        clearBuffers(tabId);
        if (!wasAttached || typeof chrome === "undefined" || !chrome.debugger?.detach) return;
        yield* Effect.tryPromise({
          try: () => chrome.debugger.detach({ tabId }),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      });

    const detachAll = Effect.gen(function* () {
      globalDetachEpoch += 1;
      const tabIds = Array.from(attachedTabs.keys());
      attachedTabs.clear();
      consoleByTab.clear();
      networkByTab.clear();
      dialogByTab.clear();
      if (typeof chrome === "undefined" || !chrome.debugger?.detach) return;
      for (const tabId of tabIds) {
        yield* Effect.tryPromise({
          try: () => chrome.debugger.detach({ tabId }),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }
    });

    return {
      runCdpTool: (tool, tabId, args, scope) =>
        Effect.tryPromise({
          try: () => execute(tool, tabId, args, scope),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      detachAll: () => detachAll,
      detachTab,
      hasAttachedTab: (tabId) => attachedTabs.has(tabId),
    };
  }),
);

import { Context, Effect, Layer } from "effect";
import type { MouseButton } from "../contracts/cua.ts";
import type { Point, PointerGesture } from "./cua-tools.ts";
import { redactText, redactUrl } from "./redact.ts";

const MAX_EVENTS = 500;
const DRAG_STEPS = 12;
const RELEASE_TIMEOUT_MS = 250;
const TERMINATE_TIMEOUT_MS = 250;
/** How long a script may keep the page busy without a pause. It outlives a take over, see `letGo`. */
const EVALUATE_LIMIT_MS = 40_000;
const BUTTON_BITS = { left: 1, right: 2, middle: 4 } as const;
const MAX_EVAL_STRING_CHARS = 512_000;
const VALID_CONSOLE_LEVELS = new Set([
  "all",
  "log",
  "info",
  "warn",
  "warning",
  "error",
  "debug",
  "assert",
  "trace",
  "verbose",
]);

export function base64ByteLength(data: string): number {
  const comma = data.indexOf(",");
  const b64 = comma >= 0 ? data.slice(comma + 1) : data;
  if (b64.length === 0) return 0;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function isExtensionUrl(url: unknown): boolean {
  return typeof url === "string" && url.startsWith("chrome-extension://");
}

function cdpModifierBits(modifiers: readonly string[]): number {
  let bits = 0;
  for (const mod of modifiers) {
    if (mod === "Alt") bits |= 1;
    else if (mod === "Control") bits |= 2;
    else if (mod === "Meta") bits |= 4;
    else if (mod === "Shift") bits |= 8;
  }
  return bits;
}

const NAMED_KEYS: Record<
  string,
  { readonly code: string; readonly keyCode: number; readonly text?: string }
> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Backspace: { code: "Backspace", keyCode: 8 },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Space: { code: "Space", keyCode: 32, text: " " },
  " ": { code: "Space", keyCode: 32, text: " " },
  Insert: { code: "Insert", keyCode: 45 },
  F1: { code: "F1", keyCode: 112 },
  F2: { code: "F2", keyCode: 113 },
  F3: { code: "F3", keyCode: 114 },
  F4: { code: "F4", keyCode: 115 },
  F5: { code: "F5", keyCode: 116 },
  F6: { code: "F6", keyCode: 117 },
  F7: { code: "F7", keyCode: 118 },
  F8: { code: "F8", keyCode: 119 },
  F9: { code: "F9", keyCode: 120 },
  F10: { code: "F10", keyCode: 121 },
  F11: { code: "F11", keyCode: 122 },
  F12: { code: "F12", keyCode: 123 },
};

export interface OpenDialogInfo {
  readonly type: string | undefined;
  readonly message: string;
}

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

/** Waits for work to end either way, but no longer than `ms`. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([work.then(noop, noop), timeout]);
  clearTimeout(timer);
}

const noop = () => {};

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
    readonly dispatchMouse: (
      tabId: number,
      kind: "click" | "dblclick" | "hover",
      x: number,
      y: number,
      scope?: CdpAccessScope,
    ) => Effect.Effect<{ readonly dialog?: OpenDialogInfo | undefined }, Error>;
    /** A click or drag at viewport coordinates, with whatever button was asked for. */
    readonly dispatchGesture: (
      tabId: number,
      gesture: PointerGesture,
      scope?: CdpAccessScope,
    ) => Effect.Effect<{ readonly dialog?: OpenDialogInfo | undefined }, Error>;
    readonly dispatchKey: (
      tabId: number,
      key: string,
      modifiers?: readonly string[],
      scope?: CdpAccessScope,
    ) => Effect.Effect<{ readonly dialog?: OpenDialogInfo | undefined }, Error>;
    readonly ensureAttached: (tabId: number, scope?: CdpAccessScope) => Effect.Effect<void, Error>;
    readonly raceDialog: <T>(
      tabId: number,
      run: () => Promise<T>,
    ) => Effect.Effect<
      | { readonly kind: "value"; readonly value: T }
      | { readonly kind: "dialog"; readonly dialog: OpenDialogInfo },
      Error
    >;
    readonly getOpenDialog: (tabId: number) => OpenDialogInfo | undefined;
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
    const dialogWaiters = new Map<number, Set<(dialog: DialogRecord) => void>>();
    let globalDetachEpoch = 0;
    const tabDetachEpoch = new Map<number, number>();
    const tabNavEpoch = new Map<number, number>();

    const clearBuffers = (tabId: number): void => {
      consoleByTab.delete(tabId);
      networkByTab.delete(tabId);
      dialogByTab.delete(tabId);
    };

    /** Tabs that are being let go of. A new hold on one has to wait for that. */
    const lettingGo = new Map<number, Promise<void>>();

    /**
     * Asks Chrome to end what the page runs right now, then detaches either way. Chrome may refuse:
     * current versions allow it to DevTools only, not to extensions. Then a script that never
     * pauses goes on until the time limit of its `Runtime.evaluate`, which holds after the detach
     * too. Timers and promises it left behind end only with a reload of the tab.
     */
    const letGo = (tabId: number): Promise<void> => {
      if (typeof chrome === "undefined" || !chrome.debugger?.detach) return Promise.resolve();
      const done = (async () => {
        await settleWithin(
          (async () => sendCdp(tabId, "Runtime.terminateExecution"))(),
          TERMINATE_TIMEOUT_MS,
        );
        await chrome.debugger.detach({ tabId });
      })()
        .catch(noop)
        .finally(() => {
          if (lettingGo.get(tabId) === done) lettingGo.delete(tabId);
        });
      lettingGo.set(tabId, done);
      return done;
    };

    const detachNow = (tabId: number): void => {
      const wasAttached = attachedTabs.delete(tabId);
      dialogWaiters.delete(tabId);
      clearBuffers(tabId);
      if (wasAttached) void letGo(tabId);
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
            const targetUrl =
              typeof frame.url === "string" && frame.url ? redactUrl(frame.url) : "";
            const prevNetwork = networkByTab.get(tabId) ?? [];
            const now = Date.now();
            // Keep the main Document request chain (including redirect hops) for this top-frame navigation.
            const matchingDocs = targetUrl
              ? prevNetwork.filter(
                  (item) =>
                    item.resourceType === "Document" &&
                    item.url === targetUrl &&
                    (item.timestamp == null || now - item.timestamp < 15_000),
                )
              : [];
            const navRequestId = matchingDocs.at(-1)?.requestId;
            const keptDocument =
              navRequestId !== undefined
                ? prevNetwork.filter(
                    (item) =>
                      item.requestId === navRequestId &&
                      (item.timestamp == null || now - item.timestamp < 15_000),
                  )
                : matchingDocs;
            clearBuffers(tabId);
            if (keptDocument.length > 0) {
              networkByTab.set(tabId, keptDocument.slice(-10));
            }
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
          const stack = (params.stackTrace ?? {}) as { callFrames?: Array<{ url?: unknown }> };
          if (isExtensionUrl(stack.callFrames?.[0]?.url)) return;
          const args = Array.isArray(params.args)
            ? (params.args as Array<{ value?: unknown; description?: unknown; type?: unknown }>)
            : [];
          append(consoleByTab, tabId, {
            level: typeof params.type === "string" ? params.type : undefined,
            text: redactText(
              args.map((arg) => arg.value ?? arg.description ?? arg.type ?? "").join(" "),
            ),
            timestamp: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
            tabId,
          });
        } else if (method === "Runtime.exceptionThrown") {
          const details = (params.exceptionDetails ?? {}) as {
            url?: unknown;
            text?: unknown;
            exception?: { description?: unknown; value?: unknown };
          };
          if (isExtensionUrl(details.url)) return;
          const text =
            details.exception?.description ??
            details.exception?.value ??
            details.text ??
            "Uncaught exception";
          append(consoleByTab, tabId, {
            level: "error",
            text: redactText(text),
            timestamp: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
            tabId,
          });
        } else if (method === "Log.entryAdded") {
          const entry = (params.entry ?? {}) as {
            url?: unknown;
            level?: unknown;
            text?: unknown;
            timestamp?: unknown;
          };
          if (isExtensionUrl(entry.url)) return;
          append(consoleByTab, tabId, {
            level: typeof entry.level === "string" ? entry.level : undefined,
            text: redactText(entry.text),
            timestamp: typeof entry.timestamp === "number" ? entry.timestamp : Date.now(),
            tabId,
          });
        } else if (method === "Network.requestWillBeSent") {
          const req = (params.request ?? {}) as { method?: unknown; url?: unknown };
          if (isExtensionUrl(req.url)) return;
          const redirectResp = params.redirectResponse as
            | { status?: unknown; mimeType?: unknown }
            | undefined;
          if (redirectResp && typeof params.requestId === "string") {
            const items = networkByTab.get(tabId) ?? [];
            const prev = [...items].reverse().find((item) => item.requestId === params.requestId);
            if (prev) {
              if (typeof redirectResp.status === "number") prev.status = redirectResp.status;
              if (typeof redirectResp.mimeType === "string") prev.mimeType = redirectResp.mimeType;
            }
          }
          const wallTime =
            typeof params.wallTime === "number" ? Math.round(params.wallTime * 1000) : undefined;
          append(networkByTab, tabId, {
            requestId: typeof params.requestId === "string" ? params.requestId : undefined,
            method: typeof req.method === "string" ? req.method : undefined,
            url: redactUrl(req.url),
            resourceType: typeof params.type === "string" ? params.type : undefined,
            timestamp: wallTime ?? Date.now(),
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
          const dialog: DialogRecord = {
            type: typeof params.type === "string" ? params.type : undefined,
            message: redactText(params.message, 500),
          };
          dialogByTab.set(tabId, dialog);
          const waiters = dialogWaiters.get(tabId);
          if (waiters) {
            dialogWaiters.delete(tabId);
            for (const notify of waiters) notify(dialog);
          }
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
      await lettingGo.get(tabId);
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
        if (typeof args.level === "string" && args.level.length > 0) {
          const rawLevel = args.level.toLowerCase();
          if (!VALID_CONSOLE_LEVELS.has(rawLevel)) {
            return {
              ok: false,
              error: `Invalid console level "${args.level}". Expected one of: all, log, info, warn, warning, error, debug, assert, trace, verbose.`,
            };
          }
          const normalized = rawLevel === "warn" ? "warning" : rawLevel;
          if (normalized !== "all") {
            messages = messages.filter((item) => item.level === normalized);
          }
        }
        if (args.limit !== undefined) {
          const rawLimit = Number(args.limit);
          if (!Number.isFinite(rawLimit) || rawLimit < 1) {
            return { ok: false, error: "console.list limit must be a positive integer" };
          }
          messages = messages.slice(-Math.min(500, Math.floor(rawLimit)));
        }
        if (args.clear) consoleByTab.set(tabId, []);
        return { ok: true, messages };
      }
      if (tool === "network.list") {
        let requests = networkByTab.get(tabId) ?? [];
        if (typeof args.filter === "string" && args.filter) {
          const filter = args.filter.toLowerCase();
          requests = requests.filter((item) => item.url.toLowerCase().includes(filter));
        }
        let limit = 100;
        if (args.limit !== undefined) {
          const rawLimit = Number(args.limit);
          if (!Number.isFinite(rawLimit) || rawLimit < 1) {
            return { ok: false, error: "network.list limit must be a positive integer" };
          }
          limit = Math.min(500, Math.floor(rawLimit));
        }
        requests = requests.slice(-limit);
        if (args.clear) networkByTab.set(tabId, []);
        return { ok: true, requests };
      }
      if (tool === "dialog.handle") {
        const currentDialog = dialogByTab.get(tabId);
        try {
          await sendCdp(tabId, "Page.handleJavaScriptDialog", {
            accept: Boolean(args.accept),
            ...(typeof args.promptText === "string" ? { promptText: args.promptText } : {}),
          });
          dialogByTab.delete(tabId);
          return {
            ok: true,
            handled: true,
            ...(currentDialog ? { dialog: currentDialog } : {}),
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            error: /no dialog/i.test(message) ? "No JavaScript dialog is open" : message,
          };
        }
      }
      if (tool === "evaluate") {
        const openDialog = dialogByTab.get(tabId);
        if (openDialog) {
          return {
            ok: false,
            dialogOpen: true,
            dialog: openDialog,
            error: `A JavaScript ${openDialog.type ? `${openDialog.type} ` : ""}dialog is open${openDialog.message ? ` ("${openDialog.message}")` : ""}; call dialog.handle first.`,
          };
        }
        const checkGuard = beginCaptureGuard(tabId, scope);
        const expression = String(args.expression ?? "");
        const awaitPromise = args.awaitPromise !== false;
        type EvalPayload = {
          exceptionDetails?: {
            text?: string;
            exception?: { description?: string; value?: unknown };
          };
          result?: { value?: unknown; type?: string; unserializableValue?: string };
        };
        const runEval = async (
          replMode: boolean,
        ): Promise<
          | { readonly kind: "result"; readonly payload: EvalPayload }
          | { readonly kind: "dialog"; readonly dialog: DialogRecord }
          | { readonly kind: "error"; readonly error: Error }
        > => {
          let notifyDialog: ((dialog: DialogRecord) => void) | undefined;
          const dialogRace = new Promise<{
            readonly kind: "dialog";
            readonly dialog: DialogRecord;
          }>((resolve) => {
            notifyDialog = (dialog) => resolve({ kind: "dialog", dialog });
            const set = dialogWaiters.get(tabId) ?? new Set();
            set.add(notifyDialog);
            dialogWaiters.set(tabId, set);
          });
          const evalPromise = sendCdp(tabId, "Runtime.evaluate", {
            expression,
            awaitPromise,
            returnByValue: true,
            userGesture: true,
            replMode,
            timeout: EVALUATE_LIMIT_MS,
          }).then(
            (raw) => ({ kind: "result" as const, payload: raw as EvalPayload }),
            (err) => ({
              kind: "error" as const,
              error: err instanceof Error ? err : new Error(String(err)),
            }),
          );
          try {
            return await Promise.race([evalPromise, dialogRace]);
          } finally {
            if (notifyDialog) {
              const set = dialogWaiters.get(tabId);
              if (set) {
                set.delete(notifyDialog);
                if (set.size === 0) dialogWaiters.delete(tabId);
              }
            }
          }
        };

        let outcome = await runEval(false);
        if (
          outcome.kind === "result" &&
          awaitPromise &&
          outcome.payload?.exceptionDetails &&
          /\bawait\b/.test(expression)
        ) {
          const errText =
            outcome.payload.exceptionDetails.exception?.description ||
            outcome.payload.exceptionDetails.text ||
            "";
          if (/await is only valid in async functions|Unexpected identifier/i.test(errText)) {
            outcome = await runEval(true);
          }
        }
        if (outcome.kind === "dialog") {
          const d = outcome.dialog;
          return {
            ok: false,
            dialogOpen: true,
            dialog: d,
            error: `Evaluation opened a JavaScript ${d.type ? `${d.type} ` : ""}dialog${d.message ? ` ("${d.message}")` : ""}; call dialog.handle first.`,
          };
        }
        if (outcome.kind === "error") {
          const msg = outcome.error.message;
          if (/Inspected target navigated or closed|Execution context was destroyed/i.test(msg)) {
            return { ok: false, navigated: true, error: "Tab navigated during evaluation" };
          }
          if (
            /Object reference chain is too long|Object couldn't be returned by value/i.test(msg)
          ) {
            return {
              ok: false,
              error:
                "Evaluation returned a value that cannot be serialized to JSON (circular reference, Symbol, or non-plain object). Return plain JSON instead.",
            };
          }
          throw outcome.error;
        }
        const result = outcome.payload;
        const guardState = checkGuard();
        if (guardState !== "ok") {
          return {
            ok: false,
            ...(guardState === "navigated" ? { navigated: true } : {}),
            error: "Tab navigated or access scope changed during evaluation",
          };
        }
        if (result?.exceptionDetails) {
          const exc = result.exceptionDetails.exception;
          const desc =
            exc?.description ||
            (exc?.value !== undefined ? String(exc.value) : "") ||
            result.exceptionDetails.text ||
            "Evaluation failed";
          return { ok: false, error: desc };
        }
        if (result?.result?.unserializableValue !== undefined) {
          return {
            ok: true,
            value: undefined,
            unserializableValue: result.result.unserializableValue,
            type: result.result.type,
          };
        }
        let value = result?.result?.value;
        let truncated = false;
        if (typeof value === "string" && value.length > MAX_EVAL_STRING_CHARS) {
          value = value.slice(0, MAX_EVAL_STRING_CHARS);
          truncated = true;
        } else if (value !== undefined && value !== null && typeof value === "object") {
          try {
            const serialized = JSON.stringify(value);
            if (serialized.length > MAX_EVAL_STRING_CHARS) {
              return {
                ok: false,
                truncated: true,
                error: `Evaluation result exceeded ${MAX_EVAL_STRING_CHARS} bytes (${serialized.length} bytes). Filter or slice the data in JavaScript before returning.`,
              };
            }
          } catch {
            return {
              ok: false,
              error:
                "Evaluation returned a value that cannot be serialized to JSON. Return plain JSON instead.",
            };
          }
        }
        return {
          ok: true,
          value,
          type: result?.result?.type,
          ...(truncated ? { truncated: true } : {}),
        };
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
          bytes: base64ByteLength(data),
          mime: "application/pdf",
        };
      }
      if (tool === "viewport.set") {
        const width = Number(args.width);
        const height = Number(args.height);
        if (args.reset === true || (width === 0 && height === 0)) {
          await sendCdp(tabId, "Emulation.clearDeviceMetricsOverride");
          await sendCdp(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false }).catch(
            () => {},
          );
          return { ok: true, reset: true };
        }
        if (
          !Number.isFinite(width) ||
          width < 1 ||
          width > 8192 ||
          !Number.isFinite(height) ||
          height < 1 ||
          height > 8192
        ) {
          return {
            ok: false,
            error: "viewport.set requires width and height between 1 and 8192, or reset: true",
          };
        }
        const rawDpr = args.deviceScaleFactor === undefined ? 1 : Number(args.deviceScaleFactor);
        if (!Number.isFinite(rawDpr) || rawDpr < 0.25 || rawDpr > 8) {
          return {
            ok: false,
            error: "viewport.set deviceScaleFactor must be between 0.25 and 8",
          };
        }
        const mobile = Boolean(args.mobile);
        await sendCdp(tabId, "Emulation.setDeviceMetricsOverride", {
          width: Math.round(width),
          height: Math.round(height),
          deviceScaleFactor: rawDpr,
          mobile,
        });
        await sendCdp(
          tabId,
          "Emulation.setTouchEmulationEnabled",
          mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
        ).catch(() => {});
        return {
          ok: true,
          width: Math.round(width),
          height: Math.round(height),
          deviceScaleFactor: rawDpr,
          ...(mobile ? { mobile: true } : {}),
        };
      }
      if (tool === "screenshot" && args.fullPage) {
        if (args.format !== undefined && args.format !== "png" && args.format !== "jpeg") {
          return {
            ok: false,
            error: `Unsupported screenshot format "${String(args.format)}". Use "png" or "jpeg".`,
          };
        }
        if (args.quality !== undefined) {
          const rawQ = Number(args.quality);
          if (!Number.isFinite(rawQ) || rawQ < 1 || rawQ > 100) {
            return { ok: false, error: "screenshot quality must be between 1 and 100" };
          }
        }
        const format = args.format === "jpeg" ? "jpeg" : "png";
        const quality =
          format === "jpeg"
            ? Math.round(args.quality === undefined ? 80 : Number(args.quality))
            : undefined;
        const checkGuard = beginCaptureGuard(tabId, scope);
        const metrics = (await sendCdp(tabId, "Page.getLayoutMetrics")) as {
          cssContentSize?: { width: number; height: number };
          contentSize?: { width: number; height: number };
        };
        const size = metrics.cssContentSize ?? metrics.contentSize ?? { width: 1280, height: 800 };
        const result = (await sendCdp(tabId, "Page.captureScreenshot", {
          format,
          ...(quality !== undefined ? { quality } : {}),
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
          bytes: base64ByteLength(data),
          mime,
          width: Math.round(size.width),
          height: Math.round(size.height),
        };
      }
      return { ok: false, error: `Unsupported Advanced tool: ${tool}` };
    };

    const detachTab = (tabId: number) =>
      Effect.gen(function* () {
        tabDetachEpoch.set(tabId, (tabDetachEpoch.get(tabId) ?? 0) + 1);
        tabNavEpoch.set(tabId, (tabNavEpoch.get(tabId) ?? 0) + 1);
        const wasAttached = attachedTabs.delete(tabId);
        dialogWaiters.delete(tabId);
        clearBuffers(tabId);
        if (wasAttached) yield* Effect.promise(() => letGo(tabId));
      });

    const detachAll = Effect.gen(function* () {
      globalDetachEpoch += 1;
      const tabIds = Array.from(attachedTabs.keys());
      attachedTabs.clear();
      dialogWaiters.clear();
      consoleByTab.clear();
      networkByTab.clear();
      dialogByTab.clear();
      yield* Effect.promise(() => Promise.all(tabIds.map(letGo)));
    });

    const raceDialogPromise = async <T>(
      tabId: number,
      work: Promise<T>,
    ): Promise<
      | { readonly kind: "value"; readonly value: T }
      | { readonly kind: "dialog"; readonly dialog: DialogRecord }
    > => {
      const existing = dialogByTab.get(tabId);
      if (existing) {
        work.catch(() => {});
        return { kind: "dialog", dialog: existing };
      }
      let notifyDialog: ((dialog: DialogRecord) => void) | undefined;
      const dialogRace = new Promise<{ readonly kind: "dialog"; readonly dialog: DialogRecord }>(
        (resolve) => {
          notifyDialog = (dialog) => resolve({ kind: "dialog", dialog });
          const set = dialogWaiters.get(tabId) ?? new Set();
          set.add(notifyDialog);
          dialogWaiters.set(tabId, set);
        },
      );
      const settled = work.then((value) => ({ kind: "value" as const, value }));
      settled.catch(() => {});
      try {
        return await Promise.race([settled, dialogRace]);
      } finally {
        if (notifyDialog) {
          const set = dialogWaiters.get(tabId);
          if (set) {
            set.delete(notifyDialog);
            if (set.size === 0) dialogWaiters.delete(tabId);
          }
        }
      }
    };

    /** An abort ends the wait. The work goes on, and its failure is no longer anyone's concern. */
    const untilAborted = async <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => {
      let stop = () => {};
      const aborted = new Promise<never>((_resolve, reject) => {
        stop = () => reject(new Error("The gesture was interrupted"));
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
      try {
        return await Promise.race([work, aborted]);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    };

    /** A dialog, or null once the page took the event. An abort ends the wait for either. */
    const sendMouse = async (
      tabId: number,
      params: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<DialogRecord | null> => {
      signal.throwIfAborted();
      const sent = await untilAborted(
        raceDialogPromise(tabId, sendCdp(tabId, "Input.dispatchMouseEvent", params)),
        signal,
      );
      return sent.kind === "dialog" ? sent.dialog : null;
    };

    /**
     * Presses, runs `whileHeld`, and lets go where the pointer then is. Every way out of here has
     * tried to release the button, so the page is not left with one held down.
     */
    const withButtonHeld = async (
      tabId: number,
      press: { readonly at: Point; readonly button: MouseButton; readonly clickCount: number },
      signal: AbortSignal,
      whileHeld: (
        moveTo: (at: Point) => Promise<DialogRecord | null>,
      ) => Promise<DialogRecord | null>,
    ): Promise<DialogRecord | null> => {
      const { button, clickCount } = press;
      let at = press.at;
      let pressed = false;
      let released = false;
      let releasing = null as Promise<unknown> | null;
      const event = (type: string, buttons: number) => ({ type, ...at, button, buttons });
      const release = () => {
        releasing = sendCdp(tabId, "Input.dispatchMouseEvent", {
          ...event("mouseReleased", 0),
          clickCount,
        }).then(() => {
          released = true;
        });
        return releasing;
      };
      try {
        signal.throwIfAborted();
        // Counted before Chrome answers: a dialog can hold the answer back after the press.
        pressed = true;
        const opened = await sendMouse(
          tabId,
          { ...event("mousePressed", BUTTON_BITS[button]), clickCount },
          signal,
        );
        if (opened) return opened;
        const interrupted = await whileHeld((to) => {
          at = to;
          return sendMouse(tabId, event("mouseMoved", BUTTON_BITS[button]), signal);
        });
        if (interrupted) return interrupted;
        const settled = await untilAborted(raceDialogPromise(tabId, release()), signal);
        return settled.kind === "dialog" ? settled.dialog : null;
      } finally {
        if (pressed && !released) {
          // A release that is still on its way is waited for; only a failed one is repeated, and
          // never after the wait, when the button may already be down for another gesture.
          let waiting = true;
          await settleWithin(
            releasing ? releasing.catch(() => (waiting ? release() : undefined)) : release(),
            RELEASE_TIMEOUT_MS,
          );
          waiting = false;
        }
      }
    };

    const clickAt = async (
      tabId: number,
      click: { readonly at: Point; readonly button: MouseButton; readonly clicks: number },
      signal: AbortSignal,
    ): Promise<DialogRecord | null> => {
      const { at, button, clicks } = click;
      let dialog = await sendMouse(tabId, { type: "mouseMoved", ...at, button: "none" }, signal);
      for (let clickCount = 1; !dialog && clickCount <= clicks; clickCount += 1) {
        dialog = await withButtonHeld(tabId, { at, button, clickCount }, signal, async () => null);
      }
      return dialog;
    };

    const dispatchMouseImpl = async (
      tabId: number,
      kind: "click" | "dblclick" | "hover",
      x: number,
      y: number,
      scope: CdpAccessScope,
      signal: AbortSignal,
    ): Promise<{ readonly dialog?: OpenDialogInfo | undefined }> => {
      await ensureDebugger(tabId, scope);
      const clicks = { hover: 0, click: 1, dblclick: 2 }[kind];
      const dialog = await clickAt(tabId, { at: { x, y }, button: "left", clicks }, signal);
      return dialog ? { dialog } : {};
    };

    const dispatchGestureImpl = async (
      tabId: number,
      gesture: PointerGesture,
      scope: CdpAccessScope,
      signal: AbortSignal,
    ): Promise<{ readonly dialog?: OpenDialogInfo | undefined }> => {
      await ensureDebugger(tabId, scope);
      if (gesture.kind === "click") {
        const dialog = await clickAt(tabId, gesture, signal);
        return dialog ? { dialog } : {};
      }
      const { from, to } = gesture;
      const dialog =
        (await sendMouse(tabId, { type: "mouseMoved", ...from, button: "none" }, signal)) ??
        (await withButtonHeld(
          tabId,
          { at: from, button: "left", clickCount: 1 },
          signal,
          async (moveTo) => {
            for (let step = 1; step <= DRAG_STEPS; step += 1) {
              const part = step / DRAG_STEPS;
              const opened = await moveTo({
                x: Math.round(from.x + (to.x - from.x) * part),
                y: Math.round(from.y + (to.y - from.y) * part),
              });
              if (opened) return opened;
            }
            return null;
          },
        ));
      return dialog ? { dialog } : {};
    };

    /** On interruption, waits for a gesture to let go of its button, but not for ever. */
    const gestureEffect = <T>(run: (signal: AbortSignal) => Promise<T>) =>
      Effect.suspend(() => {
        const controller = new AbortController();
        const running = run(controller.signal);
        return Effect.tryPromise({
          try: () => running,
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.promise(() => {
              controller.abort();
              return settleWithin(running, 2 * RELEASE_TIMEOUT_MS);
            }),
          ),
        );
      });

    const dispatchKeyImpl = async (
      tabId: number,
      key: string,
      modifiers: readonly string[] = [],
      scope: CdpAccessScope = {},
    ): Promise<{ readonly dialog?: OpenDialogInfo | undefined }> => {
      await ensureDebugger(tabId, scope);
      const modBits = cdpModifierBits(modifiers);
      const named = NAMED_KEYS[key];
      const hasCommandMod = (modBits & (1 | 2 | 4)) !== 0;
      const isPrintable = !named && key.length === 1;
      const code =
        named?.code ?? (isPrintable && /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key);
      const windowsVirtualKeyCode =
        named?.keyCode ?? (isPrintable ? key.toUpperCase().charCodeAt(0) : 0);
      const text = hasCommandMod ? undefined : (named?.text ?? (isPrintable ? key : undefined));
      const commands = hasCommandMod && key.toLowerCase() === "a" ? ["selectAll"] : undefined;

      const down = await raceDialogPromise(
        tabId,
        sendCdp(tabId, "Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown",
          key,
          code,
          modifiers: modBits,
          ...(windowsVirtualKeyCode > 0
            ? { windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode }
            : {}),
          ...(text !== undefined ? { text, unmodifiedText: text } : {}),
          ...(commands ? { commands } : {}),
        }),
      );
      if (down.kind === "dialog") return { dialog: down.dialog };

      const up = await raceDialogPromise(
        tabId,
        sendCdp(tabId, "Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          code,
          modifiers: modBits,
          ...(windowsVirtualKeyCode > 0
            ? { windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode }
            : {}),
        }),
      );
      if (up.kind === "dialog") return { dialog: up.dialog };
      return {};
    };

    return {
      runCdpTool: (tool, tabId, args, scope) =>
        Effect.tryPromise({
          try: () => execute(tool, tabId, args, scope),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      dispatchMouse: (tabId, kind, x, y, scope) =>
        gestureEffect((signal) => dispatchMouseImpl(tabId, kind, x, y, scope ?? {}, signal)),
      dispatchGesture: (tabId, gesture, scope) =>
        gestureEffect((signal) => dispatchGestureImpl(tabId, gesture, scope ?? {}, signal)),
      dispatchKey: (tabId, key, modifiers, scope) =>
        Effect.tryPromise({
          try: () => dispatchKeyImpl(tabId, key, modifiers, scope),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      ensureAttached: (tabId, scope) =>
        Effect.tryPromise({
          try: () => ensureDebugger(tabId, scope),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      raceDialog: (tabId, run) =>
        Effect.tryPromise({
          try: () => raceDialogPromise(tabId, run()),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      getOpenDialog: (tabId) => dialogByTab.get(tabId),
      detachAll: () => detachAll,
      detachTab,
      hasAttachedTab: (tabId) => attachedTabs.has(tabId),
    };
  }),
);

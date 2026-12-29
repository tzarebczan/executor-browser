import { Effect, Layer } from "effect";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { BROWSER_TOOL_NAMES } from "../src/contracts/protocol.ts";
import { BrowserTools, BrowserToolsLive } from "../src/implementation/browser-tools.ts";
import { CdpTools } from "../src/implementation/cdp-tools.ts";
import { inspectFrame } from "../src/implementation/cua-tools.ts";
import { SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { makeMemoryStorageLayer } from "./helpers.ts";

interface FakeTab {
  id: number;
  groupId: number;
  windowId: number;
  url: string;
  active: boolean;
  status?: string;
}

interface FakeDownloadItem {
  id: number;
  url: string;
  finalUrl?: string;
  filename: string;
  state: string;
  danger: string;
  startTime: string;
  endTime?: string;
  bytesReceived: number;
  totalBytes: number;
}

const state: {
  groupId: number | null;
  store: Record<string, unknown>;
  tabs: Map<number, FakeTab>;
  tabListeners: Set<(id: number, info: { status?: string; url?: string }) => void>;
  pendingCreate: ((tab: FakeTab) => void) | null;
  executeScript: (options: {
    func: (...args: unknown[]) => unknown;
    args: unknown[];
  }) => Array<{ frameId?: number; result: unknown }>;
  mouseCalls: Array<{ action: string; x: number; y: number }>;
  keyCalls: string[];
  captureDataUrl: string;
  onCapture: (() => void) | null;
  downloads: FakeDownloadItem[];
  topFrame: Record<string, unknown>;
} = {
  groupId: 11,
  store: {},
  tabs: new Map(),
  tabListeners: new Set(),
  pendingCreate: null,
  executeScript: () => {
    throw new Error("unexpected script execution");
  },
  mouseCalls: [],
  keyCalls: [],
  captureDataUrl: "data:image/jpeg;base64,full-image-data",
  onCapture: null,
  downloads: [],
  topFrame: {},
};

const topFrame = {
  top: true,
  origin: "https://example.test",
  childFrames: 0,
  password: false,
  viewport: { width: 800, height: 600, scale: 1 },
  onFrame: [],
  focusInFrame: false,
};

function installFakeChrome() {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    tabGroups: {
      async query({ title }: { title: string }) {
        return state.groupId != null && title === "Executor"
          ? [{ id: state.groupId, title: "Executor" }]
          : [];
      },
      async get(groupId: number) {
        if (groupId !== state.groupId) throw new Error("missing group");
        return { id: groupId, title: "Executor" };
      },
      async update() {},
    },
    tabs: {
      async query(filter?: { active?: boolean; windowId?: number }) {
        return [...state.tabs.values()].filter((tab) => {
          if (filter?.active !== undefined && tab.active !== filter.active) return false;
          if (filter?.windowId !== undefined && tab.windowId !== filter.windowId) return false;
          return true;
        });
      },
      async get(tabId: number) {
        const tab = state.tabs.get(tabId);
        if (!tab) throw new Error("missing tab");
        return tab;
      },
      async group() {
        return state.groupId ?? 11;
      },
      async create({ active }: { active: boolean }) {
        const tab: FakeTab = {
          id: 20,
          groupId: -1,
          windowId: 1,
          url: "",
          status: "loading",
          active,
        };
        state.tabs.set(tab.id, tab);
        state.pendingCreate?.(tab);
        return tab;
      },
      async update(tabId: number, patch: Partial<FakeTab>) {
        const tab = state.tabs.get(tabId);
        if (tab) {
          if (patch.active) {
            for (const other of state.tabs.values()) {
              if (other.windowId === tab.windowId) other.active = false;
            }
          }
          Object.assign(tab, patch);
        }
        return tab;
      },
      async remove(tabId: number) {
        state.tabs.delete(tabId);
      },
      async captureVisibleTab() {
        state.onCapture?.();
        return state.captureDataUrl;
      },
      onUpdated: {
        addListener(fn: (id: number, info: { status?: string; url?: string }) => void) {
          state.tabListeners.add(fn);
        },
        removeListener(fn: (id: number, info: { status?: string; url?: string }) => void) {
          state.tabListeners.delete(fn);
        },
      },
    },
    downloads: {
      async search() {
        return state.downloads;
      },
    },
    scripting: {
      async executeScript(options: { func: (...args: unknown[]) => unknown; args: unknown[] }) {
        if ((options.func as unknown) === inspectFrame) {
          return [{ frameId: 0, result: { ...topFrame, ...state.topFrame } }];
        }
        return state.executeScript(options);
      },
    },
  };
}

function makeToolsLayer() {
  const storageLayer = makeMemoryStorageLayer(state.store);
  const settingsLayer = SettingsStoreLive.pipe(Layer.provideMerge(storageLayer));
  const cdpLayer = Layer.succeed(CdpTools, {
    runCdpTool: () => Effect.succeed({ ok: true }),
    dispatchMouse: (_tabId, action, x, y) =>
      Effect.sync(() => {
        state.mouseCalls.push({ action, x, y });
        return {};
      }),
    dispatchGesture: () => Effect.succeed({}),
    dispatchKey: (_tabId, key) =>
      Effect.sync(() => {
        state.keyCalls.push(key);
        return {};
      }),
    ensureAttached: () => Effect.void,
    raceDialog: (_id, run) =>
      Effect.tryPromise({
        try: async () => ({ kind: "value" as const, value: await run() }),
        catch: (e) => (e instanceof Error ? e : new Error(String(e))),
      }),
    getOpenDialog: () => undefined,
    detachAll: () => Effect.void,
    detachTab: () => Effect.void,
    hasAttachedTab: () => false,
  });
  return BrowserToolsLive.pipe(Layer.provideMerge(Layer.mergeAll(settingsLayer, cdpLayer)));
}

async function runTool(tool: string, args: Record<string, unknown> = {}) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const tools = yield* BrowserTools;
      return yield* tools.runBrowserTool(tool, args);
    }).pipe(Effect.provide(makeToolsLayer())),
  );
}

function completeNavigation(tabId: number, url: string) {
  const tab = state.tabs.get(tabId);
  if (tab) Object.assign(tab, { url, status: "complete" });
  for (const listener of state.tabListeners) listener(tabId, { status: "loading", url });
  for (const listener of state.tabListeners) listener(tabId, { status: "complete" });
}

async function withDom(html: string, run: (win: import("happy-dom").Window) => Promise<void>) {
  const { Window } = await import("happy-dom");
  const win = new Window({ url: "https://example.test" });
  state.tabs.get(1)!.url = win.location.href;
  win.document.body.innerHTML = html;
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const globals: Record<string, unknown> = {
    document: win.document,
    location: win.location,
    Element: win.Element,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    PointerEvent: win.PointerEvent,
    KeyboardEvent: win.KeyboardEvent,
    CSS: win.CSS,
    getComputedStyle: win.getComputedStyle.bind(win),
    __executorSnapshots: undefined,
  };
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  for (const element of win.document.querySelectorAll("*")) {
    element.getBoundingClientRect = () => new win.DOMRect(10, 10, 100, 30);
    (element as unknown as HTMLElement).scrollIntoView = () => {};
  }
  state.executeScript = ({ func, args }) => [{ frameId: 0, result: func(...args) }];
  try {
    await run(win);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await win.happyDOM.close();
  }
}

function enableNativeInput() {
  (chrome as { debugger?: unknown }).debugger = { attach: async () => {} };
  state.store.settings = { groupTitle: "Executor", cdpMode: "always" };
}

beforeEach(() => {
  installFakeChrome();
  state.groupId = 11;
  state.store = {
    executorAgentGroupId: 11,
    executorAgentGroupMigrated: true,
    settings: { groupTitle: "Executor" },
  };
  state.tabs = new Map([
    [1, { id: 1, groupId: 11, windowId: 1, url: "https://example.test", active: true }],
    [7, { id: 7, groupId: 99, windowId: 1, url: "https://private.test", active: false }],
  ]);
  state.tabListeners = new Set();
  state.pendingCreate = null;
  state.mouseCalls = [];
  state.keyCalls = [];
  state.onCapture = null;
  state.downloads = [];
  state.topFrame = {};
  state.executeScript = () => {
    throw new Error("unexpected script execution");
  };
});

describe("browser-tools", () => {
  test("offers no tool that starts a control session", async () => {
    expect(BROWSER_TOOL_NAMES.some((name) => /session[._]start/i.test(name))).toBe(false);
    const result = await runTool("session.start", {});
    expect(result.ok).toBe(false);
  });

  test("reports and ends a control session even while access is paused", async () => {
    state.store.settings = { groupTitle: "Executor", accessMode: "full" };

    const status = await runTool("session.status", {});
    expect(status.ok).toBe(true);
    expect(status.mode).toBe("full");
    expect(status.sessionActive).toBe(false);

    const stopped = await runTool("session.stop", {});
    expect(stopped).toEqual({ ok: true, stopped: true });
  });

  test("opening a tab reports where it landed, not an empty URL, and cleans up its listener", async () => {
    state.pendingCreate = (tab) => {
      setTimeout(() => completeNavigation(tab.id, "https://example.test/landed"), 10);
    };

    const result = await runTool("tabs.open", { url: "https://example.test/landed" });
    expect(result.ok).toBe(true);
    expect((result.tab as { url: string }).url).toBe("https://example.test/landed");
    expect(state.tabListeners.size).toBe(0);
  });

  test("a click that navigates reports the new URL and retires the old snapshot", async () => {
    state.executeScript = () => {
      setTimeout(() => completeNavigation(1, "https://example.test/next"), 10);
      return [{ result: { ok: true, tag: "a", text: "Learn more" } }];
    };

    const result = await runTool("click", { tabId: 1, selector: "a" });
    expect(result.ok).toBe(true);
    expect(result.navigated).toBe(true);
    expect(result.url).toBe("https://example.test/next");
  });

  test("a click that does not navigate returns promptly and says so", async () => {
    state.executeScript = () => [{ result: { ok: true, tag: "button", text: "Menu" } }];
    const started = Date.now();
    const result = await runTool("click", { tabId: 1, selector: "button" });
    expect(result.ok).toBe(true);
    expect(result.navigated).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("rejects an explicit tab outside the extension-owned group", async () => {
    const result = await runTool("snapshot", { tabId: 7 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("TAB_OUTSIDE_EXECUTOR_GROUP");
  });

  test("does not fall back to a personal active tab when no owned group exists", async () => {
    delete state.store.executorAgentGroupId;
    const result = await runTool("snapshot", {});
    expect(result.ok).toBe(false);
  });

  test("enforces the site allowlist when no tabId is supplied", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "limited",
      allowedHosts: ["example.com"],
    };
    state.tabs = new Map([
      [1, { id: 1, groupId: 11, windowId: 1, url: "https://out-of-scope.test/s", active: true }],
    ]);

    for (const [tool, args] of [
      ["snapshot", {}],
      ["click", { selector: "body" }],
      ["type", { text: "x", selector: "input" }],
      ["screenshot", {}],
    ] as const) {
      const result = await runTool(tool, args);
      expect(result.ok, tool).toBe(false);
      expect(result.code, tool).toBe("HOST_NOT_IN_ALLOWLIST");
    }
  });

  test("a refusal names the host but never the forbidden URL", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "limited",
      allowedHosts: ["example.com"],
    };
    state.tabs = new Map([
      [
        1,
        {
          id: 1,
          groupId: 11,
          windowId: 1,
          url: "https://bank.test/oauth/callback?code=SUPERSECRET&state=x",
          active: true,
        },
      ],
    ]);

    const result = await runTool("snapshot", {});
    expect(result.ok).toBe(false);
    expect(result.code).toBe("HOST_NOT_IN_ALLOWLIST");
    expect(String(result.error)).not.toContain("SUPERSECRET");
    expect(String(result.error)).not.toContain("oauth/callback");
    expect(String(result.error)).toContain("bank.test");
  });

  test("allows the implicit active tab when it is inside the allowlist", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "limited",
      allowedHosts: ["example.test"],
    };
    state.tabs = new Map([
      [1, { id: 1, groupId: 11, windowId: 1, url: "https://app.example.test/ok", active: true }],
    ]);
    state.executeScript = () => [
      { frameId: 0, result: { url: "https://app.example.test/ok", title: "ok", nodes: [] } },
    ];

    const result = await runTool("snapshot", {});
    expect(result.ok).toBe(true);
  });

  test("migrates one existing legacy Executor group to owned storage", async () => {
    delete state.store.executorAgentGroupId;
    state.store.executorAgentGroupMigrated = false;

    const result = await runTool("tabs.list", {});
    expect(result.ok).toBe(true);
    expect((result.tabs as unknown[]).length).toBe(1);
    expect(state.store.executorAgentGroupId).toBe(11);
    expect(state.store.executorAgentGroupMigrated).toBe(true);
  });

  test("a new installation never takes over a group that is there already", async () => {
    delete state.store.executorAgentGroupId;
    delete state.store.settings;
    state.store.executorAgentGroupMigrated = false;
    const query = vi.spyOn(chrome.tabGroups, "query");
    const result = await runTool("tabs.list", {});
    expect(result.tabs).toEqual([]);
    expect(query).not.toHaveBeenCalled();
    expect(state.store.executorAgentGroupId).toBeUndefined();
  });

  test("submits a form exactly once", async () => {
    let requestSubmitCalls = 0;
    let submitCalls = 0;
    const form = {
      requestSubmit() {
        requestSubmitCalls += 1;
      },
      submit() {
        submitCalls += 1;
      },
    };
    const element = {
      value: "",
      isContentEditable: false,
      tagName: "INPUT",
      focus() {},
      dispatchEvent() {},
      closest(selector: string) {
        return selector === "form" ? form : null;
      },
    };
    (globalThis as unknown as { location: unknown }).location = {
      href: "https://example.test",
    };
    (globalThis as unknown as { document: unknown }).document = {
      activeElement: element,
      body: {},
      querySelector() {
        return element;
      },
    };
    (globalThis as unknown as { Event: unknown }).Event = class {};
    (globalThis as unknown as { KeyboardEvent: unknown }).KeyboardEvent = class {};
    state.executeScript = ({ func, args }) => [{ result: func(...args) }];

    const result = await runTool("type", {
      tabId: 1,
      selector: "#query",
      text: "executor",
      submit: true,
    });
    expect(result.ok).toBe(true);
    expect(requestSubmitCalls).toBe(1);
    expect(submitCalls).toBe(0);
  });

  test("uses the element captured by snapshot for node-index clicks and clears it on navigate", async () => {
    let call = 0;
    let clicks = 0;
    const element = {
      tagName: "BUTTON",
      innerText: "Save",
      isConnected: true,
      ownerDocument: {},
      scrollIntoView() {},
      focus() {},
      click() {
        clicks += 1;
      },
    };
    const document = {
      querySelector() {
        throw new Error("nodeIndex must not query a replacement selector");
      },
      elementFromPoint() {
        return element;
      },
    };
    element.ownerDocument = document;
    const layer = makeToolsLayer();

    await Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* BrowserTools;
        state.executeScript = ({ func, args }) => {
          call += 1;
          if (call === 1) {
            const snapshotId = (args[0] as { snapshotId: number }).snapshotId;
            Object.defineProperty(globalThis, "__executorSnapshots", {
              value: new Map([[snapshotId, [element]]]),
              configurable: true,
              writable: true,
            });
            return [
              {
                frameId: 0,
                result: { url: "https://example.test", nodes: [{ selector: "#save", x: 4, y: 5 }] },
              },
            ];
          }
          (globalThis as unknown as { location: unknown }).location = {
            href: "https://example.test",
          };
          (globalThis as unknown as { document: unknown }).document = document;
          return [{ result: func(...args) }];
        };

        yield* tools.runBrowserTool("snapshot", { tabId: 1 });
        const clicked = yield* tools.runBrowserTool("click", { tabId: 1, nodeIndex: 0 });
        expect(clicked.ok).toBe(true);
        expect(clicks).toBe(1);

        yield* tools.runBrowserTool("navigate", { tabId: 1, url: "https://example.test/next" });
        const tab = state.tabs.get(1);
        if (tab) tab.url = "https://example.test/next";
        state.executeScript = () => {
          throw new Error("should not execute after expired handle");
        };
        const stale = yield* tools.runBrowserTool("click", { tabId: 1, nodeIndex: 0 });
        expect(stale.ok).toBe(false);
        expect(String(stale.error)).toMatch(/Snapshot handle expired/i);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("returns the complete screenshot data URL", async () => {
    const result = await runTool("screenshot", { tabId: 1 });
    expect(result.ok).toBe(true);
    expect(result.dataUrl).toBe(state.captureDataUrl);
  });

  test("takes no screenshot when a frame is missing from the check", async () => {
    state.topFrame = { childFrames: 1 };
    let captured = false;
    state.onCapture = () => {
      captured = true;
    };
    const result = await runTool("screenshot", { tabId: 1 });
    expect(result).toMatchObject({ ok: false, code: "SCREENSHOT_BLOCKED" });
    expect(captured).toBe(false);
  });

  test("every tool refuses a protected server, whichever setting names it", async () => {
    const url = "https://tank.example/settings";
    state.tabs.get(1)!.url = url;
    for (const named of [
      { executorUrl: "https://tank.example" },
      { knownExecutorUrls: ["https://tank.example"] },
      { protectedExecutorOrigins: ["https://tank.example"] },
    ]) {
      state.store.settings = { groupTitle: "Executor", ...named };
      for (const tool of ["snapshot", "click", "type", "find", "screenshot"]) {
        const result = await runTool(tool, { tabId: 1, selector: "a", text: "x" });
        expect(result, `${tool} ${JSON.stringify(named)}`).toMatchObject({
          ok: false,
          code: "HOST_NOT_IN_ALLOWLIST",
        });
      }
      expect(await runTool("navigate", { url })).toMatchObject({ code: "HOST_NOT_IN_ALLOWLIST" });
      expect((await runTool("tabs.list")).tabs).toEqual([]);
    }
  });

  test("discards screenshot pixels if a personal tab becomes active during capture", async () => {
    state.onCapture = () => {
      const owned = state.tabs.get(1);
      const personal = state.tabs.get(7);
      if (owned) owned.active = false;
      if (personal) personal.active = true;
    };

    const result = await runTool("screenshot", { tabId: 1 });
    expect(result.ok).toBe(false);
    expect(result.dataUrl).toBeUndefined();
    expect(result.code).toBe("TAB_OUTSIDE_EXECUTOR_GROUP");
  });

  test("downloads.list refuses profile-wide history in Limited mode without an allowlist and filters when allowlisted", async () => {
    state.downloads = [
      {
        id: 1,
        url: "https://allowed.example/report.pdf?token=secret",
        finalUrl: "https://allowed.example/report.pdf",
        filename: "/tmp/report.pdf",
        state: "complete",
        danger: "safe",
        startTime: "2026-01-01T00:00:00Z",
        bytesReceived: 100,
        totalBytes: 100,
      },
      {
        id: 2,
        url: "https://bank.example/statement.pdf",
        finalUrl: "https://bank.example/statement.pdf",
        filename: "/tmp/statement.pdf",
        state: "complete",
        danger: "safe",
        startTime: "2026-01-01T00:00:00Z",
        bytesReceived: 200,
        totalBytes: 200,
      },
    ];

    const blocked = await runTool("downloads.list", {});
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("TAB_OUTSIDE_EXECUTOR_GROUP");

    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "limited",
      allowedHosts: ["allowed.example"],
    };
    const scoped = await runTool("downloads.list", {});
    expect(scoped.ok).toBe(true);
    const downloads = scoped.downloads as Array<{ id: string; url: string }>;
    expect(downloads).toHaveLength(1);
    expect(downloads[0]?.id).toBe("1");
    expect(downloads[0]?.url).not.toContain("secret");

    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "full",
      fullAccess: "always",
    };
    const full = await runTool("downloads.list", {});
    expect(full.ok).toBe(true);
    expect((full.downloads as unknown[]).length).toBe(2);
  });

  test("type rejects restricted chrome URLs", async () => {
    state.tabs.set(1, {
      id: 1,
      groupId: 11,
      windowId: 1,
      url: "chrome://settings",
      active: true,
    });
    const result = await runTool("type", { tabId: 1, text: "x" });
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/Restricted/i);
  });

  test("navigate rejects configured Executor origin", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      executorUrl: "https://executor.internal:8445",
      accessMode: "full",
      fullAccess: "always",
    };
    const result = await runTool("navigate", {
      tabId: 1,
      url: "https://executor.internal:8445/acme/tokens",
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("HOST_NOT_IN_ALLOWLIST");
  });

  test("downloads.list strips directory path and returns basename only", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "full",
      fullAccess: "always",
    };
    state.downloads = [
      {
        id: 10,
        url: "https://allowed.example/invoice.pdf",
        finalUrl: "https://allowed.example/invoice.pdf",
        filename: "/Users/alice/Downloads/invoice.pdf",
        state: "complete",
        danger: "safe",
        startTime: "2026-01-01T00:00:00Z",
        bytesReceived: 100,
        totalBytes: 100,
      },
    ];
    const result = await runTool("downloads.list", {});
    expect(result.ok).toBe(true);
    const downloads = result.downloads as Array<{ filename: string }>;
    expect(downloads[0]?.filename).toBe("invoice.pdf");
  });

  test("click redacts out-of-scope redirect URL instead of leaking path and query", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "limited",
      allowedHosts: ["example.test"],
    };
    state.executeScript = () => {
      setTimeout(
        () => completeNavigation(1, "https://bank.test/oauth/callback?code=TOPSECRET"),
        10,
      );
      return [{ result: { ok: true, tag: "a", text: "Sign in" } }];
    };
    const result = await runTool("click", { tabId: 1, selector: "a" });
    expect(result.ok).toBe(true);
    expect(result.navigated).toBe(true);
    expect(result.url).toBe("restricted://bank.test");
    expect(String(result.url)).not.toContain("TOPSECRET");
  });

  test("tabs.list filters out Executor dashboard tabs", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      executorUrl: "https://executor.internal:8445",
      accessMode: "full",
      fullAccess: "always",
    };
    state.tabs = new Map([
      [1, { id: 1, groupId: 11, windowId: 1, url: "https://example.test/page", active: true }],
      [
        2,
        {
          id: 2,
          groupId: 11,
          windowId: 1,
          url: "https://executor.internal:8445/org/acme/browsers",
          title: "Browsers — Executor",
          active: false,
        },
      ],
    ]);
    const result = await runTool("tabs.list", {});
    expect(result.ok).toBe(true);
    const tabs = result.tabs as Array<{ id: number; url: string }>;
    expect(tabs.map((tab) => tab.id)).toEqual([1]);
  });

  test("click refuses to act inside an iframe pointing at the Executor origin", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      executorUrl: "http://127.0.0.1:4788",
      accessMode: "limited",
      allowedHosts: [],
    };
    let clicked = false;
    state.executeScript = ({ func, args }) => {
      (globalThis as unknown as { location: unknown }).location = {
        href: "http://localhost:4788/org/acme/approvals",
      };
      (globalThis as unknown as { document: unknown }).document = {
        querySelector() {
          clicked = true;
          return {
            tagName: "BUTTON",
            innerText: "Approve",
            scrollIntoView() {},
            focus() {},
            click() {},
          };
        },
        elementFromPoint() {
          return null;
        },
      };
      return [{ result: func(...args) }];
    };

    const result = await runTool("click", { tabId: 1, frameId: 2, selector: "button" });
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/restricted frame/i);
    expect(clicked).toBe(false);
  });

  test("type refuses to write inside a restricted Executor-origin document", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      executorUrl: "http://127.0.0.1:4788",
      accessMode: "limited",
      allowedHosts: [],
    };
    let wrote = false;
    state.executeScript = ({ func, args }) => {
      (globalThis as unknown as { location: unknown }).location = {
        href: "http://app.localhost:4788/tokens",
      };
      (globalThis as unknown as { document: unknown }).document = {
        querySelector() {
          wrote = true;
          return { tagName: "INPUT", value: "", focus() {}, dispatchEvent() {} };
        },
      };
      return [{ result: func(...args) }];
    };

    const result = await runTool("type", { tabId: 1, selector: "input", text: "secret" });
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/restricted frame/i);
    expect(wrote).toBe(false);
  });

  test("click refuses non-zero frameId when a site allowlist is active instead of hitting top frame", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "limited",
      allowedHosts: ["example.test"],
    };
    const result = await runTool("click", { tabId: 1, frameId: 3, selector: "button" });
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/Frames are unavailable/i);
  });

  test("find evaluates real CSS selectors in-page instead of requiring synthesized snapshot selectors", async () => {
    state.executeScript = ({ func, args }) => {
      (globalThis as unknown as { location: unknown }).location = {
        href: "https://example.test/form",
      };
      (globalThis as unknown as { document: unknown }).document = {
        querySelectorAll(sel: string) {
          if (sel !== "button.submit") return [];
          return [
            {
              tagName: "BUTTON",
              innerText: "Submit order",
              getAttribute: () => null,
              getBoundingClientRect: () => ({ x: 10, y: 20, width: 80, height: 30 }),
            },
          ];
        },
      };
      return [{ frameId: 0, result: func(...args) }];
    };

    const found = await runTool("find", { tabId: 1, selector: "button.submit" });
    expect(found.ok).toBe(true);
    const matches = found.matches as Array<{ tag: string; text: string }>;
    expect(matches).toHaveLength(1);
    expect(matches[0]?.text).toBe("Submit order");
  });

  test("type refuses non-editable targets like div, select, button, and checkbox", async () => {
    (globalThis as unknown as { location: unknown }).location = {
      href: "https://example.test/form",
    };
    (globalThis as unknown as { Event: unknown }).Event = class {};
    for (const bad of [
      { tagName: "DIV", isContentEditable: false },
      { tagName: "SELECT", value: "a", isContentEditable: false },
      { tagName: "BUTTON", value: "go", isContentEditable: false },
      { tagName: "INPUT", type: "checkbox", value: "on", isContentEditable: false },
    ]) {
      (globalThis as unknown as { document: unknown }).document = {
        activeElement: bad,
        body: {},
        documentElement: {},
        querySelector: () => bad,
      };
      state.executeScript = ({ func, args }) => [{ result: func(...args) }];
      const result = await runTool("type", { tabId: 1, selector: "#target", text: "hello" });
      expect(result.ok, bad.tagName).toBe(false);
      expect(String(result.error)).toMatch(/not editable/i);
    }
  });

  test("scroll treats x/y purely as offsets and never injects handle coordinates for nodeIndex", async () => {
    let elementFromPointCalls = 0;
    const scrollToCalls: Array<{ left: number; top: number }> = [];
    const scrollByCalls: Array<{ left: number; top: number }> = [];
    const container = {
      tagName: "DIV",
      isConnected: true,
      ownerDocument: {} as unknown,
      scrollTo(opts: { left: number; top: number }) {
        scrollToCalls.push(opts);
      },
      scrollBy(opts: { left: number; top: number }) {
        scrollByCalls.push(opts);
      },
    };
    const scroller = {
      tagName: "HTML",
      scrollTo(opts: { left: number; top: number }) {
        scrollToCalls.push(opts);
      },
      scrollBy(opts: { left: number; top: number }) {
        scrollByCalls.push(opts);
      },
    };
    (globalThis as unknown as { location: unknown }).location = {
      href: "https://example.test",
    };
    (globalThis as unknown as { document: unknown }).document = {
      scrollingElement: scroller,
      querySelector(sel: string) {
        return sel === "#list" ? container : null;
      },
      elementFromPoint() {
        elementFromPointCalls += 1;
        return container;
      },
    };

    const layer = makeToolsLayer();
    await Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* BrowserTools;
        state.executeScript = ({ func, args }) => [{ result: func(...args) }];
        const scrolledPage = yield* tools.runBrowserTool("scroll", { tabId: 1, x: 0, y: 300 });
        expect(scrolledPage.ok).toBe(true);
        expect(elementFromPointCalls).toBe(0);
        expect(scrollToCalls).toEqual([{ left: 0, top: 300, behavior: "instant" }]);

        // Snapshot + scroll by nodeIndex with deltaY should call scrollBy, not scrollTo(handle.x, handle.y).
        state.executeScript = ({ args }) => {
          container.ownerDocument = globalThis.document;
          const snapshotId = (args[0] as { snapshotId: number }).snapshotId;
          Object.defineProperty(globalThis, "__executorSnapshots", {
            value: new Map([[snapshotId, [container]]]),
            configurable: true,
            writable: true,
          });
          return [
            {
              frameId: 0,
              result: { url: "https://example.test", nodes: [{ selector: "#list", x: 50, y: 80 }] },
            },
          ];
        };
        yield* tools.runBrowserTool("snapshot", { tabId: 1 });
        state.executeScript = ({ func, args }) => [{ result: func(...args) }];
        const scrolledNode = yield* tools.runBrowserTool("scroll", {
          tabId: 1,
          nodeIndex: 0,
          deltaY: 200,
        });
        expect(scrolledNode.ok).toBe(true);
        expect(scrollByCalls).toEqual([{ left: 0, top: 200, behavior: "instant" }]);
        expect(scrollToCalls).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("find applies text and role filters to real CSS selector matches in-page", async () => {
    state.executeScript = ({ func, args }) => {
      (globalThis as unknown as { location: unknown }).location = {
        href: "https://example.test/app",
      };
      (globalThis as unknown as { document: unknown }).document = {
        querySelectorAll(sel: string) {
          if (sel !== ".spinner") return [];
          return [
            {
              tagName: "DIV",
              innerText: "Loading data",
              getAttribute: (name: string) => (name === "role" ? "status" : null),
              getBoundingClientRect: () => ({ x: 0, y: 0, width: 40, height: 20 }),
            },
            {
              tagName: "DIV",
              innerText: "Done",
              getAttribute: (name: string) => (name === "role" ? "status" : null),
              getBoundingClientRect: () => ({ x: 0, y: 30, width: 40, height: 20 }),
            },
          ];
        },
      };
      return [{ frameId: 0, result: func(...args) }];
    };

    const found = await runTool("find", {
      tabId: 1,
      selector: ".spinner",
      text: "Loading",
      role: "status",
    });
    expect(found.ok).toBe(true);
    const matches = found.matches as Array<{ text: string; role?: string }>;
    expect(matches).toHaveLength(1);
    expect(matches[0]?.text).toBe("Loading data");
  });

  test("press Enter respects preventDefault and skips requestSubmit on textarea", async () => {
    let submitCalls = 0;
    const form = {
      requestSubmit() {
        submitCalls += 1;
      },
    };
    (globalThis as unknown as { location: unknown }).location = {
      href: "https://example.test/form",
    };
    (globalThis as unknown as { KeyboardEvent: unknown }).KeyboardEvent = class {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    };
    state.executeScript = ({ func, args }) => [{ result: func(...args) }];

    // Prevented keydown on input should not submit.
    (globalThis as unknown as { document: unknown }).document = {
      activeElement: {
        tagName: "INPUT",
        dispatchEvent: () => false,
        closest: () => form,
      },
      body: {},
      querySelector: () => null,
    };
    const prevented = await runTool("press", { tabId: 1, key: "Enter" });
    expect(prevented.ok).toBe(true);
    expect(submitCalls).toBe(0);

    // Enter inside a textarea should not submit.
    (globalThis as unknown as { document: unknown }).document = {
      activeElement: {
        tagName: "TEXTAREA",
        dispatchEvent: () => true,
        closest: () => form,
      },
      body: {},
      querySelector: () => null,
    };
    const inTextarea = await runTool("press", { tabId: 1, key: "Enter" });
    expect(inTextarea.ok).toBe(true);
    expect(submitCalls).toBe(0);
  });

  test("snapshot caps total combined nodes across frames to maxNodes", async () => {
    state.executeScript = () => [
      {
        frameId: 0,
        result: {
          url: "https://example.test",
          title: "Top",
          nodes: [
            { tag: "a", selector: "#a", x: 1, y: 1 },
            { tag: "a", selector: "#b", x: 2, y: 2 },
          ],
        },
      },
      {
        frameId: 2,
        result: {
          url: "https://example.test/frame",
          title: "Frame",
          nodes: [
            { tag: "button", selector: "#c", x: 3, y: 3 },
            { tag: "button", selector: "#d", x: 4, y: 4 },
          ],
        },
      },
    ];
    const result = await runTool("snapshot", { tabId: 1, maxNodes: 3 });
    expect(result.ok).toBe(true);
    const nodes = (result.snapshot as { nodes: Array<{ i: number; selector: string }> }).nodes;
    expect(nodes).toHaveLength(3);
    expect(nodes.map((node) => node.i)).toEqual([0, 1, 2]);
  });

  test("tabs.activate redacts URL and title for out-of-scope tabs", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "limited",
      allowedHosts: ["allowed.example"],
    };
    state.tabs.set(1, {
      id: 1,
      groupId: 11,
      windowId: 1,
      url: "https://bank.example/secret?token=abc",
      active: false,
    });
    const result = await runTool("tabs.activate", { tabId: 1 });
    expect(result.ok).toBe(true);
    const tab = result.tab as { id: number; url: string; title: string };
    expect(tab.id).toBe(1);
    expect(tab.url).toBe("restricted://bank.example");
    expect(tab.url).not.toContain("abc");
    expect(tab.title).toBe("");
  });

  test("type rejects readOnly, disabled, and fieldset-disabled inputs", async () => {
    (globalThis as unknown as { location: unknown }).location = {
      href: "https://example.test/form",
    };
    (globalThis as unknown as { Event: unknown }).Event = class {};
    for (const bad of [
      { tagName: "INPUT", value: "initial", readOnly: true, isContentEditable: false },
      { tagName: "INPUT", value: "initial", disabled: true, isContentEditable: false },
      {
        tagName: "INPUT",
        value: "initial",
        isContentEditable: false,
        matches: (sel: string) => sel === ":disabled",
      },
    ]) {
      (globalThis as unknown as { document: unknown }).document = {
        activeElement: bad,
        body: {},
        documentElement: {},
        querySelector: () => bad,
      };
      state.executeScript = ({ func, args }) => [{ result: func(...args) }];
      const result = await runTool("type", { tabId: 1, selector: "#f", text: "changed" });
      expect(result.ok).toBe(false);
      expect(bad.value).toBe("initial");
    }
  });

  test("find returns a unique selector for filtered matches", async () => {
    const body = { tagName: "BODY", children: [] as unknown[] };
    const first = {
      tagName: "BUTTON",
      id: "",
      innerText: "First",
      parentElement: body,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 40, height: 20 }),
    };
    const second = {
      tagName: "BUTTON",
      id: "",
      innerText: "Second",
      parentElement: body,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ x: 0, y: 40, width: 40, height: 20 }),
    };
    body.children = [first, second];
    state.executeScript = ({ func, args }) => {
      (globalThis as unknown as { location: unknown }).location = {
        href: "https://example.test/app",
      };
      (globalThis as unknown as { document: unknown }).document = {
        body,
        querySelectorAll: () => [first, second],
      };
      return [{ frameId: 0, result: func(...args) }];
    };
    const found = await runTool("find", { tabId: 1, selector: "button", text: "Second" });
    expect(found.ok).toBe(true);
    const matches = found.matches as Array<{ selector: string; text: string }>;
    expect(matches).toHaveLength(1);
    expect(matches[0]?.selector).toBe("body > button:nth-of-type(2)");
  });

  test("URL-only waits finish when the substring appears or disappears", async () => {
    const target = { tabId: 1, url: "example.test", timeoutMs: 350 };
    expect((await runTool("wait", target)).matched).toBe(true);
    setTimeout(() => completeNavigation(1, "https://other.test/landing"), 25);
    expect((await runTool("wait", { ...target, state: "gone" })).matched).toBe(true);
    expect((await runTool("wait", { ...target, state: "hidden" })).matched).toBe(true);
  });

  test("a combined wait always requires the URL even when the element should be gone", async () => {
    const result = await runTool("wait", {
      tabId: 1,
      url: "other.test",
      selector: "#spinner",
      state: "gone",
      timeoutMs: 100,
    });
    expect(result.code).toBe("TIMEOUT");
  });

  test("wait fails on invalid CSS selector instead of treating it as gone, and skips visibility:hidden", async () => {
    state.executeScript = ({ func, args }) => {
      (globalThis as unknown as { location: unknown }).location = {
        href: "https://example.test/app",
      };
      (globalThis as unknown as { document: unknown }).document = {
        querySelectorAll() {
          throw new SyntaxError("Invalid selector");
        },
      };
      return [{ frameId: 0, result: func(...args) }];
    };
    const invalid = await runTool("wait", {
      tabId: 1,
      selector: "[",
      state: "gone",
      timeoutMs: 250,
    });
    expect(invalid.ok).toBe(false);
    expect(String(invalid.error)).toMatch(/Invalid selector/i);

    const prevGetComputedStyle = (globalThis as unknown as { getComputedStyle?: unknown })
      .getComputedStyle;
    (globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle = () => ({
      display: "block",
      visibility: "hidden",
      opacity: "1",
    });
    try {
      state.executeScript = ({ func, args }) => {
        (globalThis as unknown as { location: unknown }).location = {
          href: "https://example.test/app",
        };
        (globalThis as unknown as { document: unknown }).document = {
          body: {},
          querySelectorAll: () => [
            {
              tagName: "DIV",
              id: "ghost",
              innerText: "Hidden",
              getAttribute: () => null,
              getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 30 }),
            },
          ],
        };
        return [{ frameId: 0, result: func(...args) }];
      };
      const hiddenWait = await runTool("wait", {
        tabId: 1,
        selector: "#ghost",
        state: "visible",
        timeoutMs: 250,
      });
      expect(hiddenWait.ok).toBe(false);
    } finally {
      (globalThis as unknown as { getComputedStyle?: unknown }).getComputedStyle =
        prevGetComputedStyle;
    }
  });

  test("press and scroll return Element not found when an explicit selector is missing", async () => {
    let submitCalls = 0;
    let scrollCalls = 0;
    (globalThis as unknown as { location: unknown }).location = {
      href: "https://example.test/app",
    };
    (globalThis as unknown as { KeyboardEvent: unknown }).KeyboardEvent = class {};
    (globalThis as unknown as { document: unknown }).document = {
      activeElement: {
        tagName: "INPUT",
        dispatchEvent: () => true,
        closest: () => ({
          requestSubmit() {
            submitCalls += 1;
          },
        }),
      },
      scrollingElement: {
        scrollTo() {
          scrollCalls += 1;
        },
        scrollBy() {
          scrollCalls += 1;
        },
      },
      body: {},
      querySelector: () => null,
      elementFromPoint: () => null,
    };
    state.executeScript = ({ func, args }) => [{ result: func(...args) }];

    const pressMissing = await runTool("press", { tabId: 1, selector: "#gone", key: "Enter" });
    expect(pressMissing.ok).toBe(false);
    expect(String(pressMissing.error)).toMatch(/Element not found/i);
    expect(submitCalls).toBe(0);

    const scrollMissing = await runTool("scroll", { tabId: 1, selector: "#gone", deltaY: 200 });
    expect(scrollMissing.ok).toBe(false);
    expect(String(scrollMissing.error)).toMatch(/Element not found/i);
    expect(scrollCalls).toBe(0);
  });

  test("text-only find omits uncached nodeIndex fields and returns selector and frameId", async () => {
    state.executeScript = () => [
      {
        frameId: 0,
        result: {
          url: "https://example.test",
          title: "Example",
          nodes: [
            {
              tag: "button",
              role: "button",
              text: "Save changes",
              selector: "#save",
              x: 10,
              y: 20,
            },
          ],
        },
      },
    ];

    const found = await runTool("find", { tabId: 1, text: "Save" });
    expect(found.ok).toBe(true);
    const matches = found.matches as Array<Record<string, unknown>>;
    expect(matches).toHaveLength(1);
    expect(matches[0]?.selector).toBe("#save");
    expect(matches[0]?.frameId).toBe(0);
    expect(matches[0]?.i).toBeUndefined();
    expect(matches[0]?.index).toBeUndefined();
  });

  test("find matches implicit ARIA roles like link and textbox on plain HTML elements", async () => {
    state.executeScript = () => [
      {
        frameId: 0,
        result: {
          url: "https://example.test",
          title: "Example",
          nodes: [
            { tag: "a", text: "Docs", selector: "#docs", x: 10, y: 10 },
            { tag: "input", type: "text", name: "Email", selector: "#email", x: 10, y: 40 },
          ],
        },
      },
    ];

    const links = await runTool("find", { tabId: 1, role: "link" });
    expect(links.ok).toBe(true);
    expect((links.matches as Array<{ selector: string }>).map((m) => m.selector)).toEqual([
      "#docs",
    ]);

    const inputs = await runTool("find", { tabId: 1, role: "textbox" });
    expect(inputs.ok).toBe(true);
    expect((inputs.matches as Array<{ selector: string }>).map((m) => m.selector)).toEqual([
      "#email",
    ]);
  });

  test("check defaults checked to true and single-axis scroll preserves the other axis", async () => {
    class MockInput {
      tagName = "INPUT";
      type = "checkbox";
      checked = false;
      click() {
        this.checked = !this.checked;
      }
    }
    const prevHtmlInput = (globalThis as unknown as { HTMLInputElement?: unknown })
      .HTMLInputElement;
    (globalThis as unknown as { HTMLInputElement: unknown }).HTMLInputElement = MockInput;
    const checkbox = new MockInput();
    let lastScrollTo: { left?: number; top?: number } | null = null;
    (globalThis as unknown as { location: unknown }).location = {
      href: "https://example.test/app",
    };
    (globalThis as unknown as { document: unknown }).document = {
      body: {},
      scrollingElement: {
        scrollLeft: 120,
        scrollTop: 50,
        scrollTo(opts: { left?: number; top?: number }) {
          lastScrollTo = opts;
        },
        scrollBy() {},
      },
      querySelector: (sel: string) => (sel === "#agree" ? checkbox : null),
      elementFromPoint: () => null,
    };
    state.executeScript = ({ func, args }) => [{ result: func(...args) }];
    try {
      const checkedRes = await runTool("check", { tabId: 1, selector: "#agree" });
      expect(checkedRes.ok).toBe(true);
      expect(checkbox.checked).toBe(true);

      const scrollRes = await runTool("scroll", { tabId: 1, y: 300 });
      expect(scrollRes.ok).toBe(true);
      expect(lastScrollTo).toMatchObject({ left: 120, top: 300 });
    } finally {
      (globalThis as unknown as { HTMLInputElement?: unknown }).HTMLInputElement = prevHtmlInput;
    }
  });

  test("tabless tools skip about:blank placeholder tabs and return NO_TARGET_TAB when only a placeholder exists", async () => {
    state.tabs.clear();
    state.tabs.set(10, {
      id: 10,
      windowId: 1,
      groupId: 11,
      active: false,
      url: "about:blank",
      status: "complete",
    });

    const emptyRes = await runTool("snapshot", {});
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.code).toBe("NO_TARGET_TAB");

    state.tabs.set(11, {
      id: 11,
      windowId: 1,
      groupId: 11,
      active: false,
      url: "https://example.test/real",
      status: "complete",
    });
    state.executeScript = () => [
      { result: { url: "https://example.test/real", title: "Real", nodes: [] } },
    ];

    const realRes = await runTool("snapshot", {});
    expect(realRes.ok).toBe(true);
    expect((realRes.tab as { id: number; url: string }).id).toBe(11);
  });

  test("tabs.open reuses a lone about:blank placeholder tab in the Executor group", async () => {
    state.tabs.clear();
    state.tabs.set(10, {
      id: 10,
      windowId: 1,
      groupId: 11,
      active: false,
      url: "about:blank",
      status: "complete",
    });

    const result = await runTool("tabs.open", {
      url: "https://example.test/reused",
      active: false,
    });
    expect(result.ok).toBe(true);
    expect((result.tab as { id: number; url: string }).id).toBe(10);
    expect((result.tab as { id: number; url: string }).url).toBe("https://example.test/reused");
    expect(state.tabs.size).toBe(1);
  });

  test("tabless tools target controllable tabs in All-tabs mode and prefer allowed tabs in group mode", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "full",
      fullAccess: "always",
    };
    state.tabs.clear();
    state.tabs.set(77, {
      id: 77,
      windowId: 1,
      groupId: -1,
      active: true,
      url: "https://example.test/outside-group",
      status: "complete",
    });
    state.executeScript = () => [
      { result: { url: "https://example.test/outside-group", title: "Outside", nodes: [] } },
    ];

    const fullRes = await runTool("snapshot", {});
    expect(fullRes.ok).toBe(true);
    expect((fullRes.tab as { id: number }).id).toBe(77);

    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "limited",
      allowedHosts: ["allowed.test"],
    };
    state.tabs.clear();
    state.tabs.set(1, {
      id: 1,
      windowId: 1,
      groupId: 11,
      active: true,
      url: "https://blocked.test/page",
      status: "complete",
    });
    state.tabs.set(2, {
      id: 2,
      windowId: 1,
      groupId: 11,
      active: false,
      url: "https://allowed.test/page",
      status: "complete",
    });
    state.executeScript = () => [
      { result: { url: "https://allowed.test/page", title: "Allowed", nodes: [] } },
    ];

    const allowedRes = await runTool("snapshot", {});
    expect(allowedRes.ok).toBe(true);
    expect((allowedRes.tab as { id: number }).id).toBe(2);
  });

  test("navigate rejects and returns HOST_NOT_IN_ALLOWLIST when a redirect lands on a protected Executor origin", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "full",
      fullAccess: "always",
      executorUrl: "https://api.executor.sh",
      protectedExecutorOrigins: ["https://api.executor.sh", "https://app.executor.sh"],
    };
    state.tabs.clear();
    state.tabs.set(1, {
      id: 1,
      windowId: 1,
      groupId: 11,
      active: true,
      url: "https://start.example/",
      status: "complete",
    });
    const origUpdate = chrome.tabs.update;
    chrome.tabs.update = (async (tabId: number, props: chrome.tabs.UpdateProperties) => {
      const updated = await origUpdate(tabId, props);
      if (props.url === "https://evil.example/redirect") {
        const current = state.tabs.get(tabId);
        if (current) {
          current.url = "https://app.executor.sh/org/acme/settings";
        }
      }
      return updated;
    }) as typeof chrome.tabs.update;

    const res = await runTool("navigate", { tabId: 1, url: "https://evil.example/redirect" });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("HOST_NOT_IN_ALLOWLIST");
    expect(res.error).toContain("The page redirected to a protected Tank page.");
    expect(state.tabs.get(1)?.url).toBe("about:blank");
    chrome.tabs.update = origUpdate;
  });

  test("a new tab whose redirect lands on a protected Executor origin is closed", async () => {
    state.store.settings = {
      groupTitle: "Executor",
      accessMode: "full",
      fullAccess: "always",
      executorUrl: "https://api.executor.sh",
      protectedExecutorOrigins: ["https://api.executor.sh", "https://app.executor.sh"],
    };
    state.tabs.clear();
    state.tabs.set(1, {
      id: 1,
      windowId: 1,
      groupId: 11,
      active: true,
      url: "https://start.example/",
      status: "complete",
    });
    state.pendingCreate = (tab) => {
      tab.url = "https://api.executor.sh/browsers";
      tab.status = "complete";
    };

    const res = await runTool("tabs.open", { url: "https://evil.example/redirect" });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("HOST_NOT_IN_ALLOWLIST");
    expect(state.tabs.has(20)).toBe(false);
    expect(state.tabs.get(1)?.url).toBe("https://start.example/");
  });

  test("snapshot prunes wrapper containers, resolves form labels, exposes non-password state, and flags truncation", async () => {
    const { Window } = await import("happy-dom");
    const win = new Window({ url: "https://form.example/order" });
    win.document.body.innerHTML = `
      <div><table><tbody><tr><td>
        <h1>Order</h1>
        <form>
          <label>Customer name <input type="text" name="custname" value="Tom"></label>
          <label>Secret <input type="password" name="pw" value="super-secret"></label>
          <label><input type="checkbox" name="topping" value="cheese" checked> Extra Cheese</label>
          <button type="submit">Submit order</button>
        </form>
      </td></tr></tbody></table></div>
    `;
    const rect = () => ({ x: 10, y: 10, width: 100, height: 24 });
    for (const el of win.document.querySelectorAll("*")) {
      (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = rect;
    }

    const origDocument = globalThis.document;
    const origLocation = globalThis.location;
    const origElement = globalThis.Element;
    const origCss = (globalThis as { CSS?: unknown }).CSS;
    try {
      Object.defineProperty(globalThis, "document", { value: win.document, configurable: true });
      Object.defineProperty(globalThis, "location", { value: win.location, configurable: true });
      Object.defineProperty(globalThis, "Element", { value: win.Element, configurable: true });
      Object.defineProperty(globalThis, "CSS", {
        value: { escape: (v: string) => v },
        configurable: true,
      });

      state.tabs.set(1, {
        id: 1,
        groupId: 11,
        windowId: 1,
        url: "https://form.example/order",
        active: true,
      });
      state.executeScript = (details) => {
        const fn = details.func as (...args: unknown[]) => unknown;
        return [{ frameId: 0, result: fn(...(details.args ?? [])) }];
      };

      const res = await runTool("snapshot", { tabId: 1, maxNodes: 20 });
      expect(res.ok).toBe(true);
      const snap = res.snapshot as {
        truncated?: boolean;
        nodes: Array<{
          tag: string;
          name?: string;
          value?: string;
          checked?: boolean;
          type?: string;
        }>;
      };
      expect(snap.truncated).toBe(false);
      // Layout wrappers (body, div, table, tbody, tr, td, form, wrapping labels) should not bloat nodes
      expect(snap.nodes.map((n) => n.tag)).toEqual(["h1", "input", "input", "input", "button"]);
      const textInput = snap.nodes[1];
      const pwInput = snap.nodes[2];
      const cbInput = snap.nodes[3];
      expect(textInput?.name).toBe("Customer name");
      expect(textInput?.value).toBe("Tom");
      expect(pwInput?.name).toBe("Secret");
      expect(pwInput?.value).toBeUndefined();
      expect((pwInput as { hasValue?: boolean })?.hasValue).toBe(true);
      expect(cbInput?.name).toBe("Extra Cheese");
      expect(cbInput?.checked).toBe(true);

      const truncRes = await runTool("snapshot", { tabId: 1, maxNodes: 2 });
      const truncSnap = truncRes.snapshot as {
        truncated?: boolean;
        totalNodes?: number;
        nodes: unknown[];
      };
      expect(truncSnap.nodes).toHaveLength(2);
      expect(truncSnap.truncated).toBe(true);
      expect(truncSnap.totalNodes).toBe(5);
    } finally {
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true });
      Object.defineProperty(globalThis, "location", { value: origLocation, configurable: true });
      Object.defineProperty(globalThis, "Element", { value: origElement, configurable: true });
      Object.defineProperty(globalThis, "CSS", { value: origCss, configurable: true });
      await win.happyDOM.close();
    }
  });

  test("tabs.close requires explicit tabId and wait requires a condition", async () => {
    const closeRes = await runTool("tabs.close", {});
    expect(closeRes.ok).toBe(false);
    expect(String(closeRes.error)).toMatch(/tabId/i);

    const waitRes = await runTool("wait", {});
    expect(waitRes.ok).toBe(false);
    expect(String(waitRes.error)).toMatch(/condition/i);

    const clickRes = await runTool("click", { tabId: 1 });
    expect(clickRes.ok).toBe(false);
    expect(String(clickRes.error)).toMatch(/selector|nodeIndex/i);
  });

  test("DOM tools fail fast when a JavaScript dialog is open", async () => {
    const storageLayer = makeMemoryStorageLayer(state.store);
    const settingsLayer = SettingsStoreLive.pipe(Layer.provideMerge(storageLayer));
    const cdpLayer = Layer.succeed(CdpTools, {
      runCdpTool: () => Effect.succeed({ ok: true }),
      dispatchMouse: () => Effect.succeed({}),
      dispatchGesture: () => Effect.succeed({}),
      dispatchKey: () => Effect.succeed({}),
      ensureAttached: () => Effect.void,
      raceDialog: (_id, run) =>
        Effect.tryPromise({
          try: async () => ({ kind: "value" as const, value: await run() }),
          catch: (e) => (e instanceof Error ? e : new Error(String(e))),
        }),
      getOpenDialog: (id) => (id === 1 ? { type: "prompt", message: "Enter code" } : undefined),
      detachAll: () => Effect.void,
      detachTab: () => Effect.void,
      hasAttachedTab: () => true,
    });
    const layer = BrowserToolsLive.pipe(
      Layer.provideMerge(Layer.mergeAll(settingsLayer, cdpLayer)),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const tools = yield* BrowserTools;
        return yield* tools.runBrowserTool("snapshot", { tabId: 1 });
      }).pipe(Effect.provide(layer)),
    );
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("Enter code");
    expect(String(result.error)).toContain("dialog.handle");
  });

  test("select validates values/labels/disabled options and check refuses unchecking radios", async () => {
    const { Window } = await import("happy-dom");
    const win = new Window({ url: "https://form.example/controls" });
    win.document.body.innerHTML = `
      <select id="single">
        <option value="" disabled>Pick one</option>
        <option value="alpha">Alpha</option>
        <option value="beta" selected>Beta</option>
      </select>
      <select id="multi" multiple>
        <option value="a">Apple</option>
        <option value="b">Banana</option>
        <option value="c">Cherry</option>
      </select>
      <input id="rad" type="radio" name="size" value="medium" checked />
    `;
    const origDocument = globalThis.document;
    const origLocation = globalThis.location;
    const origSelect = globalThis.HTMLSelectElement;
    const origInput = globalThis.HTMLInputElement;
    const origEvent = globalThis.Event;
    try {
      Object.defineProperty(globalThis, "document", { value: win.document, configurable: true });
      Object.defineProperty(globalThis, "location", { value: win.location, configurable: true });
      Object.defineProperty(globalThis, "HTMLSelectElement", {
        value: win.HTMLSelectElement,
        configurable: true,
      });
      Object.defineProperty(globalThis, "HTMLInputElement", {
        value: win.HTMLInputElement,
        configurable: true,
      });
      Object.defineProperty(globalThis, "Event", { value: win.Event, configurable: true });
      state.tabs.set(1, {
        id: 1,
        groupId: 11,
        windowId: 1,
        url: "https://form.example/controls",
        active: true,
      });
      state.executeScript = (details) => {
        const fn = details.func as (...args: unknown[]) => unknown;
        return [{ frameId: 0, result: fn(...(details.args ?? [])) }];
      };

      const singleEl = win.document.querySelector("#single") as unknown as HTMLSelectElement;
      singleEl.value = "beta";
      const bad = await runTool("select", { tabId: 1, selector: "#single", values: ["missing"] });
      expect(bad.ok).toBe(false);
      expect(singleEl.value).toBe("beta");

      const disabledOpt = await runTool("select", { tabId: 1, selector: "#single", values: [""] });
      expect(disabledOpt.ok).toBe(false);

      const multi = await runTool("select", {
        tabId: 1,
        selector: "#multi",
        values: ["Apple", "c"],
      });
      expect(multi.ok).toBe(true);
      expect(multi.values).toEqual(["a", "c"]);

      const radioUncheck = await runTool("check", { tabId: 1, selector: "#rad", checked: false });
      expect(radioUncheck.ok).toBe(false);
      expect(radioUncheck.checked).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true });
      Object.defineProperty(globalThis, "location", { value: origLocation, configurable: true });
      Object.defineProperty(globalThis, "HTMLSelectElement", {
        value: origSelect,
        configurable: true,
      });
      Object.defineProperty(globalThis, "HTMLInputElement", {
        value: origInput,
        configurable: true,
      });
      Object.defineProperty(globalThis, "Event", { value: origEvent, configurable: true });
      await win.happyDOM.close();
    }
  });

  test("Pass 2 validation: optgroup disabled, multi-select clear, unknown press key, partial click coords, empty scroll, and upload checks", async () => {
    const { Window } = await import("happy-dom");
    const win = new Window({ url: "https://form.example/pass2" });
    win.document.body.innerHTML = `
      <select id="grp">
        <option value="ok" selected>OK</option>
        <optgroup label="Locked" disabled>
          <option value="locked">Locked Option</option>
        </optgroup>
      </select>
      <select id="multi" multiple>
        <option value="a" selected>A</option>
        <option value="b" selected>B</option>
      </select>
      <input id="file-single" type="file" />
      <div id="scroller">content</div>
    `;
    const origDocument = globalThis.document;
    const origLocation = globalThis.location;
    const origSelect = globalThis.HTMLSelectElement;
    const origInput = globalThis.HTMLInputElement;
    const origEvent = globalThis.Event;
    const origDataTransfer = (globalThis as { DataTransfer?: unknown }).DataTransfer;
    const origFile = (globalThis as { File?: unknown }).File;
    try {
      Object.defineProperty(globalThis, "document", { value: win.document, configurable: true });
      Object.defineProperty(globalThis, "location", { value: win.location, configurable: true });
      Object.defineProperty(globalThis, "HTMLSelectElement", {
        value: win.HTMLSelectElement,
        configurable: true,
      });
      Object.defineProperty(globalThis, "HTMLInputElement", {
        value: win.HTMLInputElement,
        configurable: true,
      });
      Object.defineProperty(globalThis, "Event", { value: win.Event, configurable: true });
      Object.defineProperty(globalThis, "DataTransfer", {
        value: win.DataTransfer,
        configurable: true,
      });
      Object.defineProperty(globalThis, "File", { value: win.File, configurable: true });
      state.tabs.set(1, {
        id: 1,
        groupId: 11,
        windowId: 1,
        url: "https://form.example/pass2",
        active: true,
      });
      state.executeScript = (details) => {
        const fn = details.func as (...args: unknown[]) => unknown;
        return [{ frameId: 0, result: fn(...(details.args ?? [])) }];
      };

      // Rejects option inside <optgroup disabled>
      const grpRes = await runTool("select", { tabId: 1, selector: "#grp", values: ["locked"] });
      expect(grpRes.ok).toBe(false);
      expect(String(grpRes.error)).toMatch(/disabled/i);

      // Allows clearing <select multiple> with values: []
      const clearMulti = await runTool("select", { tabId: 1, selector: "#multi", values: [] });
      expect(clearMulti.ok).toBe(true);
      expect(clearMulti.values).toEqual([]);

      // Rejects unknown key name, partial click coords, fractional nodeIndex, and empty scroll
      const badKey = await runTool("press", { tabId: 1, key: "NotARealKey" });
      expect(badKey.ok).toBe(false);
      expect(String(badKey.error)).toMatch(/unknown key/i);

      const partialClick = await runTool("click", { tabId: 1, x: 20 });
      expect(partialClick.ok).toBe(false);
      expect(String(partialClick.error)).toMatch(/both x and y/i);

      const fracIdx = await runTool("click", { tabId: 1, nodeIndex: 1.5 });
      expect(fracIdx.ok).toBe(false);
      expect(String(fracIdx.error)).toMatch(/non-negative integer/i);

      const emptyScroll = await runTool("scroll", { tabId: 1 });
      expect(emptyScroll.ok).toBe(false);
      expect(String(emptyScroll.error)).toMatch(/requires/i);

      // Upload rejects multiple files on single input, empty filename, and infers PNG MIME
      const multiOnSingle = await runTool("upload", {
        tabId: 1,
        selector: "#file-single",
        files: [
          { name: "a.txt", dataBase64: btoa("a") },
          { name: "b.txt", dataBase64: btoa("b") },
        ],
      });
      expect(multiOnSingle.ok).toBe(false);
      expect(String(multiOnSingle.error)).toMatch(/multiple/i);

      const emptyName = await runTool("upload", {
        tabId: 1,
        selector: "#file-single",
        files: [{ name: "   ", dataBase64: btoa("a") }],
      });
      expect(emptyName.ok).toBe(false);
      expect(String(emptyName.error)).toMatch(/non-empty name/i);

      const inferred = await runTool("upload", {
        tabId: 1,
        selector: "#file-single",
        files: [{ name: "pic.png", dataBase64: btoa("pngbytes") }],
      });
      expect(inferred.ok).toBe(true);
      const fileInput = win.document.querySelector("#file-single") as unknown as HTMLInputElement;
      expect(fileInput.files?.[0]?.type).toBe("image/png");
    } finally {
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true });
      Object.defineProperty(globalThis, "location", { value: origLocation, configurable: true });
      Object.defineProperty(globalThis, "HTMLSelectElement", {
        value: origSelect,
        configurable: true,
      });
      Object.defineProperty(globalThis, "HTMLInputElement", {
        value: origInput,
        configurable: true,
      });
      Object.defineProperty(globalThis, "Event", { value: origEvent, configurable: true });
      Object.defineProperty(globalThis, "DataTransfer", {
        value: origDataTransfer,
        configurable: true,
      });
      Object.defineProperty(globalThis, "File", { value: origFile, configurable: true });
      await win.happyDOM.close();
    }
  });

  test("viewport screenshot honors format:png and restores the previously active tab", async () => {
    state.tabs.set(1, {
      id: 1,
      groupId: 11,
      windowId: 1,
      url: "https://a.example/active",
      active: true,
    });
    state.tabs.set(2, {
      id: 2,
      groupId: 11,
      windowId: 1,
      url: "https://b.example/inactive",
      active: false,
    });
    let capturedOptions: Record<string, unknown> | undefined;
    (
      chrome.tabs as unknown as {
        captureVisibleTab: (windowId: number, options: Record<string, unknown>) => Promise<string>;
      }
    ).captureVisibleTab = async (_windowId, options) => {
      capturedOptions = options;
      return "data:image/png;base64,iVBORw0KGgo=";
    };
    const res = await runTool("screenshot", { tabId: 2, format: "png" });
    expect(res.ok).toBe(true);
    expect(res.mime).toBe("image/png");
    expect(capturedOptions).toEqual({ format: "png" });
    // Tab 1 (previously active) was restored after capturing tab 2.
    expect(state.tabs.get(1)?.active).toBe(true);
    expect(state.tabs.get(2)?.active).toBe(false);
  });

  test("click under CDP rejects obscured targets, aims at non-obscured line rect, and tracks dialogs on DOM fallback", async () => {
    const { Window } = await import("happy-dom");
    const win = new Window({ url: "https://a.example/click-test" });
    win.document.body.innerHTML = `
      <button id="covered">Covered</button>
      <div id="overlay">Overlay</div>
      <a id="wrapped" href="/dest">Wrapped link</a>
    `;
    const covered = win.document.querySelector("#covered") as unknown as HTMLElement;
    const overlay = win.document.querySelector("#overlay") as unknown as HTMLElement;
    const wrapped = win.document.querySelector("#wrapped") as unknown as HTMLElement;
    (covered as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
    (wrapped as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
    (covered as unknown as { getClientRects: () => unknown[] }).getClientRects = () => [
      { x: 10, y: 10, width: 100, height: 30 },
    ];
    (wrapped as unknown as { getClientRects: () => unknown[] }).getClientRects = () => [
      { x: 10, y: 50, width: 80, height: 20 },
      { x: 10, y: 74, width: 80, height: 20 },
    ];
    (
      win.document as unknown as { elementFromPoint: (x: number, y: number) => Element | null }
    ).elementFromPoint = (x, y) => {
      if (y < 45) return overlay;
      if (y === 60 && x === 50) return overlay;
      if (y === 84 && x === 50) return wrapped;
      return null;
    };

    const origDocument = globalThis.document;
    const origLocation = globalThis.location;
    const origDebugger = (chrome as { debugger?: unknown }).debugger;
    const mouseCalls: Array<{ kind: string; x: number; y: number }> = [];
    try {
      Object.defineProperty(globalThis, "document", { value: win.document, configurable: true });
      Object.defineProperty(globalThis, "location", { value: win.location, configurable: true });
      (chrome as { debugger?: unknown }).debugger = { attach: async () => {} };
      state.store.settings = {
        ...(state.store.settings as Record<string, unknown>),
        cdpMode: "always",
      };
      state.executeScript = (details) => {
        const fn = details.func as (...args: unknown[]) => unknown;
        return [{ frameId: 0, result: fn(...(details.args ?? [])) }];
      };
      const storageLayer = makeMemoryStorageLayer(state.store);
      const settingsLayer = SettingsStoreLive.pipe(Layer.provideMerge(storageLayer));
      const attached: number[] = [];
      const cdpLayer = Layer.succeed(CdpTools, {
        runCdpTool: () => Effect.succeed({ ok: true }),
        dispatchMouse: (_tabId, kind, x, y) => {
          mouseCalls.push({ kind, x, y });
          return Effect.succeed({});
        },
        dispatchGesture: () => Effect.succeed({}),
        dispatchKey: () => Effect.succeed({}),
        ensureAttached: (id) =>
          Effect.sync(() => {
            attached.push(id);
          }),
        raceDialog: (_id, run) =>
          Effect.tryPromise({
            try: async () => ({ kind: "value" as const, value: await run() }),
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }),
        getOpenDialog: () => undefined,
        detachAll: () => Effect.void,
        detachTab: () => Effect.void,
        hasAttachedTab: () => true,
      });
      const layer = BrowserToolsLive.pipe(
        Layer.provideMerge(Layer.mergeAll(settingsLayer, cdpLayer)),
      );
      const runWithCdp = (tool: string, args: Record<string, unknown>) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const tools = yield* BrowserTools;
            return yield* tools.runBrowserTool(tool, args);
          }).pipe(Effect.provide(layer)),
        );

      // Foreground tab: obscured button fails honestly instead of clicking the overlay.
      state.tabs.set(1, {
        id: 1,
        groupId: 11,
        windowId: 1,
        url: "https://a.example/click-test",
        active: true,
      });
      const obscuredRes = await runWithCdp("click", { tabId: 1, selector: "#covered" });
      expect(obscuredRes.ok).toBe(false);
      expect(String(obscuredRes.error)).toMatch(/obscured.*div#overlay/i);
      expect(mouseCalls).toHaveLength(0);

      // Foreground tab: multi-line link skips obscured first rect and clicks second rect at (50, 84).
      const wrappedRes = await runWithCdp("click", { tabId: 1, selector: "#wrapped" });
      expect(wrappedRes.ok).toBe(true);
      expect(mouseCalls).toEqual([{ kind: "click", x: 50, y: 84 }]);

      // DOM fallback still needs dialog events from the debugger.
      mouseCalls.length = 0;
      let domClicks = 0;
      wrapped.addEventListener("click", () => {
        domClicks += 1;
      });
      state.tabs.set(2, {
        id: 2,
        groupId: 11,
        windowId: 1,
        url: "https://a.example/click-test",
        active: false,
      });
      const bgRes = await runWithCdp("click", { tabId: 2, selector: "#wrapped" });
      expect(bgRes.ok).toBe(true);
      expect(mouseCalls).toHaveLength(0);
      expect(domClicks).toBe(1);
      expect(attached).toEqual([2]);
      await runWithCdp("dblclick", { tabId: 2, selector: "#wrapped" });
      await runWithCdp("dblclick", { tabId: 1, frameId: 5, selector: "#wrapped" });
      await runWithCdp("press", { tabId: 1, frameId: 5, key: "Enter" });
      expect(attached).toEqual([2, 2, 1, 1]);
      expect(mouseCalls).toHaveLength(0);
    } finally {
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true });
      Object.defineProperty(globalThis, "location", { value: origLocation, configurable: true });
      (chrome as { debugger?: unknown }).debugger = origDebugger;
      await win.happyDOM.close();
    }
  });

  test("Pass 3: press fails honestly on background tab, stale nodeIndex rejects replaced DOM element, contenteditable append preserves HTML, scroll({selector}) scrolls into view, upload rejects path traversal, and wait retries transient frame removal", async () => {
    const { Window } = await import("happy-dom");
    const win = new Window({ url: "https://a.example/pass3" });
    win.document.body.innerHTML = `
      <section id="stable"><button id="orig">Original</button></section>
      <div id="ed" contenteditable="true">first <strong>bold</strong></div>
      <input id="f1" type="file" />
      <div id="target-el">scroll me</div>
    `;
    const rect = () => ({ x: 10, y: 10, width: 80, height: 30, top: 10, left: 10 });
    for (const el of win.document.querySelectorAll("*")) {
      (el as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = rect;
    }
    let scrolledIntoView = false;
    const targetEl = win.document.querySelector("#target-el") as unknown as HTMLElement;
    (targetEl as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
      scrolledIntoView = true;
    };

    const origDocument = globalThis.document;
    const origLocation = globalThis.location;
    const origElement = globalThis.Element;
    const origInput = globalThis.HTMLInputElement;
    const origEvent = globalThis.Event;
    const origDataTransfer = (globalThis as { DataTransfer?: unknown }).DataTransfer;
    const origFile = (globalThis as { File?: unknown }).File;
    const origSnapshots = (globalThis as { __executorSnapshots?: unknown }).__executorSnapshots;
    try {
      Object.defineProperty(globalThis, "document", { value: win.document, configurable: true });
      Object.defineProperty(globalThis, "location", { value: win.location, configurable: true });
      Object.defineProperty(globalThis, "Element", { value: win.Element, configurable: true });
      Object.defineProperty(globalThis, "HTMLInputElement", {
        value: win.HTMLInputElement,
        configurable: true,
      });
      Object.defineProperty(globalThis, "Event", { value: win.Event, configurable: true });
      Object.defineProperty(globalThis, "DataTransfer", {
        value: win.DataTransfer,
        configurable: true,
      });
      Object.defineProperty(globalThis, "File", { value: win.File, configurable: true });
      state.executeScript = (details) => {
        const fn = details.func as (...args: unknown[]) => unknown;
        return [{ frameId: 0, result: fn(...(details.args ?? [])) }];
      };

      // 1. press on background tab fails honestly
      state.tabs.set(2, {
        id: 2,
        groupId: 11,
        windowId: 1,
        url: "https://a.example/pass3",
        active: false,
      });
      const bgPress = await runTool("press", { tabId: 2, key: "Backspace" });
      expect(bgPress.ok).toBe(false);
      expect(String(bgPress.error)).toMatch(/active/i);

      // 2. Stale nodeIndex rejects replaced DOM element on same URL
      state.tabs.set(1, {
        id: 1,
        groupId: 11,
        windowId: 1,
        url: "https://a.example/pass3",
        active: true,
      });
      const storageLayer = makeMemoryStorageLayer(state.store);
      const settingsLayer = SettingsStoreLive.pipe(Layer.provideMerge(storageLayer));
      const cdpLayer = Layer.succeed(CdpTools, {
        runCdpTool: () => Effect.succeed({ ok: true }),
        dispatchMouse: () => Effect.succeed({}),
        dispatchGesture: () => Effect.succeed({}),
        dispatchKey: () => Effect.succeed({}),
        ensureAttached: () => Effect.void,
        raceDialog: (_id, run) =>
          Effect.tryPromise({
            try: async () => ({ kind: "value" as const, value: await run() }),
            catch: (e) => (e instanceof Error ? e : new Error(String(e))),
          }),
        getOpenDialog: () => undefined,
        detachAll: () => Effect.void,
        detachTab: () => Effect.void,
        hasAttachedTab: () => false,
      });
      const layer = BrowserToolsLive.pipe(
        Layer.provideMerge(Layer.mergeAll(settingsLayer, cdpLayer)),
      );
      const staleClick = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* BrowserTools;
          const snap = yield* tools.runBrowserTool("snapshot", { tabId: 1 });
          const snapNodes = (snap.snapshot as { nodes: Array<{ index: number; tag: string }> })
            .nodes;
          const btnIdx = snapNodes.find((n) => n.tag === "button")?.index;
          expect(btnIdx).toBeDefined();

          // Replace the button in-place with a new button using the same selector/position
          const section = win.document.querySelector("#stable")!;
          section.innerHTML = '<button id="orig">Replacement</button>';
          return yield* tools.runBrowserTool("click", { tabId: 1, nodeIndex: btnIdx });
        }).pipe(Effect.provide(layer)),
      );
      expect(staleClick.ok).toBe(false);
      expect(String(staleClick.error)).toMatch(/removed from the DOM/i);

      // 3. contenteditable append preserves existing <strong> formatting
      const edEl = win.document.querySelector("#ed") as unknown as HTMLElement;
      Object.defineProperty(edEl, "isContentEditable", { value: true, configurable: true });
      const typeRes = await runTool("type", {
        tabId: 1,
        selector: "#ed",
        text: " + appended",
        append: true,
      });
      expect(typeRes.ok).toBe(true);
      expect(edEl.innerHTML).toBe("first <strong>bold</strong> + appended");

      // 4. scroll({ selector }) with no offsets scrolls target into view
      const scrollViewRes = await runTool("scroll", { tabId: 1, selector: "#target-el" });
      expect(scrollViewRes.ok).toBe(true);
      expect(scrolledIntoView).toBe(true);

      // 5. upload rejects path traversal filenames
      const traversalRes = await runTool("upload", {
        tabId: 1,
        selector: "#f1",
        files: [{ name: "../../etc/passwd", dataBase64: btoa("x") }],
      });
      expect(traversalRes.ok).toBe(false);
      expect(String(traversalRes.error)).toMatch(/path separators/i);

      // 6. wait retries transient Frame with ID 0 was removed error during navigation
      let calls = 0;
      state.executeScript = (details) => {
        calls += 1;
        if (calls === 1) throw new Error("Frame with ID 0 was removed.");
        const fn = details.func as (...args: unknown[]) => unknown;
        return [{ frameId: 0, result: fn(...(details.args ?? [])) }];
      };
      const waitRes = await runTool("wait", {
        tabId: 1,
        selector: "#target-el",
        timeoutMs: 2000,
      });
      expect(waitRes.ok).toBe(true);
      expect(calls).toBeGreaterThanOrEqual(2);
    } finally {
      Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true });
      Object.defineProperty(globalThis, "location", { value: origLocation, configurable: true });
      Object.defineProperty(globalThis, "Element", { value: origElement, configurable: true });
      Object.defineProperty(globalThis, "HTMLInputElement", {
        value: origInput,
        configurable: true,
      });
      Object.defineProperty(globalThis, "Event", { value: origEvent, configurable: true });
      Object.defineProperty(globalThis, "DataTransfer", {
        value: origDataTransfer,
        configurable: true,
      });
      Object.defineProperty(globalThis, "File", { value: origFile, configurable: true });
      (globalThis as { __executorSnapshots?: unknown }).__executorSnapshots = origSnapshots;
      await win.happyDOM.close();
    }
  });
  test.each([
    "click",
    "type",
    "focus",
    "hover",
    "dblclick",
    "press",
    "check",
    "select",
    "scroll",
    "upload",
  ])("%s refuses a nodeIndex when its document snapshot store has disappeared", async (action) => {
    await withDom('<input id="original" value="Keep this">', async (win) => {
      enableNativeInput();
      let events = 0;
      const original = win.document.querySelector("#original")!;
      for (const event of ["click", "input", "keydown", "focus", "mouseover", "dblclick"]) {
        original.addEventListener(event, () => {
          events += 1;
        });
      }
      await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* BrowserTools;
          const snapshot = yield* tools.runBrowserTool("snapshot", { tabId: 1 });
          const nodes = (snapshot.snapshot as { nodes: Array<{ index: number; selector: string }> })
            .nodes;
          const index = nodes.find((node) => node.selector === "#original")!.index;
          // Same URL reload/frame replacement creates a new isolated-world global with no store.
          Reflect.deleteProperty(globalThis, "__executorSnapshots");
          const result = yield* tools.runBrowserTool(action, {
            tabId: 1,
            nodeIndex: index,
            text: "changed",
            key: "x",
            deltaY: 10,
          });
          expect(result.ok).toBe(false);
          expect(result.error).toMatch(/snapshot.*expired.*new snapshot/i);
        }).pipe(Effect.provide(makeToolsLayer())),
      );
      expect(events).toBe(0);
      expect((original as unknown as HTMLInputElement).value).toBe("Keep this");
      expect(state.mouseCalls).toEqual([]);
      expect(state.keyCalls).toEqual([]);
    });
  });

  test("a saved reference cannot be used in a replacement document, even if its old element is still connected", async () => {
    await withDom('<button id="target">Original</button>', async (win) => {
      const { Window } = await import("happy-dom");
      const replacement = new Window({ url: "https://example.test" });
      replacement.document.body.innerHTML = '<button id="target">Replacement</button>';
      let clicks = 0;
      replacement.document.querySelector("#target")!.addEventListener("click", () => {
        clicks += 1;
      });
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const tools = yield* BrowserTools;
            yield* tools.runBrowserTool("snapshot", { tabId: 1 });
            expect(win.document.querySelector("#target")!.isConnected).toBe(true);
            Object.defineProperty(globalThis, "document", {
              value: replacement.document,
              configurable: true,
              writable: true,
            });
            const result = yield* tools.runBrowserTool("click", { tabId: 1, nodeIndex: 0 });
            expect(result.ok).toBe(false);
            expect(result.error).toMatch(/new snapshot/i);
          }).pipe(Effect.provide(makeToolsLayer())),
        );
        expect(clicks).toBe(0);
      } finally {
        await replacement.happyDOM.close();
      }
    });
  });

  test("an expired snapshot in a replaced subframe never resolves its selector in that frame", async () => {
    await withDom('<button id="target">Frame target</button>', async (win) => {
      let frameId = 8;
      let clicks = 0;
      win.document.querySelector("#target")!.addEventListener("click", () => {
        clicks += 1;
      });
      state.executeScript = ({ func, args }) => [{ frameId, result: func(...args) }];
      await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* BrowserTools;
          yield* tools.runBrowserTool("snapshot", { tabId: 1 });
          Reflect.deleteProperty(globalThis, "__executorSnapshots");
          frameId = 8;
          const result = yield* tools.runBrowserTool("click", { tabId: 1, nodeIndex: 0 });
          expect(result.ok).toBe(false);
          expect(result.error).toMatch(/new snapshot/i);
        }).pipe(Effect.provide(makeToolsLayer())),
      );
      expect(clicks).toBe(0);
    });
  });

  test.each([
    '<input id="target" disabled>',
    '<div inert><input id="target"></div>',
    '<div id="target">Not focusable</div>',
  ])("native targeted press requires successful focus: %s", async (markup) => {
    await withDom(`<input id="neighbor" value="Keep this">${markup}`, async (win) => {
      enableNativeInput();
      const neighbor = win.document.querySelector("#neighbor") as unknown as HTMLInputElement;
      neighbor.focus();
      const target = win.document.querySelector("#target")!;
      // happy-dom focuses ordinary divs; Chromium leaves focus on the prior input.
      if (target.tagName === "DIV") (target as unknown as HTMLElement).focus = () => {};
      const result = await runTool("press", { tabId: 1, selector: "#target", key: "z" });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/focus/i);
      expect(state.keyCalls).toEqual([]);
      expect(win.document.activeElement).toBe(neighbor);
      expect(neighbor.value).toBe("Keep this");
    });
  });

  test("untargeted type requires a focused editable and targeted type rejects inert controls", async () => {
    await withDom(
      '<input id="neighbor" value="Keep this"><div inert><input id="target"></div>',
      async (win) => {
        expect(win.document.activeElement).toBe(win.document.body);
        const result = await runTool("type", { tabId: 1, text: "changed" });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/No input focused/i);
        expect((win.document.querySelector("#neighbor") as unknown as HTMLInputElement).value).toBe(
          "Keep this",
        );
        const inert = await runTool("type", { tabId: 1, selector: "#target", text: "changed" });
        expect(inert.ok).toBe(false);
        expect((win.document.querySelector("#target") as unknown as HTMLInputElement).value).toBe(
          "",
        );
      },
    );
  });

  test.each(["click", "hover", "dblclick"])(
    "native %s shares hit testing and respects explicit viewport points",
    async (action) => {
      await withDom(
        '<button id="covered">Covered</button><div id="overlay">Overlay</div><a id="wrapped">Wrapped</a><canvas id="canvas"></canvas>',
        async (win) => {
          enableNativeInput();
          const covered = win.document.querySelector("#covered")!;
          const overlay = win.document.querySelector("#overlay")!;
          const wrapped = win.document.querySelector("#wrapped")!;
          const canvas = win.document.querySelector("#canvas")!;
          Object.defineProperty(covered, "getClientRects", {
            value: () => [new win.DOMRect(10, 10, 100, 30)],
          });
          Object.defineProperty(wrapped, "getClientRects", {
            value: () => [new win.DOMRect(10, 50, 80, 20), new win.DOMRect(10, 74, 80, 20)],
          });
          let scrolls = 0;
          (canvas as unknown as HTMLElement).scrollIntoView = () => {
            scrolls += 1;
          };
          Object.defineProperty(win.document, "elementFromPoint", {
            value: (x: number, y: number) =>
              y === 84 ? wrapped : x === 13 && y === 17 ? canvas : overlay,
          });
          const obscured = await runTool(action, { tabId: 1, selector: "#covered" });
          expect(obscured.ok).toBe(false);
          expect(obscured.error).toMatch(/obscured.*overlay/i);
          expect(state.mouseCalls).toEqual([]);
          const line = await runTool(action, { tabId: 1, selector: "#wrapped" });
          expect(line.ok).toBe(true);
          expect(state.mouseCalls).toEqual([{ action, x: 50, y: 84 }]);
          const point = await runTool(action, { tabId: 1, x: 13, y: 17 });
          expect(point.ok).toBe(true);
          expect(state.mouseCalls[1]).toEqual({ action, x: 13, y: 17 });
          expect(scrolls).toBe(0);
        },
      );
    },
  );

  test("find searches beyond snapshot limits, preserves accessible names and ranking, and waits cannot mistake late matches for absence", async () => {
    const buttons = Array.from(
      { length: 1002 },
      (_, index) => `<button id="b${index}">${index === 1001 ? "Save" : "Save draft"}</button>`,
    ).join("");
    await withDom(
      `${buttons}<label for="email">Account address</label><input id="email"><span id="label">Confirm order</span><button id="labelled" aria-labelledby="label"></button>`,
      async () => {
        const found = await runTool("find", { tabId: 1, role: "button", text: "Save", limit: 1 });
        expect(found.ok).toBe(true);
        expect((found.matches as Array<{ selector: string }>).map((node) => node.selector)).toEqual(
          ["#b1001"],
        );
        const labelled = await runTool("find", {
          tabId: 1,
          text: "Confirm order",
          role: "button",
          exact: true,
        });
        expect(
          (labelled.matches as Array<{ selector: string }>).map((node) => node.selector),
        ).toEqual(["#labelled"]);
        const input = await runTool("find", {
          tabId: 1,
          text: "Account address",
          role: "textbox",
          exact: true,
        });
        expect((input.matches as Array<{ selector: string }>).map((node) => node.selector)).toEqual(
          ["#email"],
        );
        for (const state of ["hidden", "gone"]) {
          const waited = await runTool("wait", {
            tabId: 1,
            role: "button",
            text: "Save",
            exact: true,
            state,
            timeoutMs: 100,
          });
          expect(waited.ok).toBe(false);
          expect(waited.code).toBe("TIMEOUT");
        }
      },
    );
  });

  test("find applies its result limit after ranking matches from late subframes", async () => {
    await withDom('<button id="target">Save draft</button>', async (win) => {
      state.executeScript = ({ func, args }) => {
        const target = win.document.querySelector("#target")!;
        const frames = [];
        for (const [frameId, text] of [
          [0, "Save draft"],
          [15, "Save"],
        ] as const) {
          target.textContent = text;
          frames.push({ frameId, result: func(...args) });
        }
        return frames;
      };
      const found = await runTool("find", { tabId: 1, text: "Save", role: "button", limit: 1 });
      expect(found.ok).toBe(true);
      expect((found.matches as Array<{ frameId: number }>).map((node) => node.frameId)).toEqual([
        15,
      ]);
    });
  });

  test("navigate does not replace a missing pinned tab and respects inactive creation for an unpinned request", async () => {
    const pinned = await runTool("navigate", {
      tabId: 404,
      url: "https://example.test/new",
      active: false,
    });
    expect(pinned.ok).toBe(false);
    expect(pinned.code).toBe("NO_TARGET_TAB");
    expect(state.tabs.has(20)).toBe(false);
    state.tabs.clear();
    state.pendingCreate = (tab) => {
      tab.url = "https://example.test/new";
      tab.status = "complete";
    };
    const unpinned = await runTool("navigate", { url: "https://example.test/new", active: false });
    expect(unpinned.ok).toBe(true);
    expect(state.tabs.get(20)?.active).toBe(false);
  });

  test("check reports the actual state when disabled or cancelled controls cannot change", async () => {
    await withDom(
      '<input id="disabled" type="checkbox" disabled><input id="cancelled" type="checkbox">',
      async (win) => {
        win.document
          .querySelector("#cancelled")!
          .addEventListener("click", (event) => event.preventDefault());
        for (const selector of ["#disabled", "#cancelled"]) {
          const result = await runTool("check", { tabId: 1, selector });
          expect(result.ok).toBe(false);
          expect(result.checked).toBe(false);
          expect(result.error).toMatch(/requested state/i);
          expect(result.error).toContain("checked=false");
        }
        const alreadyUnchecked = await runTool("check", {
          tabId: 1,
          selector: "#disabled",
          checked: false,
        });
        expect(alreadyUnchecked.ok).toBe(true);
        expect(alreadyUnchecked.checked).toBe(false);
      },
    );
  });
  test.each(["click", "type", "scroll"])(
    "%s asks for a fresh snapshot when its saved frame was removed",
    async (action) => {
      await withDom('<input id="target">', async () => {
        await Effect.runPromise(
          Effect.gen(function* () {
            const tools = yield* BrowserTools;
            yield* tools.runBrowserTool("snapshot", { tabId: 1 });
            state.executeScript = () => {
              throw new Error("Frame with ID 8 was removed.");
            };
            const result = yield* tools.runBrowserTool(action, {
              tabId: 1,
              nodeIndex: 0,
              text: "x",
              deltaY: 10,
            });
            expect(result.ok).toBe(false);
            expect(result.error).toMatch(/frame expired.*new snapshot/i);
          }).pipe(Effect.provide(makeToolsLayer())),
        );
      });
    },
  );

  test("native press and untargeted type use the requested focused editable input", async () => {
    await withDom('<input id="neighbor" value="Keep this"><input id="target">', async (win) => {
      enableNativeInput();
      const neighbor = win.document.querySelector("#neighbor") as unknown as HTMLInputElement;
      const target = win.document.querySelector("#target") as unknown as HTMLInputElement;
      neighbor.focus();
      const result = await runTool("press", { tabId: 1, selector: "#target", key: "z" });
      expect(result.ok).toBe(true);
      expect(win.document.activeElement).toBe(target);
      expect(state.keyCalls).toEqual(["z"]);
      expect(neighbor.value).toBe("Keep this");
      const typed = await runTool("type", { tabId: 1, text: "updated" });
      expect(typed.ok).toBe(true);
      expect(target.value).toBe("updated");
      expect(neighbor.value).toBe("Keep this");
    });
  });

  test("find traverses deep documents and preserves href fallback semantics", async () => {
    await withDom(
      `${"<div>".repeat(80)}<button id="deep">Deep match</button>${"</div>".repeat(80)}<a id="href" href="/destination"></a>`,
      async () => {
        const deep = await runTool("find", {
          tabId: 1,
          text: "Deep match",
          role: "button",
          exact: true,
        });
        expect((deep.matches as Array<{ selector: string }>).map((node) => node.selector)).toEqual([
          "#deep",
        ]);
        const href = await runTool("find", { tabId: 1, text: "destination", role: "link" });
        expect((href.matches as Array<{ selector: string }>).map((node) => node.selector)).toEqual([
          "#href",
        ]);
        const exact = await runTool("find", { tabId: 1, text: "/destination", exact: true });
        expect(exact.matches).toEqual([]);
      },
    );
  });
});

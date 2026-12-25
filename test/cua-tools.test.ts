import { Effect, Layer } from "effect";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { browserActivityEntry } from "../src/implementation/activity.ts";
import { BrowserTools, BrowserToolsLive } from "../src/implementation/browser-tools.ts";
import { CdpToolsLive } from "../src/implementation/cdp-tools.ts";
import { toolExecutionTimeoutMs } from "../src/implementation/channel.ts";
import {
  actionToolCall,
  inspectFrame,
  parseHotkey,
  refIndex,
  toViewportPoint,
} from "../src/implementation/cua-tools.ts";
import { SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { makeMemoryStorageLayer } from "./helpers.ts";

type Listener = (source: { tabId: number }, method: string, params: unknown) => void;
type Sent = { method: string; params: Record<string, unknown> };

const world = {
  store: {} as Record<string, unknown>,
  url: "https://example.test/",
  tabActive: true,
  sent: [] as Sent[],
  captures: 0,
  listeners: [] as Listener[],
  onSend: null as ((sent: Sent) => Promise<unknown> | undefined) | null,
  /** Answers of embedded frames, beside the real top page. */
  childFrames: [] as unknown[],
  inspectable: true,
};

let win: Window;
let restore: () => void = () => {};

const settings = (patch: Record<string, unknown> = {}) => {
  world.store.settings = { groupTitle: "Executor", ...patch };
};

function openPage(html: string) {
  restore();
  win = new Window({ url: world.url, width: 800, height: 600 });
  win.document.body.innerHTML = html;
  for (const [index, element] of [...win.document.querySelectorAll("*")].entries()) {
    element.getBoundingClientRect = () => new win.DOMRect(10, 40 * index, 100, 30);
    (element as unknown as HTMLElement).scrollIntoView = () => {};
  }
  win.document.elementFromPoint = () =>
    win.document.querySelector("iframe, #target") ?? win.document.body;
  const globals: Record<string, unknown> = {
    window: win,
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
  const before = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  restore = () => {
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    restore = () => {};
  };
}

const tab = () => ({
  id: 1,
  groupId: 11,
  windowId: 1,
  url: world.url,
  title: "Page",
  active: world.tabActive,
  status: "complete",
});

function installChrome() {
  const none = { addListener() {}, removeListener() {} };
  (globalThis as { chrome?: unknown }).chrome = {
    tabGroups: {
      get: async (id: number) => ({ id }),
      query: async () => [],
      update: async () => {},
    },
    tabs: {
      query: async () => [tab()],
      get: async () => tab(),
      update: async () => tab(),
      captureVisibleTab: async () => {
        world.captures += 1;
        return "data:image/jpeg;base64,AAAA";
      },
      onUpdated: none,
    },
    scripting: {
      executeScript: async ({
        func,
        args,
      }: {
        func: (...args: unknown[]) => unknown;
        args: unknown[];
      }) => {
        const inspecting = (func as unknown) === inspectFrame;
        if (inspecting && !world.inspectable) throw new Error("no access");
        return [
          { frameId: 0, result: func(...args) },
          ...(inspecting
            ? world.childFrames.map((result, at) => ({ frameId: at + 1, result }))
            : []),
        ];
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target: unknown, method: string, params: Record<string, unknown>) => {
        const sent = { method, params };
        world.sent.push(sent);
        return (await world.onSend?.(sent)) ?? {};
      },
      onEvent: { addListener: (listener: Listener) => world.listeners.push(listener) },
      onDetach: none,
    },
  };
}

type Result = Record<string, unknown>;
type Node = {
  ref: string;
  role?: string;
  name?: string;
  interactive: boolean;
  box: unknown;
  value?: string;
};
const nodesOf = (result: Result) => (result.snapshot as { nodes: Node[] }).nodes;
const snapshotIdOf = (result: Result) => (result.snapshot as { snapshotId: number }).snapshotId;

/** One set of tools for several calls, so that a snapshot is still known to the next one. */
async function session(
  calls: (run: (tool: string, args?: Result) => Promise<Result>) => Promise<void>,
) {
  const storage = makeMemoryStorageLayer(world.store);
  const layer = BrowserToolsLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(SettingsStoreLive.pipe(Layer.provideMerge(storage)), CdpToolsLive),
    ),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const tools = yield* BrowserTools;
      yield* Effect.promise(() =>
        calls((tool, args = {}) => Effect.runPromise(tools.runBrowserTool(tool, args))),
      );
    }).pipe(Effect.provide(layer)),
  );
}

async function once(tool: string, args: Result = {}): Promise<Result> {
  let result: Result = {};
  await session(async (run) => {
    result = await run(tool, args);
  });
  return result;
}

const mouse = () =>
  world.sent
    .filter(({ method }) => method === "Input.dispatchMouseEvent")
    .map(({ params }) => params);

beforeEach(() => {
  Object.assign(world, {
    store: { executorAgentGroupId: 11, executorAgentGroupMigrated: true },
    url: "https://example.test/",
    tabActive: true,
    sent: [],
    captures: 0,
    listeners: [],
    onSend: null,
    childFrames: [],
    inspectable: true,
  });
  settings();
  installChrome();
  openPage(
    `<h1>Title</h1><button id="target">Save</button><input aria-label="Email" value="a@b.test">`,
  );
});

afterEach(() => restore());

describe("snapshot", () => {
  test("names elements @e1, @e2, … with role, name, box and whether they can be used", async () => {
    const result = await once("snapshot");
    expect(nodesOf(result)).toMatchObject([
      { ref: "@e1", role: "heading", name: "Title", interactive: false },
      { ref: "@e2", role: "button", name: "Save", interactive: true },
      { ref: "@e3", role: "textbox", name: "Email", interactive: true },
    ]);
    expect(nodesOf(result)[0]!.box).toMatchObject({ x: 10, width: 100, height: 30 });
    expect(result.screenshot).toBeUndefined();
    expect(world.captures).toBe(0);
  });

  test("never gives what is typed in a password field", async () => {
    openPage(`<input type="password" aria-label="Password" value="hunter2">`);
    expect(JSON.stringify(await once("snapshot"))).not.toContain("hunter2");
  });

  test("a token works in every element tool and in act, until the page is read again", async () => {
    let clicks = 0;
    win.document.querySelector("#target")!.addEventListener("click", () => {
      clicks += 1;
    });
    await session(async (run) => {
      const first = await run("snapshot");
      expect(await run("click", { ref: "@e2" })).toMatchObject({ ok: true });
      expect(await run("act", { action: { kind: "click", ref: "@e2" } })).toMatchObject({
        ok: true,
      });
      expect(clicks).toBe(2);

      const typed = await run("act", { kind: "type", ref: "@e3", text: "new@b.test", tabId: 1 });
      expect(typed.ok).toBe(true);
      expect((win.document.querySelector("input") as unknown as HTMLInputElement).value).toBe(
        "new@b.test",
      );

      await run("snapshot");
      const stale = await run("click", { ref: "@e2", snapshotId: snapshotIdOf(first) });
      expect(stale).toMatchObject({ ok: false, error: expect.stringContaining("expired") });
      expect(await run("click", { ref: "@e99" })).toMatchObject({ ok: false });
      expect(await run("click", { ref: "#target" })).toMatchObject({ ok: false });
      expect(await run("click", { ref: "@e2", selector: "h1" })).toMatchObject({ ok: false });
      expect(clicks).toBe(2);
    });
  });
});

describe("coordinate input needs Developer tools", () => {
  const calls: ReadonlyArray<readonly [string, Result]> = [
    ["clickAt", { x: 5, y: 5 }],
    ["drag", { fromX: 1, fromY: 1, toX: 9, toY: 9 }],
    ["hotkey", { keys: ["Control", "k"] }],
    ["act", { action: { kind: "clickAt", x: 5, y: 5 } }],
    ["act", { action: { kind: "drag", fromX: 1, fromY: 1, toX: 9, toY: 9 } }],
    ["act", { action: { kind: "hotkey", keys: ["Control", "k"] } }],
  ];

  test("refused while off, before a window opens, after it closes, and outside the group", async () => {
    const attempt = async (code: string) => {
      for (const [tool, args] of calls) {
        expect(await once(tool, { ...args, tabId: 1 }), tool).toMatchObject({ ok: false, code });
      }
    };
    await attempt("ADVANCED_MODE_DISABLED");
    settings({ cdpMode: "session" });
    await attempt("CONTROL_SESSION_REQUIRED");
    const now = Date.now();
    const control = {
      id: "c",
      mode: "limited",
      actor: "User",
      startedAt: now - 2,
      expiresAt: now - 1,
    };
    world.store.browserControlSession = control;
    await attempt("CONTROL_SESSION_REQUIRED");
    world.store.browserControlSession = { ...control, expiresAt: now + 60_000 };
    expect((await once("clickAt", { x: 5, y: 5 })).ok).toBe(true);

    world.sent = [];
    settings({ cdpMode: "always", allowedHosts: ["other.test"] });
    await attempt("HOST_NOT_IN_ALLOWLIST");
    settings({ cdpMode: "always" });
    world.store.executorAgentGroupId = 12;
    await attempt("TAB_OUTSIDE_EXECUTOR_GROUP");
    expect(world.sent).toEqual([]);
  });

  test("clickAt presses the asked button the asked number of times, in either unit", async () => {
    settings({ cdpMode: "always" });
    await once("clickAt", { x: 40, y: 50, button: "right", clicks: 2 });
    expect(mouse().map(({ type, clickCount }) => [type, clickCount])).toEqual([
      ["mouseMoved", undefined],
      ["mousePressed", 1],
      ["mouseReleased", 1],
      ["mousePressed", 2],
      ["mouseReleased", 2],
    ]);
    expect(mouse()[1]).toMatchObject({ x: 40, y: 50, button: "right", buttons: 2 });

    world.sent = [];
    await once("clickAt", { x: 0.5, y: 0.5, space: "normalized" });
    expect(mouse()[1]).toMatchObject({ x: 400, y: 300, button: "left" });

    world.sent = [];
    expect((await once("clickAt", { x: 801, y: 5 })).ok).toBe(false);
    expect((await once("clickAt", { x: "5", y: 5 })).ok).toBe(false);
    expect(mouse()).toEqual([]);
  });

  test("drag holds the button on the way, and lets go even when a move fails", async () => {
    settings({ cdpMode: "always" });
    expect((await once("drag", { fromX: 0, fromY: 0, toX: 120, toY: 60 })).ok).toBe(true);
    const events = mouse();
    expect(events[1]).toMatchObject({ type: "mousePressed", x: 0, y: 0, buttons: 1 });
    expect(
      events.slice(2, -1).every(({ type, buttons }) => type === "mouseMoved" && buttons === 1),
    ).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "mouseReleased", x: 120, y: 60, buttons: 0 });

    world.sent = [];
    world.onSend = ({ params }) =>
      params?.type === "mouseMoved" && params.buttons === 1
        ? Promise.reject(new Error("gone"))
        : undefined;
    expect((await once("drag", { fromX: 0, fromY: 0, toX: 120, toY: 60 })).ok).toBe(false);
    expect(mouse().at(-1)).toMatchObject({ type: "mouseReleased" });
  });

  test("hotkey sends the modifiers with the key", async () => {
    settings({ cdpMode: "always" });
    expect((await once("hotkey", { keys: ["Ctrl", "Shift", "k"] })).ok).toBe(true);
    const keys = world.sent.filter(({ method }) => method === "Input.dispatchKeyEvent");
    expect(keys.map(({ params }) => [params.type, params.key, params.modifiers])).toEqual([
      ["rawKeyDown", "k", 10],
      ["keyUp", "k", 10],
    ]);
  });

  test("a dialog that a click opens is reported at once, and blocks the next step", async () => {
    settings({ cdpMode: "always" });
    world.onSend = ({ params }) => {
      if (params?.type !== "mousePressed") return undefined;
      queueMicrotask(() => {
        for (const listener of world.listeners) {
          listener({ tabId: 1 }, "Page.javascriptDialogOpening", {
            type: "confirm",
            message: "Delete it?",
          });
        }
      });
      return new Promise(() => {});
    };
    await session(async (run) => {
      expect(await run("clickAt", { x: 5, y: 5 })).toMatchObject({
        ok: true,
        dialogOpen: true,
        dialog: { type: "confirm", message: "Delete it?" },
      });
      expect(await run("hotkey", { keys: ["Enter"] })).toMatchObject({
        ok: false,
        dialogOpen: true,
      });
    });
  });

  test("does not reach into an embedded page that the agent may not use", async () => {
    openPage(`<iframe></iframe>`);
    settings({ cdpMode: "always", allowedHosts: ["example.test"] });
    expect(await once("clickAt", { x: 5, y: 5 })).toMatchObject({ code: "HOST_NOT_IN_ALLOWLIST" });
    settings({ cdpMode: "always" });
    world.childFrames = [{ top: false, blocked: true, password: false }];
    expect(await once("clickAt", { x: 5, y: 5 })).toMatchObject({ code: "HOST_NOT_IN_ALLOWLIST" });
    expect(mouse()).toEqual([]);
    world.childFrames = [{ top: false, blocked: false, password: false }];
    expect((await once("clickAt", { x: 5, y: 5 })).ok).toBe(true);
  });

  test("asks for the tab to be in front", async () => {
    settings({ cdpMode: "always" });
    world.tabActive = false;
    expect(await once("clickAt", { x: 5, y: 5 })).toMatchObject({
      ok: false,
      error: expect.stringContaining("tabs.activate"),
    });
  });
});

describe("screenshots", () => {
  const ways: ReadonlyArray<readonly [string, Result]> = [
    ["screenshot", {}],
    ["screenshot", { fullPage: true }],
    ["act", { action: { kind: "screenshot" } }],
  ];
  const blockedEverywhere = async () => {
    settings({ cdpMode: "always" });
    for (const [tool, args] of ways) {
      expect(await once(tool, args)).toMatchObject({ ok: false, code: "SCREENSHOT_BLOCKED" });
    }
    const snapshot = await once("snapshot", { screenshot: true });
    expect(snapshot).toMatchObject({ ok: true, screenshotError: { code: "SCREENSHOT_BLOCKED" } });
    expect(snapshot.screenshot).toBeUndefined();
    expect(world.captures).toBe(0);
    expect(world.sent.some(({ method }) => method === "Page.captureScreenshot")).toBe(false);
  };

  test("come with a snapshot when asked for", async () => {
    expect(await once("snapshot", { screenshot: true })).toMatchObject({
      ok: true,
      screenshot: { dataUrl: "data:image/jpeg;base64,AAAA", mime: "image/jpeg" },
    });
  });

  test("are refused while a password field has the focus", async () => {
    openPage(`<input type="password">`);
    expect((await once("screenshot")).ok).toBe(true);
    world.captures = 0;
    (win.document.querySelector("input") as unknown as HTMLInputElement).focus();
    await blockedEverywhere();
  });

  test("are refused while one is filled in, inside a shadow root, or in an embedded page", async () => {
    openPage(`<input type="password" value="hunter2">`);
    await blockedEverywhere();

    openPage(`<div id="host"></div>`);
    const root = win.document.querySelector("#host")!.attachShadow({ mode: "open" });
    root.innerHTML = `<input type="password">`;
    (root.querySelector("input") as unknown as HTMLInputElement).focus();
    await blockedEverywhere();

    openPage(`<p>Hello</p>`);
    world.childFrames = [{ top: false, blocked: false, password: true }];
    await blockedEverywhere();
  });

  test("are refused on an excluded site and where the page can't be checked", async () => {
    world.url = "https://secure.chase.com/";
    openPage(`<p>Balance</p>`);
    await blockedEverywhere();
    world.url = "https://example.test/";
    openPage(`<p>Hello</p>`);
    world.inspectable = false;
    await blockedEverywhere();
  });

  test("only the user's own setting lifts the refusal, never an argument", async () => {
    openPage(`<input type="password" value="hunter2">`);
    const args = { allowSensitive: true, allowSensitiveScreenshots: true };
    expect((await once("screenshot", args)).ok).toBe(false);
    settings({ allowSensitiveScreenshots: true });
    expect((await once("screenshot")).ok).toBe(true);
  });
});

describe("actions", () => {
  test("take Desk's BrowserControl actions as they are", () => {
    const desk: ReadonlyArray<readonly [Result, string, Result]> = [
      [{ kind: "click", ref: "@e1" }, "click", { ref: "@e1" }],
      [{ kind: "dblclick", ref: "@e1" }, "dblclick", { ref: "@e1" }],
      [{ kind: "hover", ref: "@e1" }, "hover", { ref: "@e1" }],
      [
        { kind: "type", ref: "@e1", text: "hi", submit: true },
        "type",
        { ref: "@e1", text: "hi", submit: true },
      ],
      [{ kind: "press", key: "Enter" }, "press", { key: "Enter" }],
      [{ kind: "scroll", dx: 1, dy: 2 }, "scroll", { deltaX: 1, deltaY: 2 }],
      [
        { kind: "waitFor", text: "Done", gone: true, timeoutMs: 500 },
        "wait",
        { text: "Done", state: "gone", timeoutMs: 500 },
      ],
      [{ kind: "navigate", url: "https://a.test" }, "navigate", { url: "https://a.test" }],
    ];
    for (const [action, tool, args] of desk) {
      const value = { tool, args: { ...args, tabId: 4 } };
      expect(actionToolCall({ tabId: 4, action })).toEqual({ ok: true, value });
      expect(actionToolCall({ tabId: 4, ...action })).toEqual({ ok: true, value });
    }
  });

  test("refuse what is unknown, without repeating it", () => {
    for (const action of [
      { kind: "evaluate", expression: "document.cookie" },
      { kind: "type", ref: "@e1", text: "hunter2", extra: 1 },
      { kind: "type", text: "hunter2" },
      { kind: "waitFor", text: " " },
      {},
    ]) {
      const result = actionToolCall({ action });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/hunter2|cookie/);
    }
    expect(actionToolCall({ action: { kind: "click", ref: "@e1" }, ref: "@e2" }).ok).toBe(false);
  });

  test("the activity log keeps what was done, and neither text nor lone keys", () => {
    const entry = (tool: string, args: Result) =>
      browserActivityEntry({ id: "j", tool, args }, { ok: true }, 1, 2);
    const typed = entry("act", { action: { kind: "type", ref: "@e1", text: "hunter2" } });
    expect(typed.summary).toBe("Typed into a page");
    expect(JSON.stringify(typed)).not.toContain("hunter2");
    expect(entry("hotkey", { keys: ["h"] }).detail).toBe("Key not retained");
    expect(entry("hotkey", { keys: ["Ctrl", "k"] }).detail).toBe("Control+k");
    expect(entry("clickAt", { x: 3, y: 4 }).detail).toBe("3, 4");
  });

  test("get the time limit of what they do", () => {
    const act = (action: Result) => toolExecutionTimeoutMs("act", { action });
    expect(act({ kind: "waitFor", text: "x", timeoutMs: 90_000 })).toBe(92_000);
    expect(act({ kind: "navigate", url: "https://a.test" })).toBe(
      toolExecutionTimeoutMs("navigate", {}),
    );
    expect(act({ kind: "click", ref: "@e1" })).toBe(toolExecutionTimeoutMs("click", {}));
  });

  test("tokens, points and key combinations are read strictly", () => {
    expect(["@e1", "e12", "@e0", "@e", "1", "@e1x"].map(refIndex)).toEqual([
      0,
      11,
      null,
      null,
      null,
      null,
    ]);
    const viewport = { width: 100, height: 50, scale: 2 };
    expect(toViewportPoint({ x: 1, y: 1 }, "normalized", viewport)).toEqual({
      ok: true,
      value: { x: 99, y: 49 },
    });
    expect(toViewportPoint({ x: Number.NaN, y: 1 }, "css", viewport).ok).toBe(false);
    expect(parseHotkey([]).ok).toBe(false);
    expect(parseHotkey(["k", "Control"]).ok).toBe(false);
    expect(parseHotkey(["cmd", "k"])).toEqual({
      ok: true,
      value: { key: "k", modifiers: ["Meta"] },
    });
  });

  test("an agent can see whether sync is on, and no site", async () => {
    world.store.sessionSyncReceipt = {
      direction: "push",
      workspaceId: "default",
      origins: 2,
      skipped: 0,
      digest: "sha256:ab",
      at: 5,
      targets: ["browser-tee"],
    };
    expect(await once("session.sync.status")).toMatchObject({
      ok: true,
      enabled: true,
      workspaceId: "default",
      lastSync: { origins: 2 },
    });
    for (const tool of ["session.sync.push", "session.sync.apply", "session.sync.key"]) {
      expect(await once(tool)).toMatchObject({ ok: false, code: "TOOL_NOT_SUPPORTED" });
    }
  });
});

import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { ExtensionStatus, RuntimeRequest } from "../src/contracts/rpc.ts";
import { syncBinding } from "../src/implementation/session-policy.ts";

/** The real background worker, with a Chrome and a server that are not. */
const ID = "a".repeat(32);
const TANK = "https://exec.example:4400";
const PAGE = { id: 1, groupId: 11, windowId: 1, active: true, status: "complete" };

type Message = (
  message: RuntimeRequest,
  sender: { id: string; url: string },
  answer: (value: unknown) => void,
) => void;

const world = {
  store: {
    settings: {
      executorUrl: TANK,
      executorApiKey: "exp_test",
      cdpMode: "always",
      accessMode: "full",
      fullAccess: "always",
    },
  } as Record<string, unknown>,
  /** What Chrome was asked to do, in order. */
  log: [] as string[],
  icons: [] as string[],
  title: "",
  /** The tabs that were led to another address. */
  led: [] as unknown[],
  announced: [] as unknown[],
  saveFails: false,
  /** So many reads are still answered. */
  reads: Infinity,
  /** One key that Chrome does not store. */
  failingKey: "",
  saveGate: null as Promise<void> | null,
  letSave: () => {},
  jobs: [] as Array<Record<string, unknown>>,
  wake: () => {},
  answers: new Map<string, Record<string, unknown>>(),
};
let onMessage: Message = () => {};
let onCommand: (command: string) => void = () => {};
type Updated = (tabId: number, change: { url?: string }, tab: unknown) => void;
const onUpdated: Updated[] = [];

const pick = (store: Record<string, unknown>, keys: string | readonly string[]) =>
  Object.fromEntries([keys].flat().flatMap((key) => (key in store ? [[key, store[key]]] : [])));

function installChrome() {
  const none = { addListener() {}, removeListener() {} };
  const tab = { ...PAGE, url: "https://example.test/", title: "Page" };
  const session: Record<string, unknown> = {};
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      id: ID,
      getManifest: () => ({ version: "0.1.1" }),
      onMessage: { addListener: (listener: Message) => (onMessage = listener) },
    },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          if ((world.reads -= 1) < 0) throw new Error("Chrome's own words");
          return pick(world.store, keys);
        },
        set: async (items: Record<string, unknown>) => {
          if ("settings" in items) world.log.push("save");
          await world.saveGate;
          if (world.saveFails || world.failingKey in items) throw new Error("QUOTA_BYTES");
          Object.assign(world.store, items);
        },
        remove: async () => {},
      },
      session: {
        get: async (keys: string | string[]) => pick(session, keys),
        set: async (items: Record<string, unknown>) => {
          Object.assign(session, items);
          world.announced.push(items.agentUse);
        },
        remove: async () => {},
      },
    },
    action: {
      setIcon: async ({ path }: { path: Record<string, string> }) => {
        world.icons.push(/-(\w+)\.png/.exec(path[16] ?? "")?.[1] ?? "");
      },
      setBadgeText: async () => {},
      setTitle: async ({ title }: { title: string }) => {
        world.title = title;
      },
    },
    commands: {
      onCommand: { addListener: (listener: typeof onCommand) => (onCommand = listener) },
    },
    tabs: {
      query: async () => [tab],
      get: async () => tab,
      update: async (tabId: number, { url }: { url?: string }) => {
        world.led.push([tabId, url]);
        return tab;
      },
      onUpdated: { addListener: (listener: Updated) => onUpdated.push(listener) },
    },
    tabGroups: {
      get: async (id: number) => ({ id }),
      query: async () => [],
      update: async () => {},
    },
    scripting: { executeScript: async () => [] },
    debugger: {
      attach: async () => {},
      detach: async () => {
        world.log.push("detach");
      },
      sendCommand: async (_target: unknown, method: string) => {
        if (method === "Runtime.evaluate") {
          world.log.push("evaluate");
          return new Promise(() => {});
        }
        if (method === "Runtime.terminateExecution") world.log.push("terminate");
        return {};
      },
      onEvent: none,
      onDetach: none,
    },
  };
}

function installServer() {
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    const json = (body: unknown) => Response.json(body);
    if (init.method === "POST" && url.endsWith("/session")) {
      return json({ sessionId: "bbs_1", connection: "desktop" });
    }
    if (url.includes("/jobs")) {
      if (world.jobs.length === 0) await new Promise<void>((resolve) => (world.wake = resolve));
      return json({ jobs: world.jobs.splice(0) });
    }
    if (url.endsWith("/result")) {
      const { jobId, result } = JSON.parse(String(init.body));
      world.answers.set(jobId, result);
      return json({});
    }
    return init.method === "PATCH" ? json({}) : new Response("missing", { status: 404 });
  });
}

const ask = <T>(message: RuntimeRequest) =>
  new Promise<T>((resolve) =>
    onMessage(message, { id: ID, url: `chrome-extension://${ID}/sidebar.html` }, (value) =>
      resolve(value as T),
    ),
  );
const pause = (paused: boolean) =>
  ask<{ ok: boolean; error?: string }>({ _tag: "SetAgentsPaused", paused });
const status = () => ask<ExtensionStatus>({ _tag: "GetStatus" });
/** Chrome takes its time to store something, until `world.letSave()`. */
const holdSaves = () => {
  world.saveGate = new Promise((resolve) => {
    world.letSave = () => {
      world.saveGate = null;
      resolve();
    };
  });
};
const send = (id: string, tool: string, args: Record<string, unknown> = {}) => {
  world.jobs.push({ id, tool, args });
  world.wake();
};

beforeAll(async () => {
  vi.stubEnv("DESK_ORIGINS", "https://other.example,https://desk.example");
  installChrome();
  installServer();
  await import("../src/background/index.ts");
  await vi.waitFor(() => expect(world.icons.at(-1)).toBe("live"), { timeout: 8_000 });
});

afterEach(async () => {
  world.saveFails = false;
  world.failingKey = "";
  world.letSave();
  await pause(false);
  world.icons = [];
});

describe("changes from two windows at once", () => {
  test("only one of two gets the last place for a workspace, and the other hears why", async () => {
    const add = (id: string) =>
      ask<{ ok: boolean; error?: string }>({
        _tag: "PatchSessionSync",
        patch: { addWorkspace: id, workspaceId: id },
      });
    for (let index = 0; index < 28; index++) expect(await add(`w${index}`)).toEqual({ ok: true });
    const answers = await Promise.all([add("one"), add("two")]);
    expect(answers.map(({ ok }) => ok)).toEqual([true, false]);
    expect(answers[1]?.error).toMatch(/32 workspaces/);
    const { sessionSync } = (await status()).settings;
    expect(sessionSync.workspaces).toHaveLength(32);
    expect(sessionSync.workspaceId).toBe("one");
  });
});

describe("forgetting a workspace", () => {
  const SITES = ["https://github.com"];
  const choices = () =>
    (world.store.sessionSyncHistory as { choice: { origins: Record<string, unknown> } }).choice
      .origins;
  const patch = (change: object) =>
    ask<{ ok: boolean; error?: string }>({ _tag: "PatchSessionSync", patch: change });
  const has = async (id: string) =>
    (await status()).settings.sessionSync.workspaces.some((workspace) => workspace.id === id);

  test("takes its chosen sites along only once the change is saved", async () => {
    world.store.sessionSyncHistory = {
      browserId: "b",
      at: null,
      untold: false,
      seen: {},
      choice: {
        id: "1",
        executorUrl: TANK,
        credentialGeneration: 0,
        origins: { work: SITES, personal: SITES },
      },
    };
    const refused = await patch({ removeWorkspace: "work", addWorkspace: "not an id" });
    expect(refused).toEqual({ ok: false, error: "That is not a workspace ID." });
    expect(await has("work")).toBe(true);
    expect(choices()).toEqual({ work: SITES, personal: SITES });

    world.failingKey = "settings";
    expect((await patch({ removeWorkspace: "work" })).ok).toBe(false);
    expect(await has("work")).toBe(true);
    expect(choices()).toEqual({ work: SITES, personal: SITES });

    world.failingKey = "";
    expect(await patch({ removeWorkspace: "work" })).toEqual({ ok: true });
    expect(await has("work")).toBe(false);
    expect(choices()).toEqual({ personal: SITES });

    // The workspace is gone, so this is no failure, but the user hears what stayed behind.
    const warning =
      "The workspace is forgotten, but some local sync data for it could not be removed.";
    world.failingKey = "sessionSyncHistory";
    expect(await patch({ removeWorkspace: "personal" })).toEqual({ ok: true, warning });
    expect(await has("personal")).toBe(false);

    await patch({ addWorkspace: "again" });
    world.store.sessionSyncReceipts = { again: {} };
    world.failingKey = "sessionSyncReceipts";
    expect(await patch({ removeWorkspace: "again" })).toEqual({ ok: true, warning });
  });
});

test("a request that ends without an answer is told in our own words", async () => {
  const { settings } = await status();
  // The sign-in is checked after the first read, and there the storage refuses twice.
  world.reads = 1;
  const answer = await ask({ _tag: "ApplySessions", ...syncBinding(settings) });
  world.reads = Infinity;
  const error = "The extension stopped before it answered.";
  expect(answer).toEqual({ ok: false, error, code: "no_answer" });
});

describe("the pause in the background worker", () => {
  test("take over ends the script and lets go of the tab before the pause is saved", async () => {
    send("long", "evaluate", { tabId: 1, expression: "for (;;) {}" });
    await vi.waitFor(() => expect(world.log).toContain("evaluate"));
    world.log = [];
    holdSaves();
    const answer = pause(true);
    await vi.waitFor(() => expect(world.log).toContain("detach"));
    expect(world.log.indexOf("terminate")).toBeLessThan(world.log.indexOf("detach"));
    await vi.waitFor(() =>
      expect(world.answers.get("long")).toMatchObject({ ok: false, code: "USER_PAUSED" }),
    );
    expect((world.store.settings as { agentsPaused?: boolean }).agentsPaused).not.toBe(true);
    world.letSave();
    expect(await answer).toEqual({ ok: true });
    expect((world.store.settings as { agentsPaused?: boolean }).agentsPaused).toBe(true);
  });

  test("the last press counts, also when an earlier one is still being saved", async () => {
    holdSaves();
    const both = [pause(true), pause(false)];
    world.letSave();
    await Promise.all(both);
    expect((world.store.settings as { agentsPaused?: boolean }).agentsPaused).toBe(false);
    expect((await status()).settings.agentsPaused).toBe(false);
  });

  test("a call that only asks for the status does not light the icon while paused", async () => {
    for (const saveFails of [false, true]) {
      await pause(false);
      world.saveFails = saveFails;
      await pause(true);
      world.saveFails = false;
      world.icons = [];
      const { title } = world;
      const id = `status-${saveFails}`;
      send(id, "session.status");
      await vi.waitFor(() => expect(world.answers.get(id)).toMatchObject({ paused: true }));
      expect(world.icons).not.toContain("active");
      expect(world.title).toBe(title);
    }
  });

  test("a pause that could not be saved says how long it lasts", async () => {
    world.saveFails = true;
    const { ok, error } = await pause(true);
    expect(ok).toBe(false);
    expect(error).toContain("only while the extension stays awake");
    expect(error).not.toMatch(/restart/i);
    const now = await status();
    expect(now.settings.agentsPaused).toBe(true);
    expect(now.pauseProblem).toBe(error);
    world.saveFails = false;
    expect(await pause(false)).toEqual({ ok: true });
    expect((await status()).pauseProblem).toBeUndefined();
  });

  test("the shortcut shows on the toolbar and in the panel that its pause was not saved", async () => {
    world.saveFails = true;
    world.announced = [];
    onCommand("toggle-agents");
    await vi.waitFor(() => expect(world.title).toMatch(/could not save/));
    expect(world.icons.at(-1)).toBe("error");
    // The open panel hears of it, though nothing in the settings changed.
    expect(world.announced.length).toBeGreaterThan(0);
    expect((await status()).pauseProblem).toMatch(/could not save/);

    world.saveFails = false;
    onCommand("toggle-agents");
    await vi.waitFor(() => expect(world.icons.at(-1)).toBe("live"));
    expect(world.title).not.toMatch(/could not save/);
  });
});

describe("a Google sign-in that a Desk of this build started", () => {
  test("comes back to that Desk in its own tab, by the addresses that Chrome reports", async () => {
    const state = `desk.${"a".repeat(43)}`;
    const answer = new URLSearchParams({ state, code: "4/0made-up_code" });
    const google = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      redirect_uri: "http://127.0.0.1:47615",
      state,
    })}`;
    const visit = (tabId: number, url: string) => {
      for (const listener of onUpdated) listener(tabId, { url }, { ...PAGE, id: tabId, url });
    };
    world.led = [];
    visit(7, `https://desk.example/oauth/start#${new URLSearchParams({ to: google })}`);
    visit(7, google);
    visit(8, `http://127.0.0.1:47615/?${answer}`);
    visit(7, `http://127.0.0.1:47615/?${answer}`);
    await vi.waitFor(() => expect(world.led.length).toBeGreaterThan(0));
    expect(world.led).toEqual([[7, `https://desk.example/oauth/return#${answer}`]]);
  });
});

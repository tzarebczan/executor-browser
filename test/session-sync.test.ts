import { Effect, Layer, Option } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  SESSION_BUNDLE_SCHEMA,
  SESSION_SYNC_DEFAULTS,
  type SealedSessionBundle,
  type SessionBundle,
  type SessionSyncError,
  type SessionSyncPolicy,
} from "../src/contracts/session-sync.ts";
import {
  SETTINGS_DEFAULTS,
  redactSettings,
  type ExtensionSettings,
} from "../src/contracts/settings.ts";
import { ChromeApiError } from "../src/contracts/errors.ts";
import { ChromeStorage } from "../src/contracts/services.ts";
import { BrowserChannel } from "../src/implementation/channel.ts";
import { redactText } from "../src/implementation/redact.ts";
import {
  isSyncableOrigin,
  applySessionSyncPatch,
  meetsHardwarePolicy,
  normalizeSessionSyncPolicy,
  patchProblem,
  syncBinding,
} from "../src/implementation/session-policy.ts";
import {
  createSyncKey,
  openSessionBundle,
  sealSessionBundle,
  syncKeyFingerprint,
  syncKeyFingerprints,
  syncKeyId,
} from "../src/implementation/session-seal.ts";
import { receiptOf } from "../src/implementation/session-sync-receipt.ts";
import { SessionSync, SessionSyncLive } from "../src/implementation/session-sync.ts";
import { SettingsStore, SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { receiptNotice, syncStatusLine } from "../src/panel/SessionSyncCard.tsx";
import { makeFetchLayer, makeMemoryStorageLayer, makeRuntimeLayer } from "./helpers.ts";
import { FakeTank, fingerprintOf } from "./tank-fake.ts";

const SECRETS = ["gh-cookie-secret-1", "local-token-secret-2", "session-secret-3"] as const;
const SERVER = "https://tank.example";

type Cookie = chrome.cookies.Cookie;
const cookie = (patch: Partial<Cookie> & { name: string; domain: string }): Cookie =>
  ({
    value: "v",
    hostOnly: !patch.domain.startsWith("."),
    path: "/",
    secure: true,
    httpOnly: true,
    session: true,
    storeId: "0",
    sameSite: "lax",
    ...patch,
  }) as Cookie;

const world = {
  store: {} as Record<string, unknown>,
  cookies: [] as Cookie[],
  cookiesSet: [] as chrome.cookies.SetDetails[],
  tabs: [] as Array<{ id: number; url: string; title: string; incognito?: boolean }>,
  pages: new Map<string, { local: Map<string, string>; session: Map<string, string> }>(),
  tank: new FakeTank(),
  requests: [] as Array<{ method: string; url: string; body: string }>,
  status: 200,
  onRequest: null as (() => void) | null,
  reads: 0,
  cookieAccess: true,
  refusedCookies: new Set<string>(),
  /** Replaces the server's answer to a GET. */
  answer: null as (() => Response) | null,
  /** Replaces the server's answer to a PUT. */
  putAnswer: null as (() => Response) | null,
  onCookieSet: null as (() => void) | null,
  onTabs: null as (() => void) | null,
  /** Storage reads of these names fail. */
  unreadable: new Set<string>(),
};

const asStorage = (map: Map<string, string>) => ({
  get length() {
    return map.size;
  },
  key: (index: number) => [...map.keys()][index] ?? null,
  getItem: (key: string) => map.get(key) ?? null,
  setItem: (key: string, value: string) => void map.set(key, value),
});

function installChrome() {
  (globalThis as { chrome?: unknown }).chrome = {
    permissions: { contains: async () => world.cookieAccess },
    cookies: {
      getAll: async () => {
        world.reads += 1;
        return world.cookies;
      },
      set: async (details: chrome.cookies.SetDetails) => {
        if (world.refusedCookies.has(details.name ?? "")) return null;
        world.cookiesSet.push(details);
        world.onCookieSet?.();
        return details;
      },
    },
    tabs: {
      query: async () => {
        world.onTabs?.();
        return world.tabs;
      },
    },
    scripting: {
      executeScript: async ({
        target,
        func,
        args,
      }: {
        target: { tabId: number };
        func: (...args: unknown[]) => unknown;
        args: unknown[];
      }) => {
        const origin = new URL(world.tabs.find(({ id }) => id === target.tabId)!.url).origin;
        const page = world.pages.get(origin) ?? { local: new Map(), session: new Map() };
        world.pages.set(origin, page);
        const page_globals = {
          location: { origin },
          localStorage: asStorage(page.local),
          sessionStorage: asStorage(page.session),
        };
        const before = Object.keys(page_globals).map(
          (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
        );
        for (const [key, value] of Object.entries(page_globals)) {
          Object.defineProperty(globalThis, key, { value, configurable: true });
        }
        try {
          return [{ frameId: 0, result: await func(...args) }];
        } finally {
          for (const [key, descriptor] of before) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else Reflect.deleteProperty(globalThis, key);
          }
        }
      },
    },
  };
}

function run<A>(
  use: (sync: SessionSync["Service"]) => Effect.Effect<A, SessionSyncError>,
): Promise<A> {
  const storage = Layer.effect(
    ChromeStorage,
    Effect.gen(function* () {
      const memory = yield* ChromeStorage;
      return {
        ...memory,
        get: (keys) =>
          [keys].flat().some((key) => world.unreadable.has(key))
            ? Effect.fail(new ChromeApiError({ api: "storage.get", message: "unreadable" }))
            : memory.get(keys),
      };
    }),
  ).pipe(Layer.provide(makeMemoryStorageLayer(world.store)));
  const settings = SettingsStoreLive.pipe(Layer.provideMerge(storage));
  const channel = Layer.effect(
    BrowserChannel,
    Effect.gen(function* () {
      const store = yield* SettingsStore;
      return {
        getStatus: () => Effect.die("unused"),
        start: () => Effect.die("unused"),
        stop: () => Effect.void,
        refreshAdvertisedAccess: () => Effect.succeed(true),
        holdAgents: () => Effect.void,
        agentsHeld: () => false,
        ensureFreshSettings: () =>
          store.getSettings().pipe(
            Effect.map((value) => ({ ok: true as const, settings: value })),
            Effect.orDie,
          ),
      };
    }),
  );
  const fetch = makeFetchLayer((url, init) => {
    const method = init?.method ?? "GET";
    const body = String(init?.body ?? "");
    world.requests.push({ method, url, body });
    world.onRequest?.();
    if (world.status !== 200) return new Response("{}", { status: world.status });
    if (method === "GET" && world.answer) return world.answer();
    if (method === "PUT" && world.putAnswer) return world.putAnswer();
    const { status, body: answer } = world.tank.handle({
      method,
      url: url.slice(SERVER.length),
      headers: init?.headers as Record<string, string>,
      body,
    });
    return Response.json(answer, { status });
  });
  const layer = SessionSyncLive.pipe(
    Layer.provideMerge(channel),
    Layer.provideMerge(settings),
    Layer.provideMerge(fetch),
    Layer.provideMerge(makeRuntimeLayer()),
  );
  return Effect.runPromise(SessionSync.pipe(Effect.flatMap(use), Effect.provide(layer)));
}

/** The policy as it is stored now, which is what an up-to-date panel would show. */
const storedSettings = (): ExtensionSettings => {
  const stored = world.store.settings as Partial<ExtensionSettings>;
  return {
    ...SETTINGS_DEFAULTS,
    ...stored,
    sessionSync: normalizeSessionSyncPolicy(stored.sessionSync),
  };
};
const binding = () => syncBinding(storedSettings());
const discover = (sync: SessionSync["Service"]) => sync.discoverSites(binding());
const push = (sync: SessionSync["Service"], origins: readonly string[]) =>
  sync.pushSessions(binding(), origins);
const apply = (sync: SessionSync["Service"]) => sync.applySessions(binding());

const failure = (promise: Promise<unknown>): Promise<SessionSyncError> =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: SessionSyncError) => error,
  );

const setPolicy = (patch: Partial<SessionSyncPolicy>) => {
  const settings = world.store.settings as Record<string, unknown>;
  world.store.settings = {
    ...settings,
    sessionSync: { ...normalizeSessionSyncPolicy(settings.sessionSync), ...patch },
  };
};

const bundleFor = (origin: string, patch: Partial<SessionBundle> = {}): SessionBundle => ({
  schema: SESSION_BUNDLE_SCHEMA,
  workspaceId: "default",
  origin,
  capturedAt: 1,
  cookies: [
    {
      name: "user_session",
      value: SECRETS[0],
      domain: "github.com",
      hostOnly: false,
      path: "/",
      expires: null,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ],
  localStorage: {},
  sessionStorage: {},
  ...patch,
});

beforeEach(() => {
  Object.assign(world, {
    store: {
      settings: {
        executorUrl: SERVER,
        executorApiKey: "key",
        authMethod: "api-key",
        credentialOrigin: SERVER,
      },
    },
    cookies: [
      cookie({ name: "user_session", domain: ".github.com", value: SECRETS[0] }),
      cookie({ name: "session", domain: "secure.chase.com", value: "bank-secret" }),
      cookie({ name: "csrf_token", domain: "forum.example" }),
      cookie({ name: "session", domain: "tank.example" }),
    ],
    cookiesSet: [],
    tabs: [
      { id: 1, url: "https://github.com/pulls", title: "Pulls" },
      { id: 2, url: "https://news.example/", title: "News" },
      { id: 3, url: "chrome://settings/", title: "Settings" },
      { id: 4, url: "https://private.example/", title: "Private", incognito: true },
      { id: 6, url: "about:blank", title: "" },
      { id: 5, url: "https://www.chase.com/", title: "Bank" },
    ],
    pages: new Map([
      [
        "https://github.com",
        {
          local: new Map([["token", SECRETS[1]]]),
          session: new Map([["draft", SECRETS[2]]]),
        },
      ],
    ]),
    tank: new FakeTank({ token: "key" }),
    requests: [],
    status: 200,
    onRequest: null,
    reads: 0,
    cookieAccess: true,
    refusedCookies: new Set(),
    answer: null,
    putAnswer: null,
    onCookieSet: null,
    onTabs: null,
    unreadable: new Set(),
  });
  installChrome();
});

afterEach(() => {
  vi.useRealTimers();
});

const VERIFIED = {
  simulated: false,
  confidentialVm: true,
  verified: true,
  verifiedConfidential: true,
};
const SIMULATED = {
  simulated: true,
  confidentialVm: false,
  verified: false,
  verifiedConfidential: false,
};
/** The headers arrive, and the body breaks. */
const brokenAnswer = (status: number) =>
  new Response(
    new ReadableStream<Uint8Array>({ pull: (stream) => stream.error(new Error("reset")) }),
    { status },
  );
const countOf = (method: string) =>
  world.requests.filter((request) => request.method === method).length;
const shownReceipt = async () => (await run((sync) => sync.receipts())).default!;

describe("sealing", () => {
  test("round-trips, never repeats itself, and shows nothing that was sealed", async () => {
    const key = createSyncKey();
    const bundle = bundleFor("https://github.com");
    const [first, second] = await Promise.all([
      sealSessionBundle(key, bundle, 7),
      sealSessionBundle(key, bundle, 7),
    ]);
    expect(await openSessionBundle(key, first, "default")).toEqual(bundle);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(JSON.stringify(first)).not.toContain(SECRETS[0]);
    expect(first.keyId).toBe(await syncKeyId(key));
    expect(key).not.toContain(first.keyId.slice(4));
  });

  test("refuses every change to the header, the ciphertext or the digest", async () => {
    const key = createSyncKey();
    const sealed = await sealSessionBundle(key, bundleFor("https://github.com"), 7);
    const flip = (text: string) => (text.startsWith("A") ? "B" : "A") + text.slice(1);
    const { sha256Digest } = await import("../src/implementation/session-seal.ts");
    for (const change of [
      { origin: "https://evil.example" },
      { bundleVersion: 8 },
      { ciphertext: flip(sealed.ciphertext) },
      { iv: flip(sealed.iv) },
      { salt: flip(sealed.salt) },
      { digest: flip(sealed.digest) },
    ]) {
      const changed = { ...sealed, ...change };
      const error = await failure(openSessionBundle(key, changed, "default"));
      expect(error.code, Object.keys(change)[0]).toBe("tampered");
      if ("digest" in change) continue;
      // The digest has no key: someone who fixes it up still meets the seal.
      const aad = JSON.stringify([
        changed.schema,
        changed.workspaceId,
        changed.origin,
        changed.bundleVersion,
        changed.keyId,
      ]);
      const digest = await sha256Digest(
        JSON.stringify([aad, changed.salt, changed.iv, changed.ciphertext]),
      );
      expect((await failure(openSessionBundle(key, { ...changed, digest }, "default"))).code).toBe(
        "tampered",
      );
    }
  });

  test("refuses another workspace, another key, and a relabelled workspace", async () => {
    const key = createSyncKey();
    const sealed = await sealSessionBundle(key, bundleFor("https://github.com"), 7);
    expect((await failure(openSessionBundle(key, sealed, "work"))).code).toBe("wrong_workspace");
    expect((await failure(openSessionBundle(createSyncKey(), sealed, "default"))).code).toBe(
      "wrong_key",
    );
    const relabelled = { ...sealed, workspaceId: "work" };
    expect((await failure(openSessionBundle(key, relabelled, "work"))).code).toBe("tampered");
  });
});

describe("policy", () => {
  const scope = (patch: Partial<SessionSyncPolicy> = {}) => ({
    sessionSync: { ...SESSION_SYNC_DEFAULTS, ...patch },
    executorUrl: SERVER,
    knownExecutorUrls: [],
    protectedExecutorOrigins: ["https://auth.tank.example"],
  });

  test("an exclusion covers the domain and what is under it, and nothing that only ends alike", () => {
    const settings = scope({ excludedDomains: ["bank.test"] });
    expect(isSyncableOrigin("https://bank.test", settings)).toBe(false);
    expect(isSyncableOrigin("https://login.eu.bank.test", settings)).toBe(false);
    expect(isSyncableOrigin("https://notbank.test", settings)).toBe(true);
    expect(isSyncableOrigin("https://bank.test.evil.example", settings)).toBe(true);
  });

  test("never syncs Executor itself, plain http, or Chrome's own pages", () => {
    for (const origin of [
      SERVER,
      "https://auth.tank.example",
      "http://github.com",
      "chrome://settings",
      "https://chromewebstore.google.com",
      "https://github.com/path",
    ]) {
      expect(isSyncableOrigin(origin, scope()), origin).toBe(false);
    }
  });

  test("a workspace's own list limits it, and only it", () => {
    const workspaces = [
      { id: "default", allowedDomains: [] },
      { id: "work", allowedDomains: ["corp.test"] },
    ];
    const work = scope({ workspaces, workspaceId: "work" });
    expect(isSyncableOrigin("https://mail.corp.test", work)).toBe(true);
    expect(isSyncableOrigin("https://github.com", work)).toBe(false);
    expect(isSyncableOrigin("https://github.com", scope({ workspaces }))).toBe(true);
  });

  test("a browser on verified hardware is required only if the user asks for it", () => {
    expect(SESSION_SYNC_DEFAULTS.requireVerifiedHardware).toBe(false);
    const strict = { requireVerifiedHardware: true };
    expect(meetsHardwarePolicy(SESSION_SYNC_DEFAULTS, SIMULATED)).toBe(true);
    expect(meetsHardwarePolicy(strict, SIMULATED)).toBe(false);
    expect(meetsHardwarePolicy(strict, VERIFIED)).toBe(true);
  });

  test("any earlier list of places needs one confirmation before sharing", () => {
    const { sharedAccessConfirmed: _new, ...earlier } = SESSION_SYNC_DEFAULTS;
    const all = { first: true, second: true, third: true, fourth: true };
    const read = (more: object) => normalizeSessionSyncPolicy({ ...earlier, ...more });
    expect(read({ targets: all })).toEqual({ ...earlier, sharedAccessConfirmed: false });
    for (const sharedAccessConfirmed of [true, false]) {
      expect(read({ targets: all, sharedAccessConfirmed })).toEqual({
        ...earlier,
        sharedAccessConfirmed,
      });
    }
    for (const place of Object.keys(all)) {
      const policy = read({ targets: { ...all, [place]: false } });
      expect(policy, place).toMatchObject({ enabled: true, sharedAccessConfirmed: false });
      expect(policy).not.toHaveProperty("targets");
      // Read again, and changed in another way, it is still not agreed to.
      expect(normalizeSessionSyncPolicy(policy)).toEqual(policy);
      const patched = applySessionSyncPatch(policy, { workspaceId: "work" });
      expect(patched.sharedAccessConfirmed).toBe(false);
      const agreed = applySessionSyncPatch(policy, { sharedAccessConfirmed: true });
      expect(agreed.sharedAccessConfirmed).toBe(true);
    }
    for (const damaged of [{}, { targets: { second: "no" } }, { sharedAccessConfirmed: 1 }]) {
      expect(read(damaged)).toMatchObject({
        enabled: false,
        problem: "malformed_policy",
        sharedAccessConfirmed: false,
      });
    }
  });

  test("a stored policy that can't be read switches sync off, and never widens it", () => {
    const work = { id: "work", allowedDomains: ["corp.test"] };
    const good = {
      ...SESSION_SYNC_DEFAULTS,
      requireVerifiedHardware: true,
      workspaces: [work],
      workspaceId: "work",
    };
    expect(normalizeSessionSyncPolicy(undefined)).toEqual(SESSION_SYNC_DEFAULTS);
    expect(normalizeSessionSyncPolicy(good)).toEqual(good);

    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [null, "malformed_policy"],
      ["on", "malformed_policy"],
      [{}, "malformed_policy"],
      [{ ...good, workspaces: [] }, "malformed_policy"],
      [{ ...good, workspaces: [work, { id: "../x", allowedDomains: [] }] }, "malformed_policy"],
      [{ ...good, workspaces: [{ id: "work", allowedDomains: "corp.test" }] }, "malformed_policy"],
      [{ ...good, workspaces: [{ id: "work", allowedDomains: ["://"] }] }, "malformed_policy"],
      [{ ...good, excludedDomains: ["bank.test", 5] }, "malformed_policy"],
      [{ ...good, what: { cookiesAndAuth: "no" } }, "malformed_policy"],
      [{ ...good, requireVerifiedHardware: "no" }, "malformed_policy"],
      [{ ...good, workspaceId: "gone" }, "unknown_workspace"],
      [{ ...good, workspaceId: undefined }, "unknown_workspace"],
    ];
    for (const [stored, problem] of cases) {
      const policy = normalizeSessionSyncPolicy(stored);
      expect(policy, JSON.stringify(stored)).toMatchObject({
        enabled: false,
        workspaceId: "",
        problem,
        requireVerifiedHardware: true,
      });
      expect(isSyncableOrigin("https://github.com", scope(policy))).toBe(false);
      // Written back and read again, it stays off, and so it does when it is only switched on.
      expect(normalizeSessionSyncPolicy(policy)).toEqual(policy);
      expect(applySessionSyncPatch(policy, { enabled: true }).enabled).toBe(false);

      const picked = applySessionSyncPatch(policy, { workspaceId: "work" });
      expect(picked).toMatchObject({ enabled: false, workspaceId: "work" });
      expect(picked.problem).toBeUndefined();
      expect(applySessionSyncPatch(picked, { enabled: true }).enabled).toBe(true);
    }
    expect(
      normalizeSessionSyncPolicy({ ...good, excludedDomains: ["bank.test", 5] }).excludedDomains,
    ).toEqual(expect.arrayContaining(["bank.test", "chase.com"]));
  });
});

describe("pull into Tank", () => {
  test("lists syncable sites and marks those that look signed in", async () => {
    const { sites } = await run((sync) => discover(sync));
    expect(sites).toEqual([
      { origin: "https://github.com", host: "github.com", signedIn: true, open: true },
      { origin: "https://news.example", host: "news.example", signedIn: false, open: true },
    ]);
  });

  test("a site on its own port is listed once, as its tab has it", async () => {
    world.tabs = [{ id: 1, url: "https://github.com:8443/", title: "Dev" }];
    const { sites } = await run((sync) => discover(sync));
    expect(sites.map(({ origin }) => origin)).toEqual(["https://github.com:8443"]);
  });

  test("sends only sealed data, and nothing secret reaches the receipt, storage log or settings", async () => {
    const receipt = await run((sync) => push(sync, ["https://github.com"]));
    expect(receipt).toMatchObject({
      direction: "push",
      workspaceId: "default",
      origins: 1,
    });
    // It names the workspace that has it, and no browser that would have got it.
    expect(receipt).not.toHaveProperty("targets");
    expect(syncStatusLine(SESSION_SYNC_DEFAULTS, { default: receipt })).toBe(
      "Synced · 1 site · End-to-end encrypted",
    );
    expect(receipt.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const key = world.store.sessionSyncKey as string;
    const opened = await openSessionBundle(key, world.tank.sealed()[0]!, "default");
    expect(opened.cookies[0]?.value).toBe(SECRETS[0]);
    expect(opened.localStorage).toEqual({ token: SECRETS[1] });
    expect(opened.sessionStorage).toEqual({ draft: SECRETS[2] });
    expect(opened.openTabs).toEqual([{ url: "https://github.com/pulls", title: "Pulls" }]);

    const { sessionSyncKey: _key, ...rest } = world.store;
    const visible = JSON.stringify([rest, receipt, world.requests]);
    for (const secret of [...SECRETS, key]) expect(visible).not.toContain(secret);
    expect(JSON.stringify(world.store.activity)).not.toContain("github");
    const settings = await Effect.runPromise(
      SettingsStore.pipe(
        Effect.flatMap((store) => store.getSettings()),
        Effect.provide(SettingsStoreLive.pipe(Layer.provide(makeMemoryStorageLayer(world.store)))),
      ),
    );
    expect(JSON.stringify(redactSettings(settings))).not.toContain(key);
  });

  test("refuses excluded sites even when they are asked for by name", async () => {
    const error = await failure(run((sync) => push(sync, ["https://secure.chase.com"])));
    expect(error.code).toBe("excluded");
    expect(world.requests).toEqual([]);
    const receipt = await run((sync) =>
      push(sync, ["https://github.com", "https://secure.chase.com"]),
    );
    expect(receipt).toMatchObject({ origins: 1, skipped: 1 });
    expect(world.tank.sealed().map(({ origin }) => origin)).toEqual(["https://github.com"]);
  });

  test("asked for verified hardware, it reads no cookie for a Tank that has none", async () => {
    setPolicy({ requireVerifiedHardware: true });
    const error = await failure(run((sync) => push(sync, ["https://github.com"])));
    expect(error.code).toBe("unverified_hardware");
    expect(world.reads).toBe(0);
    expect(world.tank.sealed()).toEqual([]);

    world.tank.posture = VERIFIED;
    await run((sync) => push(sync, ["https://github.com"]));
    expect(world.tank.sealed()).toHaveLength(1);
  });

  test("stops at the first PUT whose answer no longer says verified hardware", async () => {
    setPolicy({ requireVerifiedHardware: true });
    world.tank.posture = VERIFIED;
    world.onRequest = () => {
      if (world.requests.at(-1)?.method === "PUT") world.tank.posture = SIMULATED;
    };
    const sites = ["https://github.com", "https://news.example"];
    const error = await failure(run((sync) => push(sync, sites)));
    expect(error.code).toBe("unverified_hardware");
    expect(error.message).toContain("Sent before that: 1 of 2.");
    expect(countOf("PUT")).toBe(1);
    expect(await shownReceipt()).toMatchObject({ origins: 1, interrupted: 1, failed: 0 });
    // Tank has the first one, so it is known here as sent.
    expect(Object.keys(world.store.sessionSyncLedger as object)).toHaveLength(1);

    // The last answer counts too, although nothing is left to stop.
    world.tank.posture = VERIFIED;
    const last = await failure(run((sync) => push(sync, [sites[1]!])));
    expect(last.code).toBe("unverified_hardware");
    const receipt = await shownReceipt();
    expect(receipt).toMatchObject({ origins: 1 });
    expect(receipt).not.toHaveProperty("interrupted");
  });

  test("sends nothing once Tank stops saying verified while a stored bundle is read", async () => {
    setPolicy({ requireVerifiedHardware: true });
    world.tank.posture = VERIFIED;
    await run((sync) => push(sync, ["https://github.com"]));
    world.requests = [];
    world.onRequest = () => {
      if (world.requests.length === 2) world.tank.posture = SIMULATED;
    };
    const error = await failure(run((sync) => push(sync, ["https://github.com"])));
    expect(error.code).toBe("unverified_hardware");
    expect(countOf("PUT")).toBe(0);
  });

  test("an earlier choice of places sends nothing until sharing is confirmed", async () => {
    const { sharedAccessConfirmed: _new, ...earlier } = SESSION_SYNC_DEFAULTS;
    world.store.settings = {
      ...(world.store.settings as object),
      sessionSync: {
        ...earlier,
        targets: { first: true, second: false, third: false, fourth: false },
      },
    };
    const send = () => run((sync) => push(sync, ["https://github.com"]));
    expect((await failure(send())).code).toBe("unconfirmed_access");
    expect(world.requests).toEqual([]);
    expect(world.reads).toBe(0);

    setPolicy({ sharedAccessConfirmed: true });
    expect(await send()).toMatchObject({ origins: 1 });
  });

  test("two browsers with clocks far apart can always apply each other's sessions", async () => {
    const origin = "https://github.com";
    const what = { cookiesAndAuth: true, openTabs: false, siteStorage: true, indexedDb: false };
    setPolicy({ what });
    const syncKey = createSyncKey();
    const browser = (time: number) => ({
      time,
      store: { ...structuredClone(world.store), sessionSyncKey: syncKey } as Record<
        string,
        unknown
      >,
    });
    const DAY = 86_400_000;
    const ahead = browser(Date.UTC(2030, 0, 1) + 400 * DAY);
    const behind = browser(Date.UTC(2030, 0, 1) - 400 * DAY);
    vi.useFakeTimers({ toFake: ["Date"] });
    const on = <A>(
      which: typeof ahead,
      use: (sync: SessionSync["Service"]) => Effect.Effect<A, SessionSyncError>,
    ) => {
      vi.setSystemTime(which.time);
      world.store = which.store;
      return run(use);
    };
    const versions: number[] = [];
    const send = async (from: typeof ahead) => {
      expect(await on(from, (sync) => push(sync, [origin]))).toMatchObject({ origins: 1 });
      versions.push(world.tank.sealed()[0]!.bundleVersion);
    };
    for (let round = 0; round < 3; round += 1) {
      await send(ahead);
      // It replaces that one without having applied it, so its own ledger knows nothing of it.
      await send(behind);
      expect(await on(ahead, (sync) => apply(sync))).toMatchObject({ origins: 1 });
      await send(ahead);
      expect(await on(behind, (sync) => apply(sync))).toMatchObject({ origins: 1 });
    }
    expect(versions).toEqual([...new Set(versions)].sort((a, b) => a - b));
    expect(world.tank.records()[0]!.version).toBe(9);
  });

  test("a stored session that does not open with this key is never replaced", async () => {
    const other = createSyncKey();
    const key = await run((sync) => sync.getSyncKey());
    const foreign = await sealSessionBundle(other, bundleFor("https://github.com"), 7);
    const own = await sealSessionBundle(key, bundleFor("https://github.com"), 7);
    const cases: ReadonlyArray<readonly [SealedSessionBundle, string | undefined, number]> = [
      // Its fingerprint already tells, so it is not even fetched.
      [foreign, fingerprintOf(other), 0],
      [foreign, undefined, 1],
      [{ ...own, bundleVersion: 8 }, fingerprintOf(key), 1],
      [
        { ...own, keyId: undefined, bundleVersion: undefined, digest: undefined } as never,
        undefined,
        1,
      ],
    ];
    for (const [stored, fingerprint, fetched] of cases) {
      world.tank.fingerprint = fingerprint;
      world.tank.keep([stored]);
      const before = world.tank.records()[0];
      world.requests = [];
      const alone = await failure(run((sync) => push(sync, ["https://github.com"])));
      expect(alone.code).toBe("unopened");
      expect(countOf("PUT")).toBe(0);
      expect(countOf("GET")).toBe(1 + fetched);

      const both = ["https://github.com", "https://news.example"];
      const receipt = await run((sync) => push(sync, both));
      expect(receipt).toMatchObject({ origins: 1, unopened: 1, failed: 0, skipped: 0 });
      expect(receiptNotice(receipt)).toContain("does not open with your sync key");
      expect(world.tank.records()[0]).toEqual(before);
    }
  });

  test("a session replaced or deleted after the list was read is a conflict", async () => {
    const send = () => run((sync) => push(sync, ["https://github.com"]));
    await send();
    for (const change of [
      () => world.tank.bump("default", "https://github.com"),
      () => world.tank.drop(world.tank.records()[0]!.id),
    ]) {
      world.requests = [];
      world.onRequest = () => {
        if (world.requests.length === 2) change();
      };
      expect((await failure(send())).code).toBe("conflict");
      expect(countOf("PUT")).toBe(0);
    }
  });

  test("by default a simulated Tank and local browsers get sessions", async () => {
    await run((sync) => push(sync, ["https://github.com"]));
    expect(world.tank.sealed()).toHaveLength(1);
  });

  test("sends one versioned envelope for each site", async () => {
    await run((sync) => push(sync, ["https://github.com", "https://news.example"]));
    const [list, ...puts] = world.requests;
    expect(list).toMatchObject({
      method: "GET",
      url: `${SERVER}/v1/computer/browser-sessions?workspaceId=default`,
    });
    expect(puts.map(({ method, url }) => `${method} ${url}`)).toEqual(
      Array.from({ length: 2 }, () => `PUT ${SERVER}/v1/computer/browser-sessions`),
    );
    const key = world.store.sessionSyncKey as string;
    const body = JSON.parse(puts[0]!.body) as Record<string, unknown>;
    expect(body).toEqual({
      envelope: {
        v: 1,
        workspaceId: "default",
        origin: "https://github.com",
        alg: "AES-256-GCM",
        kdf: "HKDF-SHA-256",
        saltB64: expect.stringMatching(/^[\w-]{22}$/),
        ivB64: expect.stringMatching(/^[\w-]{16}$/),
        ciphertextB64: expect.stringMatching(/^[\w-]+$/),
        bundleVersion: expect.any(Number),
        keyId: await syncKeyId(key),
        digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      },
      keyFingerprint: fingerprintOf(key),
      sourceDevice: "Chrome",
      hardwarePosture: "local",
      expectedVersion: 0,
    });
    await run((sync) => push(sync, ["https://github.com"]));
    expect(JSON.parse(world.requests.at(-1)!.body)).toMatchObject({ expectedVersion: 1 });
    expect(world.tank.records().map(({ version }) => version)).toEqual([2, 1]);
  });

  test("never writes over what another browser stored meanwhile, and says so", async () => {
    const both = ["https://github.com", "https://news.example"];
    await run((sync) => push(sync, both));
    const race = () => {
      // Right after the list, before the first PUT.
      world.onRequest = () => {
        if (world.requests.at(-1)?.method === "PUT") world.tank.bump("default", both[0]!);
      };
    };
    race();
    const theirs = world.tank.sealed()[0];
    expect(await run((sync) => push(sync, both))).toMatchObject({
      origins: 1,
      conflicts: 1,
      failed: 0,
      skipped: 0,
    });
    expect(world.tank.sealed()[0]).toEqual(theirs);
    race();
    expect((await failure(run((sync) => push(sync, [both[0]!])))).code).toBe("conflict");

    world.onRequest = null;
    expect(await run((sync) => push(sync, both))).toMatchObject({ origins: 2 });
    expect(world.tank.sealed()[0]).not.toEqual(theirs);
  });

  const origin = "https://github.com";
  /** Browser A has read version 1 and is about to send. Browser B, with another key, deletes it and stores its own. */
  async function storedAnewMeanwhile() {
    const send = () => run((sync) => push(sync, [origin]));
    await send();
    const old = world.tank.records()[0]!;
    const other = createSyncKey();
    const theirs = await sealSessionBundle(other, bundleFor(origin), 7);
    world.requests = [];
    world.onRequest = () => {
      if (world.requests.at(-1)?.method !== "PUT") return;
      world.onRequest = null;
      world.tank.drop(old.id);
      world.tank.fingerprint = fingerprintOf(other);
      world.tank.keep([theirs]);
    };
    const answer = send();
    return { old, other, theirs, answer };
  }

  test("a session deleted and stored anew meanwhile stays, and the site counts as a conflict", async () => {
    const { old, other, theirs, answer } = await storedAnewMeanwhile();
    expect((await failure(answer)).code).toBe("conflict");
    expect(JSON.parse(world.requests[2]!.body)).toMatchObject({ expectedVersion: 1 });
    expect(world.tank.records()).toMatchObject([
      { version: 2, keyFingerprint: fingerprintOf(other) },
    ]);
    expect(world.tank.records()[0]!.id).not.toBe(old.id);
    expect(world.tank.sealed()).toEqual([theirs]);
  });

  test("known gap: a Tank from before that rule starts at version 1 again, and it is written over", async () => {
    world.tank.countsOn = false;
    const { answer } = await storedAnewMeanwhile();
    expect(await answer).toMatchObject({ origins: 1, failed: 0 });
    const key = world.store.sessionSyncKey as string;
    expect(world.tank.records()).toMatchObject([
      { version: 2, keyFingerprint: fingerprintOf(key) },
    ]);
  });

  test("a full Tank and a failure halfway leave a receipt of what was sent", async () => {
    const both = ["https://github.com", "https://news.example"];
    world.tank.perWorkspace = 1;
    expect(await run((sync) => push(sync, both))).toMatchObject({ origins: 1, overLimit: 1 });
    expect((await failure(run((sync) => push(sync, [both[1]!])))).code).toBe("limit");

    let puts = 0;
    world.onRequest = () => {
      if (world.requests.at(-1)?.method === "PUT" && (puts += 1) === 2) world.status = 503;
    };
    const error = await failure(run((sync) => push(sync, both)));
    expect(error).toMatchObject({ code: "store_unavailable" });
    expect(error.message).toContain("Sent before that: 1 of 2.");
    const receipt = await shownReceipt();
    expect(receipt).toMatchObject({ origins: 1, interrupted: 1, failed: 0 });
    // What the user reads names the reason, and it is not the size of a site.
    expect(receiptNotice(receipt)).toBe(
      "1 site not confirmed: the sync stopped early. Sync again to send the rest.",
    );
    expect(syncStatusLine(SESSION_SYNC_DEFAULTS, { default: receipt })).toBe(
      "Synced · 1 site · Stopped early, 1 site not confirmed · End-to-end encrypted",
    );
  });

  test("an answer to a PUT that is too large says nothing about the size of the site", async () => {
    let puts = 0;
    world.onRequest = () => {
      if (world.requests.at(-1)?.method === "PUT" && (puts += 1) === 2) {
        world.putAnswer = () => new Response("x".repeat(70_000));
      }
    };
    const sites = ["https://github.com", "https://news.example"];
    const error = await failure(run((sync) => push(sync, sites)));
    expect(error.code).toBe("invalid_response");
    const receipt = await shownReceipt();
    expect(receipt).toMatchObject({ origins: 1, interrupted: 1 });
    expect(receipt).not.toHaveProperty("tooLarge");
    expect(receiptNotice(receipt)).not.toContain("too much data");
  });

  test("a first PUT whose answer can't be read leaves a receipt that says so", async () => {
    const sites = ["https://github.com", "https://news.example"];
    const cases: ReadonlyArray<readonly [() => Response, string, number]> = [
      [() => new Response("x".repeat(70_000)), "invalid_response", 1],
      [() => Response.json({ accepted: 1 }), "invalid_response", 1],
      [() => new Response("{"), "invalid_response", 1],
      [() => brokenAnswer(200), "unreachable", 2],
      [() => brokenAnswer(502), "unreachable", 2],
      [() => new Response("", { status: 502 }), "store_unavailable", 2],
    ];
    for (const [answer, code, asked] of cases) {
      delete world.store.sessionSyncReceipts;
      world.requests = [];
      world.putAnswer = answer;
      const error = await failure(run((sync) => push(sync, sites.slice(0, asked))));
      expect(error.code).toBe(code);
      expect(error.message).not.toContain("Sent before that");
      expect(countOf("PUT")).toBe(1);
      const receipt = await shownReceipt();
      expect(receipt).toMatchObject({ direction: "push", origins: 0, interrupted: asked });
      expect(receipt).not.toHaveProperty("tooLarge");
      expect(receiptNotice(receipt)).toContain("not confirmed");
      expect(world.store.sessionSyncLedger).toBeUndefined();
    }
  });

  test("a PUT that was never sent, or that Tank surely refused, leaves no such receipt", async () => {
    const send = () => run((sync) => push(sync, ["https://github.com"]));
    // The transport refuses this one itself.
    const seal = await import("../src/contracts/tank-browser-sessions.ts");
    const decode = vi.spyOn(seal.decodeTank, "put").mockReturnValue(Option.none());
    expect((await failure(send())).code).toBe("invalid");
    expect(decode).toHaveBeenCalledOnce();
    decode.mockRestore();
    expect(countOf("PUT")).toBe(0);
    expect(world.store.sessionSyncReceipts).toBeUndefined();

    // Too large is found before anything is sent.
    fillPage(20, "https://big.example", 400_000, "\u20ac");
    expect((await failure(run((sync) => push(sync, ["https://big.example"])))).code).toBe(
      "too_large",
    );
    expect(countOf("PUT")).toBe(0);
    expect(world.store.sessionSyncReceipts).toBeUndefined();

    for (const [status, code] of [
      [400, "failed"],
      [401, "not_connected"],
      [403, "forbidden"],
    ] as const) {
      // The status says it, also when the rest of the answer is lost.
      for (const answer of [() => new Response("{}", { status }), () => brokenAnswer(status)]) {
        world.putAnswer = answer;
        expect((await failure(send())).code, String(status)).toBe(code);
        expect(world.store.sessionSyncReceipts, String(status)).toBeUndefined();
      }
    }
    expect(countOf("PUT")).toBe(6);
  });

  test("leaves out a cookie of a public suffix, and seals the others", async () => {
    world.tabs = [];
    world.cookies = [
      cookie({ name: "session", domain: "shop.co.uk" }),
      cookie({ name: "session", domain: ".co.uk", value: "supercookie" }),
    ];
    const { sites } = await run((sync) => discover(sync));
    expect(sites.map(({ host }) => host)).toEqual(["shop.co.uk"]);
    await run((sync) => push(sync, ["https://shop.co.uk"]));
    const key = world.store.sessionSyncKey as string;
    const opened = await openSessionBundle(key, world.tank.sealed()[0]!, "default");
    expect(opened.cookies.map(({ domain }) => domain)).toEqual(["shop.co.uk"]);
  });

  test("leaves out what is switched off", async () => {
    setPolicy({
      what: { cookiesAndAuth: false, openTabs: true, siteStorage: false, indexedDb: false },
    });
    await run((sync) => push(sync, ["https://github.com"]));
    expect(world.reads).toBe(0);
    const opened = await openSessionBundle(
      world.store.sessionSyncKey as string,
      world.tank.sealed()[0]!,
      "default",
    );
    expect(opened).toMatchObject({ cookies: [], localStorage: {}, sessionStorage: {} });
  });

  test("paused, a server without sync, and Chrome's errors all fail without a secret", async () => {
    world.status = 404;
    expect((await failure(run((sync) => push(sync, ["https://github.com"])))).code).toBe(
      "unsupported",
    );
    world.status = 200;
    (chrome.cookies as { getAll: unknown }).getAll = async () => {
      throw new Error(`cookie user_session=${SECRETS[0]}`);
    };
    const error = await failure(run((sync) => push(sync, ["https://github.com"])));
    expect(error.code).toBe("no_cookie_access");
    expect(String(error) + JSON.stringify(error)).not.toContain(SECRETS[0]);

    setPolicy({ enabled: false });
    for (const attempt of [
      failure(run((sync) => push(sync, ["https://github.com"]))),
      failure(run((sync) => apply(sync))),
      failure(run((sync) => discover(sync))),
    ]) {
      expect((await attempt).code).toBe("paused");
    }
  });

  test("a site excluded, or sync paused, while a sync runs stops it before anything is sent", async () => {
    for (const [change, code] of [
      [{ excludedDomains: ["github.com"] }, "changed"],
      [{ enabled: false }, "paused"],
    ] as const) {
      world.onRequest = () => setPolicy(change);
      const error = await failure(run((sync) => push(sync, ["https://github.com"])));
      expect(error.code).toBe(code);
      world.onRequest = null;
      setPolicy({ ...SESSION_SYNC_DEFAULTS });
    }
    expect(world.requests.every(({ method }) => method === "GET")).toBe(true);
  });

  test("a stored session is not fetched once the user has withdrawn", async () => {
    const sites = ["https://github.com", "https://news.example"];
    await run((sync) => push(sync, sites));
    const before = world.store.settings as Record<string, unknown>;
    const pause = () => setPolicy({ enabled: false });
    const signIn = () => void (world.store.settings = { ...before, credentialGeneration: 1 });
    const server = () => void (world.store.settings = { ...before, executorUrl: "https://b.test" });
    const workspace = () => setPolicy({ workspaceId: "work" });
    const requested = () => world.requests.map(({ method }) => method).join();
    const attempt = async () => {
      world.requests = [];
      const { code } = await failure(run((sync) => push(sync, sites)));
      world.store.settings = before;
      return code;
    };

    // After the list, and before the first GET.
    world.onRequest = pause;
    expect(await attempt()).toBe("paused");
    expect(requested()).toBe("GET");
    world.onRequest = null;

    // While the page of the first site is read.
    const execute = chrome.scripting.executeScript;
    for (const [change, code] of [
      [pause, "paused"],
      [signIn, "changed"],
    ] as const) {
      (chrome.scripting as { executeScript: unknown }).executeScript = async (given: never) => {
        const result = await (execute as (given: never) => Promise<unknown>)(given);
        change();
        return result;
      };
      expect(await attempt()).toBe(code);
      expect(requested()).toBe("GET");
    }
    (chrome.scripting as { executeScript: unknown }).executeScript = execute;

    // Between two sites: the list, and one GET and one PUT for the first.
    for (const change of [server, workspace]) {
      world.onRequest = () => {
        if (world.requests.at(-1)?.method === "PUT") change();
      };
      expect(await attempt()).toBe("changed");
      expect(requested()).toBe("GET,GET,PUT");
      expect(world.requests.every(({ url }) => url.startsWith(SERVER))).toBe(true);
      expect(await shownReceipt()).toMatchObject({ origins: 1, interrupted: 1 });
    }
  });

  test("refuses a review made for another workspace or other settings", async () => {
    const reviewed = await run((sync) => discover(sync));
    expect(reviewed).toMatchObject(binding());
    const send = () => run((sync) => sync.pushSessions(reviewed, ["https://github.com"]));

    setPolicy({ workspaceId: "work" });
    expect((await failure(send())).code).toBe("changed");
    expect((await failure(run((sync) => sync.applySessions(reviewed)))).code).toBe("changed");
    setPolicy({ workspaceId: "default", excludedDomains: [] });
    expect((await failure(send())).code).toBe("changed");
    expect(world.requests).toEqual([]);

    setPolicy({ ...SESSION_SYNC_DEFAULTS });
    expect(await send()).toMatchObject({ workspaceId: "default", origins: 1 });
  });

  test("a review for another server or sign-in finds, sends and applies nothing", async () => {
    const reviewed = binding();
    const before = world.store.settings as Record<string, unknown>;
    for (const change of [
      { executorUrl: "https://other.example", credentialOrigin: "https://other.example" },
      { credentialGeneration: 1 },
    ]) {
      world.store.settings = { ...before, ...change };
      for (const attempt of [
        failure(run((sync) => sync.discoverSites(reviewed))),
        failure(run((sync) => sync.pushSessions(reviewed, ["https://github.com"]))),
        failure(run((sync) => sync.applySessions(reviewed))),
      ]) {
        expect((await attempt).code, JSON.stringify(change)).toBe("changed");
      }
    }
    expect(world.reads).toBe(0);
    expect(world.requests).toEqual([]);
    expect(JSON.stringify(reviewed)).not.toContain('"key"');
  });

  test("finding sites is bound to the workspace and policy, also while it reads", async () => {
    const reviewed = binding();
    for (const change of [{ workspaceId: "work" }, { excludedDomains: [] }]) {
      setPolicy({ ...SESSION_SYNC_DEFAULTS, ...change });
      expect((await failure(run((sync) => sync.discoverSites(reviewed)))).code).toBe("changed");
    }
    expect(world.reads).toBe(0);
    setPolicy({ ...SESSION_SYNC_DEFAULTS });
    world.onTabs = () => setPolicy({ excludedDomains: ["github.com"] });
    expect((await failure(run((sync) => sync.discoverSites(reviewed)))).code).toBe("changed");
  });

  test("an answer that is not Tank's is an error, not an empty answer", async () => {
    const send = () => run((sync) => push(sync, ["https://github.com"]));
    for (const body of [null, [], "ok", {}, { bundles: [] }, { accepted: 1 }]) {
      world.answer = () => Response.json(body);
      expect((await failure(send())).code, JSON.stringify(body)).toBe("invalid_response");
    }
    world.answer = () => new Response("<html>");
    expect((await failure(send())).code).toBe("invalid_response");
    expect(world.reads).toBe(0);

    world.answer = null;
    world.putAnswer = () => Response.json({ accepted: 1 });
    expect((await failure(send())).code).toBe("invalid_response");
    expect(world.store.sessionSyncLedger).toBeUndefined();
  });

  test("keeps the key it began with when the key is replaced during a push", async () => {
    const before = await run((sync) => sync.getSyncKey());
    const after = createSyncKey();
    const now = binding();
    await run((sync) =>
      Effect.all(
        [
          sync.pushSessions(now, ["https://github.com", "https://news.example"]),
          sync.setSyncKey(after),
        ],
        { concurrency: "unbounded" },
      ),
    );
    const keyId = await syncKeyId(before);
    expect(world.tank.sealed().map((bundle) => bundle.keyId)).toEqual([keyId, keyId]);
    expect(world.store.sessionSyncKey).toBe(after);
  });

  test("without Chrome's cookie permission it says so, and works with cookies switched off", async () => {
    world.cookieAccess = false;
    for (const attempt of [
      failure(run((sync) => discover(sync))),
      failure(run((sync) => push(sync, ["https://github.com"]))),
      failure(run((sync) => apply(sync))),
    ]) {
      expect((await attempt).code).toBe("no_cookie_access");
    }
    expect(world.reads).toBe(0);
    expect(world.tank.sealed()).toEqual([]);

    setPolicy({ what: { ...SESSION_SYNC_DEFAULTS.what, cookiesAndAuth: false } });
    const { sites } = await run((sync) => discover(sync));
    expect(sites.map(({ host }) => host)).toEqual(["github.com", "news.example"]);
    expect(await run((sync) => push(sync, ["https://github.com"]))).toMatchObject({ origins: 1 });
  });

  const fillPage = (id: number, origin: string, chars: number, char = "x") => {
    world.tabs.push({ id, url: `${origin}/`, title: "Big" });
    world.pages.set(origin, {
      local: new Map([["blob", char.repeat(chars)]]),
      session: new Map(),
    });
  };

  test("leaves out a site that is too large, and says so", async () => {
    // Three bytes a character: under the storage limit, over that of a sealed bundle.
    fillPage(20, "https://big.example", 400_000, "\u20ac");
    const alone = await failure(run((sync) => push(sync, ["https://big.example"])));
    expect(alone.code).toBe("too_large");
    expect(world.tank.sealed()).toEqual([]);
    const receipt = await run((sync) => push(sync, ["https://big.example", "https://github.com"]));
    expect(receipt).toMatchObject({ origins: 1, skipped: 0, tooLarge: 1, failed: 0 });
    expect(receiptNotice(receipt)).toBe("1 site left out: too much data.");
    expect(world.tank.sealed().map(({ origin }) => origin)).toEqual(["https://github.com"]);
  });

  test("sends a ciphertext of exactly 512 KiB, and not one byte more", async () => {
    const origin = "https://exact.example";
    setPolicy({ what: { ...SESSION_SYNC_DEFAULTS.what, openTabs: false } });
    world.tabs = [{ id: 40, url: `${origin}/`, title: "" }];
    // Two bytes for each of the first characters, so that the page stays under its own limit.
    const wide = 100_000;
    const send = (size: number) => {
      const text = "\u00e9".repeat(wide) + "x".repeat(size - 2 * wide);
      world.pages.set(origin, { local: new Map([["blob", text]]), session: new Map() });
      return run((sync) => push(sync, [origin]));
    };
    await send(400_000);
    const exact = 400_000 + 512 * 1024 - world.tank.records()[0]!.byteLength;
    await send(exact);
    expect(world.tank.records()[0]!.byteLength).toBe(512 * 1024);
    expect((await failure(send(exact + 1))).code).toBe("too_large");
    expect(world.tank.records()[0]!.version).toBe(2);
  });

  test("a receipt is not written over those that can't be read just then", async () => {
    await run((sync) => push(sync, ["https://github.com"]));
    const kept = { ...(world.store.sessionSyncReceipts as object), later: { version: 9 } };
    world.store.sessionSyncReceipts = kept;
    setPolicy({ workspaceId: "work" });
    world.unreadable.add("sessionSyncReceipts");
    expect((await failure(run((sync) => push(sync, ["https://github.com"])))).code).toBe("failed");
    expect(world.store.sessionSyncReceipts).toEqual(kept);
    // To be shown, nothing is as good as unreadable.
    expect(await run((sync) => sync.receipts())).toEqual({});

    world.unreadable.clear();
    await run((sync) => push(sync, ["https://github.com"]));
    expect(world.store.sessionSyncReceipts).toMatchObject({ ...kept, work: { origins: 1 } });
  });

  test.each([["text"], [[{ version: 9 }]], [7], [null]])(
    "damaged receipts (%j) are shown as none and never written over",
    async (damaged) => {
      world.store.sessionSyncReceipts = damaged;
      expect(await run((sync) => sync.receipts())).toEqual({});
      expect((await failure(run((sync) => push(sync, ["https://github.com"])))).code).toBe(
        "failed",
      );
      expect(world.store.sessionSyncReceipts).toEqual(damaged);
    },
  );

  test("keeps one receipt for each workspace", async () => {
    await run((sync) => push(sync, ["https://github.com"]));
    setPolicy({ workspaceId: "work" });
    await run((sync) => push(sync, ["https://github.com", "https://news.example"]));
    const receipts = await run((sync) => sync.receipts());
    expect(receipts).toMatchObject({
      default: { workspaceId: "default", origins: 1 },
      work: { workspaceId: "work", origins: 2 },
    });
    expect(receiptOf(receipts, "personal")).toBeNull();
    expect(receiptOf(receipts, "constructor")).toBeNull();
  });

  test("the log's redaction still covers a cookie header that a page prints", () => {
    expect(redactText(`Set-Cookie: user_session=${SECRETS[0]}; Path=/`)).not.toContain(SECRETS[0]);
  });
});

describe("apply from Tank", () => {
  /** What Tank has now, one bundle for each site. */
  const keep = (...bundles: readonly SealedSessionBundle[]) => world.tank.keep(bundles);
  const VERSION = Date.now() + 60_000;
  const sealed = async (bundle: SessionBundle, version = VERSION) => {
    const key = await run((sync) => sync.getSyncKey());
    return sealSessionBundle(key, bundle, version);
  };

  test("replacing a fixture cannot reuse a deleted version", async () => {
    const bundle = await sealed(bundleFor("https://github.com"));
    keep(bundle);
    const first = world.tank.records()[0]!.version;
    keep(bundle);
    expect(world.tank.records()[0]!.version).toBeGreaterThan(first);
  });

  test("restores cookies and storage once, and refuses the same or an older state", async () => {
    const bundle = await sealed(
      bundleFor("https://github.com", { localStorage: { theme: "dark" } }),
    );
    keep(bundle);
    const receipt = await run((sync) => apply(sync));
    expect(receipt).toMatchObject({ direction: "apply", origins: 1, skipped: 0 });
    expect(world.cookiesSet).toEqual([
      {
        url: "https://github.com/",
        name: "user_session",
        value: SECRETS[0],
        domain: "github.com",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      },
    ]);
    expect(world.pages.get("https://github.com")?.local.get("theme")).toBe("dark");
    expect(JSON.stringify([receipt, world.store.activity])).not.toContain(SECRETS[0]);

    expect((await failure(run((sync) => apply(sync)))).code).toBe("stale");
    const older = await sealed(bundleFor("https://github.com"), VERSION - 1);
    expect((await failure(run((sync) => sync.applySealedSessionBundle(older)))).code).toBe("stale");
    expect(world.cookiesSet).toHaveLength(1);
  });

  test("changes nothing in Chrome for a tampered, foreign, excluded or malformed bundle", async () => {
    const good = await sealed(bundleFor("https://github.com"));
    const bank = await sealed(bundleFor("https://www.chase.com"));
    const work = await sealed(bundleFor("https://github.com", { workspaceId: "work" }));
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [{ ...good, ciphertext: `A${good.ciphertext.slice(1)}B` }, "tampered"],
      [{ ...good, bundleVersion: VERSION + 1 }, "tampered"],
      [work, "wrong_workspace"],
      [bank, "excluded"],
      [{ ...good, ciphertext: 5 }, "invalid_bundle"],
      [{ ...good, ciphertext: "A".repeat(900_001) }, "too_large"],
      [{ ...good, keyId: "k".repeat(129) }, "invalid_bundle"],
    ];
    for (const [bundle, code] of cases) {
      expect((await failure(run((sync) => sync.applySealedSessionBundle(bundle)))).code).toBe(code);
    }
    expect(world.cookiesSet).toEqual([]);
  });

  test("a bundle for one site can't set a cookie for another", async () => {
    const bundle = bundleFor("https://github.com");
    const planted = { ...bundle.cookies[0]!, domain: "accounts.example" };
    const applied = await run((sync) =>
      Effect.promise(() => sealed({ ...bundle, cookies: [...bundle.cookies, planted] })).pipe(
        Effect.flatMap(sync.applySealedSessionBundle),
      ),
    );
    expect(applied.cookies).toBe(1);
    expect(world.cookiesSet.map(({ domain }) => domain)).toEqual(["github.com"]);
  });

  const bare = { cookies: [] };
  const second = { ...bundleFor("https://github.com").cookies[0]!, name: "second" };

  test("storage of a site is one unit: a change stops the next site, not the rest of this one", async () => {
    const stored = { ...bare, localStorage: { a: "1", b: "2" }, sessionStorage: { c: "3" } };
    world.tabs.push({ id: 9, url: "https://later.example/", title: "Later" });
    keep(
      await sealed(bundleFor("https://github.com", stored)),
      await sealed(bundleFor("https://later.example", stored)),
    );
    const local = new Map<string, string>();
    const session = new Map<string, string>();
    const set = local.set.bind(local);
    local.set = (key, value) => {
      setPolicy({ enabled: false });
      return set(key, value);
    };
    world.pages.set("https://github.com", { local, session });

    expect((await failure(run((sync) => apply(sync)))).code).toBe("paused");
    expect(Object.fromEntries([...local, ...session])).toEqual({ a: "1", b: "2", c: "3" });
    expect(world.pages.has("https://later.example")).toBe(false);
    // Only what is back in full is used up.
    expect(Object.keys(world.store.sessionSyncLedger as object)).toHaveLength(1);
  });

  test("storage without an open tab waits, and is applied once the tab is there", async () => {
    keep(await sealed(bundleFor("https://later.example", { ...bare, localStorage: { a: "1" } })));
    const error = await failure(run((sync) => apply(sync)));
    expect(error.code).toBe("deferred");
    expect(error.message).toContain("1 waiting for an open tab");
    expect(world.store.sessionSyncLedger).toBeUndefined();
    expect(world.store.sessionSyncReceipts).toBeUndefined();

    world.tabs.push({ id: 9, url: "https://later.example/", title: "Later" });
    expect(await run((sync) => apply(sync))).toMatchObject({ origins: 1, deferred: 0 });
    expect(world.pages.get("https://later.example")?.local.get("a")).toBe("1");
    expect((await failure(run((sync) => apply(sync)))).code).toBe("stale");
  });

  test("a session restored in part is offered again until all of it is back", async () => {
    const bundle = bundleFor("https://github.com");
    keep(await sealed({ ...bundle, cookies: [...bundle.cookies, second] }));
    world.refusedCookies.add("second");
    expect(await run((sync) => apply(sync))).toMatchObject({ origins: 0, partial: 1 });
    expect(world.store.sessionSyncLedger).toBeUndefined();

    world.refusedCookies.clear();
    expect(await run((sync) => apply(sync))).toMatchObject({ origins: 1, partial: 0 });
    expect((await failure(run((sync) => apply(sync)))).code).toBe("stale");
  });

  test("cookies without their storage count as part of a session", async () => {
    const bundle = bundleFor("https://closed.example", { localStorage: { a: "1" } });
    const cookies = [{ ...bundle.cookies[0]!, domain: "closed.example" }];
    const one = await sealed({ ...bundle, cookies });
    expect(await run((sync) => sync.applySealedSessionBundle(one))).toMatchObject({
      outcome: "partial",
      cookies: 1,
      storage: "no_tab",
    });
    expect(world.store.sessionSyncLedger).toBeUndefined();
  });

  test("a bundle with only tabs or database names is never used up", async () => {
    const tabsOnly = await sealed(
      bundleFor("https://github.com", {
        ...bare,
        openTabs: [{ url: "https://github.com/", title: "" }],
        indexedDb: [{ name: "db", version: 1 }],
      }),
    );
    const applied = await run((sync) => sync.applySealedSessionBundle(tabsOnly));
    expect(applied.outcome).toBe("unsupported");
    keep(tabsOnly);
    expect((await failure(run((sync) => apply(sync)))).code).toBe("nothing_to_restore");
    expect(world.store.sessionSyncLedger).toBeUndefined();
  });

  test("a session with tabs or database names beside its cookies is not used up", async () => {
    const extras = {
      openTabs: [{ url: "https://github.com/", title: "" }],
      indexedDb: [{ name: "db", version: 1 }],
    };
    keep(await sealed(bundleFor("https://github.com", { ...extras, localStorage: { a: "1" } })));
    const what = { cookiesAndAuth: true, siteStorage: true, openTabs: false, indexedDb: false };
    for (const wanted of [{ openTabs: true }, { indexedDb: true }]) {
      setPolicy({ what: { ...what, ...wanted } });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(await run((sync) => apply(sync))).toMatchObject({ origins: 0, partial: 1 });
      }
      expect(world.store.sessionSyncLedger).toBeUndefined();
    }
    // What the user has switched off is not missed.
    setPolicy({ what });
    expect(await run((sync) => apply(sync))).toMatchObject({ origins: 1, partial: 0 });
    expect((await failure(run((sync) => apply(sync)))).code).toBe("stale");
  });

  test("stops before the next cookie or storage write once the user changes anything", async () => {
    const bundle = bundleFor("https://github.com", { localStorage: { theme: "dark" } });
    const third = { ...second, name: "third" };
    keep(
      await sealed({ ...bundle, cookies: [...bundle.cookies, second, third] }),
      await sealed(bundleFor("https://news.example", { ...bare, localStorage: { a: "1" } })),
    );
    const before = world.store.settings as Record<string, unknown>;
    const changes: ReadonlyArray<readonly [() => void, string]> = [
      [() => setPolicy({ enabled: false }), "paused"],
      [() => setPolicy({ excludedDomains: ["github.com"] }), "changed"],
      [() => setPolicy({ workspaceId: "work" }), "changed"],
      [() => void (world.store.settings = { ...before, credentialGeneration: 5 }), "changed"],
      [() => void (world.store.settings = { ...before, executorUrl: "https://b.test" }), "changed"],
    ];
    for (const [change, code] of changes) {
      world.cookiesSet = [];
      world.onCookieSet = change;
      expect((await failure(run((sync) => apply(sync)))).code).toBe(code);
      expect(world.cookiesSet.map(({ name }) => name)).toEqual(["user_session"]);
      world.store.settings = before;

      // Between the search for a tab and the write into it.
      world.onCookieSet = null;
      world.onTabs = change;
      expect((await failure(run((sync) => apply(sync)))).code).toBe(code);
      world.onTabs = null;
      world.store.settings = before;
    }
    expect(world.pages.get("https://github.com")?.local.has("theme")).toBe(false);
    expect(world.pages.has("https://news.example")).toBe(false);
    expect(world.store.sessionSyncLedger).toBeUndefined();
    // Chrome has a cookie of the first site, so that one counts as restored in part.
    expect(await shownReceipt()).toMatchObject({ origins: 0, partial: 1, interrupted: 1 });
  });

  test("a failure after the first site leaves a receipt of what Chrome already has", async () => {
    keep(
      await sealed(bundleFor("https://github.com")),
      await sealed(bundleFor("https://news.example", { ...bare, localStorage: { a: "1" } })),
      await sealed(bundleFor("https://later.example", { ...bare, localStorage: { a: "1" } })),
    );
    // The list, the first bundle, and then nothing more.
    world.onRequest = () => {
      if (world.requests.length === 3) world.status = 401;
    };
    const error = await failure(run((sync) => apply(sync)));
    expect(error).toMatchObject({
      code: "not_connected",
      message: "Tank did not accept this sign-in. Connect again.",
    });
    expect(world.requests).toHaveLength(3);
    expect(world.cookiesSet).toHaveLength(1);
    const receipt = await shownReceipt();
    expect(receipt).toMatchObject({ direction: "apply", origins: 1, partial: 0, interrupted: 2 });
    expect(receiptNotice(receipt)).toContain("2 sites not reached: it stopped early.");
  });

  test("a Tank that can't read its store ends it, and is no failure of one site", async () => {
    keep(
      await sealed(bundleFor("https://github.com")),
      await sealed(bundleFor("https://news.example", { ...bare, localStorage: { a: "1" } })),
      await sealed(bundleFor("https://later.example", { ...bare, localStorage: { a: "1" } })),
    );
    world.onRequest = () => {
      if (world.requests.length !== 3) return;
      world.answer = () =>
        Response.json({ code: "browser_sessions.store_unavailable" }, { status: 503 });
    };
    expect(await failure(run((sync) => apply(sync)))).toMatchObject({
      code: "store_unavailable",
      message: "Tank can't read or save synced sessions right now.",
    });
    // The list and two bundles. The third was not asked for.
    expect(world.requests).toHaveLength(3);
    expect(await shownReceipt()).toMatchObject({
      origins: 1,
      partial: 0,
      interrupted: 2,
      failed: 0,
    });
  });

  test("measures the whole bundle in bytes before it looks at it", async () => {
    const good = await sealed(bundleFor("https://github.com"));
    const size = JSON.stringify({ ...good, note: "" }).length;
    const attempt = (note: unknown) =>
      run((sync) => sync.applySealedSessionBundle({ ...good, note }));
    expect((await failure(attempt("x".repeat(900_001 - size)))).code).toBe("too_large");
    // Fewer characters than the limit, but more bytes.
    expect((await failure(attempt("\u20ac".repeat(300_000)))).code).toBe("too_large");
    expect((await failure(attempt(1n))).code).toBe("invalid_bundle");
    expect((await failure(run((sync) => sync.applySealedSessionBundle(undefined)))).code).toBe(
      "invalid_bundle",
    );
    expect(world.cookiesSet).toEqual([]);
    expect(await attempt("x".repeat(900_000 - size))).toMatchObject({ outcome: "applied" });
  });

  test("tells a malformed answer from an empty one", async () => {
    for (const body of [null, [], {}, { bundles: [] }, { bundles: { 0: "x" } }]) {
      world.answer = () => Response.json(body);
      expect((await failure(run((sync) => apply(sync)))).code, JSON.stringify(body)).toBe(
        "invalid_response",
      );
    }
    world.answer = null;
    expect((await failure(run((sync) => apply(sync)))).code).toBe("stale");
  });

  test("names what went wrong, and says stale only when all is up to date", async () => {
    const github = await sealed(bundleFor("https://github.com"));
    const code = async (...bundles: SealedSessionBundle[]) => {
      keep(...bundles);
      return (await failure(run((sync) => apply(sync)))).code;
    };
    const news = await sealed(bundleFor("https://news.example"));
    const unknown = { ...news, keyId: undefined, bundleVersion: undefined, digest: undefined };
    const bank = await sealed(bundleFor("https://www.chase.com"));
    world.refusedCookies.add("user_session");
    expect(await code(github)).toBe("cookie_failed");
    world.refusedCookies.clear();

    const execute = chrome.scripting.executeScript;
    (chrome.scripting as { executeScript: unknown }).executeScript = async () => {
      throw new Error(`quota ${SECRETS[1]}`);
    };
    const stored = await sealed(
      bundleFor("https://news.example", { ...bare, localStorage: { a: "1" } }),
    );
    expect(await code(stored)).toBe("storage_failed");
    (chrome.scripting as { executeScript: unknown }).executeScript = execute;

    keep(github);
    await run((sync) => apply(sync));
    expect(await code()).toBe("stale");
    expect(await code(github)).toBe("stale");
    // Tank takes an envelope without the fields of a seal, and nobody can open it.
    expect(await code(github, unknown as never)).toBe("invalid_bundle");
    world.requests = [];
    expect(await code(github, bank)).toBe("excluded");
    // The bank's bundle was not even fetched.
    expect(world.requests).toHaveLength(2);
    expect(await code(github, { ...news, digest: `sha256:${"0".repeat(64)}` })).toBe("tampered");

    keep(
      await sealed(bundleFor("https://github.com"), VERSION + 1),
      bank,
      unknown as never,
      await sealed(bundleFor("https://later.example", { ...bare, localStorage: { a: "1" } })),
    );
    expect(await run((sync) => apply(sync))).toMatchObject({
      origins: 1,
      partial: 0,
      deferred: 1,
      skipped: 1,
      failed: 1,
    });
  });

  test("a bundle of another key is known by its fingerprint, and not fetched", async () => {
    const other = createSyncKey();
    keep(await sealSessionBundle(other, bundleFor("https://github.com"), VERSION));
    expect((await failure(run((sync) => apply(sync)))).code).toBe("wrong_key");
    world.tank.fingerprint = fingerprintOf(other);
    keep(await sealSessionBundle(other, bundleFor("https://github.com"), VERSION));
    world.requests = [];
    expect((await failure(run((sync) => apply(sync)))).code).toBe("wrong_key");
    expect(world.requests).toHaveLength(1);
    expect(world.cookiesSet).toEqual([]);
  });

  test("a bundle deleted meanwhile is passed over, and a lost connection ends it", async () => {
    keep(
      await sealed(bundleFor("https://github.com")),
      await sealed(bundleFor("https://news.example", { ...bare, localStorage: { a: "1" } })),
    );
    const [first] = world.tank.records();
    world.onRequest = () => {
      if (world.requests.length === 2) world.tank.drop(first!.id);
    };
    expect(await run((sync) => apply(sync))).toMatchObject({ origins: 1, skipped: 1 });

    keep(await sealed(bundleFor("https://github.com")));
    world.requests = [];
    world.onRequest = () => {
      if (world.requests.length > 1) throw new Error(`socket ${SECRETS[0]}`);
    };
    const error = await failure(run((sync) => apply(sync)));
    expect(error.code).toBe("unreachable");
    expect(JSON.stringify(error)).not.toContain(SECRETS[0]);
  });

  test("the user may withdraw while a bundle is fetched", async () => {
    keep(await sealed(bundleFor("https://github.com")));
    world.onRequest = () => {
      if (world.requests.length === 2) setPolicy({ enabled: false });
    };
    expect((await failure(run((sync) => apply(sync)))).code).toBe("paused");
    expect(world.cookiesSet).toEqual([]);
  });

  test("stops reading an answer that is too large, with or without a stated length", async () => {
    let pulled = 0;
    let cancelled = false;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(1_000_000).fill(32));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    world.answer = endless;
    expect((await failure(run((sync) => apply(sync)))).code).toBe("invalid_response");
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(40);

    pulled = 0;
    expect((await failure(run((sync) => push(sync, ["https://github.com"])))).code).toBe(
      "invalid_response",
    );
    expect(pulled).toBeLessThan(5);

    world.answer = () => new Response("{}", { headers: { "content-length": "99000000" } });
    expect((await failure(run((sync) => apply(sync)))).code).toBe("invalid_response");
    expect(world.cookiesSet).toEqual([]);
  });

  test("accepts a sync key from another browser, and no other text", async () => {
    const key = createSyncKey();
    await run((sync) => sync.setSyncKey(` ${key}\n`));
    expect(await run((sync) => sync.getSyncKey())).toBe(key);
    const error = await failure(run((sync) => sync.setSyncKey("hunter2")));
    expect(error.code).toBe("invalid");
    expect(JSON.stringify(error)).not.toContain("hunter2");
  });
});

describe("what Tank has", () => {
  const SITES = ["https://github.com", "https://news.example"];
  const list = (sync: SessionSync["Service"]) => sync.listSynced(binding());
  const clear = (sync: SessionSync["Service"]) => sync.clearSynced(binding());
  const chosen = () => run((sync) => sync.chosenSites(storedSettings()));
  const written = () => world.requests.filter(({ method }) => method !== "GET");

  beforeEach(() => {
    world.pages.set("https://news.example", {
      local: new Map([["theme", "dark"]]),
      session: new Map(),
    });
  });

  test("the fingerprint uses the key text and still accepts the older form", async () => {
    const syncKey = createSyncKey();
    expect(await syncKeyFingerprint(syncKey)).toBe(fingerprintOf(syncKey));
    const bytes = Buffer.from(syncKey.slice("tank-sync-1.".length), "base64url");
    const older = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    const own = await syncKeyFingerprints(syncKey);
    expect(own).toEqual(new Set([fingerprintOf(syncKey), older]));
    expect(own.has(fingerprintOf(createSyncKey()))).toBe(false);
  });

  test("lists the sites of this workspace without fetching or opening one", async () => {
    await run((sync) => push(sync, SITES));
    setPolicy({ workspaceId: "work" });
    await run((sync) => push(sync, ["https://github.com"]));
    setPolicy({ workspaceId: "default" });
    world.requests = [];
    const found = await run(list);
    expect(found.sites.map(({ host, ownKey }) => [host, ownKey]).sort()).toEqual([
      ["github.com", true],
      ["news.example", true],
    ]);
    expect(found.otherWorkspaces).toEqual([{ id: "work", count: 1 }]);
    expect(world.requests.map(({ method }) => method)).toEqual(["GET"]);

    world.store.sessionSyncKey = createSyncKey();
    expect((await run(list)).sites.map(({ ownKey }) => ownKey)).toEqual([false, false]);
  });

  test("clearing also works while paused, touches one workspace, and forgets the choice", async () => {
    await run((sync) => push(sync, SITES));
    setPolicy({ workspaceId: "work" });
    await run((sync) => push(sync, ["https://github.com"]));
    setPolicy({ workspaceId: "default", enabled: false });
    expect(await chosen()).toEqual(SITES);
    world.requests = [];
    expect(await run(clear)).toBe(2);
    expect(written().map(({ method }) => method)).toEqual(["DELETE"]);
    expect(world.tank.records().map(({ workspaceId }) => workspaceId)).toEqual(["work"]);
    expect(await chosen()).toEqual([]);
    setPolicy({ workspaceId: "work" });
    expect(await chosen()).toEqual(["https://github.com"]);
    expect(world.cookiesSet).toEqual([]);
  });

  test("removes one site, and never one of another workspace", async () => {
    await run((sync) => push(sync, SITES));
    const { sites } = await run(list);
    const github = sites.find(({ host }) => host === "github.com")!;
    setPolicy({ workspaceId: "work" });
    await run((sync) => sync.removeSynced(binding(), github));
    expect(world.tank.records()).toHaveLength(2);
    setPolicy({ workspaceId: "default" });
    await run((sync) => sync.removeSynced(binding(), github));
    expect(world.tank.records().map(({ origin }) => origin)).toEqual(["https://news.example"]);
    expect(await chosen()).toEqual(["https://news.example"]);
  });

  test("says whether a site was removed, was gone already, or was synced anew meanwhile", async () => {
    await run((sync) => push(sync, SITES));
    const { sites } = await run(list);
    const github = sites.find(({ host }) => host === "github.com")!;
    const news = sites.find(({ host }) => host === "news.example")!;
    const remove = (site: typeof github) => run((sync) => sync.removeSynced(binding(), site));

    // Another browser removed the site and synced it again: same site, another id.
    world.tank.drop(github.id);
    await run((sync) => push(sync, ["https://github.com"]));
    world.requests = [];
    expect(await remove(github)).toBe("replaced");
    expect(written()).toEqual([]);
    expect(world.tank.records()).toHaveLength(2);
    expect(await chosen()).toContain("https://github.com");

    world.tank.drop(news.id);
    expect(await remove(news)).toBe("absent");
    expect(await chosen()).not.toContain("https://news.example");

    const fresh = (await run(list)).sites.find(({ host }) => host === "github.com")!;
    expect(fresh.id).not.toBe(github.id);
    expect(await remove(fresh)).toBe("removed");
    expect(world.tank.records()).toEqual([]);
  });

  test("a site that is replaced between the look and the removal is not called removed", async () => {
    for (const anew of [true, false]) {
      await run((sync) => push(sync, ["https://github.com"]));
      const [kept] = world.tank.sealed();
      const github = (await run(list)).sites[0]!;
      const { handle } = world.tank;
      let once = true;
      world.tank.handle = (request) => {
        if (request.method === "DELETE" && once) {
          once = false;
          if (anew) world.tank.keep([kept!]);
          else world.tank.drop(github.id);
        }
        return handle.call(world.tank, request);
      };
      expect(await run((sync) => sync.removeSynced(binding(), github))).toBe(
        anew ? "replaced" : "absent",
      );
      world.tank.handle = handle;
      expect(world.tank.records()).toHaveLength(anew ? 1 : 0);
      // What is still in Tank is still chosen; what is gone is not.
      expect(await chosen()).toEqual(anew ? ["https://github.com"] : []);
      world.tank.keep([]);
    }
  });

  test("a removal takes only the version on screen, and the next press the newer one", async () => {
    for (const when of ["before the look", "between the look and the removal"]) {
      await run((sync) => push(sync, SITES));
      const seen = (await run(list)).sites.find(({ host }) => host === "github.com")!;
      const { handle } = world.tank;
      // Another browser sends the site again: the same id, one version more.
      const newer = () => world.tank.bump("default", "https://github.com");
      if (when === "before the look") newer();
      else {
        let once = true;
        world.tank.handle = (request) => {
          if (request.method === "DELETE" && once) {
            once = false;
            newer();
          }
          return handle.call(world.tank, request);
        };
      }
      const remove = (site: typeof seen) => run((sync) => sync.removeSynced(binding(), site));
      world.requests = [];
      expect(await remove(seen), when).toBe("replaced");
      expect(written()).toHaveLength(when === "before the look" ? 0 : 1);
      world.tank.handle = handle;
      const now = (await run(list)).sites.find(({ host }) => host === "github.com")!;
      expect(now).toMatchObject({ id: seen.id, version: seen.version + 1 });
      expect(await chosen()).toEqual(SITES);
      expect(await remove(now), when).toBe("removed");
      expect(world.tank.records().map(({ origin }) => origin)).toEqual(["https://news.example"]);
      expect(await chosen()).toEqual(["https://news.example"]);
      world.tank.keep([]);
    }
  });

  test("a workspace beyond the limit is refused in words, and one that is known is not", () => {
    const names = Array.from({ length: 31 }, (_, index) => `w${index}`);
    const full = names.reduce(
      (policy, id) => applySessionSyncPatch(policy, { addWorkspace: id }),
      normalizeSessionSyncPolicy(undefined),
    );
    expect(full.workspaces).toHaveLength(32);
    expect(patchProblem(full, { addWorkspace: "one-more", workspaceId: "one-more" })).toMatch(
      /32 workspaces/,
    );
    expect(patchProblem(full, { addWorkspace: "w3", workspaceId: "w3" })).toBeNull();
    expect(patchProblem(full, { addWorkspace: "new", removeWorkspace: "w3" })).toBeNull();
    expect(patchProblem(full, { enabled: false })).toBeNull();
  });

  test("a button pressed for an earlier workspace or server takes nothing away", async () => {
    await run((sync) => push(sync, SITES));
    const earlier = binding();
    setPolicy({ workspaceId: "work" });
    world.requests = [];
    expect((await failure(run((sync) => sync.clearSynced(earlier)))).code).toBe("changed");
    expect(written()).toEqual([]);
    expect(world.tank.records()).toHaveLength(2);
  });

  test("the choice is site names only, and counts for one server and sign-in", async () => {
    await run((sync) => push(sync, SITES));
    const kept = JSON.stringify(world.store.sessionSyncChoices);
    for (const secret of SECRETS) expect(kept).not.toContain(secret);
    setPolicy({ excludedDomains: ["news.example"] });
    expect(await chosen()).toEqual(["https://github.com"]);
    const settings = world.store.settings as Record<string, unknown>;
    world.store.settings = { ...settings, credentialGeneration: 9 };
    expect(await chosen()).toEqual([]);
    world.store.settings = settings;
    world.store.sessionSyncChoices = { origins: 7 };
    expect(await chosen()).toEqual([]);
  });

  test("a workspace can be added by its Tank id and forgotten, and a bad id changes nothing", () => {
    const before = normalizeSessionSyncPolicy(undefined);
    const id = "3f0c1c9e-7f35-4c1e-9d0a-0d6f5b1f2a11";
    const added = applySessionSyncPatch(before, { addWorkspace: id, workspaceId: id });
    expect(added).toMatchObject({ workspaceId: id, enabled: true });
    expect(normalizeSessionSyncPolicy(added)).toEqual(added);
    const gone = applySessionSyncPatch(added, { removeWorkspace: id });
    expect(gone.workspaces.some((workspace) => workspace.id === id)).toBe(false);
    for (const bad of ["", "a b", "x".repeat(65), "../default"]) {
      expect(applySessionSyncPatch(before, { addWorkspace: bad, workspaceId: bad })).toEqual(
        before,
      );
    }
  });

  test("a switch of workspace while the list is read stops a removal", async () => {
    await run((sync) => push(sync, SITES));
    const { sites } = await run(list);
    world.onRequest = () => setPolicy({ workspaceId: "work" });
    const error = await failure(run((sync) => sync.removeSynced(binding(), sites[0]!)));
    expect(error.code).toBe("changed");
    expect(world.tank.records()).toHaveLength(2);
  });

  test("a choice that can't be forgotten keeps the sessions, and says so", async () => {
    await run((sync) => push(sync, SITES));
    const { sites } = await run(list);
    world.unreadable.add("sessionSyncChoices");
    world.requests = [];
    expect((await failure(run(clear))).code).toBe("failed");
    expect((await failure(run((sync) => sync.removeSynced(binding(), sites[0]!)))).code).toBe(
      "failed",
    );
    expect(written()).toEqual([]);
    expect(world.tank.records()).toHaveLength(2);
  });

  test("a removal that Tank refuses keeps the choice", async () => {
    await run((sync) => push(sync, SITES));
    const { sites } = await run(list);
    const { handle } = world.tank;
    world.tank.handle = (request) =>
      request.method === "DELETE"
        ? { status: 503, body: { code: "store_unavailable", message: "x", retryable: true } }
        : handle.call(world.tank, request);
    await failure(run((sync) => sync.removeSynced(binding(), sites[0]!)));
    world.tank.handle = handle;
    expect(world.tank.records()).toHaveLength(2);
    expect(await chosen()).toEqual(SITES);
  });

  test("a site that is gone from Tank but could not be forgotten says so, and can be tried again", async () => {
    await run((sync) => push(sync, SITES));
    const { sites } = await run(list);
    const github = sites.find(({ host }) => host === "github.com")!;
    const { handle } = world.tank;
    world.tank.handle = (request) => {
      if (request.method === "DELETE") world.unreadable.add("sessionSyncChoices");
      return handle.call(world.tank, request);
    };
    const error = await failure(run((sync) => sync.removeSynced(binding(), github)));
    expect(error.message).toMatch(/Removed from Tank, but .*Press Remove again/);
    world.tank.handle = handle;
    world.unreadable.clear();
    expect(world.tank.records()).toHaveLength(1);
    expect(await run((sync) => sync.removeSynced(binding(), github))).toBe("absent");
    expect(await chosen()).toEqual(["https://news.example"]);
  });

  test("a site that is gone from Tank already is forgotten here as well", async () => {
    await run((sync) => push(sync, SITES));
    const { sites } = await run(list);
    world.tank = new FakeTank({ token: "key" });
    const github = sites.find(({ host }) => host === "github.com")!;
    await run((sync) => sync.removeSynced(binding(), github));
    expect(await chosen()).toEqual(["https://news.example"]);
  });

  test("a forgotten workspace comes back without its choice and receipt", async () => {
    await run((sync) => push(sync, SITES));
    world.unreadable.add("sessionSyncChoices");
    expect((await failure(run((sync) => sync.forgetWorkspace("default")))).code).toBe("failed");
    world.unreadable.clear();
    await run((sync) => sync.forgetWorkspace("default"));
    expect(await chosen()).toEqual([]);
    expect(receiptOf(await run((sync) => sync.receipts()), "default")).toBeNull();
    expect(world.tank.records()).toHaveLength(2);
  });

  test("another spelling of the same key is refused, because its fingerprint would differ", async () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const syncKey = createSyncKey();
    const twin = syncKey.slice(0, -1) + alphabet[alphabet.indexOf(syncKey.at(-1)!) + 1];
    await run((sync) => sync.setSyncKey(` ${syncKey}\n`));
    expect((await failure(run((sync) => sync.setSyncKey(twin)))).code).toBe("invalid");
    // One that an earlier version took is kept, not replaced by a new key.
    world.store.sessionSyncKey = twin;
    expect(await run((sync) => sync.getSyncKey())).toBe(syncKey);
  });
});

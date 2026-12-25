import { Effect, Layer } from "effect";
import { beforeEach, describe, expect, test } from "vitest";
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
  eligibleTargets,
  isSyncableOrigin,
  applySessionSyncPatch,
  normalizeSessionSyncPolicy,
  syncBinding,
} from "../src/implementation/session-policy.ts";
import {
  createSyncKey,
  openSessionBundle,
  sealSessionBundle,
  syncKeyId,
} from "../src/implementation/session-seal.ts";
import { receiptOf } from "../src/implementation/session-sync-receipt.ts";
import { SessionSync, SessionSyncLive } from "../src/implementation/session-sync.ts";
import { SettingsStore, SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { makeFetchLayer, makeMemoryStorageLayer } from "./helpers.ts";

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
  targets: [{ surface: "browser-tee", posture: "verified" }] as unknown[],
  kept: [] as SealedSessionBundle[],
  requests: [] as Array<{ method: string; url: string; body: string }>,
  status: 200,
  onRequest: null as (() => void) | null,
  reads: 0,
  cookieAccess: true,
  refusedCookies: new Set<string>(),
  /** Replaces the server's answer to a GET. */
  answer: null as (() => Response) | null,
  /** Replaces the server's answer to a POST. */
  pushAnswer: null as unknown,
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
    if (method === "GET") {
      return Response.json({
        targets: world.targets,
        ...(url.includes("include=bundles") ? { bundles: world.kept } : {}),
      });
    }
    const { bundles } = JSON.parse(body) as { bundles: SealedSessionBundle[] };
    if (world.pushAnswer !== null) return Response.json(world.pushAnswer);
    world.kept.push(...bundles);
    return Response.json({ accepted: bundles.length });
  });
  const layer = SessionSyncLive.pipe(
    Layer.provideMerge(channel),
    Layer.provideMerge(settings),
    Layer.provideMerge(fetch),
  );
  return Effect.runPromise(SessionSync.pipe(Effect.flatMap(use), Effect.provide(layer)));
}

/** The policy as it is stored now, which is what an up-to-date panel would show. */
const binding = () => {
  const stored = world.store.settings as Partial<ExtensionSettings>;
  return syncBinding({
    ...SETTINGS_DEFAULTS,
    ...stored,
    sessionSync: normalizeSessionSyncPolicy(stored.sessionSync),
  });
};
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
    targets: [{ surface: "browser-tee", posture: "verified" }],
    kept: [],
    requests: [],
    status: 200,
    onRequest: null,
    reads: 0,
    cookieAccess: true,
    refusedCookies: new Set(),
    answer: null,
    pushAnswer: null,
    onCookieSet: null,
    onTabs: null,
    unreadable: new Set(),
  });
  installChrome();
});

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

  test("everything goes only to verified hardware until the user says otherwise", () => {
    const reported = [
      { surface: "browser-tee", posture: "simulated" },
      { surface: "desktop-browser", posture: "not-confidential" },
      { surface: "cvm-local", posture: "verified" },
    ] as const;
    expect(eligibleTargets(SESSION_SYNC_DEFAULTS, reported)).toEqual([]);
    expect(
      eligibleTargets({ ...SESSION_SYNC_DEFAULTS, requireVerifiedHardware: false }, reported),
    ).toEqual(["browser-tee", "desktop-browser"]);
    for (let bits = 0; bits < 16; bits += 1) {
      const what = {
        cookiesAndAuth: (bits & 1) > 0,
        siteStorage: (bits & 2) > 0,
        openTabs: (bits & 4) > 0,
        indexedDb: (bits & 8) > 0,
      };
      expect(eligibleTargets({ ...SESSION_SYNC_DEFAULTS, what }, reported)).toEqual([]);
    }
  });

  test("a stored policy that can't be read switches sync off, and never widens it", () => {
    const work = { id: "work", allowedDomains: ["corp.test"] };
    const good = { ...SESSION_SYNC_DEFAULTS, workspaces: [work], workspaceId: "work" };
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
    expect(receipt).toMatchObject({ direction: "push", origins: 1, targets: ["browser-tee"] });
    expect(receipt.digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const key = world.store.sessionSyncKey as string;
    const opened = await openSessionBundle(key, world.kept[0]!, "default");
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
    expect(world.kept.map(({ origin }) => origin)).toEqual(["https://github.com"]);
  });

  test("reads no cookie when no target is on verified hardware", async () => {
    world.targets = [{ surface: "browser-tee", posture: "simulated" }];
    const error = await failure(run((sync) => push(sync, ["https://github.com"])));
    expect(error.code).toBe("no_target");
    expect(world.reads).toBe(0);
    expect(world.kept).toEqual([]);

    setPolicy({ requireVerifiedHardware: false });
    await run((sync) => push(sync, ["https://github.com"]));
    expect(world.kept).toHaveLength(1);
  });

  test("leaves out what is switched off", async () => {
    setPolicy({
      what: { cookiesAndAuth: false, openTabs: true, siteStorage: false, indexedDb: false },
    });
    await run((sync) => push(sync, ["https://github.com"]));
    expect(world.reads).toBe(0);
    const opened = await openSessionBundle(
      world.store.sessionSyncKey as string,
      world.kept[0]!,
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
      run((sync) => push(sync, ["https://github.com"])),
      run((sync) => apply(sync)),
      run((sync) => discover(sync)),
    ]) {
      expect((await failure(attempt)).code).toBe("paused");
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
        run((sync) => sync.discoverSites(reviewed)),
        run((sync) => sync.pushSessions(reviewed, ["https://github.com"])),
        run((sync) => sync.applySessions(reviewed)),
      ]) {
        expect((await failure(attempt)).code, JSON.stringify(change)).toBe("changed");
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

  test("an answer without what was asked for is an error, not an empty answer", async () => {
    const send = () => run((sync) => push(sync, ["https://github.com"]));
    for (const body of [null, [], "ok", {}, { targets: {} }, { targets: [{ surface: 1 }] }]) {
      world.answer = () => Response.json(body);
      expect((await failure(send())).code, JSON.stringify(body)).toBe("invalid_response");
    }
    world.answer = () => new Response("<html>");
    expect((await failure(send())).code).toBe("invalid_response");
    expect(world.reads).toBe(0);
    world.answer = () => Response.json({ targets: [] });
    expect((await failure(send())).code).toBe("no_target");

    world.answer = null;
    world.pushAnswer = {};
    expect((await failure(send())).code).toBe("invalid_response");
    world.pushAnswer = { accepted: 0 };
    expect((await failure(send())).code).toBe("failed");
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
    expect(world.kept.map((bundle) => bundle.keyId)).toEqual([keyId, keyId]);
    expect(world.store.sessionSyncKey).toBe(after);
  });

  test("without Chrome's cookie permission it says so, and works with cookies switched off", async () => {
    world.cookieAccess = false;
    for (const attempt of [
      run((sync) => discover(sync)),
      run((sync) => push(sync, ["https://github.com"])),
      run((sync) => apply(sync)),
    ]) {
      expect((await failure(attempt)).code).toBe("no_cookie_access");
    }
    expect(world.reads).toBe(0);
    expect(world.kept).toEqual([]);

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
    expect(world.kept).toEqual([]);
    const receipt = await run((sync) => push(sync, ["https://big.example", "https://github.com"]));
    expect(receipt).toMatchObject({ origins: 1, skipped: 0, failed: 1 });
    expect(world.kept.map(({ origin }) => origin)).toEqual(["https://github.com"]);
  });

  test("keeps every whole request under the limit, headers included", async () => {
    const origins = Array.from({ length: 5 }, (_, at) => `https://s${at}.example`);
    for (const [at, origin] of origins.entries()) fillPage(30 + at, origin, 370_000);
    expect(await run((sync) => push(sync, origins))).toMatchObject({ origins: 5, failed: 0 });
    const posts = world.requests.filter(({ method }) => method === "POST");
    expect(posts.length).toBeGreaterThan(1);
    for (const { body } of posts) {
      expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(1_000_000);
    }
  });

  test("sends a bundle of exactly the most bytes, and not one more", async () => {
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    const origin = "https://exact.example";
    setPolicy({ what: { ...SESSION_SYNC_DEFAULTS.what, openTabs: false } });
    // Two bytes for most characters, so that the page stays under its own limit.
    const fill = (size: number) => {
      const wide = 300_000;
      world.pages.set(origin, {
        local: new Map([["blob", "\u00e9".repeat(wide) + "x".repeat(size - 2 * wide)]]),
        session: new Map(),
      });
    };
    const sizeFor = async (size: number) => {
      fill(size);
      world.kept = [];
      await run((sync) => push(sync, [origin]));
      return bytes(world.kept[0]);
    };
    world.tabs = [{ id: 40, url: `${origin}/`, title: "" }];
    const base = await sizeFor(670_000);
    let size = 670_000 + Math.floor(((900_000 - base) * 3) / 4) - 4;
    // Base64 takes 4 characters for 3 bytes, so one more byte adds one or two.
    let reached = await sizeFor(size);
    while (reached < 899_999) reached = await sizeFor((size += 1));
    if (reached === 899_999) reached = await sizeFor((size += 1));
    if (reached !== 900_000) throw new Error(`the test can't reach the limit: ${reached}`);
    expect(world.kept).toHaveLength(1);

    fill(size + 1);
    expect((await failure(run((sync) => push(sync, [origin])))).code).toBe("too_large");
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
  const VERSION = Date.now() + 60_000;
  const sealed = async (bundle: SessionBundle, version = VERSION) => {
    const key = await run((sync) => sync.getSyncKey());
    return sealSessionBundle(key, bundle, version);
  };

  test("restores cookies and storage once, and refuses the same or an older state", async () => {
    const bundle = await sealed(
      bundleFor("https://github.com", { localStorage: { theme: "dark" } }),
    );
    world.kept = [bundle];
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
    world.kept = [
      await sealed(bundleFor("https://github.com", stored)),
      await sealed(bundleFor("https://later.example", stored)),
    ];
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
    world.kept = [
      await sealed(bundleFor("https://later.example", { ...bare, localStorage: { a: "1" } })),
    ];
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
    world.kept = [await sealed({ ...bundle, cookies: [...bundle.cookies, second] })];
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
    world.kept = [tabsOnly];
    expect((await failure(run((sync) => apply(sync)))).code).toBe("nothing_to_restore");
    expect(world.store.sessionSyncLedger).toBeUndefined();
  });

  test("a session with tabs or database names beside its cookies is not used up", async () => {
    const extras = {
      openTabs: [{ url: "https://github.com/", title: "" }],
      indexedDb: [{ name: "db", version: 1 }],
    };
    world.kept = [
      await sealed(bundleFor("https://github.com", { ...extras, localStorage: { a: "1" } })),
    ];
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
    world.kept = [
      await sealed({ ...bundle, cookies: [...bundle.cookies, second, third] }),
      await sealed(bundleFor("https://news.example", { ...bare, localStorage: { a: "1" } })),
    ];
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
    expect(world.store.sessionSyncReceipts).toBeUndefined();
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
    world.kept = [{ ...good, note: "x".repeat(900_001 - size) } as never];
    expect((await failure(run((sync) => apply(sync)))).code).toBe("too_large");
    expect(world.cookiesSet).toEqual([]);
    expect(await attempt("x".repeat(900_000 - size))).toMatchObject({ outcome: "applied" });
  });

  test("tells a malformed answer from an empty one", async () => {
    for (const body of [null, [], {}, { bundles: null }, { bundles: { 0: "x" } }]) {
      world.answer = () => Response.json(body);
      expect((await failure(run((sync) => apply(sync)))).code, JSON.stringify(body)).toBe(
        "invalid_response",
      );
    }
    world.answer = () => Response.json({ bundles: [] });
    expect((await failure(run((sync) => apply(sync)))).code).toBe("stale");
  });

  test("names what went wrong, and says stale only when all is up to date", async () => {
    const github = await sealed(bundleFor("https://github.com"));
    const code = async (...bundles: unknown[]) => {
      world.kept = bundles as SealedSessionBundle[];
      return (await failure(run((sync) => apply(sync)))).code;
    };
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

    world.kept = [github];
    await run((sync) => apply(sync));
    expect(await code()).toBe("stale");
    expect(await code(github)).toBe("stale");
    expect(await code(github, { nonsense: true })).toBe("invalid_bundle");
    expect(await code(github, await sealed(bundleFor("https://www.chase.com")))).toBe("excluded");
    expect(await code(github, { ...github, iv: "AAAA" })).toBe("tampered");

    world.kept = [
      await sealed(bundleFor("https://github.com"), VERSION + 1),
      github,
      await sealed(bundleFor("https://www.chase.com")),
      { nonsense: true } as never,
      await sealed(bundleFor("https://later.example", { ...bare, localStorage: { a: "1" } })),
    ];
    expect(await run((sync) => apply(sync))).toMatchObject({
      origins: 1,
      partial: 0,
      deferred: 1,
      skipped: 2,
      failed: 1,
    });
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
    expect((await failure(run((sync) => apply(sync)))).code).toBe("too_large");
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(40);

    pulled = 0;
    expect((await failure(run((sync) => push(sync, ["https://github.com"])))).code).toBe(
      "too_large",
    );
    expect(pulled).toBeLessThan(5);

    world.answer = () => new Response("{}", { headers: { "content-length": "99000000" } });
    expect((await failure(run((sync) => apply(sync)))).code).toBe("too_large");
    world.answer = () => Response.json({ bundles: Array.from({ length: 1_001 }, () => ({})) });
    expect((await failure(run((sync) => apply(sync)))).code).toBe("too_large");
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

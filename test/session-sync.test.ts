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
import { redactSettings } from "../src/contracts/settings.ts";
import { BrowserChannel } from "../src/implementation/channel.ts";
import { redactText } from "../src/implementation/redact.ts";
import {
  eligibleTargets,
  isSyncableOrigin,
  normalizeSessionSyncPolicy,
} from "../src/implementation/session-policy.ts";
import {
  createSyncKey,
  openSessionBundle,
  sealSessionBundle,
  syncKeyId,
} from "../src/implementation/session-seal.ts";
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
    cookies: {
      getAll: async () => {
        world.reads += 1;
        return world.cookies;
      },
      set: async (details: chrome.cookies.SetDetails) => {
        world.cookiesSet.push(details);
        return details;
      },
    },
    tabs: { query: async () => world.tabs },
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
  const storage = makeMemoryStorageLayer(world.store);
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
    if (method === "GET") {
      return Response.json({
        targets: world.targets,
        ...(url.includes("include=bundles") ? { bundles: world.kept } : {}),
      });
    }
    const { bundles } = JSON.parse(body) as { bundles: SealedSessionBundle[] };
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

  test("sign-ins go only to verified hardware until the user says otherwise", () => {
    const reported = [
      { surface: "browser-tee", posture: "simulated" },
      { surface: "desktop-browser", posture: "not-confidential" },
      { surface: "cvm-local", posture: "verified" },
    ] as const;
    expect(eligibleTargets(SESSION_SYNC_DEFAULTS, reported)).toEqual([]);
    expect(
      eligibleTargets({ ...SESSION_SYNC_DEFAULTS, requireVerifiedHardware: false }, reported),
    ).toEqual(["browser-tee", "desktop-browser"]);
    const tabsOnly = {
      cookiesAndAuth: false,
      siteStorage: false,
      openTabs: true,
      indexedDb: false,
    };
    expect(eligibleTargets({ ...SESSION_SYNC_DEFAULTS, what: tabsOnly }, reported)).toEqual([
      "browser-tee",
      "desktop-browser",
    ]);
  });
});

describe("pull into Tank", () => {
  test("lists syncable sites and preselects those that look signed in", async () => {
    const sites = await run((sync) => sync.discoverSites());
    expect(sites).toEqual([
      { origin: "https://github.com", host: "github.com", signedIn: true, open: true },
      { origin: "https://news.example", host: "news.example", signedIn: false, open: true },
    ]);
  });

  test("a site on its own port is listed once, as its tab has it", async () => {
    world.tabs = [{ id: 1, url: "https://github.com:8443/", title: "Dev" }];
    const sites = await run((sync) => sync.discoverSites());
    expect(sites.map(({ origin }) => origin)).toEqual(["https://github.com:8443"]);
  });

  test("sends only sealed data, and nothing secret reaches the receipt, storage log or settings", async () => {
    const receipt = await run((sync) => sync.pushSessions(["https://github.com"]));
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
    const error = await failure(run((sync) => sync.pushSessions(["https://secure.chase.com"])));
    expect(error.code).toBe("excluded");
    expect(world.requests).toEqual([]);
    const receipt = await run((sync) =>
      sync.pushSessions(["https://github.com", "https://secure.chase.com"]),
    );
    expect(receipt).toMatchObject({ origins: 1, skipped: 1 });
    expect(world.kept.map(({ origin }) => origin)).toEqual(["https://github.com"]);
  });

  test("reads no cookie when no target is on verified hardware", async () => {
    world.targets = [{ surface: "browser-tee", posture: "simulated" }];
    const error = await failure(run((sync) => sync.pushSessions(["https://github.com"])));
    expect(error.code).toBe("no_target");
    expect(world.reads).toBe(0);
    expect(world.kept).toEqual([]);

    setPolicy({ requireVerifiedHardware: false });
    await run((sync) => sync.pushSessions(["https://github.com"]));
    expect(world.kept).toHaveLength(1);
  });

  test("leaves out what is switched off", async () => {
    setPolicy({
      what: { cookiesAndAuth: false, openTabs: true, siteStorage: false, indexedDb: false },
    });
    await run((sync) => sync.pushSessions(["https://github.com"]));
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
    expect((await failure(run((sync) => sync.pushSessions(["https://github.com"])))).code).toBe(
      "unsupported",
    );
    world.status = 200;
    (chrome.cookies as { getAll: unknown }).getAll = async () => {
      throw new Error(`cookie user_session=${SECRETS[0]}`);
    };
    const error = await failure(run((sync) => sync.pushSessions(["https://github.com"])));
    expect(error.code).toBe("failed");
    expect(String(error) + JSON.stringify(error)).not.toContain(SECRETS[0]);

    setPolicy({ enabled: false });
    for (const attempt of [
      run((sync) => sync.pushSessions(["https://github.com"])),
      run((sync) => sync.applySessions()),
      run((sync) => sync.discoverSites()),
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
      const error = await failure(run((sync) => sync.pushSessions(["https://github.com"])));
      expect(error.code).toBe(code);
      setPolicy({ ...SESSION_SYNC_DEFAULTS });
    }
    expect(world.requests.every(({ method }) => method === "GET")).toBe(true);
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
    const receipt = await run((sync) => sync.applySessions());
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

    expect((await failure(run((sync) => sync.applySessions()))).code).toBe("stale");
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
      [{ ...good, ciphertext: 5 }, "invalid"],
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

  test("accepts a sync key from another browser, and no other text", async () => {
    const key = createSyncKey();
    await run((sync) => sync.setSyncKey(` ${key}\n`));
    expect(await run((sync) => sync.getSyncKey())).toBe(key);
    const error = await failure(run((sync) => sync.setSyncKey("hunter2")));
    expect(error.code).toBe("invalid");
    expect(JSON.stringify(error)).not.toContain("hunter2");
  });
});

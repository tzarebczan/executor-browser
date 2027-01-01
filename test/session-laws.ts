/**
 * Seven laws of session sync, tried in many orders of events: two browsers with one sync key, and a
 * line to Tank that loses a request or its answer, delivers one late or twice, or is not the only one.
 * Chrome may also refuse a cookie or a write to its storage, and may end the worker at any of them.
 *
 * 1. A browser never gets its own copy back without a press on "Bring back".
 * 2. Nothing is written to Chrome that is not allowed at that moment, and "Bring back" writes the copy
 *    that was on screen or none.
 * 3. A newer copy is never removed from Tank without having been on screen.
 * 4. One site in doubt never stops the others.
 * 5. "Bring updates back" never puts a copy over a sign-in of this browser that is newer than what it
 *    last took or sent, unless the copy is newer than that too.
 * 6. A site that the person took out is never sent, until it is chosen again.
 * 7. "Nothing newer" is never said while there is something that a first list passed over, and that
 *    was not said yet.
 *
 * Left out: the storage of pages, and two operations at once. One lock holds them apart, and a worker
 * has only one of it.
 *
 * The tests are in several files, so that they run side by side.
 */
import { Effect, Layer } from "effect";
import { expect } from "vitest";
import { ChromeApiError } from "../src/contracts/errors.ts";
import { ChromeStorage } from "../src/contracts/services.ts";
import {
  SESSION_BUNDLE_SCHEMA,
  SYNC_HISTORY_KEY,
  SYNC_KEY_STORAGE_KEY,
  type SessionSyncError,
  type SyncedSite,
} from "../src/contracts/session-sync.ts";
import { SETTINGS_DEFAULTS, type ExtensionSettings } from "../src/contracts/settings.ts";
import { BrowserChannel } from "../src/implementation/channel.ts";
import { envelopeOfSealed } from "../src/contracts/tank-browser-sessions.ts";
import {
  isSyncableOrigin,
  normalizeSessionSyncPolicy,
  syncBinding,
} from "../src/implementation/session-policy.ts";
import { createSyncKey, sealSessionBundle } from "../src/implementation/session-seal.ts";
import { SessionSync, SessionSyncLive } from "../src/implementation/session-sync.ts";
import { SettingsStore, SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { makeFetchLayer, makeMemoryStorageLayer, makeRuntimeLayer } from "./helpers.ts";
import {
  fingerprintOf,
  FakeTank,
  TANK_PATH,
  type TankRecord,
  type TankReply,
} from "./tank-fake.ts";

const SERVER = "https://tank.example";
/** As a version, this is a time: what was sealed before versions were. */
const CLOCK = 1_700_000_000_000;
/** Where a browser may be connected: two spellings and a second address of one Tank, and another Tank. */
const ADDRESSES = {
  slash: `${SERVER}/`,
  second: "https://tank-two.example",
  other: "https://other.example",
} as const;
const SITES = ["https://one.example", "https://two.example"] as const;
const NAMES = ["A", "B"] as const;
type Name = (typeof NAMES)[number];
const STEPS = ["login", "sync", "back", "look", "less", "remove", "bring", "lose"] as const;
/** The three addresses, another workspace, another account, and back to where it began. */
const MOVES = ["slash", "second", "other", "work", "account", "home"] as const;
/**
 * All is cleared, the browser takes the other one of two keys, or a third sender is where the browser
 * is: one from before versions were sealed, or one that seals no id of a browser.
 */
const RARE = ["clear", "key", "old", "foreign"] as const;
type What = (typeof STEPS)[number] | (typeof MOVES)[number] | (typeof RARE)[number];
type Step = `${What} ${Name}`;
/** What can happen at each request, cookie that is written, and write to the storage. */
const FAULTS = {
  request: [
    "request lost",
    "answer lost",
    "late",
    "twice",
    "excluded meanwhile",
    "newer meanwhile",
    "worker ended",
  ],
  cookie: ["refused", "excluded meanwhile", "worker ended"],
  storage: ["refused", "worker ended"],
} as const;
type Event = keyof typeof FAULTS;
interface Fault {
  readonly kind: (typeof FAULTS)[Event][number];
  /** The step, and the event in it, that this happens to. */
  readonly step: number;
  readonly event: number;
}
interface Order {
  readonly steps: readonly Step[];
  readonly faults: readonly Fault[];
}
interface Browser {
  readonly name: Name;
  readonly store: Record<string, unknown>;
  readonly cookies: Map<string, string>;
  screen: readonly SyncedSite[];
  readonly seen: Set<string>;
  /** Signed in with the second account, which has a Tank of its own at each address. */
  isSecond: boolean;
  /** What it has taken, replaced or passed over where it was last: Tank's own version of each site. */
  numbers: Map<string, number>;
  /** Where it read its last list: address, workspace and sign-in. Null: nowhere yet, ever. */
  at: string | null;
  /** A first list there passed something over, and the person has not been told. */
  untold: boolean;
  /** What the person took out of the choice, in each place. */
  readonly out: Set<string>;
  /** When the person last signed in to a site here, and when it last took or sent the site. */
  readonly signedIn: Map<string, number>;
  readonly settled: Map<string, number>;
  losses: number;
  /** The storage refused a write, or the worker ended: what it has seen is not known to the book. */
  unsure: boolean;
}

const settingsOf = ({ store }: Browser): ExtensionSettings => {
  const stored = store.settings as Partial<ExtensionSettings>;
  return {
    ...SETTINGS_DEFAULTS,
    ...stored,
    sessionSync: normalizeSessionSyncPolicy(stored.sessionSync),
  };
};

/** Goes through one order of events: each law that it broke, and what each step did. */
async function go({ steps, faults }: Order) {
  const breaches: string[] = [];
  const eventsIn: Event[][] = [];
  const first = new FakeTank({ token: "key" });
  const second = new FakeTank({ token: "key" });
  const third = new FakeTank({ token: "key" });
  let moment = 0;
  /** When each copy came to be in its Tank. */
  const made = new Map<string, number>();
  const copyOf = (tank: FakeTank, { id, version }: { id: string; version: number }) =>
    `${[first, second, third].indexOf(tank)} ${id} ${version}`;
  const note = (tank: FakeTank) => {
    for (const record of tank.records()) {
      const copy = copyOf(tank, record);
      if (!made.has(copy)) made.set(copy, ++moment);
    }
  };
  const [syncKey, otherKey] = [createSyncKey(), createSyncKey()];
  const browsers = Object.fromEntries(
    NAMES.map((name): [Name, Browser] => [
      name,
      {
        name,
        store: {
          // As once the same key was pasted into both, before anything was synced.
          [SYNC_KEY_STORAGE_KEY]: syncKey,
          [SYNC_HISTORY_KEY]: {
            browserId: name,
            at: null,
            untold: false,
            seen: {},
            choice: { id: "", executorUrl: "", credentialGeneration: 0, origins: {} },
          },
          settings: {
            executorUrl: SERVER,
            executorApiKey: "key",
            authMethod: "api-key",
            credentialOrigin: SERVER,
            connectionLabel: name,
          },
        },
        cookies: new Map(),
        screen: [],
        seen: new Set(),
        isSecond: false,
        numbers: new Map(),
        at: null,
        untold: false,
        out: new Set(),
        losses: 0,
        unsure: false,
        signedIn: new Map(),
        settled: new Map(),
      },
    ]),
  ) as Record<Name, Browser>;
  /** Who sealed what, and after how many losses of its history. */
  const madeBy = new Map<string, { readonly name: string; readonly losses: number }>();
  /** The copy of each site that was fetched last. */
  const fetched = new Map<
    string,
    {
      readonly version: number;
      readonly own: boolean;
      readonly made: number;
      readonly sealedAs: unknown;
    }
  >();
  let late: Array<() => void> = [];
  let logins = 0;

  const send = (
    tank: FakeTank,
    from: Browser,
    method: string,
    path: string,
    body: string,
  ): TankReply => {
    const before = new Map(tank.records().map((record) => [record.id, record]));
    const reply = tank.handle({
      method,
      url: path,
      headers: { authorization: "Bearer key", "content-type": "application/json" },
      body,
    });
    note(tank);
    if (method === "PUT") {
      const { ciphertextB64 } = (JSON.parse(body) as { envelope: { ciphertextB64: string } })
        .envelope;
      if (!madeBy.has(ciphertextB64)) {
        madeBy.set(ciphertextB64, { name: from.name, losses: from.losses });
      }
    }
    const ofOne = !path.includes("workspaceId=");
    if (method === "DELETE" && !ofOne) {
      const left = tank.records();
      const others = [...before.values()].filter((one) => !path.endsWith(`=${one.workspaceId}`));
      if (others.some((one) => !left.includes(one))) {
        breaches.push(`3: ${from.name} cleared more than its workspace`);
      }
    }
    if (method === "DELETE" && ofOne) {
      const now = new Set(tank.records().map(({ id }) => id));
      for (const [id, { version, origin }] of before) {
        if (!now.has(id) && !from.seen.has(`${id} ${version}`)) {
          breaches.push(`3: ${from.name} removed ${origin} in a version it never showed`);
        }
      }
    }
    return reply;
  };

  const step = async (index: number, name: Step) => {
    const [what, who] = name.split(" ") as [What, Name];
    const browser = browsers[who];
    const { executorUrl, sessionSync } = settingsOf(browser);
    const { workspaceId } = sessionSync;
    const address = new URL(executorUrl).origin;
    const place = `${address} ${workspaceId} ${settingsOf(browser).credentialGeneration}`;
    const tank = address === ADDRESSES.other ? second : browser.isSecond ? third : first;
    const here = () => tank.records().filter((record) => record.workspaceId === workspaceId);
    const opens = ({ keyFingerprint }: TankRecord) =>
      keyFingerprint === fingerprintOf(browser.store[SYNC_KEY_STORAGE_KEY] as string);
    const allowed = (origin: string) => {
      const settings = settingsOf(browser);
      return settings.sessionSync.enabled && isSyncableOrigin(origin, settings);
    };
    const row = browser.screen.find(({ origin }) => origin === SITES[0]);
    const asked: Array<{ method: string; origin: string }> = [];
    const wrote = (origin: string) => {
      if (!allowed(origin)) breaches.push(`2: ${who} wrote ${origin} after it was excluded`);
      const copy = fetched.get(origin);
      if (copy?.sealedAs === CLOCK) breaches.push(`2: ${who} wrote a copy in an unknown order`);
      if (what === "back" && copy?.own) breaches.push(`1: ${who} got its own ${origin} back`);
      if (what === "bring" && copy?.version !== row?.version) {
        breaches.push(`2: ${who} wrote a copy of ${origin} that was not on screen`);
      }
      const settled = browser.settled.get(origin) ?? 0;
      const over = settled > 0 && (browser.signedIn.get(origin) ?? 0) > settled;
      if (what === "back" && over && copy && copy.made <= settled) {
        breaches.push(`5: ${who} put an old ${origin} over its newer sign-in`);
      }
      browser.settled.set(origin, moment);
    };
    /** What Tank had as this step read its list. */
    let inTank = here();
    let listedAt = 0;
    const events: Event[] = (eventsIn[index] = []);
    const worker = new AbortController();
    /** What happens now, if anything does. */
    const happens = (event: Event): Fault["kind"] | undefined => {
      events.push(event);
      const fault = faults.find((one) => one.step === index && one.event === events.length - 1);
      const kind = (FAULTS[event] as readonly string[]).includes(fault?.kind ?? "")
        ? fault?.kind
        : undefined;
      if (kind === "worker ended") {
        gone = true;
        browser.unsure = true;
        // What has begun is still done, and nobody hears of it.
        queueMicrotask(() => worker.abort());
      }
      return kind;
    };
    const exclude = () => {
      const settings = browser.store.settings as Record<string, unknown>;
      const policy = normalizeSessionSyncPolicy(settings.sessionSync);
      browser.store.settings = {
        ...settings,
        sessionSync: { ...policy, excludedDomains: [...policy.excludedDomains, "one.example"] },
      };
    };
    const never = new Promise<never>(() => undefined);
    let faulty: string | null = null;
    let listed = false;
    let unanswered = false;
    let gone = false;

    const answer = (url: string, init?: RequestInit): Response | Promise<never> => {
      const method = init?.method ?? "GET";
      const path = url.slice(address.length);
      const body = String(init?.body ?? "");
      const kind = happens("request");
      // A third browser was faster with the first site.
      if (kind === "newer meanwhile") {
        tank.bump(workspaceId, SITES[0]);
        note(tank);
      }
      const record = tank.records().find(({ id }) => path.includes(id));
      const origin =
        method === "PUT"
          ? (JSON.parse(body) as { envelope: { origin: string } }).envelope.origin
          : (record?.origin ?? "");
      if (origin) asked.push({ method, origin });
      if (kind === "excluded meanwhile") exclude();
      else if (kind && kind !== "twice" && kind !== "newer meanwhile") {
        // No answer about one site, and none to the question after it: Tank itself is gone.
        if (unanswered && !origin) gone = true;
        unanswered = true;
        faulty = origin || "the list";
      } else unanswered = false;
      if (kind === "late") late.push(() => void send(tank, browser, method, path, body));
      if (kind === "request lost" || kind === "late") throw new Error("lost");
      const reply = send(tank, browser, method, path, body);
      if (kind === "twice") late.push(() => void send(tank, browser, method, path, body));
      if (kind === "answer lost") throw new Error("lost");
      if (kind === "worker ended") return never;
      if (method === "GET" && record && reply.status === 200) {
        const maker = madeBy.get(record.envelope.ciphertextB64 as string);
        // One that was sent before a loss, and arrived after it, can't be known any more.
        const own = maker?.name === who && maker.losses === browser.losses;
        const { version } = record;
        fetched.set(record.origin, {
          version,
          own,
          made: made.get(copyOf(tank, record)) ?? 0,
          sealedAs: record.envelope.bundleVersion,
        });
      }
      if (method === "GET" && path.split("?")[0] === TANK_PATH) {
        listed = true;
        inTank = here();
        listedAt = moment;
      }
      return Response.json(reply.body, { status: reply.status });
    };

    (globalThis as { chrome?: unknown }).chrome = {
      permissions: { contains: async () => true },
      cookies: {
        getAll: async () =>
          [...browser.cookies]
            .map(([cookie, value]) => [...cookie.split(" "), value] as const)
            .map(([origin = "", name = "", value]) => ({
              name,
              value,
              domain: new URL(origin).hostname,
              hostOnly: true,
              path: "/",
              secure: true,
              httpOnly: true,
              session: true,
              storeId: "0",
              sameSite: "lax",
            })),
        set: async (details: chrome.cookies.SetDetails) => {
          const { origin } = new URL(details.url);
          const kind = happens("cookie");
          if (kind === "refused") throw new Error("refused");
          wrote(origin);
          browser.cookies.set(`${origin} ${details.name}`, details.value ?? "");
          if (kind === "excluded meanwhile") exclude();
          return kind === "worker ended" ? never : details;
        },
      },
      tabs: { query: async () => [] },
      scripting: { executeScript: async () => [] },
    };
    const storage = Layer.effect(
      ChromeStorage,
      Effect.map(ChromeStorage, (memory) => ({
        ...memory,
        set: (items: Record<string, unknown>) =>
          Effect.suspend(() => {
            const kind = happens("storage");
            if (kind === "refused") {
              browser.unsure = true;
              return Effect.fail(new ChromeApiError({ api: "storage", message: "refused" }));
            }
            const ended = kind === "worker ended" ? Effect.never : Effect.void;
            return memory.set(items).pipe(Effect.andThen(ended));
          }),
      })),
    ).pipe(Layer.provide(makeMemoryStorageLayer(browser.store)));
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
    // Made anew for each step, as when Chrome has ended the background in between.
    const layer = SessionSyncLive.pipe(
      Layer.provideMerge(channel),
      Layer.provideMerge(settings),
      Layer.provideMerge(makeFetchLayer(answer)),
      Layer.provideMerge(makeRuntimeLayer({ randomUuid: () => crypto.randomUUID() })),
    );
    let said: string | undefined;
    const run = <A>(use: (sync: SessionSync["Service"]) => Effect.Effect<A, SessionSyncError>) =>
      Effect.runPromise(
        SessionSync.pipe(
          Effect.flatMap(use),
          Effect.provide(layer),
          Effect.catch((error) => {
            said = error.code;
            return Effect.succeed(null);
          }),
        ),
        { signal: worker.signal },
      ).catch((error: unknown) => {
        if (worker.signal.aborted) return null;
        throw error;
      });
    const binding = syncBinding(settingsOf(browser));
    /** Its last list was of somewhere else, or is forgotten. */
    const isFirst = browser.at !== null && browser.at !== place;
    const baseline = () => {
      if (!listed) return;
      browser.at = place;
      if (!isFirst) return;
      browser.numbers = new Map(inTank.map(({ origin, version }) => [origin, version]));
      browser.untold = inTank.length > 0;
    };

    if (what === "login") {
      logins += 1;
      for (const origin of SITES) {
        for (const name of ["session", "second"]) {
          browser.cookies.set(`${origin} ${name}`, `${who}${logins}`);
        }
        browser.signedIn.set(origin, ++moment);
      }
    } else if ((MOVES as readonly string[]).includes(what)) {
      const isHome = what === "home";
      const to = what in ADDRESSES ? ADDRESSES[what as keyof typeof ADDRESSES] : null;
      const next = to ?? (isHome ? SERVER : executorUrl);
      const isSecond = what === "account" || (!isHome && browser.isSecond);
      // Each new sign-in counts one up. A workspace, or a slash at the end, takes none.
      const isNew = new URL(next).origin !== address || isSecond !== browser.isSecond;
      browser.isSecond = isSecond;
      const settings = browser.store.settings as Record<string, unknown>;
      browser.store.settings = {
        ...settings,
        executorUrl: next,
        credentialOrigin: new URL(next).origin,
        credentialGeneration: settingsOf(browser).credentialGeneration + Number(isNew),
        sessionSync: {
          ...normalizeSessionSyncPolicy(settings.sessionSync),
          workspaceId: isHome ? "default" : what === "work" ? "work" : workspaceId,
        },
      };
      browser.screen = [];
    } else if (what === "lose") {
      delete browser.store[SYNC_HISTORY_KEY];
      browser.numbers.clear();
      browser.at = "forgotten";
      browser.out.clear();
      browser.losses += 1;
    } else if (what === "key") {
      const now = browser.store[SYNC_KEY_STORAGE_KEY];
      await run((sync) => sync.setSyncKey(now === syncKey ? otherKey : syncKey));
    } else if (what === "clear") {
      await run((sync) => sync.clearSynced(binding));
    } else if (what === "old" || what === "foreign") {
      const origin = SITES[0];
      const expectedVersion = here().find((record) => record.origin === origin)?.version ?? 0;
      const sealed = await sealSessionBundle(
        syncKey,
        {
          schema: SESSION_BUNDLE_SCHEMA,
          workspaceId,
          origin,
          capturedAt: 0,
          cookies: [
            {
              name: "session",
              value: what,
              domain: new URL(origin).hostname,
              hostOnly: true,
              path: "/",
              secure: true,
              httpOnly: true,
              sameSite: "Lax",
              expires: null,
            },
          ],
          localStorage: {},
          sessionStorage: {},
        },
        what === "old" ? CLOCK : expectedVersion + 1,
      );
      const envelope = envelopeOfSealed(sealed);
      madeBy.set(envelope.ciphertextB64, { name: what, losses: 0 });
      const body = { envelope, expectedVersion, keyFingerprint: fingerprintOf(syncKey) };
      send(tank, browser, "PUT", TANK_PATH, JSON.stringify(body));
    } else if (what === "look") {
      const list = await run((sync) => sync.listSynced(binding));
      if (list) {
        browser.screen = list.sites;
        for (const { id, version } of list.sites) browser.seen.add(`${id} ${version}`);
      }
      baseline();
    } else if (what === "remove") {
      if (row) await run((sync) => sync.removeSynced(binding, row));
    } else if (what === "bring") {
      if (row) await run((sync) => sync.bringBack(binding, row));
      baseline();
      if (row && asked.some(({ method }) => method === "GET")) {
        const known = browser.numbers.get(row.origin) ?? 0;
        browser.numbers.set(row.origin, Math.max(known, row.version));
      }
    } else if (what === "sync" || what === "less") {
      const chosen = await run((sync) => sync.chosenSites(settingsOf(browser)));
      const again = chosen?.origins.length ? chosen.origins : null;
      // "Sync now" sends what is chosen. Without a choice, and to take a site out, all are shown.
      const wanted = (what === "less" ? SITES.slice(0, 1) : (again ?? SITES)).filter(allowed);
      const choiceId = chosen?.choiceId ?? "";
      const [, second] = SITES;
      if (what === "sync" && !again) browser.out.delete(`${place} ${second}`);
      if (wanted.length > 0) {
        await run((sync) => sync.pushSessions(binding, { origins: wanted, choiceId }));
      }
      // Once Tank is asked, the review is over, and all that is left of it is the choice.
      if (what === "less" && events.includes("request")) browser.out.add(`${place} ${second}`);
      baseline();
      const sent = asked.filter(({ method }) => method === "PUT").map(({ origin }) => origin);
      for (const origin of sent) {
        if (browser.out.has(`${place} ${origin}`)) {
          breaches.push(`6: ${who} sent ${origin}, which was taken out`);
        }
      }
      if (sent.length > 0 && !gone && !browser.unsure && wanted.every(allowed)) {
        const closed = inTank.filter((record) => !opens(record)).map(({ origin }) => origin);
        const left = wanted.filter((origin) => !sent.includes(origin) && !closed.includes(origin));
        if (left.length > 0) breaches.push(`4: ${who} did not send ${left} (doubt: ${faulty})`);
      }
      for (const origin of sent) {
        const replaced = inTank.find((record) => record.origin === origin)?.version ?? 0;
        browser.numbers.set(origin, Math.max(browser.numbers.get(origin) ?? 0, replaced));
        browser.settled.set(origin, listedAt);
      }
    } else {
      await run((sync) => sync.applySessions(binding));
      baseline();
      if (said === "history_lost") browser.untold = false;
      if (said === "stale" && browser.untold && inTank.length > 0 && !browser.unsure) {
        breaches.push(`7: ${who} heard "nothing newer" before what was passed over`);
      }
      const got = new Set(asked.map(({ origin }) => origin));
      const offered = inTank.filter(
        (record) =>
          opens(record) &&
          madeBy.get(record.envelope.ciphertextB64 as string)?.name !== who &&
          record.version > (browser.numbers.get(record.origin) ?? 0),
      );
      if (listed && !gone && !browser.unsure && !isFirst && SITES.every(allowed)) {
        const left = offered.filter(({ origin }) => !got.has(origin)).map(({ origin }) => origin);
        if (left.length > 0) breaches.push(`4: ${who} did not take ${left} (doubt: ${faulty})`);
      }
      for (const { origin, version } of offered) {
        if (got.has(origin) && browser.cookies.get(`${origin} session`)) {
          // A newer one may have come between the list and the copy.
          const taken = Math.max(version, fetched.get(origin)?.version ?? 0);
          if (origin !== faulty) browser.numbers.set(origin, taken);
        }
      }
    }
  };

  for (const [index, name] of steps.entries()) {
    const arriving = late;
    late = [];
    await step(index, name);
    for (const arrive of arriving) arrive();
  }
  return { breaches, eventsIn };
}
const broken = async (order: Order) => (await go(order)).breaches;

/** The shortest order that still breaks the same law. */
async function shortest(order: Order, law: string): Promise<Order> {
  for (const [at] of order.steps.entries()) {
    const steps = order.steps.filter((_, index) => index !== at);
    const faults = order.faults
      .filter((fault) => fault.step !== at)
      .map((fault) => (fault.step > at ? { ...fault, step: fault.step - 1 } : fault));
    const shorter = { steps, faults };
    if ((await broken(shorter)).some((one) => one.startsWith(law))) return shortest(shorter, law);
  }
  return order;
}

const inWords = ({ steps, faults }: Order) =>
  steps
    .map((step, index) =>
      [
        step,
        ...faults
          .filter((fault) => fault.step === index)
          .map(({ kind, event }) => `(event ${event + 1}: ${kind})`),
      ].join(" "),
    )
    .join(", ");

const START: readonly Step[] = ["login A", "sync A", "login B"];
const ALL: readonly Step[] = NAMES.flatMap((name) =>
  STEPS.map((step) => `${step} ${name}` as Step),
);

/** The same numbers in every run, so that a failure can be repeated. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * below);
  };
}

/** Every two steps, the first by this browser, with every fault in each request that either makes. */
export async function* shortOrders(begins: Name): AsyncGenerator<Order> {
  for (const first of ALL.filter((step) => step.endsWith(begins))) {
    for (const second of ALL) {
      const steps = [...START, first, second, "back A", "back B"] as const;
      yield { steps, faults: [] };
      const { eventsIn } = await go({ steps, faults: [] });
      for (const step of [3, 4]) {
        for (const [event, type] of (eventsIn[step] ?? []).entries()) {
          for (const kind of FAULTS[type]) yield { steps, faults: [{ kind, step, event }] };
        }
      }
    }
  }
}

/**
 * Three things that either browser does, in every order and at every place, then a new sign-in of A, and
 * A goes somewhere and presses "Bring updates back". In parts, which run side by side.
 */
export function* moveOrders(part: number, parts: number): Generator<Order> {
  const visits = MOVES.map((move): readonly Step[] => [`${move} A`, "back A"]);
  const acts: ReadonlyArray<readonly Step[]> = [
    ...visits,
    ["login A"],
    ["look A"],
    ["back A"],
    ["sync A"],
    ["less A"],
    ["home A", "sync A"],
    ["sync B"],
    ["other B", "sync B", "home B"],
    ["work B", "sync B", "home B"],
    ["account B", "sync B", "home B"],
  ];
  let index = 0;
  for (const one of acts) {
    for (const two of acts) {
      for (const three of acts) {
        for (const visit of visits) {
          // The same thing twice, or a sign-in right before the last one, says nothing new.
          if (one === two || two === three || three[0] === "login A") continue;
          index += 1;
          if (index % parts !== part) continue;
          const steps = [...START, ...one, ...two, ...three, "login A", ...visit] as const;
          yield { steps, faults: [] };
        }
      }
    }
  }
}

const SELDOM = NAMES.flatMap((name) => RARE.map((what) => `${what} ${name}` as Step));
const EVERY: readonly Step[] = [
  ...ALL,
  ...SELDOM,
  ...NAMES.flatMap((name) => MOVES.map((move) => `${move} ${name}` as Step)),
];

/** Each rare step before and after each other one, with a new sign-in before "Bring updates back". */
export function* rareOrders(): Generator<Order> {
  for (const rare of SELDOM) {
    for (const other of EVERY) {
      for (const two of [
        [rare, other],
        [other, rare],
      ] as const) {
        const ends: readonly Step[] = ["back A", "back B", "login A", "back A", "back B"];
        yield { steps: [...START, "back B", ...two, ...ends], faults: [] };
      }
    }
  }
}
const KINDS = [...new Set(Object.values(FAULTS).flat())];

export function* longOrders(count: number): Generator<Order> {
  const pick = numbers(7);
  for (let index = 0; index < count; index += 1) {
    const steps = [...START, ...Array.from({ length: 9 }, () => EVERY[pick(EVERY.length)]!)];
    const faults = Array.from({ length: 3 }, () => ({
      kind: KINDS[pick(KINDS.length)]!,
      step: 3 + pick(9),
      event: pick(8),
    }));
    yield { steps, faults };
  }
}

export async function expectLaws(all: Iterable<Order> | AsyncIterable<Order>) {
  const found = new Map<string, string>();
  for await (const order of all) {
    for (const breach of await broken(order)) {
      const law = breach.slice(0, 2);
      if (found.has(law)) continue;
      const short = await shortest(order, law);
      const [said] = (await broken(short)).filter((one) => one.startsWith(law));
      found.set(law, `${said}\n     ${inWords(short)}`);
    }
  }
  expect([...found.values()].sort()).toEqual([]);
}

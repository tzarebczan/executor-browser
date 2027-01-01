/**
 * Four laws of session sync, tried in many orders of events: two browsers with one sync key, and a
 * line to Tank that loses a request or its answer, delivers one late or twice, or is not the only one.
 *
 * 1. A browser never gets its own copy back without a press on "Bring back".
 * 2. Nothing is written to Chrome that is not allowed at that moment, and "Bring back" writes the copy
 *    that was on screen or none.
 * 3. A newer copy is never removed from Tank without having been on screen.
 * 4. One site in doubt never stops the others.
 *
 * The tests are in three files, so that they run side by side.
 */
import { Effect, Layer } from "effect";
import { expect } from "vitest";
import {
  SYNC_HISTORY_KEY,
  SYNC_KEY_STORAGE_KEY,
  type SyncedSite,
} from "../src/contracts/session-sync.ts";
import { SETTINGS_DEFAULTS, type ExtensionSettings } from "../src/contracts/settings.ts";
import { BrowserChannel } from "../src/implementation/channel.ts";
import {
  isSyncableOrigin,
  normalizeSessionSyncPolicy,
  syncBinding,
} from "../src/implementation/session-policy.ts";
import { createSyncKey } from "../src/implementation/session-seal.ts";
import { SessionSync, SessionSyncLive } from "../src/implementation/session-sync.ts";
import { SettingsStore, SettingsStoreLive } from "../src/implementation/settings-store.ts";
import { makeFetchLayer, makeMemoryStorageLayer, makeRuntimeLayer } from "./helpers.ts";
import { FakeTank, TANK_PATH, type TankReply } from "./tank-fake.ts";

const SERVER = "https://tank.example";
const SITES = ["https://one.example", "https://two.example"] as const;
const NAMES = ["A", "B"] as const;
type Name = (typeof NAMES)[number];
const STEPS = ["login", "sync", "back", "look", "remove", "bring", "lose"] as const;
type Step = `${(typeof STEPS)[number]} ${Name}`;
const FAULTS = [
  "request lost",
  "answer lost",
  "late",
  "twice",
  "excluded meanwhile",
  "newer meanwhile",
] as const;
interface Fault {
  readonly kind: (typeof FAULTS)[number];
  /** The step, and the request in it, that this happens to. */
  readonly step: number;
  readonly request: number;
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
  /** What it has taken, replaced or was told to pass over, by the rule: Tank's own version. */
  readonly numbers: Map<string, number>;
  /** Its history was lost: the next list that it reads is the baseline. */
  lost: boolean;
  losses: number;
}

const settingsOf = ({ store }: Browser): ExtensionSettings => {
  const stored = store.settings as Partial<ExtensionSettings>;
  return {
    ...SETTINGS_DEFAULTS,
    ...stored,
    sessionSync: normalizeSessionSyncPolicy(stored.sessionSync),
  };
};

/** Goes through one order of events: each law that it broke, and how many requests each step made. */
async function go({ steps, faults }: Order) {
  const breaches: string[] = [];
  const requestsIn: number[] = [];
  const tank = new FakeTank({ token: "key" });
  const syncKey = createSyncKey();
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
            lost: false,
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
        numbers: new Map(),
        lost: false,
        losses: 0,
      },
    ]),
  ) as Record<Name, Browser>;
  /** Who sealed what, and after how many losses of its history. */
  const madeBy = new Map<string, { readonly name: Name; readonly losses: number }>();
  /** The copy of each site that was fetched last. */
  const fetched = new Map<string, { readonly version: number; readonly own: boolean }>();
  let late: Array<() => void> = [];
  let logins = 0;

  const send = (from: Browser, method: string, path: string, body: string): TankReply => {
    const before = new Map(tank.records().map((record) => [record.id, record]));
    const reply = tank.handle({
      method,
      url: path,
      headers: { authorization: "Bearer key", "content-type": "application/json" },
      body,
    });
    if (method === "PUT") {
      const { ciphertextB64 } = (JSON.parse(body) as { envelope: { ciphertextB64: string } })
        .envelope;
      if (!madeBy.has(ciphertextB64)) {
        madeBy.set(ciphertextB64, { name: from.name, losses: from.losses });
      }
    }
    if (method === "DELETE") {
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
    const [what, who] = name.split(" ") as [(typeof STEPS)[number], Name];
    const browser = browsers[who];
    const allowed = (origin: string) => {
      const settings = settingsOf(browser);
      return settings.sessionSync.enabled && isSyncableOrigin(origin, settings);
    };
    const row = browser.screen.find(({ origin }) => origin === SITES[0]);
    const asked: Array<{ method: string; origin: string }> = [];
    const wrote = (origin: string) => {
      if (!allowed(origin)) breaches.push(`2: ${who} wrote ${origin} after it was excluded`);
      const copy = fetched.get(origin);
      if (what === "back" && copy?.own) breaches.push(`1: ${who} got its own ${origin} back`);
      if (what === "bring" && copy?.version !== row?.version) {
        breaches.push(`2: ${who} wrote a copy of ${origin} that was not on screen`);
      }
    };
    /** What Tank had as this step read its list. */
    let inTank = tank.records();
    let requests = 0;
    let faulty: string | null = null;
    let listed = false;
    let unanswered = false;
    let gone = false;

    const answer = (url: string, init?: RequestInit): Response => {
      const method = init?.method ?? "GET";
      const path = url.slice(SERVER.length);
      const body = String(init?.body ?? "");
      const fault = faults.find((one) => one.step === index && one.request === requests);
      // A third browser was faster with the first site.
      if (fault?.kind === "newer meanwhile") tank.bump("default", SITES[0]);
      const record = tank.records().find(({ id }) => path.includes(id));
      const origin =
        method === "PUT"
          ? (JSON.parse(body) as { envelope: { origin: string } }).envelope.origin
          : (record?.origin ?? "");
      if (origin) asked.push({ method, origin });
      requests += 1;
      requestsIn[index] = requests;
      if (fault?.kind === "excluded meanwhile") {
        const settings = browser.store.settings as Record<string, unknown>;
        const policy = normalizeSessionSyncPolicy(settings.sessionSync);
        browser.store.settings = {
          ...settings,
          sessionSync: { ...policy, excludedDomains: [...policy.excludedDomains, "one.example"] },
        };
      } else if (fault && fault.kind !== "twice" && fault.kind !== "newer meanwhile") {
        // No answer about one site, and none to the question after it: Tank itself is gone.
        if (unanswered && !origin) gone = true;
        unanswered = true;
        faulty = origin || "the list";
      } else unanswered = false;
      if (fault?.kind === "late") late.push(() => void send(browser, method, path, body));
      if (fault?.kind === "request lost" || fault?.kind === "late") throw new Error("lost");
      const reply = send(browser, method, path, body);
      if (fault?.kind === "twice") late.push(() => void send(browser, method, path, body));
      if (fault?.kind === "answer lost") throw new Error("lost");
      if (method === "GET" && record && reply.status === 200) {
        const maker = madeBy.get(record.envelope.ciphertextB64 as string);
        // One that was sent before a loss, and arrived after it, can't be known any more.
        const own = maker?.name === who && maker.losses === browser.losses;
        fetched.set(record.origin, { version: record.version, own });
      }
      if (method === "GET" && path.split("?")[0] === TANK_PATH) {
        listed = true;
        inTank = tank.records();
      }
      return Response.json(reply.body, { status: reply.status });
    };

    (globalThis as { chrome?: unknown }).chrome = {
      permissions: { contains: async () => true },
      cookies: {
        getAll: async () =>
          [...browser.cookies].map(([origin, value]) => ({
            name: "session",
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
          wrote(origin);
          browser.cookies.set(origin, details.value ?? "");
          return details;
        },
      },
      tabs: { query: async () => [] },
      scripting: { executeScript: async () => [] },
    };
    const settings = SettingsStoreLive.pipe(
      Layer.provideMerge(makeMemoryStorageLayer(browser.store)),
    );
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
    const run = <A, E>(use: (sync: SessionSync["Service"]) => Effect.Effect<A, E>) =>
      Effect.runPromise(
        SessionSync.pipe(
          Effect.flatMap(use),
          Effect.provide(layer),
          Effect.catch(() => Effect.succeed(null)),
        ),
      );
    const binding = syncBinding(settingsOf(browser));
    /** Read a list, and so has its baseline again. */
    const baseline = () => {
      if (!browser.lost || !listed) return;
      browser.lost = false;
      for (const { origin, version } of inTank) browser.numbers.set(origin, version);
    };

    if (what === "login") {
      logins += 1;
      for (const origin of SITES) browser.cookies.set(origin, `${who}${logins}`);
    } else if (what === "lose") {
      delete browser.store[SYNC_HISTORY_KEY];
      browser.numbers.clear();
      browser.lost = true;
      browser.losses += 1;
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
      if (row && asked.some(({ method }) => method === "GET")) {
        const known = browser.numbers.get(row.origin) ?? 0;
        browser.numbers.set(row.origin, Math.max(known, row.version));
      }
    } else if (what === "sync") {
      const chosen = await run((sync) => sync.chosenSites(settingsOf(browser)));
      const wanted = (chosen?.origins.length ? chosen.origins : SITES).filter(allowed);
      const choiceId = chosen?.choiceId ?? "";
      if (wanted.length > 0) {
        await run((sync) => sync.pushSessions(binding, { origins: wanted, choiceId }));
      }
      baseline();
      const sent = asked.filter(({ method }) => method === "PUT").map(({ origin }) => origin);
      if (sent.length > 0 && !gone && wanted.every(allowed)) {
        const left = wanted.filter((origin) => !sent.includes(origin));
        if (left.length > 0) breaches.push(`4: ${who} did not send ${left} (doubt: ${faulty})`);
      }
      for (const origin of sent) {
        const replaced = inTank.find((record) => record.origin === origin)?.version ?? 0;
        browser.numbers.set(origin, Math.max(browser.numbers.get(origin) ?? 0, replaced));
      }
    } else {
      const wasLost = browser.lost;
      await run((sync) => sync.applySessions(binding));
      baseline();
      const got = new Set(asked.map(({ origin }) => origin));
      const offered = inTank.filter(
        ({ origin, version, envelope }) =>
          madeBy.get(envelope.ciphertextB64 as string)?.name !== who &&
          version > (browser.numbers.get(origin) ?? 0),
      );
      if (listed && !gone && !wasLost && SITES.every(allowed)) {
        const left = offered.filter(({ origin }) => !got.has(origin)).map(({ origin }) => origin);
        if (left.length > 0) breaches.push(`4: ${who} did not take ${left} (doubt: ${faulty})`);
      }
      for (const { origin, version } of offered) {
        if (got.has(origin) && browser.cookies.get(origin)) {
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
  return { breaches, requestsIn };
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
          .map(({ kind, request }) => `(request ${request + 1}: ${kind})`),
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
      const { requestsIn } = await go({ steps, faults: [] });
      for (const step of [3, 4]) {
        for (let request = 0; request < (requestsIn[step] ?? 0); request += 1) {
          for (const kind of FAULTS) yield { steps, faults: [{ kind, step, request }] };
        }
      }
    }
  }
}

export function* longOrders(count: number): Generator<Order> {
  const pick = numbers(7);
  for (let index = 0; index < count; index += 1) {
    const steps = [...START, ...Array.from({ length: 9 }, () => ALL[pick(ALL.length)]!)];
    const faults = Array.from({ length: 3 }, () => ({
      kind: FAULTS[pick(FAULTS.length)]!,
      step: 3 + pick(9),
      request: pick(4),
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

import { Clock, Context, Duration, Effect, Layer, Option, Schema, Semaphore } from "effect";
import {
  SESSION_BUNDLE_SCHEMA,
  SESSION_PUSH_SCHEMA,
  SESSION_SYNC_PATH,
  SYNC_KEY_STORAGE_KEY,
  SYNC_LEDGER_KEY,
  SYNC_RECEIPT_KEY,
  SealedSessionBundle,
  SessionSyncError,
  SyncTargetReport,
  type PortableCookie,
  type SessionBundle,
  type SyncErrorCode,
  type SyncReceipt,
  type SyncSite,
  type SyncSurface,
} from "../contracts/session-sync.ts";
import { ChromeStorage, HttpFetch } from "../contracts/services.ts";
import { activeBearerToken, type ExtensionSettings } from "../contracts/settings.ts";
import { BrowserChannel } from "./channel.ts";
import { isAllowedExecutorOrigin } from "./discovery.ts";
import { eligibleTargets, isSyncableOrigin } from "./session-policy.ts";
import {
  createSyncKey,
  isSyncKey,
  openSessionBundle,
  sealSessionBundle,
  sha256Digest,
} from "./session-seal.ts";
import { readSyncReceipt } from "./session-sync-receipt.ts";
import { SettingsStore } from "./settings-store.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_SITES = 300;
const MAX_STORAGE_CHARS = 512_000;
const MAX_BATCH_CHARS = 1_000_000;
const MAX_BATCH_BUNDLES = 20;
const AUTH_COOKIE = /sess|sid\b|auth|token|jwt|login|logged|user|account|remember|identity/i;
const FORGERY_COOKIE = /csrf|xsrf/i;

const syncError = (code: SyncErrorCode, message: string) => new SessionSyncError({ code, message });

/** Chrome's own error can quote a cookie's name, so it is replaced and never passed on. */
const chromeCall = <T>(run: () => Promise<T>, message: string) =>
  Effect.tryPromise({ try: run, catch: () => syncError("failed", message) });

const sealCall = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      error instanceof SessionSyncError
        ? error
        : syncError("failed", "The session could not be sealed or opened."),
  });

const bareDomain = (domain: string): string => domain.replace(/^\./, "").toLowerCase();

function cookieReaches(cookie: { domain: string; hostOnly: boolean }, host: string): boolean {
  const domain = bareDomain(cookie.domain);
  return host === domain || (!cookie.hostOnly && host.endsWith(`.${domain}`));
}

const looksSignedIn = (cookie: chrome.cookies.Cookie): boolean =>
  cookie.httpOnly && AUTH_COOKIE.test(cookie.name) && !FORGERY_COOKIE.test(cookie.name);

const SAME_SITE_OUT = {
  strict: "Strict",
  lax: "Lax",
  no_restriction: "None",
  unspecified: "Unspecified",
} as const;
const SAME_SITE_IN = {
  Strict: "strict",
  Lax: "lax",
  None: "no_restriction",
  Unspecified: "unspecified",
} as const;

const portableCookie = (cookie: chrome.cookies.Cookie): PortableCookie => ({
  name: cookie.name,
  value: cookie.value,
  domain: bareDomain(cookie.domain),
  hostOnly: cookie.hostOnly,
  path: cookie.path,
  expires: cookie.expirationDate ?? null,
  httpOnly: cookie.httpOnly,
  secure: cookie.secure,
  sameSite: SAME_SITE_OUT[cookie.sameSite as keyof typeof SAME_SITE_OUT] ?? "Unspecified",
});

const originOfTab = (tab: chrome.tabs.Tab): string => {
  // A private window is never part of a sync.
  if (tab.incognito || !/^https?:/i.test(tab.url ?? "")) return "";
  try {
    return new URL(tab.url!).origin;
  } catch {
    return "";
  }
};

interface PageStorage {
  readonly localStorage: Record<string, string>;
  readonly sessionStorage: Record<string, string>;
  readonly indexedDb: Array<{ name: string; version: number }>;
}

/** Runs in the page. The tab may have moved on, so the origin is checked there again. */
async function readPageStorage(
  origin: string,
  storage: boolean,
  databases: boolean,
  max: number,
): Promise<PageStorage | null> {
  if (location.origin !== origin) return null;
  let left = max;
  const copy = (area: Storage): Record<string, string> | null => {
    const out: Record<string, string> = {};
    for (let index = 0; index < area.length; index += 1) {
      const key = area.key(index);
      if (key === null) continue;
      const value = area.getItem(key) ?? "";
      left -= key.length + value.length;
      if (left < 0) return null;
      out[key] = value;
    }
    return out;
  };
  const local = storage ? copy(localStorage) : {};
  const session = storage ? copy(sessionStorage) : {};
  if (!local || !session) return null;
  const found = databases && indexedDB.databases ? await indexedDB.databases() : [];
  return {
    localStorage: local,
    sessionStorage: session,
    indexedDb: found
      .slice(0, 100)
      .map(({ name, version }) => ({ name: name ?? "", version: version ?? 0 })),
  };
}

function writePageStorage(
  origin: string,
  local: Record<string, string>,
  session: Record<string, string>,
): boolean {
  if (location.origin !== origin) return false;
  for (const [key, value] of Object.entries(local)) localStorage.setItem(key, value);
  for (const [key, value] of Object.entries(session)) sessionStorage.setItem(key, value);
  return true;
}

const decodeTargets = Schema.decodeUnknownOption(Schema.Array(SyncTargetReport));
const decodeSealed = Schema.decodeUnknownOption(SealedSessionBundle);

const ledgerKey = (workspaceId: string, origin: string) => `${workspaceId} ${origin}`;

export interface AppliedSession {
  readonly origin: string;
  readonly cookies: number;
  readonly failedCookies: number;
  /** False when the site has no open tab to write its storage through. */
  readonly storageRestored: boolean;
}

export class SessionSync extends Context.Service<
  SessionSync,
  {
    /** Sites this browser could sync now. It reads cookie names, and gives back none. */
    readonly discoverSites: () => Effect.Effect<readonly SyncSite[], SessionSyncError>;
    readonly pushSessions: (
      origins: readonly string[],
    ) => Effect.Effect<SyncReceipt, SessionSyncError>;
    /** Fetches what Tank has for this workspace and applies what is newer. */
    readonly applySessions: () => Effect.Effect<SyncReceipt, SessionSyncError>;
    readonly applySealedSessionBundle: (
      sealed: unknown,
    ) => Effect.Effect<AppliedSession, SessionSyncError>;
    readonly lastReceipt: () => Effect.Effect<SyncReceipt | null>;
    readonly getSyncKey: () => Effect.Effect<string, SessionSyncError>;
    readonly setSyncKey: (syncKey: string) => Effect.Effect<void, SessionSyncError>;
  }
>()("executor-browser/SessionSync") {}

export const SessionSyncLive = Layer.effect(
  SessionSync,
  Effect.gen(function* () {
    const storage = yield* ChromeStorage;
    const http = yield* HttpFetch;
    const settingsStore = yield* SettingsStore;
    const channel = yield* BrowserChannel;
    const lock = yield* Semaphore.make(1);

    const stored = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError(() => syncError("failed", "The browser's storage could not be used.")),
      );

    const activeSettings = Effect.gen(function* () {
      const settings = yield* stored(settingsStore.getSettings());
      if (!settings.sessionSync.enabled) {
        return yield* syncError("paused", "Session sync is paused.");
      }
      return settings;
    });

    const getSyncKey = () =>
      Effect.gen(function* () {
        const saved = (yield* stored(storage.get(SYNC_KEY_STORAGE_KEY)))[SYNC_KEY_STORAGE_KEY];
        if (typeof saved === "string" && isSyncKey(saved)) return saved;
        const created = createSyncKey();
        yield* stored(storage.set({ [SYNC_KEY_STORAGE_KEY]: created }));
        return created;
      });

    const readLedger = Effect.gen(function* () {
      const raw = (yield* stored(storage.get(SYNC_LEDGER_KEY)))[SYNC_LEDGER_KEY];
      return new Map(
        Object.entries(raw !== null && typeof raw === "object" ? raw : {}).filter(
          (entry): entry is [string, number] => Number.isSafeInteger(entry[1]),
        ),
      );
    });

    const remember = (bundles: readonly SealedSessionBundle[]) =>
      Effect.gen(function* () {
        const ledger = yield* readLedger;
        for (const { workspaceId, origin, bundleVersion } of bundles) {
          const key = ledgerKey(workspaceId, origin);
          ledger.set(key, Math.max(bundleVersion, ledger.get(key) ?? 0));
        }
        yield* stored(storage.set({ [SYNC_LEDGER_KEY]: Object.fromEntries(ledger) }));
      });

    const openTabs = chromeCall(() => chrome.tabs.query({}), "Chrome did not list the open tabs.");
    const allCookies = chromeCall(
      () => chrome.cookies.getAll({}),
      "Chrome did not give access to cookies.",
    );

    const request = (settings: ExtensionSettings, init: { query?: string; body?: string }) =>
      Effect.gen(function* () {
        const bearer = activeBearerToken(settings);
        if (!settings.executorUrl || !bearer || !isAllowedExecutorOrigin(settings.executorUrl)) {
          return yield* syncError("not_connected", "Connect to Tank or Executor first.");
        }
        const url = `${settings.executorUrl.trim().replace(/\/$/, "")}${SESSION_SYNC_PATH}${init.query ?? ""}`;
        const exchange = Effect.gen(function* () {
          const response = yield* http.fetch(url, {
            method: init.body === undefined ? "GET" : "POST",
            cache: "no-store",
            credentials: "omit",
            redirect: "error",
            headers: {
              authorization: `Bearer ${bearer}`,
              accept: "application/json",
              ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(init.body === undefined ? {} : { body: init.body }),
          });
          if (response.status === 404 || response.status === 405 || response.status === 501) {
            return yield* syncError(
              "unsupported",
              "This server does not support session sync yet.",
            );
          }
          if (!response.ok) {
            return yield* syncError("failed", `The server refused the sync (${response.status}).`);
          }
          const body: unknown = yield* Effect.tryPromise({
            try: () => response.json(),
            catch: () => syncError("failed", "The server's answer could not be read."),
          });
          return (body !== null && typeof body === "object" ? body : {}) as Record<string, unknown>;
        });
        const settled = yield* exchange.pipe(
          Effect.mapError((error) =>
            error instanceof SessionSyncError
              ? error
              : syncError("failed", "The server could not be reached."),
          ),
          Effect.timeoutOption(Duration.millis(REQUEST_TIMEOUT_MS)),
        );
        if (Option.isNone(settled)) return yield* syncError("failed", "The server did not answer.");
        return settled.value;
      });

    const connected = Effect.gen(function* () {
      yield* activeSettings;
      const fresh = yield* channel.ensureFreshSettings(false);
      if (!fresh.ok) {
        return yield* syncError("not_connected", "Connect to Tank or Executor first.");
      }
      return fresh.settings;
    });

    /** The user may pause, exclude a site or switch servers while a sync runs. */
    const assertUnchanged = (before: ExtensionSettings) =>
      Effect.gen(function* () {
        const now = yield* activeSettings;
        if (
          now.credentialGeneration !== before.credentialGeneration ||
          now.executorUrl !== before.executorUrl ||
          JSON.stringify(now.sessionSync) !== JSON.stringify(before.sessionSync)
        ) {
          return yield* syncError("changed", "Settings changed during the sync. Try again.");
        }
      });

    const discoverSites = () =>
      Effect.gen(function* () {
        const settings = yield* activeSettings;
        const [tabs, cookies] = yield* Effect.all([
          openTabs,
          settings.sessionSync.what.cookiesAndAuth
            ? allCookies
            : Effect.succeed([] as chrome.cookies.Cookie[]),
        ]);
        const signedIn = cookies.filter(looksSignedIn);
        const open = new Set(tabs.map(originOfTab).filter(Boolean));
        // A cookie does not say which port its site uses, so an open tab knows better.
        const openHosts = new Set([...open].map((origin) => new URL(origin).hostname));
        const origins = new Set([
          ...open,
          ...signedIn
            .map(({ domain }) => bareDomain(domain))
            .filter((host) => !openHosts.has(host))
            .map((host) => `https://${host}`),
        ]);
        return [...origins]
          .filter((origin) => isSyncableOrigin(origin, settings))
          .map((origin): SyncSite => {
            const { hostname, host } = new URL(origin);
            return {
              origin,
              host,
              signedIn: signedIn.some((cookie) => cookieReaches(cookie, hostname)),
              open: open.has(origin),
            };
          })
          .sort(
            (a, b) =>
              Number(b.signedIn) - Number(a.signedIn) ||
              Number(b.open) - Number(a.open) ||
              a.host.localeCompare(b.host),
          )
          .slice(0, MAX_SITES);
      });

    const readStorage = (
      tab: chrome.tabs.Tab | undefined,
      origin: string,
      what: ExtensionSettings["sessionSync"]["what"],
    ) =>
      tab?.id == null || (!what.siteStorage && !what.indexedDb)
        ? Effect.succeed(null)
        : chromeCall(
            () =>
              chrome.scripting.executeScript({
                target: { tabId: tab.id! },
                func: readPageStorage,
                args: [origin, what.siteStorage, what.indexedDb, MAX_STORAGE_CHARS],
              }),
            "The site's storage could not be read.",
          ).pipe(
            Effect.map((frames) => frames[0]?.result ?? null),
            // A page that can't be read still syncs its cookies.
            Effect.catch(() => Effect.succeed(null)),
          );

    const captureBundle = (
      origin: string,
      settings: ExtensionSettings,
      tabs: readonly chrome.tabs.Tab[],
      cookies: readonly chrome.cookies.Cookie[],
      capturedAt: number,
    ) =>
      Effect.gen(function* () {
        const { what, workspaceId } = settings.sessionSync;
        const { hostname } = new URL(origin);
        const siteTabs = tabs.filter((tab) => originOfTab(tab) === origin);
        const page = yield* readStorage(siteTabs[0], origin, what);
        return {
          schema: SESSION_BUNDLE_SCHEMA,
          workspaceId,
          origin,
          capturedAt,
          cookies: cookies.filter((cookie) => cookieReaches(cookie, hostname)).map(portableCookie),
          localStorage: page?.localStorage ?? {},
          sessionStorage: page?.sessionStorage ?? {},
          ...(what.openTabs
            ? { openTabs: siteTabs.map(({ url = "", title = "" }) => ({ url, title })) }
            : {}),
          ...(what.indexedDb ? { indexedDb: page?.indexedDb ?? [] } : {}),
        } satisfies SessionBundle;
      });

    const isEmpty = (bundle: SessionBundle): boolean =>
      bundle.cookies.length === 0 &&
      Object.keys(bundle.localStorage).length === 0 &&
      Object.keys(bundle.sessionStorage).length === 0 &&
      (bundle.openTabs?.length ?? 0) === 0 &&
      (bundle.indexedDb?.length ?? 0) === 0;

    const saveReceipt = (receipt: SyncReceipt) =>
      Effect.gen(function* () {
        yield* stored(storage.set({ [SYNC_RECEIPT_KEY]: receipt }));
        const sites = `${receipt.origins} site${receipt.origins === 1 ? "" : "s"}`;
        yield* settingsStore
          .pushActivity({
            kind: "sync",
            message:
              receipt.direction === "push"
                ? `Synced ${sites} to Tank, end-to-end encrypted`
                : `Applied ${sites} from Tank`,
          })
          .pipe(Effect.ignore);
        return receipt;
      });

    const digestOfAll = (bundles: readonly SealedSessionBundle[]) =>
      sealCall(() => sha256Digest(JSON.stringify(bundles.map(({ digest }) => digest))));

    const sendBatch = (
      settings: ExtensionSettings,
      targets: readonly SyncSurface[],
      bundles: readonly SealedSessionBundle[],
    ) =>
      Effect.gen(function* () {
        yield* assertUnchanged(settings);
        const answer = yield* request(settings, {
          body: JSON.stringify({
            schema: SESSION_PUSH_SCHEMA,
            workspaceId: settings.sessionSync.workspaceId,
            targets,
            bundles,
          }),
        });
        if (answer.accepted !== bundles.length) {
          return yield* syncError("failed", "The server did not keep every session.");
        }
        yield* remember(bundles);
      });

    const pushSessions = (origins: readonly string[]) =>
      Effect.gen(function* () {
        const settings = yield* connected;
        const policy = settings.sessionSync;
        const wanted = [...new Set(origins)];
        const allowed = wanted
          .filter((origin) => isSyncableOrigin(origin, settings))
          .slice(0, MAX_SITES);
        if (allowed.length === 0) {
          return yield* syncError("excluded", "None of these sites may be synced.");
        }
        // Asked before anything is read: without a fit target nothing is captured at all.
        const answer = yield* request(settings, {
          query: `?workspaceId=${encodeURIComponent(policy.workspaceId)}`,
        });
        const targets = eligibleTargets(
          policy,
          Option.getOrElse(decodeTargets(answer.targets), () => []),
        );
        if (targets.length === 0) {
          return yield* syncError(
            "no_target",
            policy.requireVerifiedHardware
              ? "No selected place runs on verified hardware right now, so nothing was sent."
              : "None of the selected places is available right now, so nothing was sent.",
          );
        }

        const syncKey = yield* getSyncKey();
        const [tabs, cookies] = yield* Effect.all([
          openTabs,
          policy.what.cookiesAndAuth ? allCookies : Effect.succeed([] as chrome.cookies.Cookie[]),
        ]);
        const now = yield* Clock.currentTimeMillis;
        const ledger = yield* readLedger;
        const sent: SealedSessionBundle[] = [];
        let batch: SealedSessionBundle[] = [];
        let batchChars = 0;
        const flush = Effect.gen(function* () {
          if (batch.length === 0) return;
          yield* sendBatch(settings, targets, batch);
          sent.push(...batch);
          batch = [];
          batchChars = 0;
        });
        for (const origin of allowed) {
          const bundle = yield* captureBundle(origin, settings, tabs, cookies, now);
          if (isEmpty(bundle)) continue;
          const last = ledger.get(ledgerKey(policy.workspaceId, origin)) ?? 0;
          const sealed = yield* sealCall(() =>
            sealSessionBundle(syncKey, bundle, Math.max(now, last + 1)),
          );
          if (
            batch.length >= MAX_BATCH_BUNDLES ||
            (batch.length > 0 && batchChars + sealed.ciphertext.length > MAX_BATCH_CHARS)
          ) {
            yield* flush;
          }
          batch.push(sealed);
          batchChars += sealed.ciphertext.length;
        }
        yield* flush;
        if (sent.length === 0) {
          return yield* syncError("failed", "These sites have nothing to sync.");
        }
        return yield* saveReceipt({
          direction: "push",
          workspaceId: policy.workspaceId,
          origins: sent.length,
          skipped: wanted.length - sent.length,
          digest: yield* digestOfAll(sent),
          at: now,
          targets,
        });
      });

    const restoreCookie = (cookie: PortableCookie) =>
      chromeCall(
        () =>
          chrome.cookies.set({
            url: `https://${cookie.domain}${cookie.path}`,
            name: cookie.name,
            value: cookie.value,
            ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
            path: cookie.path,
            secure: cookie.secure,
            httpOnly: cookie.httpOnly,
            sameSite: SAME_SITE_IN[cookie.sameSite],
            ...(cookie.expires === null ? {} : { expirationDate: cookie.expires }),
          }),
        "A cookie could not be restored.",
      ).pipe(
        Effect.map((restored) => restored !== null && restored !== undefined),
        Effect.catch(() => Effect.succeed(false)),
      );

    const restoreStorage = (bundle: SessionBundle) =>
      Effect.gen(function* () {
        const tabs = yield* openTabs;
        const tab = tabs.find((candidate) => originOfTab(candidate) === bundle.origin);
        if (tab?.id == null) return false;
        const frames = yield* chromeCall(
          () =>
            chrome.scripting.executeScript({
              target: { tabId: tab.id! },
              func: writePageStorage,
              args: [bundle.origin, { ...bundle.localStorage }, { ...bundle.sessionStorage }],
            }),
          "The site's storage could not be restored.",
        );
        return frames[0]?.result === true;
      }).pipe(Effect.catch(() => Effect.succeed(false)));

    const applyOne = (raw: unknown) =>
      Effect.gen(function* () {
        const settings = yield* activeSettings;
        const policy = settings.sessionSync;
        const sealed = Option.getOrNull(decodeSealed(raw));
        if (!sealed) return yield* syncError("invalid", "That is not a sealed session.");
        if (!isSyncableOrigin(sealed.origin, settings)) {
          return yield* syncError("excluded", "That site may not be synced.");
        }
        const syncKey = yield* getSyncKey();
        const bundle = yield* sealCall(() =>
          openSessionBundle(syncKey, sealed, policy.workspaceId),
        );
        const ledger = yield* readLedger;
        if (
          sealed.bundleVersion <= (ledger.get(ledgerKey(policy.workspaceId, sealed.origin)) ?? 0)
        ) {
          return yield* syncError("stale", "This browser already has that session or a newer one.");
        }
        const { hostname } = new URL(bundle.origin);
        const now = yield* Clock.currentTimeMillis;
        const cookies = policy.what.cookiesAndAuth
          ? bundle.cookies.filter(
              // A bundle for one site can never set a cookie for another.
              (cookie) =>
                cookieReaches(cookie, hostname) &&
                (cookie.expires === null || cookie.expires * 1000 > now),
            )
          : [];
        const restored = yield* Effect.forEach(cookies, restoreCookie);
        const hasStorage =
          policy.what.siteStorage &&
          Object.keys(bundle.localStorage).length + Object.keys(bundle.sessionStorage).length > 0;
        const storageRestored = hasStorage ? yield* restoreStorage(bundle) : false;
        const done = restored.filter(Boolean).length;
        if (cookies.length > 0 && done === 0 && !storageRestored) {
          return yield* syncError("failed", "Chrome did not take the session.");
        }
        yield* remember([sealed]);
        return {
          sealed,
          applied: {
            origin: bundle.origin,
            cookies: done,
            failedCookies: cookies.length - done,
            storageRestored,
          } satisfies AppliedSession,
        };
      });

    const applySessions = () =>
      Effect.gen(function* () {
        const settings = yield* connected;
        const { workspaceId } = settings.sessionSync;
        const answer = yield* request(settings, {
          query: `?workspaceId=${encodeURIComponent(workspaceId)}&include=bundles`,
        });
        const offered = Array.isArray(answer.bundles) ? answer.bundles.slice(0, MAX_SITES) : [];
        const applied: SealedSessionBundle[] = [];
        const refused = new Set<SyncErrorCode>();
        for (const raw of offered) {
          yield* assertUnchanged(settings);
          const outcome = yield* applyOne(raw).pipe(
            Effect.catch((error) => {
              refused.add(error.code);
              return Effect.succeed(null);
            }),
          );
          if (outcome) applied.push(outcome.sealed);
        }
        if (applied.length === 0) {
          return yield* refused.has("tampered")
            ? syncError(
                "tampered",
                "The synced sessions were changed on the way. Nothing was applied.",
              )
            : refused.has("wrong_key")
              ? syncError("wrong_key", "Tank uses another sync key. Use the same key here.")
              : syncError("stale", "There is nothing newer to apply.");
        }
        return yield* saveReceipt({
          direction: "apply",
          workspaceId,
          origins: applied.length,
          skipped: offered.length - applied.length,
          digest: yield* digestOfAll(applied),
          at: yield* Clock.currentTimeMillis,
          targets: [],
        });
      });

    return {
      discoverSites,
      pushSessions: (origins) => lock.withPermits(1)(pushSessions(origins)),
      applySessions: () => lock.withPermits(1)(applySessions()),
      applySealedSessionBundle: (sealed) =>
        lock.withPermits(1)(applyOne(sealed).pipe(Effect.map(({ applied }) => applied))),
      lastReceipt: () => readSyncReceipt.pipe(Effect.provideService(ChromeStorage, storage)),
      getSyncKey: () => lock.withPermits(1)(getSyncKey()),
      setSyncKey: (syncKey) =>
        lock.withPermits(1)(
          isSyncKey(syncKey)
            ? stored(storage.set({ [SYNC_KEY_STORAGE_KEY]: syncKey.trim() }))
            : Effect.fail(syncError("invalid", "That is not a sync key.")),
        ),
    };
  }),
);

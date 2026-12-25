import { Clock, Context, Duration, Effect, Layer, Option, Schema, Semaphore } from "effect";
import {
  MAX_BUNDLE_BYTES,
  SESSION_BUNDLE_SCHEMA,
  SESSION_PUSH_SCHEMA,
  SESSION_SYNC_PATH,
  SYNC_KEY_STORAGE_KEY,
  SYNC_LEDGER_KEY,
  SealedSessionBundle,
  SessionSyncError,
  SyncTargetReport,
  type PortableCookie,
  type SessionBundle,
  type SyncBinding,
  type SyncDiscovery,
  type SyncErrorCode,
  type SyncReceipt,
  type SyncReceipts,
  type SyncSite,
  type SyncSurface,
} from "../contracts/session-sync.ts";
import { ChromeStorage, HttpFetch } from "../contracts/services.ts";
import { activeBearerToken, type ExtensionSettings } from "../contracts/settings.ts";
import { BrowserChannel } from "./channel.ts";
import { isAllowedExecutorOrigin } from "./discovery.ts";
import { eligibleTargets, isSyncableOrigin, sameBinding, syncBinding } from "./session-policy.ts";
import {
  createSyncKey,
  isSyncKey,
  openSessionBundle,
  sealSessionBundle,
  sha256Digest,
} from "./session-seal.ts";
import { readSyncReceipts, writeSyncReceipt } from "./session-sync-receipt.ts";
import { SettingsStore } from "./settings-store.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_SITES = 300;
const MAX_STORAGE_CHARS = 512_000;
const MAX_REQUEST_BYTES = 1_000_000;
const MAX_BATCH_BUNDLES = 20;
/** An answer without bundles is a few short records. */
const MAX_ANSWER_BYTES = 64_000;
const MAX_BUNDLES_ANSWER_BYTES = 32_000_000;
const MAX_OFFERED = 1_000;
const MAX_TARGETS = 50;
const AUTH_COOKIE = /sess|sid\b|auth|token|jwt|login|logged|user|account|remember|identity/i;
const FORGERY_COOKIE = /csrf|xsrf/i;

const syncError = (code: SyncErrorCode, message: string) => new SessionSyncError({ code, message });

/** Chrome's own error can quote a cookie's name, so it is replaced and never passed on. */
const chromeCall = <T>(run: () => Promise<T>, message: string, code: SyncErrorCode = "failed") =>
  Effect.tryPromise({ try: run, catch: () => syncError(code, message) });

const sealCall = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      error instanceof SessionSyncError
        ? error
        : syncError("failed", "The session could not be sealed or opened."),
  });

const invalidResponse = () =>
  syncError("invalid_response", "The server's answer is not one that this extension knows.");

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The text of an answer, or null as soon as it is larger than `limit`. */
async function readBounded(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<string | null> {
  if (Number(response.headers.get("content-length") ?? 0) > limit) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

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
  /**
   * `applied`: all that was asked for is back. `partial`: some of it is, which is also said of a
   * bundle with open tabs or database names: Chrome can't take those back. `deferred`: it needs an
   * open tab of the site. `unsupported`: it holds nothing that Chrome can take back. Only `applied`
   * uses up the bundle's version; the others may be tried again.
   */
  readonly outcome: "applied" | "partial" | "deferred" | "unsupported";
  readonly cookies: number;
  readonly failedCookies: number;
  readonly storage: StorageOutcome | "none";
}

type StorageOutcome = "restored" | "no_tab" | "failed";

/** The failure to show when nothing was applied: the first of these that happened. */
const APPLY_FAILURES: ReadonlyArray<readonly [SyncErrorCode, string]> = [
  ["tampered", "The synced sessions were changed on the way."],
  ["wrong_key", "Tank uses another sync key. Use the same key here."],
  ["wrong_workspace", "The synced sessions belong to another workspace."],
  ["invalid_bundle", "The server sent something that is not a sealed session."],
  ["too_large", "A synced session is too large to be read."],
  ["cookie_failed", "Chrome did not take the cookies."],
  ["storage_failed", "The site's storage could not be restored."],
  ["failed", "The synced sessions could not be applied."],
  ["deferred", "Open the site in a tab first, then try again."],
  ["excluded", "The synced sites are excluded here."],
  ["nothing_to_restore", "The synced sessions hold nothing that can be put back into Chrome."],
];
/** The user withdrew or changed what they allowed: the whole operation ends, not one bundle. */
const WITHDRAWN: ReadonlySet<SyncErrorCode> = new Set(["paused", "changed"]);
const SKIPPED: ReadonlySet<SyncErrorCode> = new Set(["stale", "excluded", "nothing_to_restore"]);

export class SessionSync extends Context.Service<
  SessionSync,
  {
    // Each operation that takes a `binding` is refused once server, sign-in or policy differ.
    /** Sites this browser could sync now. It reads cookie names, and gives back none. */
    readonly discoverSites: (
      binding: SyncBinding,
    ) => Effect.Effect<SyncDiscovery, SessionSyncError>;
    readonly pushSessions: (
      binding: SyncBinding,
      origins: readonly string[],
    ) => Effect.Effect<SyncReceipt, SessionSyncError>;
    /** Fetches what Tank has for this workspace and applies what is newer. */
    readonly applySessions: (binding: SyncBinding) => Effect.Effect<SyncReceipt, SessionSyncError>;
    readonly applySealedSessionBundle: (
      sealed: unknown,
    ) => Effect.Effect<AppliedSession, SessionSyncError>;
    readonly receipts: () => Effect.Effect<SyncReceipts>;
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
    // One operation at a time, so that the policy and key it began with stay the ones it uses.
    const lock = yield* Semaphore.make(1);

    const stored = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError(() => syncError("failed", "The browser's storage could not be used.")),
      );

    const activeSettings = Effect.gen(function* () {
      const settings = yield* stored(settingsStore.getSettings());
      if (settings.sessionSync.problem) {
        return yield* syncError("paused", "Pick a workspace before you turn session sync back on.");
      }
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
    const assertCookieAccess = chromeCall(
      () => chrome.permissions.contains({ permissions: ["cookies"] }),
      "Chrome did not say whether cookies may be read.",
    ).pipe(
      Effect.flatMap((granted) =>
        granted
          ? Effect.void
          : syncError(
              "no_cookie_access",
              "Chrome has not allowed access to cookies. Allow it, or turn off Cookies & sign-ins.",
            ),
      ),
    );
    /** Chrome's cookies, or none while the user has them switched off. */
    const wantedCookies = (settings: ExtensionSettings) =>
      settings.sessionSync.what.cookiesAndAuth
        ? assertCookieAccess.pipe(
            Effect.andThen(
              chromeCall(
                () => chrome.cookies.getAll({}),
                "Chrome did not give access to cookies.",
                "no_cookie_access",
              ),
            ),
          )
        : Effect.succeed([] as chrome.cookies.Cookie[]);

    const request = (
      settings: ExtensionSettings,
      init: { query?: string; body?: string; maxAnswer?: number },
    ) =>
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
          const unreadable = () => syncError("failed", "The server's answer could not be read.");
          const text = yield* Effect.tryPromise({
            try: (signal) => readBounded(response, init.maxAnswer ?? MAX_ANSWER_BYTES, signal),
            catch: unreadable,
          });
          if (text === null) {
            return yield* syncError("too_large", "The server's answer is too large to be read.");
          }
          const body: unknown = yield* Effect.try({
            try: () => JSON.parse(text),
            catch: invalidResponse,
          });
          if (body === null || typeof body !== "object" || Array.isArray(body)) {
            return yield* invalidResponse();
          }
          return body as Record<string, unknown>;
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

    /** The user pressed the button under one server and policy; under others they may not have. */
    const boundTo = (binding: SyncBinding, settings: ExtensionSettings) =>
      sameBinding(syncBinding(settings), binding)
        ? Effect.succeed(settings)
        : Effect.fail(syncError("changed", "Sync settings changed. Review and try again."));

    const activeFor = (binding: SyncBinding) =>
      activeSettings.pipe(Effect.flatMap((settings) => boundTo(binding, settings)));

    const connectedFor = (binding: SyncBinding) =>
      Effect.gen(function* () {
        yield* activeFor(binding);
        const fresh = yield* channel.ensureFreshSettings(false);
        if (!fresh.ok) {
          return yield* syncError("not_connected", "Connect to Tank or Executor first.");
        }
        // Renewing the sign-in takes a while, so it is looked at once more.
        return yield* boundTo(binding, fresh.settings);
      });

    /** The user may pause, exclude a site or switch servers while a sync runs. */
    const assertUnchanged = (before: ExtensionSettings) =>
      Effect.gen(function* () {
        const now = yield* activeSettings;
        if (!sameBinding(syncBinding(now), syncBinding(before))) {
          return yield* syncError("changed", "Settings changed during the sync. Try again.");
        }
      });

    const discoverSites = (binding: SyncBinding) =>
      Effect.gen(function* () {
        const settings = yield* activeFor(binding);
        const [tabs, cookies] = yield* Effect.all([openTabs, wantedCookies(settings)]);
        yield* assertUnchanged(settings);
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
        const sites = [...origins]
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
        return { ...syncBinding(settings), sites };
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

    const readReceipts = readSyncReceipts.pipe(Effect.provideService(ChromeStorage, storage));

    const saveReceipt = (receipt: SyncReceipt) =>
      Effect.gen(function* () {
        yield* stored(
          writeSyncReceipt(receipt).pipe(Effect.provideService(ChromeStorage, storage)),
        );
        const restored = receipt.origins + receipt.partial;
        const sites = `${restored} site${restored === 1 ? "" : "s"}`;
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

    const digestOfAll = (digests: readonly string[]) =>
      sealCall(() => sha256Digest(JSON.stringify(digests)));

    const pushBody = (
      settings: ExtensionSettings,
      targets: readonly SyncSurface[],
      bundles: readonly SealedSessionBundle[],
    ) =>
      JSON.stringify({
        schema: SESSION_PUSH_SCHEMA,
        workspaceId: settings.sessionSync.workspaceId,
        targets,
        bundles,
      });

    const sendBatch = (
      settings: ExtensionSettings,
      targets: readonly SyncSurface[],
      bundles: readonly SealedSessionBundle[],
    ) =>
      Effect.gen(function* () {
        yield* assertUnchanged(settings);
        const answer = yield* request(settings, { body: pushBody(settings, targets, bundles) });
        if (!Number.isSafeInteger(answer.accepted)) return yield* invalidResponse();
        if (answer.accepted !== bundles.length) {
          return yield* syncError("failed", "The server did not keep every session.");
        }
        yield* remember(bundles);
      });

    const pushSessions = (binding: SyncBinding, origins: readonly string[]) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding);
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
        const reported = Option.getOrNull(decodeTargets(answer.targets));
        if (!reported || reported.length > MAX_TARGETS) return yield* invalidResponse();
        const targets = eligibleTargets(policy, reported);
        if (targets.length === 0) {
          return yield* syncError(
            "no_target",
            policy.requireVerifiedHardware
              ? "No selected place runs on verified hardware right now, so nothing was sent."
              : "None of the selected places is available right now, so nothing was sent.",
          );
        }

        const syncKey = yield* getSyncKey();
        const [tabs, cookies] = yield* Effect.all([openTabs, wantedCookies(settings)]);
        const now = yield* Clock.currentTimeMillis;
        const ledger = yield* readLedger;
        const envelopeBytes = byteLength(pushBody(settings, targets, []));
        // Digests only: a sealed bundle is let go of once the server has it.
        const sent: string[] = [];
        let tooLarge = 0;
        let batch: SealedSessionBundle[] = [];
        let batchBytes = envelopeBytes;
        const flush = Effect.gen(function* () {
          if (batch.length === 0) return;
          yield* sendBatch(settings, targets, batch);
          sent.push(...batch.map(({ digest }) => digest));
          batch = [];
          batchBytes = envelopeBytes;
        });
        for (const origin of allowed) {
          const bundle = yield* captureBundle(origin, settings, tabs, cookies, now);
          if (isEmpty(bundle)) continue;
          const last = ledger.get(ledgerKey(policy.workspaceId, origin)) ?? 0;
          const sealed = yield* sealCall(() =>
            sealSessionBundle(syncKey, bundle, Math.max(now, last + 1)),
          );
          const bytes = byteLength(JSON.stringify(sealed));
          if (bytes > MAX_BUNDLE_BYTES || envelopeBytes + bytes > MAX_REQUEST_BYTES) {
            tooLarge += 1;
            continue;
          }
          // The comma between two bundles.
          const separator = () => (batch.length > 0 ? 1 : 0);
          if (
            batch.length >= MAX_BATCH_BUNDLES ||
            batchBytes + separator() + bytes > MAX_REQUEST_BYTES
          ) {
            yield* flush;
          }
          batchBytes += separator() + bytes;
          batch.push(sealed);
        }
        yield* flush;
        if (sent.length === 0) {
          return yield* tooLarge > 0
            ? syncError("too_large", "These sites hold too much data to sync.")
            : syncError("failed", "These sites have nothing to sync.");
        }
        return yield* saveReceipt({
          direction: "push",
          workspaceId: policy.workspaceId,
          origins: sent.length,
          partial: 0,
          deferred: 0,
          skipped: wanted.length - sent.length - tooLarge,
          failed: tooLarge,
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

    const restoreStorage = (settings: ExtensionSettings, bundle: SessionBundle) =>
      Effect.gen(function* () {
        const tabs = yield* openTabs.pipe(Effect.catch(() => Effect.succeed(null)));
        if (!tabs) return "failed" as const;
        const tab = tabs.find((candidate) => originOfTab(candidate) === bundle.origin);
        if (tab?.id == null) return "no_tab" as const;
        yield* assertUnchanged(settings);
        const frames = yield* chromeCall(
          () =>
            chrome.scripting.executeScript({
              target: { tabId: tab.id! },
              func: writePageStorage,
              args: [bundle.origin, { ...bundle.localStorage }, { ...bundle.sessionStorage }],
            }),
          "The site's storage could not be restored.",
        ).pipe(Effect.catch(() => Effect.succeed([])));
        const written = frames[0]?.result;
        // False: the tab has moved to another site since it was found.
        return written === true ? "restored" : written === false ? "no_tab" : "failed";
      });

    const applyOne = (settings: ExtensionSettings, syncKey: string, raw: unknown) =>
      Effect.gen(function* () {
        const policy = settings.sessionSync;
        const invalid = () => syncError("invalid_bundle", "That is not a sealed session.");
        const text: string | undefined = yield* Effect.try({
          try: () => JSON.stringify(raw),
          catch: invalid,
        });
        if (text === undefined) return yield* invalid();
        if (byteLength(text) > MAX_BUNDLE_BYTES) {
          return yield* syncError("too_large", "That session is too large to be read.");
        }
        const sealed = Option.getOrNull(decodeSealed(raw));
        if (!sealed) return yield* invalid();
        if (!isSyncableOrigin(sealed.origin, settings)) {
          return yield* syncError("excluded", "That site may not be synced.");
        }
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
        const hasStorage =
          policy.what.siteStorage &&
          Object.keys(bundle.localStorage).length + Object.keys(bundle.sessionStorage).length > 0;
        // Asked for and there, but Chrome has no way to take it back.
        const hasUnrestorable =
          (policy.what.openTabs && (bundle.openTabs?.length ?? 0) > 0) ||
          (policy.what.indexedDb && (bundle.indexedDb?.length ?? 0) > 0);
        const result = (
          outcome: AppliedSession["outcome"],
          done = 0,
          stored: AppliedSession["storage"] = "none",
        ) => ({
          digest: sealed.digest,
          applied: {
            origin: bundle.origin,
            outcome,
            cookies: done,
            failedCookies: cookies.length - done,
            storage: stored,
          } satisfies AppliedSession,
        });
        if (cookies.length === 0 && !hasStorage) return result("unsupported");

        // The user may withdraw at any time, so every cookie, and the storage as a whole, asks again.
        const restored = yield* Effect.forEach(cookies, (cookie) =>
          assertUnchanged(settings).pipe(Effect.andThen(restoreCookie(cookie))),
        );
        const done = restored.filter(Boolean).length;
        const page = hasStorage ? yield* restoreStorage(settings, bundle) : "none";
        if (
          !hasUnrestorable &&
          done === cookies.length &&
          (page === "none" || page === "restored")
        ) {
          yield* remember([sealed]);
          return result("applied", done, page);
        }
        if (done > 0 || page === "restored") return result("partial", done, page);
        if (cookies.length > 0) {
          return yield* syncError("cookie_failed", "Chrome did not take the cookies.");
        }
        if (page === "no_tab") return result("deferred", done, page);
        return yield* syncError("storage_failed", "The site's storage could not be restored.");
      });

    const applySessions = (binding: SyncBinding) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding);
        const { workspaceId, what } = settings.sessionSync;
        if (what.cookiesAndAuth) yield* assertCookieAccess;
        const answer = yield* request(settings, {
          query: `?workspaceId=${encodeURIComponent(workspaceId)}&include=bundles`,
          maxAnswer: MAX_BUNDLES_ANSWER_BYTES,
        });
        const offered: unknown = answer.bundles;
        if (!Array.isArray(offered)) return yield* invalidResponse();
        if (offered.length > MAX_OFFERED) {
          return yield* syncError("too_large", "The server offers more sessions than can be read.");
        }
        const syncKey = yield* getSyncKey();
        const count = { applied: 0, partial: 0, deferred: 0, skipped: 0, failed: 0 };
        const digests: string[] = [];
        const refused = new Set<SyncErrorCode>();
        for (const raw of offered) {
          yield* assertUnchanged(settings);
          const outcome = yield* applyOne(settings, syncKey, raw).pipe(
            Effect.catch((error) =>
              WITHDRAWN.has(error.code) ? Effect.fail(error) : Effect.succeed(error.code),
            ),
          );
          if (typeof outcome === "string") {
            refused.add(outcome);
            count[SKIPPED.has(outcome) ? "skipped" : "failed"] += 1;
          } else if (outcome.applied.outcome === "unsupported") {
            refused.add("nothing_to_restore");
            count.skipped += 1;
          } else {
            count[outcome.applied.outcome] += 1;
            if (outcome.applied.outcome === "deferred") refused.add("deferred");
            else digests.push(outcome.digest);
          }
        }
        if (digests.length === 0) {
          // A bundle that can never be restored does not make the others less up to date.
          if (refused.has("stale")) refused.delete("nothing_to_restore");
          const failure = APPLY_FAILURES.find(([code]) => refused.has(code));
          if (!failure) return yield* syncError("stale", "There is nothing newer to apply.");
          const [code, reason] = failure;
          const tally = [
            [count.failed, "failed"],
            [count.deferred, "waiting for an open tab"],
            [count.skipped, "skipped"],
          ].flatMap(([many, what]) => (many ? [`${many} ${what}`] : []));
          return yield* syncError(code, `${reason} Nothing was applied: ${tally.join(", ")}.`);
        }
        return yield* saveReceipt({
          direction: "apply",
          workspaceId,
          origins: count.applied,
          partial: count.partial,
          deferred: count.deferred,
          skipped: count.skipped,
          failed: count.failed,
          digest: yield* digestOfAll(digests),
          at: yield* Clock.currentTimeMillis,
          targets: [],
        });
      });

    const applySealedSessionBundle = (raw: unknown) =>
      Effect.gen(function* () {
        const settings = yield* activeSettings;
        if (settings.sessionSync.what.cookiesAndAuth) yield* assertCookieAccess;
        const { applied } = yield* applyOne(settings, yield* getSyncKey(), raw);
        return applied;
      });

    return {
      discoverSites: (binding) => lock.withPermits(1)(discoverSites(binding)),
      pushSessions: (binding, origins) => lock.withPermits(1)(pushSessions(binding, origins)),
      applySessions: (binding) => lock.withPermits(1)(applySessions(binding)),
      applySealedSessionBundle: (sealed) => lock.withPermits(1)(applySealedSessionBundle(sealed)),
      receipts: () => readReceipts,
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

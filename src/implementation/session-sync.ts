import { Clock, Context, Effect, Layer, Option, Schema, Semaphore } from "effect";
import {
  MAX_BUNDLE_BYTES,
  SESSION_BUNDLE_SCHEMA,
  SYNC_CHOICES_KEY,
  SYNC_KEY_STORAGE_KEY,
  SYNC_LEDGER_KEY,
  SealedSessionBundle,
  SessionSyncError,
  type PortableCookie,
  type SessionBundle,
  type SyncBinding,
  type SyncDiscovery,
  type RemovalOutcome,
  type SyncErrorCode,
  type SyncReceipt,
  type SyncReceipts,
  type SyncSite,
  type SyncedSite,
  type SyncedSites,
} from "../contracts/session-sync.ts";
import { ChromeRuntime, ChromeStorage, HttpFetch } from "../contracts/services.ts";
import { activeBearerToken, type ExtensionSettings } from "../contracts/settings.ts";
import {
  MAX_CIPHERTEXT_BYTES,
  MAX_TANK_ORIGIN_CHARS,
  base64ByteLength,
  envelopeOfSealed,
  sealedOfEnvelope,
  sourceDeviceLabel,
  type TankPosture,
  type TankSessionSummary,
} from "../contracts/tank-browser-sessions.ts";
import { detectBrowser } from "./browser-identity.ts";
import { BrowserChannel } from "./channel.ts";
import { coversPublicSuffix } from "./public-suffix.ts";
import {
  isSyncableOrigin,
  meetsHardwarePolicy,
  sameBinding,
  syncBinding,
} from "./session-policy.ts";
import {
  createSyncKey,
  isSyncKey,
  regularSyncKey,
  openSessionBundle,
  sealSessionBundle,
  sha256Digest,
  syncKeyFingerprint,
  syncKeyFingerprints,
} from "./session-seal.ts";
import { readSyncReceipts, removeSyncReceipt, writeSyncReceipt } from "./session-sync-receipt.ts";
import { SettingsStore } from "./settings-store.ts";
import { makeTankSessionTransport } from "./tank-session-transport.ts";

const MAX_SITES = 300;
const MAX_STORAGE_CHARS = 512_000;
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

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const bareDomain = (domain: string): string => domain.replace(/^\./, "").toLowerCase();

function cookieReaches(cookie: { domain: string; hostOnly: boolean }, host: string): boolean {
  if (coversPublicSuffix(cookie)) return false;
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

const decodeSealed = Schema.decodeUnknownOption(SealedSessionBundle);

/** A remembered choice counts only for the server and sign-in it was made under. */
const SyncChoices = Schema.Struct({
  executorUrl: Schema.String,
  credentialGeneration: Schema.Number,
  origins: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});
type SyncChoices = typeof SyncChoices.Type;
const decodeChoices = Schema.decodeUnknownOption(SyncChoices);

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
/** The user withdrew what they allowed, or Tank can't be used: all of it ends, not one bundle. */
const ENDS_APPLY: ReadonlySet<SyncErrorCode> = new Set([
  "paused",
  "changed",
  "not_connected",
  "unreachable",
  "store_unavailable",
  "forbidden",
  "unsupported",
  "invalid_response",
]);
/** After these a PUT may have been stored all the same. Every other refusal of Tank says that it was not. */
const PUT_UNCERTAIN: ReadonlySet<SyncErrorCode> = new Set([
  "unreachable",
  "store_unavailable",
  "invalid_response",
]);
const SKIPPED: ReadonlySet<SyncErrorCode> = new Set([
  "stale",
  "excluded",
  "nothing_to_restore",
  "not_found",
]);
/** These are about one site, so the others are still sent. */
const SITE_REFUSALS = ["too_large", "conflict", "limit", "unopened"] as const;
type SiteRefusal = (typeof SITE_REFUSALS)[number];
const isSiteRefusal = (code: SyncErrorCode): code is SiteRefusal =>
  (SITE_REFUSALS as readonly SyncErrorCode[]).includes(code);

/** What `openSessionBundle` says of a bundle that the key here does not vouch for. */
const UNOPENED: ReadonlySet<SyncErrorCode> = new Set(["wrong_key", "wrong_workspace", "tampered"]);
const unopened = () =>
  syncError(
    "unopened",
    "What Tank has for these sites does not open with your sync key, so it was not replaced. Use the same key here, or remove it from Tank first.",
  );
const changedMeanwhile = () =>
  syncError("conflict", "Another browser changed this session in Tank meanwhile.");
const unverifiedHardware = () =>
  syncError(
    "unverified_hardware",
    "This Tank does not say that it runs on verified hardware, so the sync stopped.",
  );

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
    /** What Tank has. Like taking it away, it also works while sync is paused. */
    readonly listSynced: (binding: SyncBinding) => Effect.Effect<SyncedSites, SessionSyncError>;
    /** Takes one site out of the workspace in Tank. Chrome stays as it is. */
    readonly removeSynced: (
      binding: SyncBinding,
      site: Pick<SyncedSite, "id" | "version" | "origin">,
    ) => Effect.Effect<RemovalOutcome, SessionSyncError>;
    /** Takes every site of this one workspace out of Tank, and says how many there were. */
    readonly clearSynced: (binding: SyncBinding) => Effect.Effect<number, SessionSyncError>;
    /** The sites last sent in the workspace in use, as far as they may still be synced. */
    readonly chosenSites: (settings: ExtensionSettings) => Effect.Effect<readonly string[]>;
    /** Forgets here what was chosen and sent in a workspace. Tank keeps what it has. */
    readonly forgetWorkspace: (workspaceId: string) => Effect.Effect<void, SessionSyncError>;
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
    const runtime = yield* ChromeRuntime;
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
        // An earlier version also took other spellings. Such a key still opens what it sealed.
        const own = typeof saved === "string" ? regularSyncKey(saved) : null;
        if (own !== null) return own;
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

    const readChoices = (settings: ExtensionSettings) =>
      storage.get(SYNC_CHOICES_KEY).pipe(
        Effect.map((all) => Option.getOrNull(decodeChoices(all[SYNC_CHOICES_KEY]))),
        Effect.map((choices): SyncChoices["origins"] =>
          choices?.executorUrl === settings.executorUrl &&
          choices.credentialGeneration === settings.credentialGeneration
            ? choices.origins
            : {},
        ),
      );

    /** Site names only. An empty choice forgets the workspace. */
    const rememberChoice = (settings: ExtensionSettings, origins: readonly string[]) =>
      Effect.gen(function* () {
        const { [settings.sessionSync.workspaceId]: _old, ...others } =
          yield* readChoices(settings);
        const choices: SyncChoices = {
          executorUrl: settings.executorUrl,
          credentialGeneration: settings.credentialGeneration,
          origins:
            origins.length > 0
              ? { ...others, [settings.sessionSync.workspaceId]: origins }
              : others,
        };
        yield* storage.set({ [SYNC_CHOICES_KEY]: choices });
      });

    const choiceIn = (settings: ExtensionSettings) =>
      readChoices(settings).pipe(
        Effect.map((choices) => {
          const { workspaceId } = settings.sessionSync;
          return Object.hasOwn(choices, workspaceId) ? (choices[workspaceId] ?? []) : [];
        }),
      );

    const chosenSites = (settings: ExtensionSettings) =>
      choiceIn(settings).pipe(
        Effect.map((origins) => origins.filter((origin) => isSyncableOrigin(origin, settings))),
        Effect.catch(() => Effect.succeed([] as readonly string[])),
      );

    const forgetWorkspace = (workspaceId: string) =>
      Effect.gen(function* () {
        const choices = Option.getOrNull(
          decodeChoices((yield* storage.get(SYNC_CHOICES_KEY))[SYNC_CHOICES_KEY]),
        );
        if (choices) {
          const { [workspaceId]: _gone, ...origins } = choices.origins;
          yield* storage.set({ [SYNC_CHOICES_KEY]: { ...choices, origins } });
        }
        yield* removeSyncReceipt(workspaceId).pipe(Effect.provideService(ChromeStorage, storage));
      }).pipe(stored);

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
              "Chrome has not allowed access to cookies. Allow it, or turn off Sign-in sessions & cookies.",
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

    const tankOf = (settings: ExtensionSettings) =>
      makeTankSessionTransport(http.fetch, {
        address: settings.executorUrl,
        token: activeBearerToken(settings),
      });

    /** What Tank shows as the sender: the user's own label, or the name of the browser. */
    const sourceDevice = (settings: ExtensionSettings) =>
      sourceDeviceLabel(settings.connectionLabel) ??
      detectBrowser(runtime.userAgent(), runtime.isBrave());

    /** The user pressed the button under one server and policy; under others they may not have. */
    const boundTo = (binding: SyncBinding, settings: ExtensionSettings) =>
      sameBinding(syncBinding(settings), binding)
        ? Effect.succeed(settings)
        : Effect.fail(syncError("changed", "Sync settings changed. Review and try again."));

    const activeFor = (binding: SyncBinding) =>
      activeSettings.pipe(Effect.flatMap((settings) => boundTo(binding, settings)));

    /** To look at Tank or to take something away, sync need not be on. A workspace must be picked. */
    const manageableFor = (binding: SyncBinding) =>
      stored(settingsStore.getSettings()).pipe(
        Effect.flatMap((settings) =>
          settings.sessionSync.problem
            ? Effect.fail(syncError("paused", "Pick a workspace first."))
            : boundTo(binding, settings),
        ),
      );

    const connectedFor = (
      binding: SyncBinding,
      check: typeof activeFor | typeof manageableFor = activeFor,
    ) =>
      Effect.gen(function* () {
        yield* check(binding);
        const fresh = yield* channel.ensureFreshSettings(false);
        if (!fresh.ok) {
          return yield* syncError("not_connected", "Connect to Tank first.");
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
        const signedIn = cookies.filter(
          (cookie) => looksSignedIn(cookie) && !coversPublicSuffix(cookie),
        );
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
                ? `Synced ${sites}, end-to-end encrypted`
                : `Applied ${sites} from Tank`,
          })
          .pipe(Effect.ignore);
        return receipt;
      });

    const digestOfAll = (digests: readonly string[]) =>
      sealCall(() => sha256Digest(JSON.stringify(digests)));

    const pushSessions = (binding: SyncBinding, origins: readonly string[]) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding);
        const policy = settings.sessionSync;
        const wanted = [...new Set(origins)];
        const allowed = wanted
          .filter(
            (origin) =>
              origin.length <= MAX_TANK_ORIGIN_CHARS && isSyncableOrigin(origin, settings),
          )
          .slice(0, MAX_SITES);
        if (allowed.length === 0) {
          return yield* syncError("excluded", "None of these sites may be synced.");
        }
        if (!policy.sharedAccessConfirmed) {
          return yield* syncError(
            "unconfirmed_access",
            "Confirm first that every browser with your sync key and access to this Tank may open what you sync.",
          );
        }
        // Asked before anything is read: without a fit Tank nothing is captured at all.
        const tank = yield* tankOf(settings);
        const { workspaceId } = policy;
        const before = yield* tank.list({ workspaceId });
        /** Tank says it anew with each answer, and may stop saying it at any of them. */
        const assertHardware = (answer: TankPosture) =>
          meetsHardwarePolicy(policy, answer) ? Effect.void : Effect.fail(unverifiedHardware());
        yield* assertHardware(before);
        const existing = new Map(before.bundles.map((summary) => [summary.origin, summary]));

        const syncKey = yield* getSyncKey();
        const keyFingerprint = yield* sealCall(() => syncKeyFingerprint(syncKey));
        const ownPrints = yield* sealCall(() => syncKeyFingerprints(syncKey));
        const [tabs, cookies] = yield* Effect.all([openTabs, wantedCookies(settings)]);
        const now = yield* Clock.currentTimeMillis;
        const ledger = yield* readLedger;
        const device = sourceDevice(settings);
        // Digests only: a sealed bundle is let go of once Tank has it.
        const sent: string[] = [];
        const refused: Record<SiteRefusal, number> = {
          too_large: 0,
          conflict: 0,
          limit: 0,
          unopened: 0,
        };
        let empty = 0;
        /** A PUT went out, and it is not known whether Tank has it. */
        let uncertain = false;

        /**
         * The version sealed inside the bundle that is about to be replaced. The clock and the ledger
         * here know nothing of another browser's, and a lower version would be refused there as stale.
         */
        const sealedVersionOf = ({ id, origin, version, ...summary }: TankSessionSummary) =>
          Effect.gen(function* () {
            if (summary.keyFingerprint !== undefined && !ownPrints.has(summary.keyFingerprint)) {
              return yield* unopened();
            }
            // The capture takes a while, and the user may have withdrawn meanwhile.
            yield* assertUnchanged(settings);
            const answer = yield* tank
              .get(id)
              .pipe(
                Effect.mapError((error) =>
                  error.code === "not_found" ? changedMeanwhile() : error,
                ),
              );
            yield* assertHardware(answer);
            const { bundle } = answer;
            if (bundle.origin !== origin || bundle.workspaceId !== workspaceId) {
              return yield* syncError("invalid_response", "Tank gave another session.");
            }
            if (bundle.version !== version) return yield* changedMeanwhile();
            const sealed = sealedOfEnvelope(bundle.envelope);
            if (!sealed) return yield* unopened();
            yield* sealCall(() => openSessionBundle(syncKey, sealed, workspaceId)).pipe(
              Effect.catch((error) => {
                // Sealed with this key, but nobody may apply it. Its version holds, and it may go.
                if (error.code === "invalid_bundle") return Effect.void;
                return Effect.fail(UNOPENED.has(error.code) ? unopened() : error);
              }),
            );
            return sealed.bundleVersion;
          });

        const sendSite = (origin: string) =>
          Effect.gen(function* () {
            yield* assertUnchanged(settings);
            const bundle = yield* captureBundle(origin, settings, tabs, cookies, now);
            if (isEmpty(bundle)) {
              empty += 1;
              return;
            }
            const old = existing.get(origin);
            const last = ledger.get(ledgerKey(workspaceId, origin)) ?? 0;
            const theirs = old ? yield* sealedVersionOf(old) : 0;
            const sealed = yield* sealCall(() =>
              sealSessionBundle(syncKey, bundle, Math.max(now, last + 1, theirs + 1)),
            );
            if ((base64ByteLength(sealed.ciphertext) ?? Infinity) > MAX_CIPHERTEXT_BYTES) {
              return yield* syncError("too_large", "This session is too large for Tank.");
            }
            yield* assertUnchanged(settings);
            const answer = yield* tank
              .put({
                envelope: envelopeOfSealed(sealed),
                keyFingerprint,
                sourceDevice: device,
                hardwarePosture: "local",
                // A newer write conflicts. After a delete this also requires a server
                // that does not reuse versions for the same site.
                expectedVersion: old?.version ?? 0,
              })
              .pipe(
                // One that the transport itself refuses is `invalid`, and was never sent.
                Effect.tapError(({ code }) =>
                  Effect.sync(() => {
                    uncertain = PUT_UNCERTAIN.has(code);
                  }),
                ),
              );
            // Tank has it from here on, whatever fails next.
            sent.push(sealed.digest);
            yield* remember([sealed]);
            yield* assertHardware(answer);
          }).pipe(
            Effect.catch((error) => {
              if (!isSiteRefusal(error.code)) return Effect.fail(error);
              refused[error.code] += 1;
              return Effect.void;
            }),
          );

        const receipt = Effect.gen(function* () {
          const { too_large: tooLarge, conflict: conflicts, limit: overLimit } = refused;
          const left = tooLarge + conflicts + overLimit + refused.unopened;
          const interrupted = allowed.length - sent.length - left - empty;
          return yield* saveReceipt({
            direction: "push",
            workspaceId,
            origins: sent.length,
            partial: 0,
            deferred: 0,
            skipped: wanted.length - allowed.length + empty,
            failed: 0,
            ...(tooLarge > 0 ? { tooLarge } : {}),
            ...(interrupted > 0 ? { interrupted } : {}),
            ...(refused.unopened > 0 ? { unopened: refused.unopened } : {}),
            ...(conflicts > 0 ? { conflicts } : {}),
            ...(overLimit > 0 ? { overLimit } : {}),
            digest: yield* digestOfAll(sent),
            at: now,
          });
        });

        for (const origin of allowed) {
          yield* sendSite(origin).pipe(
            // Tank keeps what it already has, or may have, so the receipt and the user hear of it.
            Effect.tapError(() =>
              sent.length > 0 || uncertain ? receipt.pipe(Effect.ignore) : Effect.void,
            ),
            Effect.mapError((error) =>
              sent.length > 0
                ? syncError(
                    error.code,
                    `${error.message} Sent before that: ${sent.length} of ${allowed.length}.`,
                  )
                : error,
            ),
          );
        }
        if (sent.length > 0) {
          yield* rememberChoice(settings, allowed).pipe(Effect.ignore);
          return yield* receipt;
        }
        if (refused.conflict > 0) {
          return yield* syncError(
            "conflict",
            "Another browser synced these sites meanwhile. Nothing was replaced. Sync again to send yours.",
          );
        }
        if (refused.limit > 0) {
          return yield* syncError("limit", "Tank has no room for more synced sites.");
        }
        if (refused.unopened > 0) return yield* unopened();
        return yield* refused.too_large > 0
          ? syncError("too_large", "These sites hold too much data to sync.")
          : syncError("failed", "These sites have nothing to sync.");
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

    const applyOne = (
      settings: ExtensionSettings,
      syncKey: string,
      raw: unknown,
      /** Told of the first change in Chrome, because what follows may still fail. */
      onChange: () => void = () => {},
    ) =>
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
          assertUnchanged(settings).pipe(
            Effect.andThen(restoreCookie(cookie)),
            Effect.tap((done) => (done ? Effect.sync(onChange) : Effect.void)),
          ),
        );
        const done = restored.filter(Boolean).length;
        const page = hasStorage ? yield* restoreStorage(settings, bundle) : "none";
        if (page === "restored") onChange();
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
        const tank = yield* tankOf(settings);
        const { bundles: offered } = yield* tank.list({ workspaceId });
        const syncKey = yield* getSyncKey();
        const ownPrints = yield* sealCall(() => syncKeyFingerprints(syncKey));
        /** What the summary already rules out is not fetched. */
        const fetchAndApply = (
          { id, origin, keyFingerprint }: TankSessionSummary,
          onChange: () => void,
        ) =>
          Effect.gen(function* () {
            if (!isSyncableOrigin(origin, settings)) {
              return yield* syncError("excluded", "That site may not be synced.");
            }
            if (keyFingerprint !== undefined && !ownPrints.has(keyFingerprint)) {
              return yield* syncError("wrong_key", "That session has another sync key.");
            }
            const { bundle } = yield* tank.get(id);
            if (bundle.origin !== origin) {
              return yield* syncError("invalid_response", "Tank gave another session.");
            }
            // The fetch takes a while, and the user may have withdrawn meanwhile.
            yield* assertUnchanged(settings);
            return yield* applyOne(settings, syncKey, sealedOfEnvelope(bundle.envelope), onChange);
          });
        const count = { applied: 0, partial: 0, deferred: 0, skipped: 0, failed: 0 };
        const digests: string[] = [];
        const refused = new Set<SyncErrorCode>();
        const receipt = Effect.gen(function* () {
          const { applied: origins, ...others } = count;
          const settled = Object.values(count).reduce((sum, many) => sum + many, 0);
          const interrupted = offered.length - settled;
          return yield* saveReceipt({
            direction: "apply",
            workspaceId,
            origins,
            ...others,
            ...(interrupted > 0 ? { interrupted } : {}),
            digest: yield* digestOfAll(digests),
            at: yield* Clock.currentTimeMillis,
          });
        });
        for (const summary of offered) {
          let changed = false;
          const outcome = yield* assertUnchanged(settings).pipe(
            Effect.andThen(fetchAndApply(summary, () => (changed = true))),
            Effect.catch((error) =>
              ENDS_APPLY.has(error.code) ? Effect.fail(error) : Effect.succeed(error.code),
            ),
            // Chrome keeps what it already took, so the receipt says so. The failure stays as it is.
            Effect.tapError(() => {
              if (changed) count.partial += 1;
              return count.applied + count.partial > 0 ? receipt.pipe(Effect.ignore) : Effect.void;
            }),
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
        return yield* receipt;
      });

    const listSynced = (binding: SyncBinding) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding, manageableFor);
        const { workspaceId } = settings.sessionSync;
        const tank = yield* tankOf(settings);
        const { bundles } = yield* tank.list();
        const ownPrints = yield* getSyncKey().pipe(
          Effect.flatMap((syncKey) => sealCall(() => syncKeyFingerprints(syncKey))),
        );
        const others = new Map<string, number>();
        for (const bundle of bundles) {
          if (bundle.workspaceId === workspaceId) continue;
          others.set(bundle.workspaceId, (others.get(bundle.workspaceId) ?? 0) + 1);
        }
        return {
          ...syncBinding(settings),
          sites: bundles
            .filter((bundle) => bundle.workspaceId === workspaceId)
            .map((bundle) => ({
              id: bundle.id,
              version: bundle.version,
              origin: bundle.origin,
              host: new URL(bundle.origin).host,
              updatedAt: bundle.updatedAt,
              bytes: bundle.byteLength,
              from: bundle.sourceDevice ?? null,
              ownKey: bundle.keyFingerprint === undefined || ownPrints.has(bundle.keyFingerprint),
            })),
          otherWorkspaces: [...others].map(([id, count]) => ({ id, count })),
        };
      });

    // "Sync now" must not bring back what is taken away, and must go on sending what is not. So the
    // choice goes once the site is gone, and nothing is deleted when the choices can't be read.
    const removeSynced = (
      binding: SyncBinding,
      { id, version, origin }: Pick<SyncedSite, "id" | "version" | "origin">,
    ) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding, manageableFor);
        const { workspaceId } = settings.sessionSync;
        const tank = yield* tankOf(settings);
        // An id says nothing about its workspace, and only this one may be touched.
        const look = tank.list({ workspaceId }).pipe(
          Effect.map(({ bundles }): RemovalOutcome | "here" => {
            const same = bundles.filter((bundle) => bundle.origin === origin);
            if (same.length === 0) return "absent";
            return same.some((bundle) => bundle.id === id && bundle.version === version)
              ? "here"
              : "replaced";
          }),
        );
        const found = yield* look;
        // The list took a while, and the user may have switched meanwhile.
        yield* manageableFor(binding);
        // The user has not seen that one, so it stays, and so does the choice of the site.
        if (found === "replaced") return found;
        const forgetChoice = stored(
          choiceIn(settings).pipe(
            Effect.flatMap((origins) =>
              rememberChoice(
                settings,
                origins.filter((chosen) => chosen !== origin),
              ),
            ),
          ),
        );
        if (found === "absent") {
          yield* forgetChoice;
          return found;
        }
        yield* stored(choiceIn(settings));
        // Tank compares the version in the removal itself. One that lacks this check may still remove
        // a copy that came after the look.
        const removed = yield* tank.remove(id, version).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            error.code === "not_found" || error.code === "conflict"
              ? Effect.succeed(false)
              : Effect.fail(error),
          ),
        );
        if (!removed && (yield* look) !== "absent") return "replaced";
        yield* forgetChoice.pipe(
          Effect.mapError(() =>
            syncError(
              "failed",
              "Removed from Tank, but the browser could not save that, so Sync now would send it again. Press Remove again.",
            ),
          ),
        );
        if (!removed) return "absent";
        yield* settingsStore
          .pushActivity({ kind: "sync", message: "Removed 1 synced site from Tank" })
          .pipe(Effect.ignore);
        return "removed";
      });

    const clearSynced = (binding: SyncBinding) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding, manageableFor);
        const { workspaceId } = settings.sessionSync;
        const tank = yield* tankOf(settings);
        yield* stored(rememberChoice(settings, []));
        const { deletedCount } = yield* tank.clear({ workspaceId });
        // The ledger stays: an old bundle played back later must still be refused.
        yield* removeSyncReceipt(workspaceId).pipe(
          Effect.provideService(ChromeStorage, storage),
          Effect.ignore,
        );
        yield* settingsStore
          .pushActivity({
            kind: "sync",
            message: `Cleared ${deletedCount} synced site${deletedCount === 1 ? "" : "s"} from Tank`,
          })
          .pipe(Effect.ignore);
        return deletedCount;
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
      listSynced: (binding) => lock.withPermits(1)(listSynced(binding)),
      removeSynced: (binding, site) => lock.withPermits(1)(removeSynced(binding, site)),
      clearSynced: (binding) => lock.withPermits(1)(clearSynced(binding)),
      chosenSites,
      forgetWorkspace: (workspaceId) => lock.withPermits(1)(forgetWorkspace(workspaceId)),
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

import { Clock, Context, Effect, Layer, Result, Semaphore } from "effect";
import {
  SESSION_BUNDLE_SCHEMA,
  SYNC_KEY_STORAGE_KEY,
  SessionSyncError,
  failureSentence,
  type DoneBefore,
  type PortableCookie,
  type SessionBundle,
  type SyncBinding,
  type SyncChoice,
  type SyncDiscovery,
  type RemovalOutcome,
  type SyncErrorCode,
  type SyncReceipt,
  type SyncReceipts,
  type SyncSite,
  type SyncedCopy,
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
  choiceIdOf,
  chosenIn,
  makeSessionHistory,
  seenIn,
  seenVersion,
  type SyncHistory,
} from "./session-history.ts";
import {
  isSyncableOrigin,
  meetsHardwarePolicy,
  sameBinding,
  syncBinding,
} from "./session-policy.ts";
import {
  isSyncKey,
  openSessionBundle,
  sealSessionBundle,
  sha256Digest,
  syncKeyFingerprint,
  syncKeyFingerprints,
} from "./session-seal.ts";
import { readSyncReceipts, removeSyncReceipt, writeSyncReceipt } from "./session-sync-receipt.ts";
import { SettingsStore } from "./settings-store.ts";
import { makeTankSessionTransport, type TankSessionTransport } from "./tank-session-transport.ts";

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

/** The failure to show when nothing was applied: the first of these that happened. */
const APPLY_FAILURES: ReadonlyArray<readonly [SyncErrorCode, string]> = [
  ["tampered", "The synced sessions were changed on the way."],
  ["wrong_key", "Tank uses another sync key. Use the same key here."],
  ["wrong_workspace", "The synced sessions belong to another workspace."],
  ["invalid_bundle", "The server sent something that is not a sealed session."],
  ["too_large", "A synced session is too large to be read."],
  ["cookie_failed", "Chrome did not take the cookies."],
  ["storage_failed", "The site's storage could not be restored."],
  [
    "wrong_version",
    "The synced sessions are not in the order that Tank shows. Sync them again from their browser. Update the extension there first.",
  ],
  ["conflict", "Another browser changed this session in Tank meanwhile."],
  ["unconfirmed", "Tank gave no clear answer for the synced sessions."],
  ["not_found", "Tank does not have this session any more."],
  ["failed", "The synced sessions could not be applied."],
  ["deferred", "Open the site in a tab first, then try again."],
  [
    "history_lost",
    "Nothing came back: this browser can't tell yet which of these sessions are newer than its own.",
  ],
  ["excluded", "The synced sites are excluded here."],
  ["nothing_to_restore", "The synced sessions hold nothing that can be put back into Chrome."],
];
/** These are about one site, and Tank says them for sure. */
const SITE_REFUSALS = ["too_large", "conflict", "limit", "unopened"] as const;
type SiteRefusal = (typeof SITE_REFUSALS)[number];
const isSiteRefusal = (code: SyncErrorCode): code is SiteRefusal =>
  (SITE_REFUSALS as readonly SyncErrorCode[]).includes(code);

const reasonOf = (code: SyncErrorCode): string =>
  APPLY_FAILURES.find(([known]) => known === code)?.[1] ??
  "The synced session could not be applied.";
const unopened = () =>
  syncError(
    "unopened",
    "What Tank has for these sites was sealed with another sync key, so it was not replaced. Use the same key here, or remove it from Tank first.",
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
      choice: SyncChoice,
    ) => Effect.Effect<SyncReceipt, SessionSyncError>;
    /** Fetches what Tank has for this workspace and applies what is newer and from another browser. */
    readonly applySessions: (binding: SyncBinding) => Effect.Effect<SyncReceipt, SessionSyncError>;
    /** Applies this one copy, also one of this browser or one that was applied before. */
    readonly bringBack: (
      binding: SyncBinding,
      copy: SyncedCopy,
    ) => Effect.Effect<SyncReceipt, SessionSyncError>;
    /** What Tank has. Like taking it away, it also works while sync is paused. */
    readonly listSynced: (binding: SyncBinding) => Effect.Effect<SyncedSites, SessionSyncError>;
    /** Takes one site out of "Sync now", and then out of the workspace in Tank. Chrome stays as it is. */
    readonly removeSynced: (
      binding: SyncBinding,
      copy: SyncedCopy,
    ) => Effect.Effect<RemovalOutcome, SessionSyncError>;
    /** Takes every site of this one workspace out of Tank, and says how many there were. */
    readonly clearSynced: (binding: SyncBinding) => Effect.Effect<number, SessionSyncError>;
    /** The sites chosen last in the workspace in use, as far as they may still be synced. */
    readonly chosenSites: (settings: ExtensionSettings) => Effect.Effect<SyncChoice>;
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

    const history = makeSessionHistory(storage, runtime.randomUuid);

    const chosenSites = (settings: ExtensionSettings) =>
      history.read.pipe(
        Effect.catch(() => Effect.succeed(null)),
        Effect.map((known) => ({
          origins: chosenIn(known, settings).filter((origin) => isSyncableOrigin(origin, settings)),
          choiceId: choiceIdOf(known),
        })),
      );

    const forgetWorkspace = (workspaceId: string) =>
      history
        .forgetChoice(workspaceId)
        .pipe(
          Effect.andThen(removeSyncReceipt(workspaceId)),
          Effect.provideService(ChromeStorage, storage),
          stored,
        );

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
        // Made here if there is none, so that nothing later gives this review another id.
        const choiceId = choiceIdOf((yield* stored(history.open)).history);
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
        return { ...syncBinding(settings), sites, choiceId };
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
      browserId: string,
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
          browserId,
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

    /** What Tank has in the workspace, and what this browser has seen of it. */
    const listed = (settings: ExtensionSettings, tank: TankSessionTransport) =>
      Effect.gen(function* () {
        const answer = yield* tank.list({ workspaceId: settings.sessionSync.workspaceId });
        return { answer, known: yield* stored(history.arrive(settings, answer.bundles)) };
      });

    /**
     * After a request without a clear answer. As long as Tank answers at all, that was about one site
     * and the others go on. What became of the site is seen in the list, and is never guessed here.
     */
    const stillAnswers = (settings: ExtensionSettings, tank: TankSessionTransport) =>
      Effect.asVoid(tank.list({ workspaceId: settings.sessionSync.workspaceId }));

    const pushSessions = (binding: SyncBinding, { origins, choiceId }: SyncChoice) =>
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
        if (choiceIdOf(yield* stored(history.read)) !== choiceId) {
          return yield* syncError(
            "choice_changed",
            "The chosen sites changed meanwhile. Review them again.",
          );
        }
        // Before Tank is asked anything: whatever fails then, "Sync now" sends these and no others.
        yield* stored(history.choose(settings, () => allowed));
        // Asked before anything is read: without a fit Tank nothing is captured at all.
        const tank = yield* tankOf(settings);
        const { workspaceId } = policy;
        const { answer: before, known } = yield* listed(settings, tank);
        /** Tank says it anew with each answer, and may stop saying it at any of them. */
        const assertHardware = (answer: TankPosture) =>
          meetsHardwarePolicy(policy, answer) ? Effect.void : Effect.fail(unverifiedHardware());
        yield* assertHardware(before);
        const existing = new Map(before.bundles.map((summary) => [summary.origin, summary]));

        const { syncKey } = yield* stored(history.open);
        const keyFingerprint = yield* sealCall(() => syncKeyFingerprint(syncKey));
        const ownPrints = yield* sealCall(() => syncKeyFingerprints(syncKey));
        const [tabs, cookies] = yield* Effect.all([openTabs, wantedCookies(settings)]);
        const now = yield* Clock.currentTimeMillis;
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
        let unconfirmed = 0;
        let reason: string | undefined;

        yield* assertUnchanged(settings);

        const sendSite = (origin: string) =>
          Effect.gen(function* () {
            yield* assertUnchanged(settings);
            const bundle = yield* captureBundle(
              origin,
              settings,
              tabs,
              cookies,
              now,
              known.browserId,
            );
            if (isEmpty(bundle)) {
              empty += 1;
              return;
            }
            const old = existing.get(origin);
            if (old?.keyFingerprint !== undefined && !ownPrints.has(old.keyFingerprint)) {
              refused.unopened += 1;
              return;
            }
            const expectedVersion = old?.version ?? 0;
            const sealed = yield* sealCall(() =>
              sealSessionBundle(syncKey, bundle, expectedVersion + 1),
            );
            if ((base64ByteLength(sealed.ciphertext) ?? Infinity) > MAX_CIPHERTEXT_BYTES) {
              refused.too_large += 1;
              return;
            }
            // The user chose the session of this browser, so the one in Tank is not offered here
            // later, also when this one never arrives.
            if (old) yield* stored(history.see(settings, [[origin, old.version]]));
            yield* assertUnchanged(settings);
            const sending = tank.put({
              envelope: envelopeOfSealed(sealed),
              keyFingerprint,
              sourceDevice: device,
              hardwarePosture: "local",
              // Tank refuses it once another browser was faster.
              expectedVersion,
            });
            const answer = yield* sending.pipe(Effect.result);
            if (Result.isSuccess(answer)) {
              // Tank has it from here on, whatever fails next.
              sent.push(sealed.digest);
              yield* assertHardware(answer.success);
            } else if (isSiteRefusal(answer.failure.code)) {
              refused[answer.failure.code] += 1;
            } else {
              unconfirmed += 1;
              reason ??= answer.failure.message;
              yield* stillAnswers(settings, tank);
            }
          });

        const receipt = Effect.gen(function* () {
          const { too_large: tooLarge, conflict: conflicts, limit: overLimit } = refused;
          const left = tooLarge + conflicts + overLimit + refused.unopened;
          // Not confirmed, or not reached.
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
            ...(reason === undefined ? {} : { reason }),
            digest: yield* digestOfAll(sent),
            at: now,
          });
        });

        for (const origin of allowed) {
          yield* sendSite(origin).pipe(
            // Tank keeps what it already has, or may have, so the receipt and the user hear of it.
            Effect.tapError((error) => {
              reason ??= error.message;
              return sent.length + unconfirmed > 0 ? receipt.pipe(Effect.ignore) : Effect.void;
            }),
            Effect.mapError(({ code, message }) => {
              // What ended the sync, and why the first site is in doubt, may be two things.
              const doubt = failureSentence(reason ?? message, "unconfirmed", unconfirmed);
              const words = [
                (unconfirmed === 0 || reason !== message) && message,
                sent.length > 0 && `Sent before that: ${sent.length} of ${allowed.length}.`,
                unconfirmed > 0 && doubt,
              ];
              return syncError(code, words.filter(Boolean).join(" "));
            }),
          );
        }
        if (sent.length + unconfirmed > 0) return yield* receipt;
        if (refused.conflict > 0) {
          return yield* syncError(
            "conflict",
            "Another browser synced these sites meanwhile. Nothing was replaced. Sync now sends yours.",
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

    const restoreStorage = (tab: chrome.tabs.Tab, bundle: SessionBundle) =>
      chromeCall(
        () =>
          chrome.scripting.executeScript({
            target: { tabId: tab.id! },
            func: writePageStorage,
            args: [bundle.origin, { ...bundle.localStorage }, { ...bundle.sessionStorage }],
          }),
        "The site's storage could not be restored.",
      ).pipe(
        // Not true: the tab has moved to another site since it was found.
        Effect.map((frames) => frames[0]?.result === true),
        Effect.catch(() => Effect.succeed(false)),
      );

    /** Puts one opened copy into Chrome. It fails with what ends the sync, or with why nothing is back. */
    const writeCopy = (
      settings: ExtensionSettings,
      bundle: SessionBundle,
      version: number,
      /** Told of the first change in Chrome, because what follows may still fail. */
      onChange: () => void,
    ) =>
      Effect.gen(function* () {
        const { what } = settings.sessionSync;
        const { hostname } = new URL(bundle.origin);
        const now = yield* Clock.currentTimeMillis;
        const cookies = what.cookiesAndAuth
          ? bundle.cookies.filter(
              // A bundle for one site can never set a cookie for another.
              (cookie) =>
                cookieReaches(cookie, hostname) &&
                (cookie.expires === null || cookie.expires * 1000 > now),
            )
          : [];
        const hasStorage =
          what.siteStorage &&
          Object.keys(bundle.localStorage).length + Object.keys(bundle.sessionStorage).length > 0;
        // Asked for and there, but Chrome has no way to take it back.
        const hasUnrestorable =
          (what.openTabs && (bundle.openTabs?.length ?? 0) > 0) ||
          (what.indexedDb && (bundle.indexedDb?.length ?? 0) > 0);
        if (cookies.length === 0 && !hasStorage) {
          return yield* syncError("nothing_to_restore", "It holds nothing that can be put back.");
        }
        const tabs = hasStorage ? yield* openTabs.pipe(Effect.catch(() => Effect.succeed([]))) : [];
        const tab = tabs.find((one) => one.id != null && originOfTab(one) === bundle.origin);
        if (cookies.length === 0 && !tab) return "deferred" as const;

        // What the user changed until here leaves the copy as new as it was.
        yield* assertUnchanged(settings);
        // Saved first: a copy that came back in part, or was cut off, comes again only by hand.
        yield* stored(history.see(settings, [[bundle.origin, version]]));
        let done = 0;
        let page = false;
        // The user may withdraw at any time, so every cookie, and the storage as a whole, asks again.
        const asked = assertUnchanged(settings).pipe(
          Effect.mapError(({ code, message }) => {
            // "Try again" would find nothing newer.
            const reason = code === "changed" ? "Settings changed during the sync." : message;
            return syncError("cut_off", failureSentence(reason, done > 0 ? "part" : "counted"));
          }),
        );
        for (const cookie of cookies) {
          yield* asked;
          if (!(yield* restoreCookie(cookie))) continue;
          done += 1;
          onChange();
        }
        if (tab) {
          yield* asked;
          page = yield* restoreStorage(tab, bundle);
          if (page) onChange();
        }
        if (done === cookies.length && page === hasStorage) {
          return hasUnrestorable ? ("partial" as const) : ("applied" as const);
        }
        if (done > 0 || page) return "incomplete" as const;
        return yield* cookies.length > 0
          ? syncError("cookie_failed", "Chrome did not take the cookies.")
          : syncError("storage_failed", "The site's storage could not be restored.");
      });

    /** Fetches and applies these copies. By hand it is one copy, whatever this browser knows of it. */
    const applyCopies = (
      settings: ExtensionSettings,
      tank: TankSessionTransport,
      offered: readonly TankSessionSummary[],
      known: SyncHistory,
      byHand: boolean,
    ) =>
      Effect.gen(function* () {
        const { workspaceId } = settings.sessionSync;
        const { syncKey } = yield* stored(history.open);
        const ownPrints = yield* sealCall(() => syncKeyFingerprints(syncKey));
        const seen = seenIn(known, settings);
        const count = { applied: 0, partial: 0, deferred: 0, skipped: 0, failed: 0 };
        const digests: string[] = [];
        const refused = new Set<SyncErrorCode>();
        const skip = (code: SyncErrorCode) => {
          refused.add(code);
          count.skipped += 1;
        };
        /** The first one is what the user hears of. */
        let first: readonly [SyncErrorCode, string] | undefined;
        const fail = (code: SyncErrorCode, reason = reasonOf(code)) => {
          first ??= [code, reason];
          count.failed += 1;
        };
        /** A copy counts as taken, and Chrome refused all of it. Whatever else is said, so is this. */
        let isUsedUp = false;
        /** One came back without a cookie or its storage, which "Bring back" can still give. */
        let isIncomplete = false;
        const doneBefore = (): DoneBefore => (isUsedUp ? "counted" : "nothing");
        if (!byHand && known.untold && offered.length > 0) refused.add("history_lost");

        /** One copy. It fails only with what ends the sync for all of them. */
        const applyOne = (summary: TankSessionSummary, onChange: () => void) =>
          Effect.gen(function* () {
            const { id, origin, keyFingerprint } = summary;
            // What the summary already rules out is not fetched.
            if (!isSyncableOrigin(origin, settings)) return skip("excluded");
            // Also for one that was passed over: nothing else can be done about it.
            if (keyFingerprint !== undefined && !ownPrints.has(keyFingerprint)) {
              return fail("wrong_key");
            }
            const last = byHand ? 0 : seenVersion(seen, origin);
            if (summary.version <= last) return skip("stale");
            yield* assertUnchanged(settings);
            const got = yield* tank.get(id).pipe(Effect.result);
            if (Result.isFailure(got)) {
              if (got.failure.code === "not_found") return skip("not_found");
              yield* stillAnswers(settings, tank);
              return fail("unconfirmed", got.failure.message);
            }
            const { envelope, version, ...found } = got.success.bundle;
            // Another browser may have been faster. By hand, the user said yes to another copy.
            if (byHand ? version !== summary.version : version < summary.version) {
              return fail("conflict");
            }
            const sealed = found.origin === origin ? sealedOfEnvelope(envelope) : null;
            if (!sealed) return fail("invalid_bundle");
            if (sealed.bundleVersion !== version && sealed.bundleVersion !== 1) {
              return fail("wrong_version");
            }
            const opened = yield* sealCall(() =>
              openSessionBundle(syncKey, sealed, workspaceId),
            ).pipe(Effect.result);
            if (Result.isFailure(opened)) return fail(opened.failure.code);
            const bundle = opened.success;
            if (!byHand && bundle.browserId === known.browserId) {
              yield* stored(history.see(settings, [[origin, version]]));
              return skip("stale");
            }
            const outcome = yield* writeCopy(settings, bundle, version, onChange).pipe(
              Effect.catch((error) => {
                if (error.code === "nothing_to_restore") return Effect.sync(() => skip(error.code));
                if (error.code === "cookie_failed" || error.code === "storage_failed") {
                  isUsedUp = true;
                  return Effect.sync(() => fail(error.code));
                }
                return Effect.fail(error);
              }),
            );
            if (!outcome) return;
            if (outcome === "incomplete") isIncomplete = true;
            count[outcome === "incomplete" ? "partial" : outcome] += 1;
            if (outcome === "deferred") refused.add("deferred");
            else digests.push(sealed.digest);
          });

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
            ...(first ? { reason: failureSentence(first[1], doneBefore()) } : {}),
            digest: yield* digestOfAll(digests),
            at: yield* Clock.currentTimeMillis,
          });
        });
        for (const summary of offered) {
          let changed = false;
          yield* applyOne(summary, () => (changed = true)).pipe(
            // Chrome keeps what it already took, so the receipt says so. The failure stays as it is.
            Effect.tapError(() => {
              if (changed) count.partial += 1;
              return count.applied + count.partial > 0 ? receipt.pipe(Effect.ignore) : Effect.void;
            }),
            Effect.mapError((error) =>
              error.code !== "cut_off" && (isUsedUp || isIncomplete)
                ? syncError("cut_off", failureSentence(error.message, "counted"))
                : error,
            ),
          );
        }
        if (digests.length > 0) return yield* receipt;
        // A bundle that can never be restored does not make the others less up to date.
        if (refused.has("stale")) refused.delete("nothing_to_restore");
        const failure = first ?? APPLY_FAILURES.find(([code]) => refused.has(code));
        if (!failure) return yield* syncError("stale", "There is nothing newer to apply.");
        const [code, reason] = failure;
        if (code === "history_lost") {
          yield* stored(history.told);
          return yield* syncError(code, failureSentence(reason, "counted"));
        }
        const say = (words: string) =>
          syncError(
            isUsedUp ? "cut_off" : code,
            failureSentence(`${reason} ${words}`, doneBefore()),
          );
        if (byHand) return yield* say("Nothing was applied.");
        const tally = [
          [count.failed, "failed"],
          [count.deferred, "waiting for an open tab"],
          [count.skipped, "skipped"],
        ].flatMap(([many, what]) => (many ? [`${many} ${what}`] : []));
        return yield* say(`Nothing was applied: ${tally.join(", ")}.`);
      });

    /** Tank for putting something back into Chrome. */
    const forApply = (binding: SyncBinding) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding);
        if (settings.sessionSync.what.cookiesAndAuth) yield* assertCookieAccess;
        return { settings, tank: yield* tankOf(settings) };
      });

    const applySessions = (binding: SyncBinding) =>
      Effect.gen(function* () {
        const { settings, tank } = yield* forApply(binding);
        const { answer, known } = yield* listed(settings, tank);
        return yield* applyCopies(settings, tank, answer.bundles, known, false);
      });

    const bringBack = (binding: SyncBinding, copy: SyncedCopy) =>
      Effect.gen(function* () {
        const { settings, tank } = yield* forApply(binding);
        const { answer, known } = yield* listed(settings, tank);
        const row = answer.bundles.find(
          ({ id, version, origin }) =>
            id === copy.id && version === copy.version && origin === copy.origin,
        );
        if (!row) return yield* changedMeanwhile();
        return yield* applyCopies(settings, tank, [row], known, true);
      });

    const listSynced = (binding: SyncBinding) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding, manageableFor);
        const { workspaceId } = settings.sessionSync;
        const tank = yield* tankOf(settings);
        const { bundles } = yield* tank.list();
        const here = bundles.filter((bundle) => bundle.workspaceId === workspaceId);
        yield* stored(history.arrive(settings, here));
        const { syncKey } = yield* stored(history.open);
        const ownPrints = yield* sealCall(() => syncKeyFingerprints(syncKey));
        const others = new Map<string, number>();
        for (const bundle of bundles) {
          if (bundle.workspaceId === workspaceId) continue;
          others.set(bundle.workspaceId, (others.get(bundle.workspaceId) ?? 0) + 1);
        }
        return {
          ...syncBinding(settings),
          sites: here.map((bundle) => ({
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

    // The site leaves the choice first, so whatever becomes of the request, "Sync now" does not bring
    // back what was taken away.
    const removeSynced = (binding: SyncBinding, { id, version, origin }: SyncedCopy) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding, manageableFor);
        const { workspaceId } = settings.sessionSync;
        const tank = yield* tankOf(settings);
        yield* stored(
          history.choose(settings, (origins) => origins.filter((chosen) => chosen !== origin)),
        );
        return yield* removeFromTank(binding, tank, workspaceId, { id, version, origin }).pipe(
          Effect.mapError(({ code, message }) =>
            syncError(code, failureSentence(message, "left_out")),
          ),
        );
      });

    const removeFromTank = (
      binding: SyncBinding,
      tank: TankSessionTransport,
      workspaceId: string,
      { id, version, origin }: SyncedCopy,
    ) =>
      Effect.gen(function* () {
        // An id says nothing about its workspace, and only this one may be touched.
        const look = tank
          .list({ workspaceId })
          .pipe(Effect.map(({ bundles }) => bundles.find((bundle) => bundle.origin === origin)));
        const found = yield* look;
        if (!found) return "absent" as const;
        // The user has not seen that one, so it stays.
        if (found.id !== id || found.version !== version) return "replaced" as const;
        // The list took a while, and the user may have switched meanwhile.
        yield* manageableFor(binding);
        // Tank compares the version in the removal itself. One that lacks this check may still remove
        // a copy that came after the list.
        const answer = yield* tank.remove(id, version).pipe(Effect.result);
        if (Result.isFailure(answer)) {
          const { code } = answer.failure;
          // That copy is gone, and another browser may have stored the site anew.
          if (code === "not_found") return (yield* look) ? "replaced" : "absent";
          if (code === "conflict") return "replaced" as const;
          return yield* answer.failure;
        }
        yield* settingsStore
          .pushActivity({ kind: "sync", message: "Removed 1 synced site from Tank" })
          .pipe(Effect.ignore);
        return "removed" as const;
      });

    const clearSynced = (binding: SyncBinding) =>
      Effect.gen(function* () {
        const settings = yield* connectedFor(binding, manageableFor);
        const { workspaceId } = settings.sessionSync;
        const tank = yield* tankOf(settings);
        yield* stored(history.choose(settings, () => []));
        const { deletedCount } = yield* tank
          .clear({ workspaceId })
          .pipe(
            Effect.mapError(({ code, message }) =>
              syncError(code, failureSentence(message, "all_left_out")),
            ),
          );
        // The versions stay: an old bundle played back later must still be passed over.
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

    return {
      discoverSites: (binding) => lock.withPermits(1)(discoverSites(binding)),
      pushSessions: (binding, choice) => lock.withPermits(1)(pushSessions(binding, choice)),
      applySessions: (binding) => lock.withPermits(1)(applySessions(binding)),
      bringBack: (binding, copy) => lock.withPermits(1)(bringBack(binding, copy)),
      listSynced: (binding) => lock.withPermits(1)(listSynced(binding)),
      removeSynced: (binding, copy) => lock.withPermits(1)(removeSynced(binding, copy)),
      clearSynced: (binding) => lock.withPermits(1)(clearSynced(binding)),
      chosenSites,
      forgetWorkspace: (workspaceId) => lock.withPermits(1)(forgetWorkspace(workspaceId)),
      receipts: () => readReceipts,
      getSyncKey: () =>
        lock
          .withPermits(1)(stored(history.open))
          .pipe(Effect.map(({ syncKey }) => syncKey)),
      setSyncKey: (syncKey) =>
        lock.withPermits(1)(
          isSyncKey(syncKey)
            ? // The history is made with the first key, or it would count as lost.
              stored(
                history.open.pipe(
                  Effect.andThen(storage.set({ [SYNC_KEY_STORAGE_KEY]: syncKey.trim() })),
                ),
              )
            : Effect.fail(syncError("invalid", "That is not a sync key.")),
        ),
    };
  }),
);

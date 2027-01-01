import { Effect, Option, Schema } from "effect";
import type { ChromeApiError } from "../contracts/errors.ts";
import type { ChromeStorage } from "../contracts/services.ts";
import { SYNC_HISTORY_KEY, SYNC_KEY_STORAGE_KEY } from "../contracts/session-sync.ts";
import { type ExtensionSettings, originOf } from "../contracts/settings.ts";
import type { TankSessionSummary } from "../contracts/tank-browser-sessions.ts";
import { createSyncKey, regularSyncKey } from "./session-seal.ts";

/** What earlier versions kept in place of the history. */
const EARLIER_KEYS = ["sessionSyncLedger", "sessionSyncChoices"] as const;

/**
 * All that this browser remembers of its syncs. It is one item, so it is there as a whole or not at
 * all, and it is made together with the sync key: with a key and without a history, it was lost.
 */
const SyncHistory = Schema.Struct({
  /** Random. It is sealed into each copy, so that a browser knows its own again. */
  browserId: Schema.String,
  /**
   * Where the last list was read: server, workspace and sign-in. Only there is `seen` up to date. Null
   * in a browser that never read one, and empty once a history was lost.
   */
  at: Schema.NullOr(Schema.String),
  /** The first list there passed something over, and the user has not been told yet. */
  untold: Schema.Boolean,
  /**
   * For each such place, the highest version of each site that this browser took, replaced or passed
   * over. The versions are Tank's own, and Tank uses none of them twice.
   */
  seen: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Number)),
  /** The sites that "Sync now" sends, for one server and sign-in. Its id is new once a site is taken out. */
  choice: Schema.Struct({
    id: Schema.String,
    executorUrl: Schema.String,
    credentialGeneration: Schema.Number,
    origins: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  }),
});
export type SyncHistory = typeof SyncHistory.Type;
const decodeHistory = Schema.decodeUnknownOption(SyncHistory);

type Seen = Readonly<Record<string, number>>;

/** Each new sign-in is another place, because it may be of another account. */
const placeOf = ({ executorUrl, credentialGeneration, sessionSync }: ExtensionSettings) =>
  JSON.stringify([originOf(executorUrl), sessionSync.workspaceId, credentialGeneration]);

const own = <T>(record: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

export const seenIn = (history: SyncHistory, settings: ExtensionSettings): Seen =>
  own(history.seen, placeOf(settings)) ?? {};

export const seenVersion = (seen: Seen, origin: string): number => own(seen, origin) ?? 0;

export const chosenIn = (
  history: SyncHistory | null,
  { executorUrl, credentialGeneration, sessionSync }: ExtensionSettings,
): readonly string[] =>
  history?.choice.executorUrl === executorUrl &&
  history.choice.credentialGeneration === credentialGeneration
    ? (own(history.choice.origins, sessionSync.workspaceId) ?? [])
    : [];

export const choiceIdOf = (history: SyncHistory | null): string => history?.choice.id ?? "";

/** Each of these reads what is stored and writes it whole, so only one may run at a time. */
export const makeSessionHistory = (storage: ChromeStorage["Service"], randomId: () => string) => {
  const readAll = storage.get([SYNC_KEY_STORAGE_KEY, SYNC_HISTORY_KEY]).pipe(
    Effect.map((all) => {
      const saved = all[SYNC_KEY_STORAGE_KEY];
      return {
        // An earlier version also took other spellings. Such a key still opens what it sealed.
        syncKey: typeof saved === "string" ? regularSyncKey(saved) : null,
        history: Option.getOrNull(decodeHistory(all[SYNC_HISTORY_KEY])),
      };
    }),
  );

  /** The sync key and the history. What is missing is made. */
  const open = Effect.gen(function* () {
    const stored = yield* readAll;
    if (stored.syncKey !== null && stored.history) {
      return { syncKey: stored.syncKey, history: stored.history };
    }
    const syncKey = stored.syncKey ?? createSyncKey();
    const history: SyncHistory = stored.history ?? {
      browserId: randomId(),
      at: stored.syncKey === null ? null : "",
      untold: false,
      seen: {},
      choice: { id: randomId(), executorUrl: "", credentialGeneration: 0, origins: {} },
    };
    yield* storage.set({
      ...(stored.syncKey === null ? { [SYNC_KEY_STORAGE_KEY]: syncKey } : {}),
      [SYNC_HISTORY_KEY]: history,
    });
    yield* storage.remove(EARLIER_KEYS).pipe(Effect.ignore);
    return { syncKey, history };
  });

  const read = readAll.pipe(Effect.map(({ history }) => history));

  const change = (next: (history: SyncHistory) => SyncHistory) =>
    Effect.gen(function* () {
      const { history } = yield* open;
      const changed = next(history);
      if (changed !== history) yield* storage.set({ [SYNC_HISTORY_KEY]: changed });
      return changed;
    });

  /** Remembers versions, and never a lower one than before. */
  const see = (settings: ExtensionSettings, versions: ReadonlyArray<readonly [string, number]>) =>
    change((history) => {
      const seen = seenIn(history, settings);
      const now = versions.map(
        ([origin, version]) => [origin, Math.max(version, seenVersion(seen, origin))] as const,
      );
      return {
        ...history,
        seen: { ...history.seen, [placeOf(settings)]: { ...seen, ...Object.fromEntries(now) } },
      };
    });

  /**
   * For each list that is read, before anything is done with it. The first one after a change of place
   * may be older than a sign-in here, also where this browser has been before: it may have taken and
   * sent elsewhere since, even to the same Tank under another address. Nothing tells, so all of it
   * counts as seen.
   */
  const arrive = (settings: ExtensionSettings, bundles: readonly TankSessionSummary[]) =>
    change((history) => {
      const at = placeOf(settings);
      if (history.at === at) return history;
      if (history.at === null) return { ...history, at };
      const before = seenIn(history, settings);
      const listed = bundles.map(
        ({ origin, version }) => [origin, Math.max(version, seenVersion(before, origin))] as const,
      );
      // An earlier sign-in never comes back, so its places go.
      const seen = Object.entries(history.seen).filter(([place]) =>
        place.endsWith(`,${settings.credentialGeneration}]`),
      );
      return {
        ...history,
        at,
        untold: bundles.length > 0,
        seen: { ...Object.fromEntries(seen), [at]: { ...before, ...Object.fromEntries(listed) } },
      };
    });

  /** The user hears of what was passed over, so it is not said again. */
  const told = change((history) => (history.untold ? { ...history, untold: false } : history));

  const choose = (
    settings: ExtensionSettings,
    next: (origins: readonly string[]) => readonly string[],
  ): Effect.Effect<SyncHistory, ChromeApiError> =>
    change((history) => {
      const { executorUrl, credentialGeneration, sessionSync } = settings;
      const { choice } = history;
      const before = chosenIn(history, settings);
      const after = next(before);
      if (JSON.stringify(after) === JSON.stringify(before)) return history;
      const same =
        choice.executorUrl === executorUrl && choice.credentialGeneration === credentialGeneration;
      const origins = { ...(same ? choice.origins : {}), [sessionSync.workspaceId]: after };
      // Only a site that was taken out must not go back with a review from before.
      const isLess = before.some((origin) => !after.includes(origin));
      const id = isLess ? randomId() : choice.id;
      return { ...history, choice: { id, executorUrl, credentialGeneration, origins } };
    });

  /** Forgets the choice in a workspace. Without a history there is none. */
  const forgetChoice = (workspaceId: string) =>
    Effect.gen(function* () {
      const history = yield* read;
      if (!history || !Object.hasOwn(history.choice.origins, workspaceId)) return;
      const { [workspaceId]: _gone, ...origins } = history.choice.origins;
      const choice = { ...history.choice, id: randomId(), origins };
      yield* storage.set({ [SYNC_HISTORY_KEY]: { ...history, choice } });
    });

  return { open, read, see, arrive, told, choose, forgetChoice } as const;
};

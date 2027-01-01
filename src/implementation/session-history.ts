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
  /** A history before this one was lost. */
  lost: Schema.Boolean,
  /**
   * For each server and workspace, the highest version of each site that this browser took, replaced
   * or was told to pass over. The versions are Tank's own, and Tank uses none of them twice.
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

/** One Tank has many spellings, and may have several addresses. Only the first is settled here. */
const placeOf = ({ executorUrl, sessionSync }: ExtensionSettings) =>
  JSON.stringify([originOf(executorUrl), sessionSync.workspaceId]);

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
      lost: stored.syncKey !== null,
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
   * The first list under an address or in a workspace, once this browser has a history of another one
   * or lost the one it had. What is listed may be older than a sign-in here, and nothing tells: it may
   * even be the same Tank under another address. So all of it counts as seen, and that is said once.
   */
  const baseline = (settings: ExtensionSettings, bundles: readonly TankSessionSummary[]) =>
    Effect.gen(function* () {
      const { history } = yield* open;
      const isFirst =
        !Object.hasOwn(history.seen, placeOf(settings)) &&
        (history.lost || Object.keys(history.seen).length > 0);
      if (!isFirst) return { known: history, isFirst };
      const versions = bundles.map(({ origin, version }) => [origin, version] as const);
      return { known: yield* see(settings, versions), isFirst };
    });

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

  return { open, read, see, baseline, choose, forgetChoice } as const;
};

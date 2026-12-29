import { Effect, Option, Schema } from "effect";
import { SYNC_RECEIPTS_KEY, SyncReceipt, type SyncReceipts } from "../contracts/session-sync.ts";
import { ChromeApiError } from "../contracts/errors.ts";
import { ChromeStorage } from "../contracts/services.ts";

const decodeReceipt = Schema.decodeUnknownOption(SyncReceipt);

/** What is stored, as it is. It fails when that can't be read or is no collection, so that nobody writes over it. */
const storedReceipts = Effect.gen(function* () {
  const storage = yield* ChromeStorage;
  const raw = (yield* storage.get(SYNC_RECEIPTS_KEY))[SYNC_RECEIPTS_KEY];
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return yield* new ChromeApiError({
      api: "storage.get",
      message: "The stored sync receipts are damaged.",
    });
  }
  return raw as Record<string, unknown>;
});

/** The last receipt of each workspace, to be shown. One that can't be read is left out. */
export const readSyncReceipts = storedReceipts.pipe(
  Effect.catch(() => Effect.succeed<Record<string, unknown>>({})),
  Effect.map(
    (stored) =>
      Object.fromEntries(
        Object.entries(stored).flatMap(([workspaceId, value]) => {
          const receipt = Option.getOrNull(decodeReceipt(value));
          return receipt?.workspaceId === workspaceId ? [[workspaceId, receipt] as const] : [];
        }),
      ) as SyncReceipts,
  ),
);

/** Replaces the receipt of one workspace, and leaves those of the others as they are. */
export const writeSyncReceipt = (receipt: SyncReceipt) =>
  Effect.gen(function* () {
    const storage = yield* ChromeStorage;
    const stored = yield* storedReceipts;
    yield* storage.set({ [SYNC_RECEIPTS_KEY]: { ...stored, [receipt.workspaceId]: receipt } });
  });

/** Once the workspace is cleared, "Synced 3 sites" would no longer be true. */
export const removeSyncReceipt = (workspaceId: string) =>
  Effect.gen(function* () {
    const storage = yield* ChromeStorage;
    const { [workspaceId]: _gone, ...others } = yield* storedReceipts;
    yield* storage.set({ [SYNC_RECEIPTS_KEY]: others });
  });

/** Never another workspace's receipt, and never something inherited by the object. */
export const receiptOf = (
  receipts: SyncReceipts | null | undefined,
  workspaceId: string,
): SyncReceipt | null =>
  receipts && Object.hasOwn(receipts, workspaceId) ? (receipts[workspaceId] ?? null) : null;

import { Effect, Option, Schema } from "effect";
import { SYNC_RECEIPTS_KEY, SyncReceipt, type SyncReceipts } from "../contracts/session-sync.ts";
import { ChromeStorage } from "../contracts/services.ts";

const decodeReceipt = Schema.decodeUnknownOption(SyncReceipt);

/** What is stored, as it is. It fails when it can't be read, so that nobody writes over it. */
const storedReceipts = Effect.gen(function* () {
  const storage = yield* ChromeStorage;
  const raw = (yield* storage.get(SYNC_RECEIPTS_KEY))[SYNC_RECEIPTS_KEY];
  return (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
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

/** Never another workspace's receipt, and never something inherited by the object. */
export const receiptOf = (
  receipts: SyncReceipts | null | undefined,
  workspaceId: string,
): SyncReceipt | null =>
  receipts && Object.hasOwn(receipts, workspaceId) ? (receipts[workspaceId] ?? null) : null;

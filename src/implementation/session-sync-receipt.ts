import { Effect, Option, Schema } from "effect";
import { SYNC_RECEIPTS_KEY, SyncReceipt, type SyncReceipts } from "../contracts/session-sync.ts";
import { ChromeStorage } from "../contracts/services.ts";

const decodeReceipt = Schema.decodeUnknownOption(SyncReceipt);

/** The last receipt of each workspace. One that can't be read is left out. */
export const readSyncReceipts = Effect.gen(function* () {
  const storage = yield* ChromeStorage;
  const stored = yield* storage
    .get(SYNC_RECEIPTS_KEY)
    .pipe(Effect.catch(() => Effect.succeed<Record<string, unknown>>({})));
  const raw = stored[SYNC_RECEIPTS_KEY];
  return Object.fromEntries(
    Object.entries(raw !== null && typeof raw === "object" ? raw : {}).flatMap(
      ([workspaceId, value]) => {
        const receipt = Option.getOrNull(decodeReceipt(value));
        return receipt?.workspaceId === workspaceId ? [[workspaceId, receipt] as const] : [];
      },
    ),
  ) as SyncReceipts;
});

/** Never another workspace's receipt, and never something inherited by the object. */
export const receiptOf = (
  receipts: SyncReceipts | null | undefined,
  workspaceId: string,
): SyncReceipt | null =>
  receipts && Object.hasOwn(receipts, workspaceId) ? (receipts[workspaceId] ?? null) : null;

import { Effect, Option, Schema } from "effect";
import { SYNC_RECEIPT_KEY, SyncReceipt } from "../contracts/session-sync.ts";
import { ChromeStorage } from "../contracts/services.ts";

const decodeReceipt = Schema.decodeUnknownOption(SyncReceipt);

export const readSyncReceipt = Effect.gen(function* () {
  const storage = yield* ChromeStorage;
  const stored = yield* storage
    .get(SYNC_RECEIPT_KEY)
    .pipe(Effect.catch(() => Effect.succeed<Record<string, unknown>>({})));
  return Option.getOrNull(decodeReceipt(stored[SYNC_RECEIPT_KEY]));
});

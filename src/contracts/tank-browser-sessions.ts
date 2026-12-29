/**
 * The wire of Tank's `/v1/computer/browser-sessions` (X69), after `client/contract/src/browser-sessions.ts`
 * of Tank. Every shape is closed: a field that is not named here makes an answer invalid.
 */
import { Schema } from "effect";
import { SESSION_BUNDLE_SCHEMA, type SealedSessionBundle } from "./session-sync.ts";

export const BROWSER_SESSIONS_PATH = "/v1/computer/browser-sessions";
export const BROWSER_SESSION_ID = /^bsess_[a-f0-9]{32}$/;
/** The most bytes of one ciphertext, decoded. */
export const MAX_CIPHERTEXT_BYTES = 512 * 1024;
export const MAX_TANK_BUNDLES = 200;
export const MAX_TANK_ORIGIN_CHARS = 256;
export const MAX_SOURCE_DEVICE_CHARS = 64;
const WIRE = { onExcessProperty: "error" } as const;

/** How many bytes this base64url (or padded base64) text encodes. Null: it is neither, or not canonical. */
export function base64ByteLength(text: string): number | null {
  const bare = text.replace(/={1,2}$/, "");
  const url = bare === text && /^[A-Za-z0-9_-]*$/.test(text);
  const padded = text.length % 4 === 0 && /^[A-Za-z0-9+/]*$/.test(bare);
  if (!url && !padded) return null;
  const rest = bare.length % 4;
  if (
    rest === 1 ||
    (rest === 2 && !/[AQgw]$/.test(bare)) ||
    (rest === 3 && !/[AEIMQUYcgkosw048]$/.test(bare))
  ) {
    return null;
  }
  return Math.floor((bare.length * 3) / 4);
}

const sealedBytes = (min: number, max: number) =>
  Schema.String.check(
    Schema.isMaxLength(Math.ceil(max / 3) * 4),
    Schema.makeFilter((text: string) => {
      const bytes = base64ByteLength(text);
      return bytes !== null && bytes >= min && bytes <= max;
    }),
  );

const isPageOrigin = (text: string): boolean => {
  try {
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === text;
  } catch {
    return false;
  }
};

/** Control characters, and those that change the direction of a text. */
const UNPRINTABLE =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;

const Uint = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const Version = Uint.check(Schema.isGreaterThanOrEqualTo(1));
const Id = Schema.String.check(Schema.isPattern(BROWSER_SESSION_ID));
/** Desk names its workspaces with UUIDs. */
export const TANK_WORKSPACE_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const WorkspaceId = Schema.String.check(Schema.isPattern(TANK_WORKSPACE_ID));
const Origin = Schema.String.check(
  Schema.isMaxLength(MAX_TANK_ORIGIN_CHARS),
  Schema.makeFilter(isPageOrigin),
);
const SourceDevice = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_SOURCE_DEVICE_CHARS),
  Schema.makeFilter((text: string) => !/\p{Cs}/u.test(text) && !UNPRINTABLE.test(text)),
);

export const TankSessionEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  workspaceId: WorkspaceId,
  origin: Origin,
  alg: Schema.Literal("AES-256-GCM"),
  kdf: Schema.Literal("HKDF-SHA-256"),
  saltB64: sealedBytes(16, 32),
  ivB64: sealedBytes(12, 12),
  ciphertextB64: sealedBytes(16, MAX_CIPHERTEXT_BYTES),
  bundleVersion: Schema.optionalKey(Version),
  keyId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^sk1_[a-f0-9]{32}$/))),
  digest: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/))),
}).check(
  Schema.makeFilter(
    (envelope: {
      readonly bundleVersion?: number;
      readonly keyId?: string;
      readonly digest?: string;
    }) => {
      const { bundleVersion, keyId, digest } = envelope;
      const given = [bundleVersion, keyId, digest].filter((field) => field !== undefined).length;
      return given === 0 || given === 3;
    },
  ),
);
export type TankSessionEnvelope = typeof TankSessionEnvelope.Type;

/** The texts stay as they are, because the digest covers them. */
export const envelopeOfSealed = (sealed: SealedSessionBundle): TankSessionEnvelope => ({
  v: 1,
  workspaceId: sealed.workspaceId,
  origin: sealed.origin,
  alg: "AES-256-GCM",
  kdf: "HKDF-SHA-256",
  saltB64: sealed.salt,
  ivB64: sealed.iv,
  ciphertextB64: sealed.ciphertext,
  bundleVersion: sealed.bundleVersion,
  keyId: sealed.keyId,
  digest: sealed.digest,
});

/** Null for an envelope of another kind of sender, which nobody here can open. */
export function sealedOfEnvelope(envelope: TankSessionEnvelope): SealedSessionBundle | null {
  const { workspaceId, origin, bundleVersion, keyId, digest } = envelope;
  if (bundleVersion === undefined || keyId === undefined || digest === undefined) return null;
  return {
    schema: SESSION_BUNDLE_SCHEMA,
    workspaceId,
    origin,
    bundleVersion,
    keyId,
    salt: envelope.saltB64,
    iv: envelope.ivB64,
    ciphertext: envelope.ciphertextB64,
    digest,
  };
}

const SENDER_FIELDS = {
  /** SHA-256 of the sync key's text, so that a wrong key is seen before anything is opened. */
  keyFingerprint: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
  sourceDevice: Schema.optionalKey(SourceDevice),
  /** What the sender says about its own hardware. Nobody checks it. */
  hardwarePosture: Schema.optionalKey(Schema.Literals(["verified", "simulated", "local"])),
} as const;

export const TankSessionPut = Schema.Struct({
  envelope: TankSessionEnvelope,
  ...SENDER_FIELDS,
  /** The version that this one replaces. 0: there must be none yet. Omitted: the last writer wins. */
  expectedVersion: Schema.optionalKey(Uint),
});
export type TankSessionPut = typeof TankSessionPut.Type;

export const TankSessionListFilter = Schema.Struct({
  workspaceId: Schema.optionalKey(WorkspaceId),
  origin: Schema.optionalKey(Origin),
});
export type TankSessionListFilter = typeof TankSessionListFilter.Type;

/** Exactly one of the two. There is no form that deletes everything by accident. */
export const TankSessionClearFilter = Schema.Union([
  Schema.Struct({ workspaceId: WorkspaceId }),
  Schema.Struct({ all: Schema.Literal(true) }),
]);
export type TankSessionClearFilter = typeof TankSessionClearFilter.Type;

const POSTURE_FIELDS = {
  simulated: Schema.Boolean,
  confidentialVm: Schema.Boolean,
  verified: Schema.Boolean,
  verifiedConfidential: Schema.Boolean,
} as const;
/** What a Tank says about its own hardware. */
export type TankPosture = {
  readonly [K in keyof typeof POSTURE_FIELDS]: boolean;
};
/** A simulated Tank never reads as verified, and the sum never says more than its parts. */
const honestPosture = Schema.makeFilter(
  (tank: TankPosture) =>
    !(tank.simulated && (tank.verified || tank.confidentialVm || tank.verifiedConfidential)) &&
    (!tank.verifiedConfidential || (tank.verified && tank.confidentialVm)),
);

const SUMMARY_FIELDS = {
  id: Id,
  workspaceId: WorkspaceId,
  origin: Origin,
  /** Tank counts it, one more with each PUT. It is not the `bundleVersion` inside the seal. */
  version: Version,
  createdAt: Uint,
  updatedAt: Uint,
  /** The bytes of the ciphertext, decoded. */
  byteLength: Uint.check(Schema.isBetween({ minimum: 16, maximum: MAX_CIPHERTEXT_BYTES })),
  ...SENDER_FIELDS,
} as const;
const orderedTimes = Schema.makeFilter(
  (summary: { readonly createdAt: number; readonly updatedAt: number }) =>
    summary.updatedAt >= summary.createdAt,
);

export const TankSessionSummary = Schema.Struct(SUMMARY_FIELDS).check(orderedTimes);
export type TankSessionSummary = typeof TankSessionSummary.Type;

export const TankSessionRecord = Schema.Struct({
  ...SUMMARY_FIELDS,
  envelope: TankSessionEnvelope,
}).check(
  orderedTimes,
  Schema.makeFilter(
    (record: {
      readonly workspaceId: string;
      readonly origin: string;
      readonly byteLength: number;
      readonly envelope: TankSessionEnvelope;
    }) =>
      record.envelope.workspaceId === record.workspaceId &&
      record.envelope.origin === record.origin &&
      base64ByteLength(record.envelope.ciphertextB64) === record.byteLength,
  ),
);
export type TankSessionRecord = typeof TankSessionRecord.Type;

export const TankSessionListAnswer = Schema.Struct({
  ...POSTURE_FIELDS,
  bundles: Schema.Array(TankSessionSummary).check(Schema.isMaxLength(MAX_TANK_BUNDLES)),
  count: Uint,
  limit: Uint,
}).check(
  honestPosture,
  Schema.makeFilter(
    (answer: {
      readonly bundles: readonly unknown[];
      readonly count: number;
      readonly limit: number;
    }) => answer.count === answer.bundles.length && answer.count <= answer.limit,
  ),
);
export type TankSessionListAnswer = typeof TankSessionListAnswer.Type;

export const TankSessionGetAnswer = Schema.Struct({
  ...POSTURE_FIELDS,
  bundle: TankSessionRecord,
}).check(honestPosture);
export type TankSessionGetAnswer = typeof TankSessionGetAnswer.Type;

export const TankSessionPutAnswer = Schema.Struct({
  ...POSTURE_FIELDS,
  bundle: TankSessionSummary,
}).check(honestPosture);
export type TankSessionPutAnswer = typeof TankSessionPutAnswer.Type;

export const TankSessionRemoveAnswer = Schema.Struct({
  ...POSTURE_FIELDS,
  deleted: Schema.Literal(true),
  id: Id,
}).check(honestPosture);
export type TankSessionRemoveAnswer = typeof TankSessionRemoveAnswer.Type;

export const TankSessionClearAnswer = Schema.Struct({
  ...POSTURE_FIELDS,
  deletedCount: Uint,
}).check(honestPosture);
export type TankSessionClearAnswer = typeof TankSessionClearAnswer.Type;

/** Decoders for the wire. None says why it refused: the reason could quote what was given. */
export const decodeTank = {
  put: Schema.decodeUnknownOption(TankSessionPut, WIRE),
  listFilter: Schema.decodeUnknownOption(TankSessionListFilter, WIRE),
  clearFilter: Schema.decodeUnknownOption(TankSessionClearFilter, WIRE),
  listAnswer: Schema.decodeUnknownOption(TankSessionListAnswer, WIRE),
  getAnswer: Schema.decodeUnknownOption(TankSessionGetAnswer, WIRE),
  putAnswer: Schema.decodeUnknownOption(TankSessionPutAnswer, WIRE),
  removeAnswer: Schema.decodeUnknownOption(TankSessionRemoveAnswer, WIRE),
  clearAnswer: Schema.decodeUnknownOption(TankSessionClearAnswer, WIRE),
} as const;

/** A label that Tank takes, or null when nothing of it is left. */
export function sourceDeviceLabel(text: string): string | null {
  const printable = [...text].filter((char) => !UNPRINTABLE.test(char) && !/\p{Cs}/u.test(char));
  let label = "";
  for (const char of printable.join("").trim()) {
    if (label.length + char.length > MAX_SOURCE_DEVICE_CHARS) break;
    label += char;
  }
  return label.trim() || null;
}

import { Schema } from "effect";

export const SESSION_BUNDLE_SCHEMA = "tank/session-bundle/v1";
export const SYNC_KEY_STORAGE_KEY = "sessionSyncKey";
export const SYNC_LEDGER_KEY = "sessionSyncLedger";
/** One receipt per workspace. */
export const SYNC_RECEIPTS_KEY = "sessionSyncReceipts";

/** Where a synced session may be used, and the browser kind Desk and Tank know it by. */
export const SYNC_SURFACES = {
  browserTee: "browser-tee",
  desktop: "desktop-browser",
  wasmBrowser: "wasm-browser",
  homeCvm: "cvm-local",
} as const;
export type SyncTargetKey = keyof typeof SYNC_SURFACES;
export const SYNC_TARGET_KEYS = Object.keys(SYNC_SURFACES) as readonly SyncTargetKey[];

export const SyncSurface = Schema.Literals([
  "browser-tee",
  "desktop-browser",
  "wasm-browser",
  "cvm-local",
]);
export type SyncSurface = typeof SyncSurface.Type;

export const SyncWhat = Schema.Struct({
  cookiesAndAuth: Schema.Boolean,
  openTabs: Schema.Boolean,
  siteStorage: Schema.Boolean,
  /** Database names and versions only. Their contents are never read. */
  indexedDb: Schema.Boolean,
});
export type SyncWhat = typeof SyncWhat.Type;

export const SyncTargets = Schema.Struct({
  browserTee: Schema.Boolean,
  desktop: Schema.Boolean,
  wasmBrowser: Schema.Boolean,
  homeCvm: Schema.Boolean,
});
export type SyncTargets = typeof SyncTargets.Type;

export const SyncWorkspace = Schema.Struct({
  id: Schema.String,
  /** Empty: every site that is not excluded. */
  allowedDomains: Schema.Array(Schema.String),
});
export type SyncWorkspace = typeof SyncWorkspace.Type;

/** Why a stored policy could not be used as it is. Sync stays off until the user picks a workspace. */
export const SyncPolicyProblem = Schema.Literals(["malformed_policy", "unknown_workspace"]);
export type SyncPolicyProblem = typeof SyncPolicyProblem.Type;

export const SessionSyncPolicy = Schema.Struct({
  enabled: Schema.Boolean,
  what: SyncWhat,
  targets: SyncTargets,
  /** Send only to a Tank that says it runs on verified confidential hardware. */
  requireVerifiedHardware: Schema.Boolean,
  /** Empty while `problem` is set. */
  workspaceId: Schema.String,
  workspaces: Schema.Array(SyncWorkspace),
  excludedDomains: Schema.Array(Schema.String),
  problem: Schema.optionalKey(SyncPolicyProblem),
});
export type SessionSyncPolicy = typeof SessionSyncPolicy.Type;

const DomainChange = Schema.Struct({
  add: Schema.optionalKey(Schema.Array(Schema.String)),
  remove: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type DomainChange = typeof DomainChange.Type;

/** Says only what changes, so that it can't undo a change made elsewhere in the meantime. */
export const SessionSyncPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  what: Schema.optionalKey(
    Schema.Struct({
      cookiesAndAuth: Schema.optionalKey(Schema.Boolean),
      openTabs: Schema.optionalKey(Schema.Boolean),
      siteStorage: Schema.optionalKey(Schema.Boolean),
      indexedDb: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  targets: Schema.optionalKey(
    Schema.Struct({
      browserTee: Schema.optionalKey(Schema.Boolean),
      desktop: Schema.optionalKey(Schema.Boolean),
      wasmBrowser: Schema.optionalKey(Schema.Boolean),
      homeCvm: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  requireVerifiedHardware: Schema.optionalKey(Schema.Boolean),
  workspaceId: Schema.optionalKey(Schema.String),
  allowedDomains: Schema.optionalKey(
    Schema.Struct({ workspaceId: Schema.String, ...DomainChange.fields }),
  ),
  excludedDomains: Schema.optionalKey(DomainChange),
});
export type SessionSyncPatch = typeof SessionSyncPatch.Type;

/** What the user was looking at when they pressed a button. The background refuses any other. */
export const SyncBinding = Schema.Struct({
  /** The server that sessions go to and come from. */
  executorUrl: Schema.String,
  /** Grows with every other sign-in or key. It tells nothing about the credential itself. */
  credentialGeneration: Schema.Number,
  workspaceId: Schema.String,
  policyRevision: Schema.String,
});
export type SyncBinding = typeof SyncBinding.Type;

/** Money, passwords, health and tax. Excluded until the user removes them. */
export const SENSITIVE_DOMAINS: readonly string[] = Object.freeze([
  "chase.com",
  "bankofamerica.com",
  "wellsfargo.com",
  "citi.com",
  "capitalone.com",
  "usbank.com",
  "americanexpress.com",
  "schwab.com",
  "fidelity.com",
  "vanguard.com",
  "robinhood.com",
  "paypal.com",
  "venmo.com",
  "wise.com",
  "revolut.com",
  "hsbc.com",
  "barclays.co.uk",
  "coinbase.com",
  "binance.com",
  "kraken.com",
  "gemini.com",
  "blockchain.com",
  "crypto.com",
  "metamask.io",
  "1password.com",
  "bitwarden.com",
  "lastpass.com",
  "dashlane.com",
  "healthcare.gov",
  "irs.gov",
]);

export const SESSION_SYNC_DEFAULTS: SessionSyncPolicy = Object.freeze({
  enabled: true,
  what: { cookiesAndAuth: true, openTabs: true, siteStorage: true, indexedDb: false },
  targets: { browserTee: true, desktop: true, wasmBrowser: true, homeCvm: false },
  // The user's own browsers count as much as a Browser-TEE, so nothing asks for one by default.
  requireVerifiedHardware: false,
  workspaceId: "default",
  workspaces: [
    { id: "default", allowedDomains: [] },
    { id: "personal", allowedDomains: [] },
    { id: "work", allowedDomains: [] },
  ],
  excludedDomains: SENSITIVE_DOMAINS,
});

export const PortableCookie = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  domain: Schema.String,
  hostOnly: Schema.Boolean,
  path: Schema.String,
  expires: Schema.NullOr(Schema.Number),
  httpOnly: Schema.Boolean,
  secure: Schema.Boolean,
  sameSite: Schema.Literals(["Strict", "Lax", "None", "Unspecified"]),
});
export type PortableCookie = typeof PortableCookie.Type;

const StringRecord = Schema.Record(Schema.String, Schema.String);

/** What is sealed. It exists in the clear only in memory, here and in the browser that opens it. */
export const SessionBundle = Schema.Struct({
  schema: Schema.Literal(SESSION_BUNDLE_SCHEMA),
  workspaceId: Schema.String,
  origin: Schema.String,
  capturedAt: Schema.Number,
  cookies: Schema.Array(PortableCookie),
  localStorage: StringRecord,
  sessionStorage: StringRecord,
  openTabs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ url: Schema.String, title: Schema.String })),
  ),
  indexedDb: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.Number })),
  ),
});
export type SessionBundle = typeof SessionBundle.Type;

/** The most that one sealed bundle may take as JSON, in both directions. */
export const MAX_BUNDLE_BYTES = 900_000;
const shortText = (max: number) => Schema.String.check(Schema.isMaxLength(max));

/** What leaves Chrome. The header is readable by the server and authenticated by the seal. */
export const SealedSessionBundle = Schema.Struct({
  schema: Schema.Literal(SESSION_BUNDLE_SCHEMA),
  workspaceId: shortText(64),
  origin: shortText(2_048),
  /** Grows with every new state of this origin, so an old one can't be played back. */
  bundleVersion: Schema.Number,
  keyId: shortText(128),
  salt: shortText(128),
  iv: shortText(128),
  ciphertext: shortText(MAX_BUNDLE_BYTES),
  digest: shortText(128),
});
export type SealedSessionBundle = typeof SealedSessionBundle.Type;

/** Counts and digests only: no site names, no values. */
export const SyncReceipt = Schema.Struct({
  direction: Schema.Literals(["push", "apply"]),
  workspaceId: Schema.String,
  /** Sites that were sent, or restored in full. */
  origins: Schema.Number,
  /** Restored in part, or with data that Chrome can't take back. They are offered again. */
  partial: Schema.Number,
  /** Waiting for a tab of the site. They are offered again. */
  deferred: Schema.Number,
  /** Left out on purpose: excluded, not newer, or with nothing in them to sync. */
  skipped: Schema.Number,
  /** Could not be opened or restored, or too large to send. */
  failed: Schema.Number,
  /** Not sent, because another browser changed them in Tank meanwhile. */
  conflicts: Schema.optionalKey(Schema.Number),
  /** Not sent, because Tank or the workspace is full. */
  overLimit: Schema.optionalKey(Schema.Number),
  digest: Schema.String,
  at: Schema.Number,
  targets: Schema.Array(SyncSurface),
});
export type SyncReceipt = typeof SyncReceipt.Type;

export const SyncReceipts = Schema.Record(Schema.String, SyncReceipt);
export type SyncReceipts = typeof SyncReceipts.Type;

export const SyncSite = Schema.Struct({
  origin: Schema.String,
  host: Schema.String,
  /** It has a cookie that looks like a sign-in. A guess, used only to help choosing. */
  signedIn: Schema.Boolean,
  /** Site storage can only be read from an open tab. */
  open: Schema.Boolean,
});
export type SyncSite = typeof SyncSite.Type;

/** The sites found, and the policy they were found under. */
export interface SyncDiscovery extends SyncBinding {
  readonly sites: readonly SyncSite[];
}

export const SyncErrorCode = Schema.Literals([
  "paused",
  "excluded",
  "not_connected",
  "unreachable",
  "forbidden",
  "conflict",
  "not_found",
  "limit",
  "unsupported",
  "no_target",
  "wrong_key",
  "wrong_workspace",
  "tampered",
  "stale",
  "changed",
  "invalid",
  "invalid_bundle",
  "invalid_response",
  "no_cookie_access",
  "cookie_failed",
  "storage_failed",
  "deferred",
  "nothing_to_restore",
  "too_large",
  "failed",
]);
export type SyncErrorCode = typeof SyncErrorCode.Type;

/** Its messages are fixed sentences. They never quote a cookie, a stored value or a key. */
export class SessionSyncError extends Schema.TaggedError<SessionSyncError>()("SessionSyncError", {
  code: SyncErrorCode,
  message: Schema.String,
}) {}

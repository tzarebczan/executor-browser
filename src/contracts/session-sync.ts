import { Schema } from "effect";

export const SESSION_BUNDLE_SCHEMA = "tank/session-bundle/v1";
export const SESSION_PUSH_SCHEMA = "tank/session-push/v1";
export const SESSION_SYNC_PATH = "/api/browser-bridge/session-sync";
export const SYNC_KEY_STORAGE_KEY = "sessionSyncKey";
export const SYNC_LEDGER_KEY = "sessionSyncLedger";
export const SYNC_RECEIPT_KEY = "sessionSyncReceipt";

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

export const SessionSyncPolicy = Schema.Struct({
  enabled: Schema.Boolean,
  what: SyncWhat,
  targets: SyncTargets,
  requireVerifiedHardware: Schema.Boolean,
  workspaceId: Schema.String,
  workspaces: Schema.Array(SyncWorkspace),
  excludedDomains: Schema.Array(Schema.String),
});
export type SessionSyncPolicy = typeof SessionSyncPolicy.Type;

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
  requireVerifiedHardware: true,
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

/** What leaves Chrome. The header is readable by the server and authenticated by the seal. */
export const SealedSessionBundle = Schema.Struct({
  schema: Schema.Literal(SESSION_BUNDLE_SCHEMA),
  workspaceId: Schema.String,
  origin: Schema.String,
  /** Grows with every new state of this origin, so an old one can't be played back. */
  bundleVersion: Schema.Number,
  keyId: Schema.String,
  salt: Schema.String,
  iv: Schema.String,
  ciphertext: Schema.String,
  digest: Schema.String,
});
export type SealedSessionBundle = typeof SealedSessionBundle.Type;

export const SyncTargetReport = Schema.Struct({
  surface: SyncSurface,
  posture: Schema.Literals(["verified", "simulated", "unverified", "not-confidential"]),
});
export type SyncTargetReport = typeof SyncTargetReport.Type;

/** Counts and digests only: no site names, no values. */
export const SyncReceipt = Schema.Struct({
  direction: Schema.Literals(["push", "apply"]),
  workspaceId: Schema.String,
  origins: Schema.Number,
  skipped: Schema.Number,
  digest: Schema.String,
  at: Schema.Number,
  targets: Schema.Array(SyncSurface),
});
export type SyncReceipt = typeof SyncReceipt.Type;

export const SyncSite = Schema.Struct({
  origin: Schema.String,
  host: Schema.String,
  /** It has a cookie that looks like a sign-in. A guess, used only to preselect. */
  signedIn: Schema.Boolean,
  /** Site storage can only be read from an open tab. */
  open: Schema.Boolean,
});
export type SyncSite = typeof SyncSite.Type;

export const SyncErrorCode = Schema.Literals([
  "paused",
  "excluded",
  "not_connected",
  "unsupported",
  "no_target",
  "wrong_key",
  "wrong_workspace",
  "tampered",
  "stale",
  "changed",
  "invalid",
  "failed",
]);
export type SyncErrorCode = typeof SyncErrorCode.Type;

/** Its messages are fixed sentences. They never quote a cookie, a stored value or a key. */
export class SessionSyncError extends Schema.TaggedError<SessionSyncError>()("SessionSyncError", {
  code: SyncErrorCode,
  message: Schema.String,
}) {}

import { Schema } from "effect";

export const SESSION_BUNDLE_SCHEMA = "tank/session-bundle/v1";
export const SYNC_KEY_STORAGE_KEY = "sessionSyncKey";
/** What this browser remembers of its syncs, with the sites that "Sync now" sends again. */
export const SYNC_HISTORY_KEY = "sessionSyncHistory";
/** One receipt per workspace. */
export const SYNC_RECEIPTS_KEY = "sessionSyncReceipts";

export const SyncWhat = Schema.Struct({
  cookiesAndAuth: Schema.Boolean,
  openTabs: Schema.Boolean,
  siteStorage: Schema.Boolean,
  /** Database names and versions only. Their contents are never read. */
  indexedDb: Schema.Boolean,
});
export type SyncWhat = typeof SyncWhat.Type;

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
  /**
   * What is sent is shared by the whole Tank workspace: every browser with the sync key and access to
   * this Tank can open it. False: the user once chose single places, which Tank can't enforce, and has
   * not agreed to this yet. Nothing is sent until then.
   */
  sharedAccessConfirmed: Schema.Boolean,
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
  sharedAccessConfirmed: Schema.optionalKey(Schema.Literal(true)),
  requireVerifiedHardware: Schema.optionalKey(Schema.Boolean),
  workspaceId: Schema.optionalKey(Schema.String),
  allowedDomains: Schema.optionalKey(
    Schema.Struct({ workspaceId: Schema.String, ...DomainChange.fields }),
  ),
  excludedDomains: Schema.optionalKey(DomainChange),
  /** Only a valid workspace ID changes the selection. */
  addWorkspace: Schema.optionalKey(Schema.String),
  /** Forgets the workspace here. What Tank has for it stays there. */
  removeWorkspace: Schema.optionalKey(Schema.String),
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
  // Nobody chose single places here, and the panel says who can open what before anything is sent.
  sharedAccessConfirmed: true,
  // The user can choose to require a browser on verified hardware.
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
  /** The random id of the browser that sealed it. Other senders may give none. */
  browserId: Schema.optionalKey(Schema.String),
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
  /**
   * The version in Tank that it replaces, plus one, so it is the version that Tank gives it. Only the
   * first copy of a site is sealed as 1 and may get another one.
   */
  bundleVersion: Schema.Number,
  keyId: shortText(128),
  salt: shortText(128),
  iv: shortText(128),
  ciphertext: shortText(MAX_BUNDLE_BYTES),
  digest: shortText(128),
});
export type SealedSessionBundle = typeof SealedSessionBundle.Type;

/** Counts, digests and a fixed sentence only: no site names, no values. */
export const SyncReceipt = Schema.Struct({
  direction: Schema.Literals(["push", "apply"]),
  workspaceId: Schema.String,
  /** Sites that Tank took into the shared workspace, or that were restored in full. */
  origins: Schema.Number,
  /** Restored in part, or with data that Chrome can't take back. Only "Bring back" tries again. */
  partial: Schema.Number,
  /** Waiting for a tab of the site. They are offered again. */
  deferred: Schema.Number,
  /** Left out on purpose: excluded, not newer, or with nothing in them to sync. */
  skipped: Schema.Number,
  /** Could not be opened or restored. */
  failed: Schema.Number,
  /** Not sent, because the site holds more than Tank takes. */
  tooLarge: Schema.optionalKey(Schema.Number),
  /** Not known to be sent, because no clear answer came, or not reached, because the sync ended. */
  interrupted: Schema.optionalKey(Schema.Number),
  /** Not sent, because what Tank has for the site does not open with the sync key used here. */
  unopened: Schema.optionalKey(Schema.Number),
  /** Not sent, because another browser changed them in Tank meanwhile. */
  conflicts: Schema.optionalKey(Schema.Number),
  /** Not sent, because Tank or the workspace is full. */
  overLimit: Schema.optionalKey(Schema.Number),
  /** Why the first site that failed did, in its own words, with the way out. */
  reason: Schema.optionalKey(Schema.String),
  digest: Schema.String,
  at: Schema.Number,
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

/**
 * The sites to send. `choiceId` names the choice that was on screen: a site that was taken out
 * meanwhile must not go back to Tank.
 */
export const SyncChoice = Schema.Struct({
  origins: Schema.Array(Schema.String),
  choiceId: Schema.String,
});
export type SyncChoice = typeof SyncChoice.Type;

/** The sites found, and the policy they were found under. */
export interface SyncDiscovery extends SyncBinding, Pick<SyncChoice, "choiceId"> {
  readonly sites: readonly SyncSite[];
}

/** One site as Tank has it, without what was sealed. */
export const SyncedSite = Schema.Struct({
  id: Schema.String,
  version: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  origin: Schema.String,
  host: Schema.String,
  updatedAt: Schema.Number,
  bytes: Schema.Number,
  /** The browser that sent it, in its own words. */
  from: Schema.NullOr(Schema.String),
  /** False: it was sealed with another sync key, so it does not open here. */
  ownKey: Schema.Boolean,
});
export type SyncedSite = typeof SyncedSite.Type;

export interface SyncedSites extends SyncBinding {
  readonly sites: readonly SyncedSite[];
  /** Other workspaces with saved sessions. */
  readonly otherWorkspaces: ReadonlyArray<{ readonly id: string; readonly count: number }>;
}

/** What a button in the list is about: this copy, and no other one of the site. */
export type SyncedCopy = Pick<SyncedSite, "id" | "version" | "origin">;

/** "replaced": the site was synced again meanwhile, so a copy that the user has not seen is in Tank. */
export type RemovalOutcome = "removed" | "absent" | "replaced";

export const SyncErrorCode = Schema.Literals([
  "paused",
  "excluded",
  "not_connected",
  "unreachable",
  /** Tank answered, but it, or what it stores in, does not work now. That is about no single site. */
  "store_unavailable",
  "forbidden",
  "conflict",
  "not_found",
  "limit",
  "unsupported",
  "unconfirmed_access",
  "unverified_hardware",
  "unopened",
  "wrong_key",
  "wrong_workspace",
  "tampered",
  "stale",
  /** The first list after a change of place passed something over, and nothing tells what is newer. */
  "history_lost",
  /** A copy counts as taken and is not back, whatever the reason. Only "Bring back" takes it again. */
  "cut_off",
  /** The version sealed in a copy is not the one that Tank shows it under. */
  "wrong_version",
  "unconfirmed",
  "changed",
  "choice_changed",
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

/** A change of the policy that would not be made, with the reason in words for the user. */
export class PolicyPatchRefused extends Schema.TaggedError<PolicyPatchRefused>()(
  "PolicyPatchRefused",
  { message: Schema.String },
) {}

/** Its messages are fixed sentences. They never quote a cookie, a stored value or a key. */
export class SessionSyncError extends Schema.TaggedError<SessionSyncError>()("SessionSyncError", {
  code: SyncErrorCode,
  message: Schema.String,
}) {}

/** What was already done when something failed. It decides the one way out. */
export type DoneBefore =
  | "nothing"
  /** Requests went out, and it is not known what Tank has. */
  | "unconfirmed"
  /** The copy is counted as taken, and Chrome has nothing of it, or a part. */
  | "counted"
  | "part"
  /** One site, or all of them, left "Sync now" before Tank was asked. */
  | "left_out"
  | "all_left_out";

/** The one place that says a failure: how many sites, the first reason in its own words, the way out. */
export function failureSentence(reason: string, done: DoneBefore, sites = 1): string {
  const count = `${sites} site${sites === 1 ? "" : "s"}`;
  const first = sites > 1 ? `The first one: ${reason}` : reason;
  switch (done) {
    case "nothing":
      return reason;
    case "unconfirmed":
      return `Not confirmed: ${count}. ${first} The list shows what arrived. Sync now sends the rest again.`;
    case "counted":
      return `${reason} Press Bring back in the list.`;
    case "part":
      return `${reason} Only a part came back. Press Bring back in the list.`;
    case "left_out":
      return `Not confirmed. ${reason} Sync now leaves this site out, and the list shows whether it is still in Tank.`;
    case "all_left_out":
      return `Not confirmed. ${reason} Sync now sends nothing until you choose sites again, and the list shows what is still in Tank.`;
  }
}

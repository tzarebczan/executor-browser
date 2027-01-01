import { Schema } from "effect";
import {
  AccessAdvertisement,
  AccessMode,
  CdpMode,
  ControlSession,
  FullAccessMode,
} from "./access.ts";
import { ActivityEntry } from "./activity.ts";
import {
  ChannelStatus,
  ControlledTab,
  CredentialCheckResult,
  DetectResult,
  DeviceSignInState,
  OAuthDiscovery,
  ProbeResult,
} from "./protocol.ts";
import {
  SessionSyncPatch,
  SyncBinding,
  SyncChoice,
  SyncReceipts,
  SyncedSite,
  type RemovalOutcome,
  type SyncDiscovery,
  type SyncErrorCode,
  type SyncReceipt,
  type SyncedSites,
} from "./session-sync.ts";
import { RedactedSettings } from "./settings.ts";

export const ActiveTabState = Schema.Struct({
  id: Schema.Number,
  url: Schema.String,
  title: Schema.String,
  inGroup: Schema.Boolean,
  canAdd: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});
export type ActiveTabState = typeof ActiveTabState.Type;

export const ExtensionStatus = Schema.Struct({
  settings: RedactedSettings,
  executor: ProbeResult,
  oauth: OAuthDiscovery,
  deviceSignIn: Schema.NullOr(DeviceSignInState),
  channel: ChannelStatus,
  driveReady: Schema.Boolean,
  access: AccessAdvertisement,
  controlSession: Schema.NullOr(ControlSession),
  tabs: Schema.Array(ControlledTab),
  activeTab: Schema.optionalKey(Schema.NullOr(ActiveTabState)),
  activity: Schema.Array(ActivityEntry),
  receiptsByWorkspace: Schema.optionalKey(SyncReceipts),
  /** What "Sync now" would send again in the workspace in use. */
  chosenSites: Schema.optionalKey(SyncChoice),
  manifestVersion: Schema.String,
  /** Why the last change of the pause does not hold as it should. */
  pauseProblem: Schema.optionalKey(Schema.String),
});
export type ExtensionStatus = typeof ExtensionStatus.Type;

const SettingsPatchSchema = Schema.Struct({
  groupTitle: Schema.optionalKey(Schema.String),
  groupColor: Schema.optionalKey(Schema.String),
  connectionLabel: Schema.optionalKey(Schema.String),
  accessMode: Schema.optionalKey(AccessMode),
  allowedHosts: Schema.optionalKey(Schema.Array(Schema.String)),
  advancedMode: Schema.optionalKey(Schema.Boolean),
  cdpMode: Schema.optionalKey(CdpMode),
  fullAccess: Schema.optionalKey(FullAccessMode),
  sessionMinutes: Schema.optionalKey(Schema.Number),
  allowSensitiveScreenshots: Schema.optionalKey(Schema.Boolean),
});

/** The copy that a button in the list is about. */
const { id, version, origin } = SyncedSite.fields;
const COPY_FIELDS = { id, version, origin };

export const RuntimeRequest = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("GetStatus") }),
  Schema.Struct({
    _tag: Schema.Literal("SaveSettings"),
    settings: SettingsPatchSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("SaveSecrets"),
    executorUrl: Schema.optionalKey(Schema.String),
    executorApiKey: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ _tag: Schema.Literal("DisconnectExecutor") }),
  Schema.Struct({
    _tag: Schema.Literal("DetectExecutor"),
    candidates: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    _tag: Schema.Literal("ProbeExecutor"),
    url: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    _tag: Schema.Literal("DiscoverOAuth"),
    url: Schema.String,
  }),
  Schema.Struct({
    _tag: Schema.Literal("StartDeviceSignIn"),
    executorUrl: Schema.String,
  }),
  Schema.Struct({ _tag: Schema.Literal("CancelDeviceSignIn") }),
  Schema.Struct({
    _tag: Schema.Literal("VerifyExecutorAuth"),
    reason: Schema.optionalKey(Schema.Literals(["auto", "manual"])),
  }),
  Schema.Struct({ _tag: Schema.Literal("StartControlSession") }),
  Schema.Struct({ _tag: Schema.Literal("EndControlSession") }),
  Schema.Struct({
    _tag: Schema.Literal("OpenAgentTab"),
    url: Schema.optionalKey(Schema.String),
    mode: Schema.optionalKey(Schema.Literals(["new", "current"])),
  }),
  Schema.Struct({
    _tag: Schema.Literal("RemoveAgentTab"),
    tabId: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    _tag: Schema.Literal("RemoveActivity"),
    id: Schema.String,
  }),
  Schema.Struct({ _tag: Schema.Literal("ClearActivity") }),
  Schema.Struct({ _tag: Schema.Literal("DiscoverSyncSites"), ...SyncBinding.fields }),
  Schema.Struct({ _tag: Schema.Literal("PatchSessionSync"), patch: SessionSyncPatch }),
  Schema.Struct({
    _tag: Schema.Literal("PushSessions"),
    ...SyncBinding.fields,
    ...SyncChoice.fields,
  }),
  Schema.Struct({ _tag: Schema.Literal("ApplySessions"), ...SyncBinding.fields }),
  Schema.Struct({ _tag: Schema.Literal("ListSynced"), ...SyncBinding.fields }),
  Schema.Struct({ _tag: Schema.Literal("RemoveSynced"), ...SyncBinding.fields, ...COPY_FIELDS }),
  Schema.Struct({ _tag: Schema.Literal("BringBack"), ...SyncBinding.fields, ...COPY_FIELDS }),
  Schema.Struct({ _tag: Schema.Literal("ClearSynced"), ...SyncBinding.fields }),
  Schema.Struct({
    _tag: Schema.Literal("SetAgentsPaused"),
    paused: Schema.Boolean,
    /** Bring the tab that the agent used to the front. */
    showTab: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ _tag: Schema.Literal("GetSyncKey") }),
  Schema.Struct({ _tag: Schema.Literal("SetSyncKey"), syncKey: Schema.String }),
]);
export type RuntimeRequest = typeof RuntimeRequest.Type;

/** The panel's client turns `ok: false` into a failure that carries `error` and `code`. */
type OrRefused<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly error: string; readonly code?: SyncErrorCode };

export interface RuntimeResponses {
  readonly GetStatus: ExtensionStatus;
  readonly SaveSettings: { readonly ok: true; readonly settings: RedactedSettings };
  readonly SaveSecrets: { readonly ok: true; readonly hasApiKey: boolean };
  readonly DisconnectExecutor: { readonly ok: true; readonly hasApiKey: boolean };
  readonly DetectExecutor: DetectResult;
  readonly ProbeExecutor: ProbeResult;
  readonly DiscoverOAuth: OAuthDiscovery;
  readonly StartDeviceSignIn:
    | { readonly ok: true; readonly state: DeviceSignInState }
    | { readonly ok: false; readonly error: string };
  readonly CancelDeviceSignIn: { readonly ok: true };
  readonly VerifyExecutorAuth: CredentialCheckResult;
  readonly StartControlSession: { readonly ok: true; readonly session: ControlSession };
  readonly EndControlSession: { readonly ok: true };
  readonly OpenAgentTab:
    | { readonly ok: true; readonly tabId: number | null; readonly alreadyInGroup?: boolean }
    | { readonly ok: false; readonly error: string };
  readonly RemoveAgentTab: { readonly ok: true; readonly removed: boolean };
  readonly RemoveActivity: { readonly ok: true; readonly activity: readonly ActivityEntry[] };
  readonly ClearActivity: { readonly ok: true };
  readonly DiscoverSyncSites: OrRefused<SyncDiscovery>;
  /** `warning`: the change was saved, but something it should have taken along is still there. */
  readonly PatchSessionSync: OrRefused<{ readonly warning?: string }>;
  readonly PushSessions: OrRefused<{ readonly receipt: SyncReceipt }>;
  readonly ApplySessions: OrRefused<{ readonly receipt: SyncReceipt }>;
  readonly BringBack: OrRefused<{ readonly receipt: SyncReceipt }>;
  readonly ListSynced: OrRefused<SyncedSites>;
  readonly RemoveSynced: OrRefused<{ readonly outcome: RemovalOutcome }>;
  readonly ClearSynced: OrRefused<{ readonly count: number }>;
  readonly SetAgentsPaused: OrRefused<unknown>;
  readonly GetSyncKey: OrRefused<{ readonly syncKey: string }>;
  readonly SetSyncKey: OrRefused<unknown>;
}

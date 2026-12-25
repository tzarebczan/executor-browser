import { Schema } from "effect";

export const AccessMode = Schema.Literals(["limited", "full"]);
export type AccessMode = typeof AccessMode.Type;

export const CdpMode = Schema.Literals(["off", "session", "always"]);
export type CdpMode = typeof CdpMode.Type;

export const FullAccessMode = Schema.Literals(["session", "always"]);
export type FullAccessMode = typeof FullAccessMode.Type;

export const TabReach = Schema.Literals(["group", "session", "always"]);
export type TabReach = typeof TabReach.Type;

export const WINDOW_MINUTES = [15, 30, 60, 120] as const;
export type WindowMinutes = (typeof WINDOW_MINUTES)[number];

export const WINDOW_LABELS: Readonly<Record<WindowMinutes, string>> = {
  15: "15 min",
  30: "30 min",
  60: "1 hour",
  120: "2 hours",
};

export const ControlSession = Schema.Struct({
  id: Schema.String,
  mode: AccessMode,
  actor: Schema.String,
  startedAt: Schema.Number,
  expiresAt: Schema.Number,
  credentialGeneration: Schema.optionalKey(Schema.Number),
  executorOrigin: Schema.optionalKey(Schema.String),
});
export type ControlSession = typeof ControlSession.Type;

export const AccessSettings = Schema.Struct({
  accessMode: AccessMode,
  allowedHosts: Schema.Array(Schema.String),
  allowedHostsConfigured: Schema.optionalKey(Schema.Boolean),
  advancedMode: Schema.Boolean,
  cdpMode: CdpMode,
  fullAccess: FullAccessMode,
  sessionMinutes: Schema.Number,
  executorUrl: Schema.optionalKey(Schema.String),
  knownExecutorUrls: Schema.optionalKey(Schema.Array(Schema.String)),
  protectedExecutorOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
  credentialGeneration: Schema.optionalKey(Schema.Number),
});
export type AccessSettings = typeof AccessSettings.Type;

export const AccessAdvertisement = Schema.Struct({
  mode: AccessMode,
  fullAccess: FullAccessMode,
  sessionActive: Schema.Boolean,
  cdpMode: CdpMode,
  advanced: Schema.Boolean,
  allowedHosts: Schema.Array(Schema.String),
  expiresAt: Schema.NullOr(Schema.Number),
});
export type AccessAdvertisement = typeof AccessAdvertisement.Type;

export interface AccessState {
  readonly settings: AccessSettings;
  readonly session: ControlSession | null;
  readonly sessionActive: boolean;
}

export const ACCESS_DEFAULTS: AccessSettings = Object.freeze({
  accessMode: "limited",
  allowedHosts: [],
  advancedMode: false,
  cdpMode: "off",
  fullAccess: "session",
  sessionMinutes: 30,
});

import { Schema } from "effect";
import { ACCESS_DEFAULTS, AccessMode, CdpMode, FullAccessMode } from "./access.ts";

export const SETTINGS_KEY = "settings";
export const ACTIVITY_KEY = "activity";
export const INSTANCE_KEY = "instanceId";
export const SESSION_KEY = "browserControlSession";
export const GROUP_STORAGE_KEY = "executorAgentGroupId";
export const GROUP_MIGRATION_KEY = "executorAgentGroupMigrated";
export const MAX_ACTIVITY = 80;

export const ExtensionSettings = Schema.Struct({
  executorUrl: Schema.String,
  executorApiKey: Schema.String,
  registeredAt: Schema.Number,
  mode: Schema.String,
  groupTitle: Schema.String,
  groupColor: Schema.String,
  connectionLabel: Schema.String,
  connectionName: Schema.String,
  knownExecutorUrls: Schema.Array(Schema.String),
  accessMode: AccessMode,
  allowedHosts: Schema.Array(Schema.String),
  advancedMode: Schema.Boolean,
  cdpMode: CdpMode,
  fullAccess: FullAccessMode,
  sessionMinutes: Schema.Number,
});
export type ExtensionSettings = typeof ExtensionSettings.Type;

export const RedactedSettings = Schema.Struct({
  executorUrl: Schema.String,
  hasApiKey: Schema.Boolean,
  registeredAt: Schema.Number,
  mode: Schema.String,
  groupTitle: Schema.String,
  groupColor: Schema.String,
  connectionLabel: Schema.String,
  connectionName: Schema.String,
  knownExecutorUrls: Schema.Array(Schema.String),
  accessMode: AccessMode,
  allowedHosts: Schema.Array(Schema.String),
  advancedMode: Schema.Boolean,
  cdpMode: CdpMode,
  fullAccess: FullAccessMode,
  sessionMinutes: Schema.Number,
});
export type RedactedSettings = typeof RedactedSettings.Type;

export type SettingsPatch = Partial<ExtensionSettings>;

export const SETTINGS_DEFAULTS: ExtensionSettings = Object.freeze({
  executorUrl: "",
  executorApiKey: "",
  registeredAt: 0,
  mode: "existing",
  groupTitle: "Executor",
  groupColor: "blue",
  connectionLabel: "",
  connectionName: "",
  knownExecutorUrls: [],
  ...ACCESS_DEFAULTS,
});

export const redactSettings = (settings: ExtensionSettings): RedactedSettings => ({
  executorUrl: settings.executorUrl,
  hasApiKey: settings.executorApiKey.length > 0,
  registeredAt: settings.registeredAt,
  mode: settings.mode,
  groupTitle: settings.groupTitle,
  groupColor: settings.groupColor,
  connectionLabel: settings.connectionLabel,
  connectionName: settings.connectionName,
  knownExecutorUrls: settings.knownExecutorUrls,
  accessMode: settings.accessMode,
  allowedHosts: settings.allowedHosts,
  advancedMode: settings.advancedMode,
  cdpMode: settings.cdpMode,
  fullAccess: settings.fullAccess,
  sessionMinutes: settings.sessionMinutes,
});

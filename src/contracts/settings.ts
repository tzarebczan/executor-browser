import { Schema } from "effect";
import { ACCESS_DEFAULTS, AccessMode, CdpMode, FullAccessMode } from "./access.ts";
import { SESSION_SYNC_DEFAULTS, SessionSyncPolicy } from "./session-sync.ts";

export const SETTINGS_KEY = "settings";
export const ACTIVITY_KEY = "activity";
export const INSTANCE_KEY = "instanceId";
export const SESSION_KEY = "browserControlSession";
export const GROUP_STORAGE_KEY = "executorAgentGroupId";
export const GROUP_MIGRATION_KEY = "executorAgentGroupMigrated";
export const MAX_ACTIVITY = 80;

export const AuthMethod = Schema.Literals(["none", "api-key", "oauth"]);
export type AuthMethod = typeof AuthMethod.Type;

export const ExtensionSettings = Schema.Struct({
  executorUrl: Schema.String,
  credentialOrigin: Schema.String,
  credentialGeneration: Schema.Number,
  authRejectedGeneration: Schema.Number,
  disconnectReason: Schema.String,
  executorApiKey: Schema.String,
  authMethod: AuthMethod,
  oauthAccessToken: Schema.String,
  oauthRefreshToken: Schema.String,
  oauthExpiresAt: Schema.Number,
  oauthClientId: Schema.String,
  oauthTokenEndpoint: Schema.String,
  oauthRevocationEndpoint: Schema.String,
  oauthResource: Schema.String,
  registeredAt: Schema.Number,
  mode: Schema.String,
  groupTitle: Schema.String,
  groupColor: Schema.String,
  connectionLabel: Schema.String,
  connectionName: Schema.String,
  knownExecutorUrls: Schema.Array(Schema.String),
  protectedExecutorOrigins: Schema.Array(Schema.String),
  accessMode: AccessMode,
  allowedHosts: Schema.Array(Schema.String),
  advancedMode: Schema.Boolean,
  cdpMode: CdpMode,
  fullAccess: FullAccessMode,
  sessionMinutes: Schema.Number,
  /** Lets an agent take pictures of password fields and excluded sites, and of nothing else. */
  allowSensitiveScreenshots: Schema.Boolean,
  /** The user has taken over: nothing an agent asks for runs until they say so. */
  agentsPaused: Schema.Boolean,
  sessionSync: SessionSyncPolicy,
});
export type ExtensionSettings = typeof ExtensionSettings.Type;

export const RedactedSettings = Schema.Struct({
  executorUrl: Schema.String,
  /** Tells one sign-in from the next without showing any of it. */
  credentialGeneration: Schema.Number,
  hasApiKey: Schema.Boolean,
  authMethod: AuthMethod,
  hasCredential: Schema.Boolean,
  authRejected: Schema.Boolean,
  disconnectReason: Schema.String,
  registeredAt: Schema.Number,
  mode: Schema.String,
  groupTitle: Schema.String,
  groupColor: Schema.String,
  connectionLabel: Schema.String,
  connectionName: Schema.String,
  knownExecutorUrls: Schema.Array(Schema.String),
  protectedExecutorOrigins: Schema.Array(Schema.String),
  accessMode: AccessMode,
  allowedHosts: Schema.Array(Schema.String),
  advancedMode: Schema.Boolean,
  cdpMode: CdpMode,
  fullAccess: FullAccessMode,
  sessionMinutes: Schema.Number,
  /** Lets an agent take pictures of password fields and excluded sites, and of nothing else. */
  allowSensitiveScreenshots: Schema.Boolean,
  /** The user has taken over: nothing an agent asks for runs until they say so. */
  agentsPaused: Schema.Boolean,
  sessionSync: SessionSyncPolicy,
});
export type RedactedSettings = typeof RedactedSettings.Type;

export type SettingsPatch = Partial<ExtensionSettings>;

/** The name of the tab group, until the user gives it another. */
export const DEFAULT_GROUP_TITLE = "Tank";

export const SETTINGS_DEFAULTS: ExtensionSettings = Object.freeze({
  executorUrl: "",
  credentialOrigin: "",
  credentialGeneration: 0,
  authRejectedGeneration: -1,
  disconnectReason: "",
  executorApiKey: "",
  authMethod: "none",
  oauthAccessToken: "",
  oauthRefreshToken: "",
  oauthExpiresAt: 0,
  oauthClientId: "",
  oauthTokenEndpoint: "",
  oauthRevocationEndpoint: "",
  oauthResource: "",
  registeredAt: 0,
  mode: "existing",
  groupTitle: DEFAULT_GROUP_TITLE,
  groupColor: "blue",
  connectionLabel: "",
  connectionName: "",
  knownExecutorUrls: [],
  protectedExecutorOrigins: [],
  ...ACCESS_DEFAULTS,
  allowSensitiveScreenshots: false,
  agentsPaused: false,
  sessionSync: SESSION_SYNC_DEFAULTS,
});

export const originOf = (url: string | undefined): string => {
  if (!url) return "";
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : "";
  } catch {
    return "";
  }
};

export const credentialMatchesUrl = (
  settings: Pick<ExtensionSettings, "executorUrl" | "credentialOrigin">,
): boolean => {
  if (!settings.credentialOrigin) return true;
  const targetOrigin = originOf(settings.executorUrl);
  return targetOrigin.length > 0 && targetOrigin === settings.credentialOrigin;
};

export const activeAuthMethod = (
  settings: Pick<
    ExtensionSettings,
    "authMethod" | "executorApiKey" | "oauthAccessToken" | "oauthRefreshToken"
  > &
    Partial<Pick<ExtensionSettings, "executorUrl" | "credentialOrigin">>,
): AuthMethod => {
  if (
    settings.credentialOrigin &&
    !credentialMatchesUrl({
      executorUrl: settings.executorUrl ?? "",
      credentialOrigin: settings.credentialOrigin,
    })
  ) {
    return "none";
  }
  if (
    settings.authMethod === "oauth" &&
    (settings.oauthAccessToken.length > 0 || settings.oauthRefreshToken.length > 0)
  ) {
    return "oauth";
  }
  if (settings.executorApiKey.length > 0) return "api-key";
  if (settings.oauthAccessToken.length > 0 || settings.oauthRefreshToken.length > 0) {
    return "oauth";
  }
  return "none";
};

export const activeBearerToken = (
  settings: Pick<
    ExtensionSettings,
    "authMethod" | "executorApiKey" | "oauthAccessToken" | "oauthRefreshToken"
  > &
    Partial<Pick<ExtensionSettings, "executorUrl" | "credentialOrigin">>,
): string => {
  const method = activeAuthMethod(settings);
  if (method === "oauth") return settings.oauthAccessToken;
  if (method === "api-key") return settings.executorApiKey;
  return "";
};

export const redactSettings = (settings: ExtensionSettings): RedactedSettings => {
  const method = activeAuthMethod(settings);
  const hasApiKey = settings.executorApiKey.length > 0;
  return {
    executorUrl: settings.executorUrl,
    credentialGeneration: settings.credentialGeneration,
    hasApiKey,
    authMethod: method,
    hasCredential: method !== "none",
    authRejected:
      method !== "none" && settings.authRejectedGeneration === settings.credentialGeneration,
    disconnectReason: settings.disconnectReason,
    registeredAt: settings.registeredAt,
    mode: settings.mode,
    groupTitle: settings.groupTitle,
    groupColor: settings.groupColor,
    connectionLabel: settings.connectionLabel,
    connectionName: settings.connectionName,
    knownExecutorUrls: settings.knownExecutorUrls,
    protectedExecutorOrigins: settings.protectedExecutorOrigins,
    accessMode: settings.accessMode,
    allowedHosts: settings.allowedHosts,
    advancedMode: settings.advancedMode,
    cdpMode: settings.cdpMode,
    fullAccess: settings.fullAccess,
    sessionMinutes: settings.sessionMinutes,
    allowSensitiveScreenshots: settings.allowSensitiveScreenshots,
    agentsPaused: settings.agentsPaused,
    sessionSync: settings.sessionSync,
  };
};

import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import type { ActivityEntry } from "../contracts/activity.ts";
import type { CdpMode } from "../contracts/access.ts";
import type { ChromeApiError } from "../contracts/errors.ts";
import { ChromeStorage } from "../contracts/services.ts";
import { PolicyPatchRefused, type SessionSyncPatch } from "../contracts/session-sync.ts";
import {
  ACTIVITY_KEY,
  MAX_ACTIVITY,
  SETTINGS_DEFAULTS,
  SETTINGS_KEY,
  originOf,
  type ExtensionSettings,
  type SettingsPatch,
} from "../contracts/settings.ts";
import {
  normalizeAccessMode,
  normalizeCdpMode,
  normalizeFullAccess,
  normalizeHosts,
} from "./access-policy.ts";
import { modernizeActivity } from "./activity.ts";
import {
  applySessionSyncPatch,
  normalizeSessionSyncPolicy,
  patchProblem,
} from "./session-policy.ts";

function resolveCdpMode(
  raw: Record<string, unknown> | undefined,
  partial: Record<string, unknown> | undefined,
): CdpMode {
  if (
    partial?.cdpMode === "always" ||
    partial?.cdpMode === "session" ||
    partial?.cdpMode === "off"
  ) {
    return partial.cdpMode;
  }
  if (partial && Object.hasOwn(partial, "advancedMode")) {
    if (partial.advancedMode === false && raw?.cdpMode !== "always") return "off";
    if (partial.advancedMode === true && (raw?.cdpMode === undefined || raw?.cdpMode === "off")) {
      return "session";
    }
  }
  return normalizeCdpMode(raw);
}

function hydrateSettings(raw: Record<string, unknown>, cdpMode: CdpMode): ExtensionSettings {
  const known = Array.isArray(raw.knownExecutorUrls)
    ? raw.knownExecutorUrls.filter((item): item is string => typeof item === "string")
    : SETTINGS_DEFAULTS.knownExecutorUrls;
  const protectedOrigins = Array.isArray(raw.protectedExecutorOrigins)
    ? Array.from(
        new Set(
          raw.protectedExecutorOrigins
            .filter((item): item is string => typeof item === "string")
            .map((item) => originOf(item))
            .filter((item) => item.length > 0),
        ),
      ).slice(0, 16)
    : SETTINGS_DEFAULTS.protectedExecutorOrigins;
  const executorApiKey =
    typeof raw.executorApiKey === "string" ? raw.executorApiKey : SETTINGS_DEFAULTS.executorApiKey;
  const oauthAccessToken =
    typeof raw.oauthAccessToken === "string"
      ? raw.oauthAccessToken
      : SETTINGS_DEFAULTS.oauthAccessToken;
  const oauthRefreshToken =
    typeof raw.oauthRefreshToken === "string"
      ? raw.oauthRefreshToken
      : SETTINGS_DEFAULTS.oauthRefreshToken;
  const rawMethod = raw.authMethod;
  const authMethod =
    rawMethod === "oauth" || rawMethod === "api-key" || rawMethod === "none"
      ? rawMethod
      : executorApiKey
        ? "api-key"
        : oauthAccessToken || oauthRefreshToken
          ? "oauth"
          : "none";
  const executorUrl =
    typeof raw.executorUrl === "string" ? raw.executorUrl : SETTINGS_DEFAULTS.executorUrl;
  const hasStoredSecret =
    executorApiKey.length > 0 || oauthAccessToken.length > 0 || oauthRefreshToken.length > 0;
  const rawCredentialOrigin = typeof raw.credentialOrigin === "string" ? raw.credentialOrigin : "";
  const credentialOrigin = hasStoredSecret ? rawCredentialOrigin || originOf(executorUrl) : "";
  const credentialGeneration =
    typeof raw.credentialGeneration === "number" && Number.isFinite(raw.credentialGeneration)
      ? raw.credentialGeneration
      : SETTINGS_DEFAULTS.credentialGeneration;
  const authRejectedGeneration =
    typeof raw.authRejectedGeneration === "number" && Number.isFinite(raw.authRejectedGeneration)
      ? raw.authRejectedGeneration
      : SETTINGS_DEFAULTS.authRejectedGeneration;
  const disconnectReason =
    typeof raw.disconnectReason === "string"
      ? raw.disconnectReason
      : SETTINGS_DEFAULTS.disconnectReason;
  return {
    executorUrl,
    credentialOrigin,
    credentialGeneration,
    authRejectedGeneration,
    disconnectReason,
    executorApiKey,
    authMethod,
    oauthAccessToken,
    oauthRefreshToken,
    oauthExpiresAt:
      typeof raw.oauthExpiresAt === "number"
        ? raw.oauthExpiresAt
        : SETTINGS_DEFAULTS.oauthExpiresAt,
    oauthClientId:
      typeof raw.oauthClientId === "string" ? raw.oauthClientId : SETTINGS_DEFAULTS.oauthClientId,
    oauthTokenEndpoint:
      typeof raw.oauthTokenEndpoint === "string"
        ? raw.oauthTokenEndpoint
        : SETTINGS_DEFAULTS.oauthTokenEndpoint,
    oauthRevocationEndpoint:
      typeof raw.oauthRevocationEndpoint === "string"
        ? raw.oauthRevocationEndpoint
        : SETTINGS_DEFAULTS.oauthRevocationEndpoint,
    oauthResource:
      typeof raw.oauthResource === "string" ? raw.oauthResource : SETTINGS_DEFAULTS.oauthResource,
    registeredAt:
      typeof raw.registeredAt === "number" ? raw.registeredAt : SETTINGS_DEFAULTS.registeredAt,
    mode: typeof raw.mode === "string" ? raw.mode : SETTINGS_DEFAULTS.mode,
    groupTitle:
      typeof raw.groupTitle === "string" && raw.groupTitle.trim()
        ? raw.groupTitle
        : SETTINGS_DEFAULTS.groupTitle,
    groupColor: typeof raw.groupColor === "string" ? raw.groupColor : SETTINGS_DEFAULTS.groupColor,
    connectionLabel:
      typeof raw.connectionLabel === "string"
        ? raw.connectionLabel
        : SETTINGS_DEFAULTS.connectionLabel,
    connectionName:
      typeof raw.connectionName === "string"
        ? raw.connectionName
        : SETTINGS_DEFAULTS.connectionName,
    knownExecutorUrls: known,
    protectedExecutorOrigins: protectedOrigins,
    accessMode: normalizeAccessMode(raw.accessMode ?? SETTINGS_DEFAULTS.accessMode),
    fullAccess: normalizeFullAccess(raw.fullAccess ?? SETTINGS_DEFAULTS.fullAccess),
    allowedHosts: normalizeHosts(raw.allowedHosts ?? SETTINGS_DEFAULTS.allowedHosts),
    cdpMode,
    advancedMode: cdpMode !== "off",
    sessionMinutes: Math.max(
      5,
      Math.min(240, Number(raw.sessionMinutes) || SETTINGS_DEFAULTS.sessionMinutes),
    ),
    allowSensitiveScreenshots: raw.allowSensitiveScreenshots === true,
    // Anything stored that is not a plain "no" keeps agents out.
    agentsPaused: raw.agentsPaused !== undefined && raw.agentsPaused !== false,
    sessionSync: normalizeSessionSyncPolicy(raw.sessionSync),
  };
}

export class SettingsStore extends Context.Service<
  SettingsStore,
  {
    readonly getSettings: () => Effect.Effect<ExtensionSettings, ChromeApiError>;
    readonly setSettings: (
      partial: SettingsPatch,
    ) => Effect.Effect<ExtensionSettings, ChromeApiError>;
    /** Merges with what is stored at that moment, never with what the caller last saw. */
    readonly patchSessionSync: (
      patch: SessionSyncPatch,
    ) => Effect.Effect<ExtensionSettings, ChromeApiError | PolicyPatchRefused>;
    readonly setSettingsIfGeneration: (
      expectedGeneration: number,
      partial: SettingsPatch,
    ) => Effect.Effect<
      { readonly applied: boolean; readonly settings: ExtensionSettings },
      ChromeApiError
    >;
    readonly getActivity: () => Effect.Effect<readonly ActivityEntry[], ChromeApiError>;
    readonly pushActivity: (
      entry: Partial<ActivityEntry> & { readonly kind: string; readonly message: string },
    ) => Effect.Effect<readonly ActivityEntry[], ChromeApiError>;
    readonly clearActivity: () => Effect.Effect<readonly ActivityEntry[], ChromeApiError>;
    readonly removeActivityEntry: (
      id: string,
    ) => Effect.Effect<readonly ActivityEntry[], ChromeApiError>;
  }
>()("executor-browser/SettingsStore") {}

export const SettingsStoreLive = Layer.effect(
  SettingsStore,
  Effect.gen(function* () {
    const storage = yield* ChromeStorage;
    const settingsLock = yield* Semaphore.make(1);
    const activityLock = yield* Semaphore.make(1);

    const readRawSettings = Effect.gen(function* () {
      const stored = yield* storage.get(SETTINGS_KEY);
      const value = stored[SETTINGS_KEY];
      const raw: Record<string, unknown> =
        value === undefined
          ? {}
          : value !== null && typeof value === "object" && !Array.isArray(value)
            ? { ...value }
            : // Damaged as a whole: a pause may have been in it, so agents wait for the user.
              { agentsPaused: true };
      delete raw.activity;
      return raw;
    });

    const readActivityUnlocked = Effect.gen(function* () {
      const stored = yield* storage.get([ACTIVITY_KEY, SETTINGS_KEY]);
      const settingsBlob =
        stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object"
          ? (stored[SETTINGS_KEY] as Record<string, unknown>)
          : undefined;
      const raw = Array.isArray(stored[ACTIVITY_KEY])
        ? stored[ACTIVITY_KEY]
        : Array.isArray(settingsBlob?.activity)
          ? settingsBlob.activity
          : [];
      return modernizeActivity(raw).entries;
    });

    const getSettings = () =>
      Effect.gen(function* () {
        const raw = yield* readRawSettings;
        const cdpMode = normalizeCdpMode(raw);
        return hydrateSettings(raw, cdpMode);
      });

    /** Only for a caller that holds the settings lock since it read `raw`. */
    const writeMerged = (
      raw: Record<string, unknown>,
      existing: ExtensionSettings,
      partial: SettingsPatch,
    ) =>
      Effect.gen(function* () {
        const patchRecord: Record<string, unknown> = { ...partial };
        delete patchRecord.activity;
        const cdpMode = resolveCdpMode(raw, patchRecord);
        const merged: Record<string, unknown> = {
          ...raw,
          credentialOrigin: existing.credentialOrigin,
          credentialGeneration: existing.credentialGeneration,
          authRejectedGeneration: existing.authRejectedGeneration,
          ...patchRecord,
        };
        delete merged.activity;
        const next = hydrateSettings(merged, cdpMode);
        yield* storage.set({ [SETTINGS_KEY]: next });
        return next;
      });

    const patchSessionSync = (patch: SessionSyncPatch) =>
      settingsLock.withPermits(1)(
        Effect.gen(function* () {
          const raw = yield* readRawSettings;
          const existing = hydrateSettings(raw, normalizeCdpMode(raw));
          // In here, or two windows could both be told that they got the last place.
          const problem = patchProblem(existing.sessionSync, patch);
          if (problem !== null) return yield* new PolicyPatchRefused({ message: problem });
          return yield* writeMerged(raw, existing, {
            sessionSync: applySessionSyncPatch(existing.sessionSync, patch),
          });
        }),
      );

    const setSettings = (partial: SettingsPatch) =>
      settingsLock.withPermits(1)(
        Effect.gen(function* () {
          const raw = yield* readRawSettings;
          const existing = hydrateSettings(raw, normalizeCdpMode(raw));
          const next = yield* writeMerged(raw, existing, partial);
          return next;
        }),
      );

    const setSettingsIfGeneration = (expectedGeneration: number, partial: SettingsPatch) =>
      settingsLock.withPermits(1)(
        Effect.gen(function* () {
          const raw = yield* readRawSettings;
          const existing = hydrateSettings(raw, normalizeCdpMode(raw));
          if (existing.credentialGeneration !== expectedGeneration) {
            return { applied: false as const, settings: existing };
          }
          const next = yield* writeMerged(raw, existing, partial);
          return { applied: true as const, settings: next };
        }),
      );

    const getActivity = () =>
      activityLock.withPermits(1)(
        Effect.gen(function* () {
          const stored = yield* storage.get([ACTIVITY_KEY, SETTINGS_KEY]);
          const own = Array.isArray(stored[ACTIVITY_KEY]) ? stored[ACTIVITY_KEY] : null;
          const settingsBlob =
            stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object"
              ? (stored[SETTINGS_KEY] as Record<string, unknown>)
              : undefined;
          const legacy = Array.isArray(settingsBlob?.activity) ? settingsBlob.activity : [];
          const source = own ?? legacy;
          if (!own && source.length === 0) return [];
          const { entries, changed } = modernizeActivity(source);
          if (changed || !own) {
            yield* storage.set({ [ACTIVITY_KEY]: entries });
          }
          return entries;
        }),
      );

    const pushActivity = (
      entry: Partial<ActivityEntry> & { readonly kind: string; readonly message: string },
    ) =>
      activityLock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const current = yield* readActivityUnlocked;
          const full: ActivityEntry = {
            ...entry,
            id: entry.id || `event-${now}-${Math.random().toString(36).slice(2, 8)}`,
            t: entry.t ?? now,
          };
          const next = [full, ...current].slice(0, MAX_ACTIVITY);
          yield* storage.set({ [ACTIVITY_KEY]: next });
          return next;
        }),
      );

    const clearActivity = () =>
      activityLock.withPermits(1)(
        Effect.gen(function* () {
          yield* storage.set({ [ACTIVITY_KEY]: [] });
          return [];
        }),
      );

    const removeActivityEntry = (id: string) =>
      activityLock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* readActivityUnlocked;
          const next = current.filter((entry) => entry.id !== id);
          yield* storage.set({ [ACTIVITY_KEY]: next });
          return next;
        }),
      );

    return {
      getSettings,
      setSettings,
      patchSessionSync,
      setSettingsIfGeneration,
      getActivity,
      pushActivity,
      clearActivity,
      removeActivityEntry,
    };
  }),
);

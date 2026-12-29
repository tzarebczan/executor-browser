import { Clock, Effect } from "effect";
import {
  ACCESS_DEFAULTS,
  type AccessAdvertisement,
  type AccessMode,
  type AccessSettings,
  type AccessState,
  type CdpMode,
  type ControlSession,
  type FullAccessMode,
  type TabReach,
} from "../contracts/access.ts";
import { ACCESS_CODES, BrowserAccessError } from "../contracts/errors.ts";
import { ChromeStorage } from "../contracts/services.ts";
import { SESSION_KEY, SETTINGS_KEY } from "../contracts/settings.ts";

export function normalizeCdpMode(
  settings: { readonly cdpMode?: unknown; readonly advancedMode?: unknown } | undefined,
): CdpMode {
  if (
    settings?.cdpMode === "always" ||
    settings?.cdpMode === "session" ||
    settings?.cdpMode === "off"
  ) {
    return settings.cdpMode;
  }
  return settings?.advancedMode ? "session" : "off";
}

export function normalizeFullAccess(value: unknown): FullAccessMode {
  return value === "always" ? "always" : "session";
}

export function normalizeAccessMode(value: unknown): AccessMode {
  return value === "full" ? "full" : "limited";
}

export function normalizeHostEntry(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) && !/^https?:\/\//.test(trimmed)) {
    return null;
  }
  const withoutScheme = trimmed.replace(/^https?:\/\//, "");
  if (withoutScheme.includes("://")) return null;
  const withoutWildcard = withoutScheme.startsWith("*.") ? withoutScheme.slice(2) : withoutScheme;
  const authority = withoutWildcard.split(/[/?#]/, 1)[0] ?? "";
  if (!authority || authority.includes("@")) return null;
  const isBracketedIpv6 = /^\[[0-9a-f:.]+\](?::\d+)?$/.test(authority);
  if (!isBracketedIpv6 && authority.includes(":") && !/^[^:]+:\d+$/.test(authority)) return null;
  try {
    const parsed = new URL(`https://${withoutWildcard}`);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!host) return null;
    if (host.startsWith("[") && host.endsWith("]")) {
      return /^\[[0-9a-f:.]+\]$/.test(host) ? host : null;
    }
    if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.includes("..")) {
      return null;
    }
    return host;
  } catch {
    return null;
  }
}

function rawHostEntries(value: unknown): string[] {
  const values = Array.isArray(value) ? value : String(value ?? "").split(/[\s,]+/);
  return values.map((item) => String(item).trim()).filter(Boolean);
}

export function normalizeHosts(value: unknown): string[] {
  const normalized: string[] = [];
  for (const item of rawHostEntries(value)) {
    const host = normalizeHostEntry(item);
    if (host) normalized.push(host);
  }
  return [...new Set(normalized)];
}

export function tabReachFrom(
  settings: { readonly accessMode?: AccessMode; readonly fullAccess?: FullAccessMode } | undefined,
): TabReach {
  if (settings?.accessMode !== "full") return "group";
  return settings.fullAccess === "always" ? "always" : "session";
}

export function reachesAllTabs(state: AccessState | undefined): boolean {
  return (
    state?.settings.accessMode === "full" &&
    (state.settings.fullAccess === "always" || state.sessionActive)
  );
}

export function accessHostLabel(urlValue: string | undefined): string {
  if (!urlValue) return "unknown";
  try {
    return new URL(urlValue).hostname.toLowerCase() || "unknown";
  } catch {
    return "unknown";
  }
}

export function hostAllowed(
  urlValue: string | undefined,
  allowedHosts: readonly string[] | undefined,
  configured = false,
): boolean {
  if (!allowedHosts?.length) return !configured;
  if (!urlValue) return false;
  try {
    const host = new URL(urlValue).hostname.toLowerCase().replace(/\.+$/, "");
    return allowedHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
}

export function effectiveAllowedHosts(settings: {
  readonly accessMode?: AccessMode;
  readonly allowedHosts: readonly string[];
  readonly allowedHostsConfigured?: boolean | undefined;
}): readonly string[] {
  if (settings.accessMode !== "limited") return [];
  if (settings.allowedHosts.length > 0) return settings.allowedHosts;
  return settings.allowedHostsConfigured ? ["!invalid"] : [];
}

function originOfUrl(value: string | undefined): string {
  if (!value) return "";
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

function asControlSession(value: unknown): ControlSession | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id === "string" &&
    (record.mode === "limited" || record.mode === "full") &&
    typeof record.actor === "string" &&
    typeof record.startedAt === "number" &&
    typeof record.expiresAt === "number"
  ) {
    const credentialGeneration =
      typeof record.credentialGeneration === "number" &&
      Number.isFinite(record.credentialGeneration)
        ? record.credentialGeneration
        : undefined;
    const executorOrigin =
      typeof record.executorOrigin === "string" && record.executorOrigin.length > 0
        ? record.executorOrigin
        : undefined;
    return {
      id: record.id,
      mode: record.mode,
      actor: record.actor,
      startedAt: record.startedAt,
      expiresAt: record.expiresAt,
      ...(credentialGeneration !== undefined ? { credentialGeneration } : {}),
      ...(executorOrigin !== undefined ? { executorOrigin } : {}),
    };
  }
  return null;
}

export const getAccessState = Effect.gen(function* () {
  const storage = yield* ChromeStorage;
  const now = yield* Clock.currentTimeMillis;
  const stored = yield* storage.get([SETTINGS_KEY, SESSION_KEY]);
  const storedSettings =
    stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object"
      ? (stored[SETTINGS_KEY] as Record<string, unknown>)
      : {};
  const cdpMode = normalizeCdpMode(storedSettings);
  const executorUrl =
    typeof storedSettings.executorUrl === "string" && storedSettings.executorUrl.trim()
      ? storedSettings.executorUrl.trim()
      : undefined;
  const rawKnownUrls = Array.isArray(storedSettings.knownExecutorUrls)
    ? storedSettings.knownExecutorUrls.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const rawProtectedOrigins = Array.isArray(storedSettings.protectedExecutorOrigins)
    ? storedSettings.protectedExecutorOrigins.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const credentialGeneration =
    typeof storedSettings.credentialGeneration === "number" &&
    Number.isFinite(storedSettings.credentialGeneration)
      ? storedSettings.credentialGeneration
      : undefined;
  const rawAllowed = rawHostEntries(storedSettings.allowedHosts ?? ACCESS_DEFAULTS.allowedHosts);
  const normalizedAllowed = normalizeHosts(rawAllowed);
  const allowedHostsConfigured = rawAllowed.length > 0;
  const settings: AccessSettings = {
    accessMode: normalizeAccessMode(storedSettings.accessMode ?? ACCESS_DEFAULTS.accessMode),
    fullAccess: normalizeFullAccess(storedSettings.fullAccess ?? ACCESS_DEFAULTS.fullAccess),
    allowedHosts: normalizedAllowed,
    ...(allowedHostsConfigured ? { allowedHostsConfigured: true } : {}),
    cdpMode,
    advancedMode: cdpMode !== "off",
    sessionMinutes: Math.max(
      5,
      Math.min(240, Number(storedSettings.sessionMinutes) || ACCESS_DEFAULTS.sessionMinutes),
    ),
    ...(executorUrl ? { executorUrl } : {}),
    ...(rawKnownUrls.length > 0 ? { knownExecutorUrls: rawKnownUrls } : {}),
    ...(rawProtectedOrigins.length > 0 ? { protectedExecutorOrigins: rawProtectedOrigins } : {}),
    ...(credentialGeneration !== undefined ? { credentialGeneration } : {}),
  };

  let session = asControlSession(stored[SESSION_KEY]);
  const currentOrigin = originOfUrl(executorUrl);
  const generationMismatch =
    session !== null &&
    credentialGeneration !== undefined &&
    session.credentialGeneration !== credentialGeneration;
  const originMismatch =
    session !== null && currentOrigin.length > 0 && session.executorOrigin !== currentOrigin;
  if (session && (session.expiresAt <= now || generationMismatch || originMismatch)) {
    yield* storage.remove(SESSION_KEY);
    session = null;
  }
  const sessionActive = Boolean(session && session.mode === settings.accessMode);
  return {
    settings,
    session: sessionActive ? session : null,
    sessionActive,
  } satisfies AccessState;
});

export const startControlSession = (actor = "User") =>
  Effect.gen(function* () {
    const storage = yield* ChromeStorage;
    const { settings } = yield* getAccessState;
    const startedAt = yield* Clock.currentTimeMillis;
    const executorOrigin = originOfUrl(settings.executorUrl);
    const session: ControlSession = {
      id: `control-${startedAt}-${Math.random().toString(36).slice(2, 8)}`,
      mode: settings.accessMode,
      actor,
      startedAt,
      expiresAt: startedAt + settings.sessionMinutes * 60_000,
      ...(settings.credentialGeneration !== undefined
        ? { credentialGeneration: settings.credentialGeneration }
        : {}),
      ...(executorOrigin ? { executorOrigin } : {}),
    };
    yield* storage.set({ [SESSION_KEY]: session });
    return session;
  });

export const endControlSession = Effect.gen(function* () {
  const storage = yield* ChromeStorage;
  yield* storage.remove(SESSION_KEY);
});

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

export function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "::ffff:127.0.0.1" ||
    host === "[::ffff:127.0.0.1]" ||
    host === "::ffff:7f00:1" ||
    host === "[::ffff:7f00:1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  if (url.protocol === "https:") return "443";
  if (url.protocol === "http:") return "80";
  return "";
}

function sameOriginOrLoopbackAlias(candidate: URL, blocked: URL): boolean {
  if (candidate.protocol !== blocked.protocol) return false;
  if (effectivePort(candidate) !== effectivePort(blocked)) return false;
  const candHost = normalizeHostname(candidate.hostname);
  const blockedHost = normalizeHostname(blocked.hostname);
  if (candHost === blockedHost) return true;
  return isLoopbackHost(candHost) && isLoopbackHost(blockedHost);
}

export interface BlockedOriginDescriptor {
  readonly protocol: string;
  readonly host: string;
  readonly port: string;
  readonly loopback: boolean;
}

/** Where settings name the servers that no agent, screenshot or sync may touch. */
export interface ProtectedOriginSettings {
  readonly executorUrl?: string | undefined;
  readonly knownExecutorUrls?: readonly string[] | undefined;
  readonly protectedExecutorOrigins?: readonly string[] | undefined;
}

/** The only place that decides which servers are protected. */
const protectedUrls = (settings: ProtectedOriginSettings): readonly string[] =>
  [
    settings.executorUrl ?? "",
    ...(settings.knownExecutorUrls ?? []),
    ...(settings.protectedExecutorOrigins ?? []),
  ].filter(Boolean);

export function blockedOriginDescriptors(
  settings: ProtectedOriginSettings,
): readonly BlockedOriginDescriptor[] {
  const result: BlockedOriginDescriptor[] = [];
  for (const target of protectedUrls(settings)) {
    try {
      const parsed = new URL(target);
      const host = normalizeHostname(parsed.hostname);
      result.push({
        protocol: parsed.protocol,
        host,
        port: effectivePort(parsed),
        loopback: isLoopbackHost(host),
      });
    } catch {
      continue;
    }
  }
  return result;
}

export function isExecutorOrigin(
  urlValue: string | undefined,
  settings: ProtectedOriginSettings,
): boolean {
  if (!urlValue) return false;
  let candidate: URL;
  try {
    candidate = new URL(urlValue);
  } catch {
    return false;
  }
  for (const target of protectedUrls(settings)) {
    try {
      const blocked = new URL(target);
      if (sameOriginOrLoopbackAlias(candidate, blocked)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function isAllowedPageUrl(urlValue: string | undefined): boolean {
  if (!urlValue) return false;
  try {
    const parsed = new URL(urlValue);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "chromewebstore.google.com") return false;
    if (host === "chrome.google.com" && parsed.pathname.toLowerCase().startsWith("/webstore")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const TAB_LIFECYCLE_TOOLS = new Set([
  "navigate",
  "open",
  "tabs.open",
  "open_tab",
  "openTab",
  "tabs.activate",
  "tabs.close",
]);

export interface TabCandidate {
  readonly id?: number | undefined;
  readonly groupId?: number | undefined;
  readonly url?: string | undefined;
  readonly pendingUrl?: string | undefined;
}

export const assertToolAccess = (input: {
  readonly tool?: string | undefined;
  readonly tab?: TabCandidate | null | undefined;
  readonly groupId?: number | null | undefined;
  readonly advanced?: boolean | undefined;
}) =>
  Effect.gen(function* () {
    const state = yield* getAccessState;
    if (input.advanced) {
      if (state.settings.cdpMode === "off") {
        return yield* new BrowserAccessError({
          message: "Developer tools are off in the Tank Browser side panel",
          code: ACCESS_CODES.advancedDisabled,
        });
      }
      if (state.settings.cdpMode !== "always" && !state.sessionActive) {
        return yield* new BrowserAccessError({
          message: "Start a control session before using Advanced browser tools",
          code: ACCESS_CODES.sessionRequired,
        });
      }
    }
    if (state.settings.accessMode === "full" && !reachesAllTabs(state)) {
      return yield* new BrowserAccessError({
        message: "Full access is paused. Ask the user to allow it in the Tank Browser side panel.",
        code: ACCESS_CODES.sessionRequired,
      });
    }
    const tab = input.tab;
    if (!tab) return state;
    const isOwned = Number.isInteger(input.groupId) && tab.groupId === input.groupId;
    if (state.settings.accessMode === "limited" && !isOwned) {
      return yield* new BrowserAccessError({
        message: "Limited access only permits tabs in the agent's tab group",
        code: ACCESS_CODES.outsideGroup,
      });
    }
    const isLifecycleTool = input.tool !== undefined && TAB_LIFECYCLE_TOOLS.has(input.tool);
    if (!isLifecycleTool) {
      const urlsToCheck = [tab.url, tab.pendingUrl].filter(
        (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
      );
      if (
        urlsToCheck.length === 0 ||
        urlsToCheck.some(
          (candidate) =>
            !isAllowedPageUrl(candidate) || isExecutorOrigin(candidate, state.settings),
        )
      ) {
        return yield* new BrowserAccessError({
          message: `Cannot run browser tools on restricted URL: ${accessHostLabel(tab.pendingUrl || tab.url)}`,
          code: ACCESS_CODES.hostNotAllowed,
        });
      }
    }
    if (state.settings.accessMode === "limited" && !isLifecycleTool) {
      if (
        !hostAllowed(
          tab.url,
          state.settings.allowedHosts,
          state.settings.allowedHostsConfigured === true,
        )
      ) {
        return yield* new BrowserAccessError({
          message: `Host is outside the Limited access scope: ${accessHostLabel(tab.url)}`,
          code: ACCESS_CODES.hostNotAllowed,
        });
      }
      if (
        tab.pendingUrl &&
        !hostAllowed(
          tab.pendingUrl,
          state.settings.allowedHosts,
          state.settings.allowedHostsConfigured === true,
        )
      ) {
        return yield* new BrowserAccessError({
          message: `Host is outside the Limited access scope: ${accessHostLabel(tab.pendingUrl)}`,
          code: ACCESS_CODES.hostNotAllowed,
        });
      }
    }
    return state;
  });

export const accessAdvertisement = Effect.gen(function* () {
  const state = yield* getAccessState;
  return {
    mode: state.settings.accessMode,
    fullAccess: state.settings.fullAccess,
    sessionActive: state.sessionActive,
    cdpMode: state.settings.cdpMode,
    advanced:
      state.settings.cdpMode === "always" ||
      (state.settings.cdpMode === "session" && state.sessionActive),
    allowedHosts: state.settings.allowedHosts,
    expiresAt: state.session?.expiresAt ?? null,
  } satisfies AccessAdvertisement;
});

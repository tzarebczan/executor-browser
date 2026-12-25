import {
  SESSION_SYNC_DEFAULTS,
  SYNC_SURFACES,
  SYNC_TARGET_KEYS,
  type SessionSyncPolicy,
  type SyncSurface,
  type SyncTargetReport,
  type SyncWorkspace,
} from "../contracts/session-sync.ts";
import type { ExtensionSettings } from "../contracts/settings.ts";
import {
  hostAllowed,
  isAllowedPageUrl,
  isExecutorOrigin,
  normalizeHosts,
} from "./access-policy.ts";

const WORKSPACE_ID = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MAX_WORKSPACES = 32;

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const flags = <K extends string>(raw: unknown, defaults: Readonly<Record<K, boolean>>) => {
  const record = asRecord(raw);
  return Object.fromEntries(
    Object.entries(defaults).map(([key, fallback]) => [
      key,
      typeof record[key] === "boolean" ? record[key] : fallback,
    ]),
  ) as Record<K, boolean>;
};

function normalizeWorkspaces(raw: unknown): readonly SyncWorkspace[] {
  if (!Array.isArray(raw)) return SESSION_SYNC_DEFAULTS.workspaces;
  const byId = new Map<string, SyncWorkspace>();
  for (const item of raw) {
    const { id, allowedDomains } = asRecord(item);
    if (typeof id !== "string" || !WORKSPACE_ID.test(id)) continue;
    byId.set(id, { id, allowedDomains: normalizeHosts(allowedDomains ?? []) });
  }
  const list = [...byId.values()].slice(0, MAX_WORKSPACES);
  return list.length > 0 ? list : SESSION_SYNC_DEFAULTS.workspaces;
}

/** Anything unreadable falls back to its default, which never syncs more than a fresh install. */
export function normalizeSessionSyncPolicy(raw: unknown): SessionSyncPolicy {
  const record = asRecord(raw);
  const workspaces = normalizeWorkspaces(record.workspaces);
  const workspaceId = workspaces.some(({ id }) => id === record.workspaceId)
    ? (record.workspaceId as string)
    : workspaces[0]!.id;
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : SESSION_SYNC_DEFAULTS.enabled,
    what: flags(record.what, SESSION_SYNC_DEFAULTS.what),
    targets: flags(record.targets, SESSION_SYNC_DEFAULTS.targets),
    requireVerifiedHardware: record.requireVerifiedHardware !== false,
    workspaceId,
    workspaces,
    excludedDomains: Array.isArray(record.excludedDomains)
      ? normalizeHosts(record.excludedDomains)
      : SESSION_SYNC_DEFAULTS.excludedDomains,
  };
}

/** The domain itself and everything under it. */
export const isExcludedUrl = (url: string | undefined, excluded: readonly string[]): boolean =>
  excluded.length > 0 && hostAllowed(url, excluded, true);

export type SyncScopeSettings = Pick<
  ExtensionSettings,
  "sessionSync" | "executorUrl" | "knownExecutorUrls" | "protectedExecutorOrigins"
>;

/** Whether an origin may be synced at all, in either direction. */
export function isSyncableOrigin(origin: string, settings: SyncScopeSettings): boolean {
  const policy = settings.sessionSync;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.origin !== origin || !isAllowedPageUrl(origin)) {
    return false;
  }
  if (
    isExecutorOrigin(origin, settings.executorUrl, [
      ...settings.knownExecutorUrls,
      ...settings.protectedExecutorOrigins,
    ])
  ) {
    return false;
  }
  if (isExcludedUrl(origin, policy.excludedDomains)) return false;
  const allowed = policy.workspaces.find(({ id }) => id === policy.workspaceId)?.allowedDomains;
  return hostAllowed(origin, allowed);
}

/** The places a push may go to: switched on, there, and verified when it carries sign-ins. */
export function eligibleTargets(
  policy: SessionSyncPolicy,
  reported: readonly SyncTargetReport[],
): readonly SyncSurface[] {
  const wanted = new Set<string>(
    SYNC_TARGET_KEYS.filter((key) => policy.targets[key]).map((key) => SYNC_SURFACES[key]),
  );
  // Site storage often holds tokens, so it is guarded like cookies.
  const secret = policy.what.cookiesAndAuth || policy.what.siteStorage;
  const fit = reported.filter(
    ({ surface, posture }) =>
      wanted.has(surface) && (!secret || !policy.requireVerifiedHardware || posture === "verified"),
  );
  return [...new Set(fit.map(({ surface }) => surface))];
}

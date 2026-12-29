import {
  SESSION_SYNC_DEFAULTS,
  type DomainChange,
  type SessionSyncPatch,
  type SessionSyncPolicy,
  type SyncBinding,
  type SyncPolicyProblem,
  type SyncWhat,
  type SyncWorkspace,
} from "../contracts/session-sync.ts";
import type { ExtensionSettings } from "../contracts/settings.ts";
import { TANK_WORKSPACE_ID, type TankPosture } from "../contracts/tank-browser-sessions.ts";
import {
  hostAllowed,
  isAllowedPageUrl,
  isExecutorOrigin,
  normalizeHostEntry,
  normalizeHosts,
} from "./access-policy.ts";

export const isWorkspaceId = (id: string): boolean => TANK_WORKSPACE_ID.test(id);
const MAX_WORKSPACES = 32;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

/** Every flag that was stored, and off for one that was not. Null: something else was stored. */
function readFlags<K extends string>(
  raw: unknown,
  defaults: Readonly<Record<K, boolean>>,
): Record<K, boolean> | null {
  if (!isRecord(raw)) return null;
  const keys = Object.keys(defaults) as K[];
  if (keys.some((key) => raw[key] !== undefined && typeof raw[key] !== "boolean")) return null;
  return Object.fromEntries(keys.map((key) => [key, raw[key] === true])) as Record<K, boolean>;
}

/** Null when an entry can't be read: dropping it would allow more sites, or exclude fewer. */
function readDomains(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) return null;
  const hosts = raw.map((item) => (typeof item === "string" ? normalizeHostEntry(item) : null));
  return hosts.some((host) => host === null) ? null : [...new Set(hosts as string[])];
}

function readWorkspaces(raw: unknown): {
  readonly workspaces: readonly SyncWorkspace[];
  readonly complete: boolean;
} {
  const items = Array.isArray(raw) ? raw : [];
  const byId = new Map<string, SyncWorkspace>();
  for (const item of items) {
    const { id, allowedDomains: rawDomains } = asRecord(item);
    const allowedDomains = readDomains(rawDomains);
    if (typeof id !== "string" || !isWorkspaceId(id) || !allowedDomains) continue;
    byId.set(id, { id, allowedDomains });
  }
  const workspaces = [...byId.values()].slice(0, MAX_WORKSPACES);
  return {
    workspaces,
    complete: workspaces.length > 0 && workspaces.length === items.length,
  };
}

/** The places of an earlier version. Tank never knew of them, so they were no limit at all. */
const EARLIER_PLACES = { browserTee: false, desktop: false, wasmBrowser: false, homeCvm: false };

/**
 * Whether the user agreed that the whole workspace shares what is sent. An earlier policy that left
 * out any place did not, whoever chose that. Null: neither the answer nor the places can be read.
 */
function readSharedAccess(record: Record<string, unknown>): boolean | null {
  const { sharedAccessConfirmed: confirmed } = record;
  if (confirmed !== undefined) return typeof confirmed === "boolean" ? confirmed : null;
  const places = readFlags(record.targets, EARLIER_PLACES);
  return places && Object.values(places).every(Boolean);
}

/**
 * Nothing stored means a fresh install, which gets the defaults. A stored policy that can't be read
 * is never replaced by them: it is switched off, without a workspace, until the user picks one.
 */
export function normalizeSessionSyncPolicy(raw: unknown): SessionSyncPolicy {
  if (raw === undefined) return SESSION_SYNC_DEFAULTS;
  const record = asRecord(raw);
  const { workspaces, complete } = readWorkspaces(record.workspaces);
  const what = readFlags(record.what, SESSION_SYNC_DEFAULTS.what);
  const sharedAccess = readSharedAccess(record);
  const excludedDomains = readDomains(record.excludedDomains);
  const readable =
    typeof record.enabled === "boolean" &&
    typeof record.requireVerifiedHardware === "boolean" &&
    complete &&
    what !== null &&
    sharedAccess !== null &&
    excludedDomains !== null;
  const known = workspaces.some(({ id }) => id === record.workspaceId);
  const problem: SyncPolicyProblem | null = !readable
    ? "malformed_policy"
    : known
      ? null
      : record.problem === "malformed_policy"
        ? "malformed_policy"
        : "unknown_workspace";
  return {
    enabled: problem === null && record.enabled === true,
    what: what ?? SESSION_SYNC_DEFAULTS.what,
    sharedAccessConfirmed: sharedAccess === true,
    requireVerifiedHardware: record.requireVerifiedHardware !== false,
    workspaceId: problem === null ? (record.workspaceId as string) : "",
    workspaces: workspaces.length > 0 ? workspaces : SESSION_SYNC_DEFAULTS.workspaces,
    excludedDomains: excludedDomains ?? [
      ...new Set([
        ...normalizeHosts(Array.isArray(record.excludedDomains) ? record.excludedDomains : []),
        ...SESSION_SYNC_DEFAULTS.excludedDomains,
      ]),
    ],
    ...(problem === null ? {} : { problem }),
  };
}

const changeDomains = (domains: readonly string[], change: DomainChange): readonly string[] => {
  const removed = new Set(normalizeHosts(change.remove ?? []));
  return [...new Set([...normalizeHosts(change.add ?? []), ...domains])].filter(
    (domain) => !removed.has(domain),
  );
};

/** Why a change would not be made, in words for the user. */
export function patchProblem(policy: SessionSyncPolicy, patch: SessionSyncPatch): string | null {
  const { addWorkspace, removeWorkspace } = patch;
  if (addWorkspace === undefined) return null;
  if (!isWorkspaceId(addWorkspace)) return "That is not a workspace ID.";
  const kept = policy.workspaces.filter(({ id }) => id !== removeWorkspace);
  return kept.length < MAX_WORKSPACES || kept.some(({ id }) => id === addWorkspace)
    ? null
    : `This browser can keep ${MAX_WORKSPACES} workspaces. Forget one of them first.`;
}

export function applySessionSyncPatch(
  policy: SessionSyncPolicy,
  patch: SessionSyncPatch,
): SessionSyncPolicy {
  const { what, allowedDomains, excludedDomains, addWorkspace, removeWorkspace, ...plain } = patch;
  // One that can't be added must not be picked either, because that would switch sync off.
  if (patchProblem(policy, patch) !== null) return policy;
  const kept = policy.workspaces.filter(({ id }) => id !== removeWorkspace);
  const workspaces =
    addWorkspace !== undefined && !kept.some(({ id }) => id === addWorkspace)
      ? [...kept, { id: addWorkspace, allowedDomains: [] }]
      : kept;
  return normalizeSessionSyncPolicy({
    ...policy,
    ...plain,
    what: { ...policy.what, ...what },
    workspaces: allowedDomains
      ? workspaces.map((item) =>
          item.id === allowedDomains.workspaceId
            ? { ...item, allowedDomains: changeDomains(item.allowedDomains, allowedDomains) }
            : item,
        )
      : workspaces,
    excludedDomains: excludedDomains
      ? changeDomains(policy.excludedDomains, excludedDomains)
      : policy.excludedDomains,
  });
}

/** The same text for the same policy, whoever holds it. */
export const policyRevision = (policy: SessionSyncPolicy): string =>
  JSON.stringify([
    policy.enabled,
    Object.keys(SESSION_SYNC_DEFAULTS.what).map((key) => policy.what[key as keyof SyncWhat]),
    policy.sharedAccessConfirmed,
    policy.requireVerifiedHardware,
    policy.workspaceId,
    policy.workspaces.map(({ id, allowedDomains }) => [id, allowedDomains]),
    policy.excludedDomains,
  ]);

export const syncBinding = (
  settings: Pick<ExtensionSettings, "executorUrl" | "credentialGeneration" | "sessionSync">,
): SyncBinding => ({
  executorUrl: settings.executorUrl,
  credentialGeneration: settings.credentialGeneration,
  workspaceId: settings.sessionSync.workspaceId,
  policyRevision: policyRevision(settings.sessionSync),
});

export const sameBinding = (a: SyncBinding, b: SyncBinding): boolean =>
  a.executorUrl === b.executorUrl &&
  a.credentialGeneration === b.credentialGeneration &&
  a.workspaceId === b.workspaceId &&
  a.policyRevision === b.policyRevision;

/** The domain itself and everything under it. */
export const isExcludedUrl = (url: string | undefined, excluded: readonly string[]): boolean =>
  excluded.length > 0 && hostAllowed(url, excluded, true);

export type SyncScopeSettings = Pick<
  ExtensionSettings,
  "sessionSync" | "executorUrl" | "knownExecutorUrls" | "protectedExecutorOrigins"
>;

/** Whether the user's own lists let an origin be synced in the chosen workspace. */
export function policyAllows(origin: string, policy: SessionSyncPolicy): boolean {
  if (isExcludedUrl(origin, policy.excludedDomains)) return false;
  const workspace = policy.workspaces.find(({ id }) => id === policy.workspaceId);
  return workspace !== undefined && hostAllowed(origin, workspace.allowedDomains);
}

/** The entries that keep this site out, or none: a site can be excluded through its parent domain. */
export const exclusionsOf = (url: string, policy: Pick<SessionSyncPolicy, "excludedDomains">) =>
  policy.excludedDomains.filter((domain) => isExcludedUrl(url, [domain]));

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
  if (isExecutorOrigin(origin, settings)) {
    return false;
  }
  return policyAllows(origin, policy);
}

/** Whether this Tank is one that the user lets sessions go to, by what it says about its hardware. */
export const meetsHardwarePolicy = (
  policy: Pick<SessionSyncPolicy, "requireVerifiedHardware">,
  tank: Pick<TankPosture, "verifiedConfidential">,
): boolean => !policy.requireVerifiedHardware || tank.verifiedConfidential;

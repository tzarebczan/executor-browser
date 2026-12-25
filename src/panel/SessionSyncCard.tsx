import { useAtomSet } from "@effect/atom-react";
import { ArrowDown01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Cause, Exit, Option } from "effect";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  SENSITIVE_DOMAINS,
  type DomainChange,
  type SessionSyncPatch,
  type SessionSyncPolicy,
  type SyncReceipt,
  type SyncReceipts,
  type SyncSite,
  type SyncWhat,
} from "../contracts/session-sync.ts";
import type { RedactedSettings } from "../contracts/settings.ts";
import { normalizeHosts } from "../implementation/access-policy.ts";
import { policyAllows, sameBinding, syncBinding } from "../implementation/session-policy.ts";
import { receiptOf } from "../implementation/session-sync-receipt.ts";
import { Button } from "../ui/components/button.tsx";
import { Input } from "../ui/components/input.tsx";
import { cn } from "../ui/lib/utils.ts";
import type { ExtensionAtoms } from "./atoms.ts";

const WHAT: ReadonlyArray<readonly [keyof SyncWhat, string, string]> = [
  ["cookiesAndAuth", "Cookies & sign-ins", "What keeps you signed in"],
  ["openTabs", "Open tabs", "Addresses and titles of the synced sites"],
  ["siteStorage", "Site storage", "Read from sites that are open in a tab"],
  ["indexedDb", "Database names", "Names and versions only, never contents"],
];

const SHARED_ACCESS =
  "Every browser with your sync key and access to this Tank can open what you sync, in the cloud, on a desktop or at home. Tank can't limit it to some of them.";

const plural = (count: number) => `${count} site${count === 1 ? "" : "s"}`;

const workspaceName = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);

export function syncStatusLine(
  policy: Pick<SessionSyncPolicy, "enabled" | "problem" | "workspaceId">,
  receipts: SyncReceipts | null | undefined,
): string {
  if (policy.problem) return "Paused · Pick a workspace";
  if (!policy.enabled) return "Paused · Nothing leaves this browser";
  const receipt = receiptOf(receipts, policy.workspaceId);
  if (!receipt) return "Ready · Nothing sent yet";
  const verb = receipt.direction === "push" ? "Synced" : "Updated";
  const partly = receipt.partial > 0 ? ` · ${receipt.partial} only in part` : "";
  const to = receipt.direction === "push" ? " to the Tank workspace" : "";
  const { interrupted = 0 } = receipt;
  const early = interrupted > 0 ? ` · Stopped early, ${plural(interrupted)} not confirmed` : "";
  return `${verb} · ${plural(receipt.origins)}${to}${partly}${early} · End-to-end encrypted`;
}

export function receiptNotice(receipt: SyncReceipt): string {
  const { direction, origins, partial, deferred, skipped, failed } = receipt;
  const { tooLarge = 0, interrupted = 0, unopened = 0, conflicts = 0, overLimit = 0 } = receipt;
  const parts =
    direction === "push"
      ? [
          skipped > 0 && `${plural(skipped)} left out: excluded, or with nothing to sync.`,
          tooLarge > 0 && `${plural(tooLarge)} left out: too much data.`,
          interrupted > 0 &&
            `${plural(interrupted)} not confirmed: the sync stopped early. Sync again to send the rest.`,
          unopened > 0 &&
            `${plural(unopened)} not replaced: what Tank has does not open with your sync key.`,
          // Only in a receipt of an earlier version, which did not keep the reasons apart.
          failed > 0 && `${plural(failed)} not sent.`,
          conflicts > 0 &&
            `${plural(conflicts)} not replaced: another browser synced meanwhile. Sync again to send yours.`,
          overLimit > 0 && `${plural(overLimit)} left out: Tank is full.`,
        ]
      : [
          `Brought ${plural(origins)} back into Chrome.`,
          partial > 0 &&
            `${plural(partial)} only in part. Open tabs and database names can't be put back; anything else may work on another try.`,
          deferred > 0 && `${plural(deferred)} must be open in a tab first.`,
          failed > 0 && `${plural(failed)} could not be restored.`,
          interrupted > 0 && `${plural(interrupted)} not reached: it stopped early.`,
        ];
  return parts.filter(Boolean).join(" ");
}

/** Whether something went wrong with a site, other than what the user left out on purpose. */
const hasProblem = (receipt: SyncReceipt): boolean =>
  [
    receipt.failed,
    receipt.tooLarge,
    receipt.interrupted,
    receipt.unopened,
    receipt.conflicts,
    receipt.overLimit,
  ].some((count = 0) => count > 0);

const errorOf = (exit: Exit.Exit<unknown, unknown>): unknown =>
  Exit.isFailure(exit) ? Option.getOrNull(Cause.findErrorOption(exit.cause)) : null;

const lostCookieAccess = (exit: Exit.Exit<unknown, unknown>): boolean => {
  const error = errorOf(exit);
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "no_cookie_access"
  );
};

const failureText = (exit: Exit.Exit<unknown, unknown>): string => {
  const error = errorOf(exit);
  return error !== null && typeof error === "object" && "message" in error
    ? String(error.message)
    : "That did not work. Try again.";
};

function Chip({
  pressed,
  onToggle,
  title,
  disabled,
  children,
}: {
  readonly pressed: boolean;
  readonly disabled?: boolean;
  readonly onToggle: () => void;
  readonly title?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      title={title}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "max-w-full truncate rounded-md border px-2 py-1 text-[11px] transition-colors",
        pressed
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-background text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function DomainList({
  label,
  placeholder,
  domains,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly placeholder: string;
  readonly domains: readonly string[];
  readonly disabled: boolean;
  readonly onChange: (change: DomainChange) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const add = () => {
    const added = normalizeHosts(draft);
    if (added.length === 0) return;
    setDraft("");
    onChange({ add: added });
  };
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </label>
      <Input
        id={id}
        type="text"
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={add}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            add();
          }
        }}
      />
      {domains.length > 0 && (
        <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
          {domains.map((domain) => (
            <span
              key={domain}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground"
            >
              {domain}
              <button
                type="button"
                aria-label={`Remove ${domain}`}
                disabled={disabled}
                onClick={() => onChange({ remove: [domain] })}
                className="text-muted-foreground hover:text-foreground"
              >
                <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={2} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function WorkspacePicker({
  policy,
  disabled,
  onPick,
}: {
  readonly policy: SessionSyncPolicy;
  readonly disabled: boolean;
  readonly onPick: (workspaceId: string) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
      <span>Workspace</span>
      <select
        value={policy.workspaceId}
        disabled={disabled}
        onChange={(event) => onPick(event.target.value)}
        className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
      >
        {policy.problem && (
          <option value="" disabled>
            Pick one
          </option>
        )}
        {policy.workspaces.map(({ id }) => (
          <option key={id} value={id}>
            {workspaceName(id)}
          </option>
        ))}
      </select>
    </label>
  );
}

type Operation = "review" | "push" | "apply" | "key";
interface Notice {
  readonly text: string;
  readonly bad: boolean;
}

/** What a notice speaks about. Under another workspace, server or sign-in it says nothing. */
const scopeOf = (settings: RedactedSettings): string =>
  JSON.stringify([
    settings.executorUrl,
    settings.credentialGeneration,
    settings.sessionSync.workspaceId,
  ]);

export function SessionSyncCard({
  atoms,
  settings,
  receipts,
}: {
  readonly atoms: ExtensionAtoms;
  readonly settings: RedactedSettings;
  readonly receipts: SyncReceipts | null | undefined;
}) {
  const policy = settings.sessionSync;
  const patchPolicy = useAtomSet(atoms.patchSessionSyncAtom, { mode: "promiseExit" });
  const requestCookieAccess = useAtomSet(atoms.requestCookieAccessAtom, { mode: "promiseExit" });
  const discover = useAtomSet(atoms.discoverSyncSitesAtom, { mode: "promiseExit" });
  const push = useAtomSet(atoms.pushSessionsAtom, { mode: "promiseExit" });
  const apply = useAtomSet(atoms.applySessionsAtom, { mode: "promiseExit" });
  const getSyncKey = useAtomSet(atoms.getSyncKeyAtom, { mode: "promiseExit" });
  const setSyncKey = useAtomSet(atoms.setSyncKeyAtom, { mode: "promiseExit" });

  const [sites, setSites] = useState<readonly SyncSite[] | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<(Notice & { readonly scope: string }) | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [saves, setSaves] = useState(0);
  const running = useRef(false);
  const lastSave = useRef<Promise<unknown>>(Promise.resolve());

  const binding = syncBinding(settings);
  const scope = scopeOf(settings);
  const what = JSON.stringify(policy.what);
  const latest = useRef(settings);
  useEffect(() => {
    latest.current = settings;
  }, [settings]);

  // What was found under other settings is dropped as soon as those settings stop allowing it.
  const [reviewed, setReviewed] = useState({ binding, scope, what });
  if (!sameBinding(reviewed.binding, binding)) {
    setReviewed({ binding, scope, what });
    if (reviewed.scope !== scope) setNotice(null);
    // Which sites are found, and which look signed in, depends on the kinds of data.
    if (!policy.enabled || reviewed.scope !== scope || reviewed.what !== what) {
      setSites(null);
      setSelected(new Set());
    } else {
      setSites((current) => current?.filter(({ origin }) => policyAllows(origin, policy)) ?? null);
      setSelected(
        (current) => new Set([...current].filter((origin) => policyAllows(origin, policy))),
      );
    }
  }

  const busy = operation !== null;
  const blocked = busy || saves > 0;
  const signedIn = (sites ?? []).filter((site) => site.signedIn);
  const workspace = policy.workspaces.find(({ id }) => id === policy.workspaceId);
  const missingSensitive = SENSITIVE_DOMAINS.filter(
    (domain) => !policy.excludedDomains.includes(domain),
  );

  /** One at a time, so that each answer belongs to its own change. */
  const save = (patch: SessionSyncPatch) => {
    // A failure belongs to where the change was made, not to what is shown once it is known.
    const saveScope = scope;
    setSaves((count) => count + 1);
    lastSave.current = lastSave.current.then(async () => {
      const failed = (text: string) => setNotice({ text, bad: true, scope: saveScope });
      try {
        const exit = await patchPolicy(patch);
        if (Exit.isFailure(exit)) failed(`Not saved. ${failureText(exit)}`);
      } catch {
        failed("Not saved. Try again.");
      } finally {
        setSaves((count) => count - 1);
      }
    });
  };

  const closeDrawer = () => {
    setSites(null);
    setSelected(new Set());
  };

  /** Runs one sync operation; a second one can't start before it ends. */
  const run = async (
    name: Operation,
    work: () => Promise<(Notice & { readonly scope?: string }) | null>,
  ) => {
    if (running.current) return;
    running.current = true;
    setOperation(name);
    setNotice(null);
    try {
      const outcome = await work();
      if (outcome) setNotice({ scope, ...outcome });
    } finally {
      running.current = false;
      setOperation(null);
    }
  };

  /** Chrome shows its question only right after a click, so nothing may be awaited before this. */
  const cookieRefusal = async (): Promise<Notice | null> => {
    if (!policy.what.cookiesAndAuth) return null;
    const exit = await requestCookieAccess();
    if (Exit.isSuccess(exit) && exit.value) return null;
    // Sites on review were found with access to cookies that is gone now.
    closeDrawer();
    return {
      text: "Chrome did not allow access to cookies. Try again and allow it, or turn off Cookies & sign-ins under Sync controls. Everything else keeps working.",
      bad: true,
    };
  };

  /** The background may find the access to cookies gone after Chrome had just confirmed it. */
  const syncFailure = (exit: Exit.Exit<unknown, unknown>): Notice => {
    if (lostCookieAccess(exit)) closeDrawer();
    return { text: failureText(exit), bad: true };
  };

  const handleReview = () =>
    run("review", async () => {
      const refusal = await cookieRefusal();
      if (refusal) return refusal;
      const exit = await discover(binding);
      if (Exit.isFailure(exit)) return syncFailure(exit);
      if (!sameBinding(exit.value, syncBinding(latest.current))) {
        return {
          text: "Sync settings changed meanwhile. Review the sites again.",
          bad: true,
          // It is about the change itself, so it belongs to what is shown now.
          scope: scopeOf(latest.current),
        };
      }
      setSites(exit.value.sites);
      setSelected(new Set());
      return null;
    });

  const toggleSite = (origin: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(origin)) next.add(origin);
      return next;
    });

  const handlePush = () =>
    run("push", async () => {
      const refusal = await cookieRefusal();
      if (refusal) return refusal;
      const exit = await push({ ...binding, origins: [...selected] });
      if (Exit.isFailure(exit)) return syncFailure(exit);
      closeDrawer();
      const text = receiptNotice(exit.value);
      return text ? { text, bad: hasProblem(exit.value) } : null;
    });

  const handleApply = () =>
    run("apply", async () => {
      const refusal = await cookieRefusal();
      if (refusal) return refusal;
      const exit = await apply(binding);
      return Exit.isFailure(exit)
        ? syncFailure(exit)
        : { text: receiptNotice(exit.value), bad: hasProblem(exit.value) };
    });

  const handleCopyKey = () =>
    run("key", async () => {
      const exit = await getSyncKey();
      if (Exit.isFailure(exit)) return { text: failureText(exit), bad: true };
      try {
        await navigator.clipboard.writeText(exit.value);
        return { text: "Sync key copied. Paste it in Tank, and nowhere else.", bad: false };
      } catch {
        return { text: "Could not copy the sync key.", bad: true };
      }
    });

  const handleUseKey = () =>
    run("key", async () => {
      const exit = await setSyncKey(keyDraft);
      setKeyDraft("");
      return Exit.isFailure(exit)
        ? { text: failureText(exit), bad: true }
        : { text: "This browser now uses that sync key.", bad: false };
    });

  const dataLabels =
    WHAT.filter(([key]) => policy.what[key])
      .map(([, label]) => label)
      .join(", ") || "Nothing";

  const picker = (
    <WorkspacePicker
      policy={policy}
      disabled={blocked}
      onPick={(workspaceId) => save({ workspaceId })}
    />
  );

  return (
    <section
      aria-label="Session sync"
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-foreground">Session sync</h2>
          <p id="syncStatus" role="status" className="mt-1 text-xs text-muted-foreground">
            {syncStatusLine(policy, receipts)}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={policy.enabled}
          aria-label="Session sync"
          disabled={busy || policy.problem !== undefined}
          onClick={() => {
            setNotice(null);
            save({ enabled: !policy.enabled });
          }}
          className={cn(
            "relative h-5 w-9 shrink-0 rounded-full border transition-colors",
            policy.enabled ? "border-primary bg-primary" : "border-input bg-muted",
          )}
        >
          <span
            aria-hidden
            className={cn(
              "absolute top-0.5 left-0.5 size-3.5 rounded-full transition-transform",
              policy.enabled
                ? "translate-x-4 bg-primary-foreground"
                : "translate-x-0 bg-muted-foreground",
            )}
          />
        </button>
      </div>

      {policy.problem && (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted p-3">
          <p role="alert" className="text-xs text-destructive">
            The saved sync settings could not be read, so session sync is off. Pick a workspace,
            check its sites and the excluded sites, then turn it on again.
          </p>
          {picker}
        </div>
      )}

      {policy.enabled && !policy.sharedAccessConfirmed && (
        <div
          role="group"
          aria-label="Confirm who can open synced sites"
          className="flex flex-col gap-2 rounded-md border border-border bg-muted p-3"
        >
          <p className="text-xs text-foreground">
            The old choice of places, such as Desktop or Home, is gone, because Tank never kept to
            it. Nothing is sent until you confirm who can open it.
          </p>
          <p className="text-xs text-muted-foreground">{SHARED_ACCESS}</p>
          <Button
            type="button"
            size="sm"
            className="w-full"
            disabled={blocked}
            onClick={() => save({ sharedAccessConfirmed: true })}
          >
            Share with the whole workspace
          </Button>
        </div>
      )}

      {policy.enabled && policy.sharedAccessConfirmed && sites === null && (
        <Button
          type="button"
          size="sm"
          className="w-full"
          disabled={blocked}
          loading={operation === "review"}
          onClick={() => void handleReview()}
        >
          Pull sessions into Tank
        </Button>
      )}

      {policy.enabled && policy.sharedAccessConfirmed && sites !== null && (
        <div
          role="group"
          aria-label="Review sites"
          className="flex flex-col gap-2.5 rounded-md border border-border bg-muted p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-foreground">
              {sites.length === 0
                ? "No sites to sync. Excluded sites are not listed."
                : `${selected.size} of ${plural(sites.length)} selected`}
            </p>
            {signedIn.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() =>
                  setSelected(
                    (current) => new Set([...current, ...signedIn.map(({ origin }) => origin)]),
                  )
                }
              >
                Select signed-in ({signedIn.length})
              </Button>
            )}
          </div>
          <div className="flex max-h-44 flex-wrap gap-1.5 overflow-y-auto">
            {sites.map((site) => (
              <span key={site.origin} className="inline-flex max-w-full items-center gap-0.5">
                <Chip
                  pressed={selected.has(site.origin)}
                  disabled={busy}
                  onToggle={() => toggleSite(site.origin)}
                  title={site.signedIn ? "Looks signed in" : "Open in a tab"}
                >
                  {site.host}
                </Chip>
                <button
                  type="button"
                  aria-label={`Always exclude ${site.host}`}
                  title="Always exclude"
                  disabled={busy}
                  onClick={() => save({ excludedDomains: { add: [site.host] } })}
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={2} aria-hidden />
                </button>
              </span>
            ))}
          </div>
          <dl
            aria-label="What will be sent"
            className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground"
          >
            <dt>To</dt>
            <dd className="text-foreground">
              The shared Tank workspace {workspaceName(policy.workspaceId)}
              {policy.requireVerifiedHardware && " (only if Tank is on verified hardware)"}
            </dd>
            <dt>Opens in</dt>
            <dd className="text-foreground">Every browser with your sync key and this Tank</dd>
            <dt>Data</dt>
            <dd className="text-foreground">{dataLabels}</dd>
          </dl>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              className="flex-1"
              disabled={blocked || selected.size === 0}
              loading={operation === "push"}
              onClick={() => void handlePush()}
            >
              Sync {plural(selected.size)}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={closeDrawer}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {notice?.scope === scope && (
        <p
          role={notice.bad ? "alert" : "status"}
          className={cn("text-xs", notice.bad ? "text-destructive" : "text-muted-foreground")}
        >
          {notice.text}
        </p>
      )}

      <details className="group border-t border-border pt-2.5">
        <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
          <span>Sync controls</span>
          <HugeiconsIcon
            icon={ArrowDown01Icon}
            size={13}
            strokeWidth={1.8}
            className="transition-transform group-open:rotate-180"
            aria-hidden
          />
        </summary>
        <div className="mt-3 flex flex-col gap-4">
          <div role="group" aria-label="What to sync" className="flex flex-col gap-1.5">
            <p className="text-xs text-muted-foreground">What</p>
            <div className="flex flex-wrap gap-1.5">
              {WHAT.map(([key, label, title]) => (
                <Chip
                  key={key}
                  title={title}
                  pressed={policy.what[key]}
                  disabled={busy}
                  onToggle={() => save({ what: { [key]: !policy.what[key] } })}
                >
                  {label}
                </Chip>
              ))}
            </div>
          </div>

          <div role="group" aria-label="Who can open it" className="flex flex-col gap-1.5">
            <p className="text-xs text-muted-foreground">Who can open it</p>
            <p className="text-[11px] text-muted-foreground">{SHARED_ACCESS}</p>
            <label className="mt-1 flex items-start gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                className="mt-0.5 accent-foreground"
                checked={policy.requireVerifiedHardware}
                disabled={busy}
                onChange={(event) => save({ requireVerifiedHardware: event.target.checked })}
              />
              <span>
                Only sync to verified hardware
                <span className="block text-[11px] text-muted-foreground">
                  Nothing is sent unless your Tank says it runs on verified hardware.
                </span>
              </span>
            </label>
          </div>

          <div className="flex flex-col gap-2.5">
            {!policy.problem && picker}
            <DomainList
              label="Only these sites in this workspace"
              placeholder="Any site that is not excluded"
              domains={workspace?.allowedDomains ?? []}
              disabled={busy}
              onChange={(change) =>
                save({ allowedDomains: { workspaceId: policy.workspaceId, ...change } })
              }
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <DomainList
              label="Excluded sites"
              placeholder="Add a domain…"
              domains={policy.excludedDomains}
              disabled={busy}
              onChange={(excludedDomains) => save({ excludedDomains })}
            />
            {missingSensitive.length > 0 && (
              <button
                type="button"
                className="self-start text-[11px] text-muted-foreground hover:text-foreground"
                disabled={busy}
                onClick={() => save({ excludedDomains: { add: missingSensitive } })}
              >
                Exclude banking, crypto & passwords
              </button>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">
              Tank needs your sync key once to open these sessions. The server never gets it.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => void handleCopyKey()}
              >
                Copy sync key
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!policy.enabled || blocked}
                loading={operation === "apply"}
                onClick={() => void handleApply()}
              >
                Bring updates back
              </Button>
            </div>
            <form
              className="flex gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void handleUseKey();
              }}
            >
              <Input
                type="password"
                aria-label="Sync key from another browser"
                placeholder="Use a key from another browser"
                autoComplete="off"
                className="h-7 text-xs"
                disabled={busy}
                value={keyDraft}
                onChange={(event) => setKeyDraft(event.target.value)}
              />
              <Button type="submit" variant="outline" size="xs" disabled={busy || !keyDraft.trim()}>
                Use
              </Button>
            </form>
          </div>
        </div>
      </details>
    </section>
  );
}

import { useAtom, useAtomSet } from "@effect/atom-react";
import { ArrowDown01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Cause, Exit, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useId, useState, type ReactNode } from "react";
import {
  SENSITIVE_DOMAINS,
  type SessionSyncPolicy,
  type SyncReceipt,
  type SyncSite,
  type SyncTargetKey,
  type SyncWhat,
} from "../contracts/session-sync.ts";
import { normalizeHosts } from "../implementation/access-policy.ts";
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

const WHERE: ReadonlyArray<readonly [SyncTargetKey, string, string]> = [
  ["browserTee", "Browser-TEE", "A cloud browser on confidential hardware"],
  ["desktop", "Desktop", "The browser of a linked desktop"],
  ["wasmBrowser", "This browser", "The browser that Tank runs inside a tab"],
  ["homeCvm", "Home", "The browser inside your Home Tank"],
];

const plural = (count: number) => `${count} site${count === 1 ? "" : "s"}`;

export function syncStatusLine(enabled: boolean, receipt: SyncReceipt | null | undefined): string {
  if (!enabled) return "Paused · Nothing leaves this browser";
  if (!receipt) return "Ready · Nothing sent yet";
  const verb = receipt.direction === "push" ? "Synced" : "Updated";
  return `${verb} · ${plural(receipt.origins)} · End-to-end encrypted`;
}

const failureText = (exit: Exit.Exit<unknown, unknown>): string => {
  const error = Exit.isFailure(exit) ? Option.getOrNull(Cause.findErrorOption(exit.cause)) : null;
  return error !== null && typeof error === "object" && "message" in error
    ? String(error.message)
    : "That did not work. Try again.";
};

function Chip({
  pressed,
  onToggle,
  title,
  children,
}: {
  readonly pressed: boolean;
  readonly onToggle: () => void;
  readonly title?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      title={title}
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
  onChange,
}: {
  readonly label: string;
  readonly placeholder: string;
  readonly domains: readonly string[];
  readonly onChange: (domains: readonly string[]) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState("");
  const add = () => {
    const added = normalizeHosts(draft);
    if (added.length === 0) return;
    setDraft("");
    onChange([...new Set([...added, ...domains])]);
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
                onClick={() => onChange(domains.filter((item) => item !== domain))}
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

export function SessionSyncCard({
  atoms,
  policy,
  receipt,
}: {
  readonly atoms: ExtensionAtoms;
  readonly policy: SessionSyncPolicy;
  readonly receipt: SyncReceipt | null | undefined;
}) {
  const saveSettings = useAtomSet(atoms.saveSettingsAtom);
  const [discovering, discover] = useAtom(atoms.discoverSyncSitesAtom, { mode: "promiseExit" });
  const [pushing, push] = useAtom(atoms.pushSessionsAtom, { mode: "promiseExit" });
  const [applying, apply] = useAtom(atoms.applySessionsAtom, { mode: "promiseExit" });
  const getSyncKey = useAtomSet(atoms.getSyncKeyAtom, { mode: "promiseExit" });
  const setSyncKey = useAtomSet(atoms.setSyncKeyAtom, { mode: "promiseExit" });

  const [sites, setSites] = useState<readonly SyncSite[] | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<{ readonly text: string; readonly bad: boolean } | null>(
    null,
  );
  const [keyDraft, setKeyDraft] = useState("");

  const save = (patch: Partial<SessionSyncPolicy>) =>
    saveSettings({ sessionSync: { ...policy, ...patch } });
  const workspace = policy.workspaces.find(({ id }) => id === policy.workspaceId);
  const missingSensitive = SENSITIVE_DOMAINS.filter(
    (domain) => !policy.excludedDomains.includes(domain),
  );

  const closeDrawer = () => {
    setSites(null);
    setSelected(new Set());
  };

  const handleReview = async () => {
    setNotice(null);
    const exit = await discover();
    if (Exit.isFailure(exit)) {
      setNotice({ text: failureText(exit), bad: true });
      return;
    }
    setSites(exit.value);
    setSelected(new Set(exit.value.filter((site) => site.signedIn).map(({ origin }) => origin)));
  };

  const toggleSite = (origin: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(origin)) next.add(origin);
      return next;
    });

  const excludeSite = (site: SyncSite) => {
    const [domain] = normalizeHosts(site.host);
    if (!domain) return;
    save({ excludedDomains: [...new Set([domain, ...policy.excludedDomains])] });
    const under = ({ host }: SyncSite) => {
      const name = host.split(":")[0]!;
      return name === domain || name.endsWith(`.${domain}`);
    };
    const gone = new Set((sites ?? []).filter(under).map(({ origin }) => origin));
    setSites((current) => current?.filter(({ origin }) => !gone.has(origin)) ?? null);
    setSelected((current) => new Set([...current].filter((origin) => !gone.has(origin))));
  };

  const handlePush = async () => {
    setNotice(null);
    const exit = await push([...selected]);
    if (Exit.isFailure(exit)) {
      setNotice({ text: failureText(exit), bad: true });
      return;
    }
    closeDrawer();
    const { skipped } = exit.value;
    if (skipped > 0) setNotice({ text: `${plural(skipped)} had nothing to sync.`, bad: false });
  };

  const handleApply = async () => {
    setNotice(null);
    const exit = await apply();
    setNotice(
      Exit.isFailure(exit)
        ? { text: failureText(exit), bad: true }
        : { text: `Brought ${plural(exit.value.origins)} back into Chrome.`, bad: false },
    );
  };

  const handleCopyKey = async () => {
    const exit = await getSyncKey();
    if (Exit.isFailure(exit)) {
      setNotice({ text: failureText(exit), bad: true });
      return;
    }
    try {
      await navigator.clipboard.writeText(exit.value);
      setNotice({ text: "Sync key copied. Paste it in Tank, and nowhere else.", bad: false });
    } catch {
      setNotice({ text: "Could not copy the sync key.", bad: true });
    }
  };

  const handleUseKey = async () => {
    const exit = await setSyncKey(keyDraft);
    setKeyDraft("");
    setNotice(
      Exit.isFailure(exit)
        ? { text: failureText(exit), bad: true }
        : { text: "This browser now uses that sync key.", bad: false },
    );
  };

  return (
    <section
      aria-label="Session sync"
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xs font-medium text-foreground">Session sync</h2>
          <p id="syncStatus" role="status" className="mt-1 text-xs text-muted-foreground">
            {syncStatusLine(policy.enabled, receipt)}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={policy.enabled}
          aria-label="Session sync"
          onClick={() => {
            closeDrawer();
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

      {policy.enabled && sites === null && (
        <Button
          type="button"
          size="sm"
          className="w-full"
          loading={AsyncResult.isWaiting(discovering)}
          onClick={() => void handleReview()}
        >
          Pull sessions into Tank
        </Button>
      )}

      {policy.enabled && sites !== null && (
        <div
          role="group"
          aria-label="Review sites"
          className="flex flex-col gap-2.5 rounded-md border border-border bg-muted p-3"
        >
          <p className="text-xs text-foreground">
            {sites.length === 0
              ? "No sites to sync. Excluded sites are not listed."
              : `${selected.size} of ${plural(sites.length)} selected`}
          </p>
          <div className="flex max-h-44 flex-wrap gap-1.5 overflow-y-auto">
            {sites.map((site) => (
              <span key={site.origin} className="inline-flex max-w-full items-center gap-0.5">
                <Chip
                  pressed={selected.has(site.origin)}
                  onToggle={() => toggleSite(site.origin)}
                  title={site.signedIn ? "Looks signed in" : "Open in a tab"}
                >
                  {site.host}
                </Chip>
                <button
                  type="button"
                  aria-label={`Always exclude ${site.host}`}
                  title="Always exclude"
                  onClick={() => excludeSite(site)}
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={11} strokeWidth={2} aria-hidden />
                </button>
              </span>
            ))}
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              className="flex-1"
              disabled={selected.size === 0}
              loading={AsyncResult.isWaiting(pushing)}
              onClick={() => void handlePush()}
            >
              Sync selected
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={closeDrawer}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {notice && (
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
                  onToggle={() => save({ what: { ...policy.what, [key]: !policy.what[key] } })}
                >
                  {label}
                </Chip>
              ))}
            </div>
          </div>

          <div role="group" aria-label="Where to sync" className="flex flex-col gap-1.5">
            <p className="text-xs text-muted-foreground">Where</p>
            <div className="flex flex-wrap gap-1.5">
              {WHERE.map(([key, label, title]) => (
                <Chip
                  key={key}
                  title={title}
                  pressed={policy.targets[key]}
                  onToggle={() =>
                    save({ targets: { ...policy.targets, [key]: !policy.targets[key] } })
                  }
                >
                  {label}
                </Chip>
              ))}
            </div>
            <label className="mt-1 flex items-start gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                className="mt-0.5 accent-foreground"
                checked={policy.requireVerifiedHardware}
                onChange={(event) => save({ requireVerifiedHardware: event.target.checked })}
              />
              <span>
                Sign-ins only to verified hardware
                <span className="block text-[11px] text-muted-foreground">
                  Desktop and other ordinary machines get none while this is on.
                </span>
              </span>
            </label>
          </div>

          <div className="flex flex-col gap-2.5">
            <label className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
              <span>Workspace</span>
              <select
                value={policy.workspaceId}
                onChange={(event) => {
                  closeDrawer();
                  save({ workspaceId: event.target.value });
                }}
                className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
              >
                {policy.workspaces.map(({ id }) => (
                  <option key={id} value={id}>
                    {id.charAt(0).toUpperCase() + id.slice(1)}
                  </option>
                ))}
              </select>
            </label>
            <DomainList
              label="Only these sites in this workspace"
              placeholder="Any site that is not excluded"
              domains={workspace?.allowedDomains ?? []}
              onChange={(allowedDomains) =>
                save({
                  workspaces: policy.workspaces.map((item) =>
                    item.id === policy.workspaceId ? { ...item, allowedDomains } : item,
                  ),
                })
              }
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <DomainList
              label="Excluded sites"
              placeholder="Add a domain…"
              domains={policy.excludedDomains}
              onChange={(excludedDomains) => save({ excludedDomains })}
            />
            {missingSensitive.length > 0 && (
              <button
                type="button"
                className="self-start text-[11px] text-muted-foreground hover:text-foreground"
                onClick={() =>
                  save({ excludedDomains: [...policy.excludedDomains, ...missingSensitive] })
                }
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
                onClick={() => void handleCopyKey()}
              >
                Copy sync key
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!policy.enabled}
                loading={AsyncResult.isWaiting(applying)}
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
                value={keyDraft}
                onChange={(event) => setKeyDraft(event.target.value)}
              />
              <Button type="submit" variant="outline" size="xs" disabled={!keyDraft.trim()}>
                Use
              </Button>
            </form>
          </div>
        </div>
      </details>
    </section>
  );
}

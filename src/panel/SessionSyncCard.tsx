import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { ArrowDown01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Exit } from "effect";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  SENSITIVE_DOMAINS,
  SESSION_SYNC_DEFAULTS,
  failureSentence,
  type DomainChange,
  type SessionSyncPatch,
  type SessionSyncPolicy,
  type SyncReceipt,
  type SyncReceipts,
  type SyncSite,
  type SyncBinding,
  type SyncChoice,
  type SyncedSite,
  type SyncedSites,
  type SyncWhat,
} from "../contracts/session-sync.ts";
import type { RedactedSettings } from "../contracts/settings.ts";
import { normalizeHosts } from "../implementation/access-policy.ts";
import {
  exclusionsOf,
  isWorkspaceId,
  patchProblem,
  policyAllows,
  sameBinding,
  syncBinding,
} from "../implementation/session-policy.ts";
import { receiptOf } from "../implementation/session-sync-receipt.ts";
import { Button } from "../ui/components/button.tsx";
import { Input } from "../ui/components/input.tsx";
import { cn } from "../ui/lib/utils.ts";
import type { ExtensionAtoms } from "./atoms.ts";
import { errorOf, failureText } from "./failure.ts";

const WHAT: ReadonlyArray<readonly [keyof SyncWhat, string, string]> = [
  ["cookiesAndAuth", "Sign-in sessions & cookies", "What keeps you signed in"],
  ["openTabs", "Open tabs", "Addresses and titles of the synced sites"],
  ["siteStorage", "Site storage", "Read from sites that are open in a tab"],
  ["indexedDb", "Database names", "Names and versions only, never contents"],
];

const SHARED_ACCESS =
  "Every browser with your sync key and access to this Tank can open what you sync, in the cloud, on a desktop or at home. Tank can't limit it to some of them.";

const plural = (count: number) => `${count} site${count === 1 ? "" : "s"}`;

/** Show the start of long workspace IDs in the compact label. */
export const workspaceName = (id: string): string =>
  /^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(id)
    ? id.slice(0, 8)
    : /^[a-z]+$/.test(id)
      ? id.charAt(0).toUpperCase() + id.slice(1)
      : id;

const when = (at: number): string => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 12 * 60) return `${Math.round(minutes / 60)} h ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

/** The site in front, when it is one that sync could be about. */
const hostOfUrl = (url: string | undefined): string | null => {
  try {
    const parsed = new URL(url ?? "");
    return parsed.protocol === "https:" ? parsed.hostname : null;
  } catch {
    return null;
  }
};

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
  const { interrupted = 0 } = receipt;
  const early = interrupted > 0 ? ` · Stopped early, ${plural(interrupted)} not confirmed` : "";
  return `${verb} · ${plural(receipt.origins)}${partly}${early} · End-to-end encrypted`;
}

const IN_PART = "Some of it did not come back. Open tabs and database names never do.";

/** What these leave behind is taken again only with "Bring back", so the list is shown. */
const NEEDS_THE_LIST: ReadonlySet<unknown> = new Set([
  "history_lost",
  "conflict",
  "cut_off",
  "no_answer",
]);

export function receiptNotice(receipt: SyncReceipt): string {
  const { direction, origins, partial, deferred, skipped, failed } = receipt;
  const { reason = "Tank gave no clear answer." } = receipt;
  const { tooLarge = 0, interrupted = 0, unopened = 0, conflicts = 0, overLimit = 0 } = receipt;
  const parts =
    direction === "push"
      ? [
          skipped > 0 && `${plural(skipped)} left out: excluded, or with nothing to sync.`,
          tooLarge > 0 && `${plural(tooLarge)} left out: too much data.`,
          interrupted > 0 && failureSentence(reason, "unconfirmed", interrupted),
          unopened > 0 &&
            `${plural(unopened)} not replaced: what Tank has does not open with your sync key.`,
          // Only in a receipt of an earlier version, which did not keep the reasons apart.
          failed > 0 && `${plural(failed)} not sent.`,
          conflicts > 0 &&
            `Changed meanwhile: ${plural(conflicts)}. Another browser synced, and nothing of it was replaced. Sync now sends yours.`,
          overLimit > 0 && `${plural(overLimit)} left out: Tank is full.`,
        ]
      : [
          `Brought ${plural(origins)} back into Chrome.`,
          partial > 0 &&
            `In part: ${plural(partial)}. ${IN_PART} For anything else, press Bring back in the list.`,
          deferred > 0 && `${plural(deferred)} must be open in a tab first.`,
          failed > 0 &&
            `${plural(failed)} could not be restored. ${failed > 1 ? "The first one: " : ""}${reason}`,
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

const codeOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
  const error = errorOf(exit);
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
};

const unread = ({ text }: { readonly text: string }) => `The list could not be read again: ${text}`;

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
        "max-w-full truncate rounded-md border px-2 py-1 text-xs transition-colors",
        pressed
          ? "border-agent bg-agent-surface font-medium text-agent"
          : "border-input bg-card text-muted-foreground hover:text-foreground",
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
      <label htmlFor={id} className="text-xs font-medium">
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
        // A row at the edge fades out, which says that there is more. The space below the last one
        // keeps it clear of that.
        <div className="-mb-2 flex max-h-28 scroll-pb-4 flex-wrap gap-1.5 overflow-y-auto mask-[linear-gradient(to_bottom,black_calc(100%-1.25rem),transparent)] pb-4">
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

const ADD_WORKSPACE = "+";

function WorkspacePicker({
  policy,
  disabled,
  onChange,
}: {
  readonly policy: SessionSyncPolicy;
  readonly disabled: boolean;
  readonly onChange: (patch: SessionSyncPatch) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const problemId = useId();
  const id = draft?.trim() ?? "";
  const edit = (text: string | null) => {
    setDraft(text);
    setProblem(null);
  };
  const own = SESSION_SYNC_DEFAULTS.workspaces.some((item) => item.id === policy.workspaceId);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3 text-xs">
        <label htmlFor="syncWorkspace" className="font-medium">
          Workspace
        </label>
        <select
          id="syncWorkspace"
          value={policy.workspaceId}
          disabled={disabled}
          onChange={(event) =>
            event.target.value === ADD_WORKSPACE
              ? edit("")
              : onChange({ workspaceId: event.target.value })
          }
          className="h-8 max-w-[60%] min-w-0 rounded-md border border-input bg-card px-2 text-xs text-foreground"
        >
          {policy.problem && (
            <option value="" disabled>
              Pick one
            </option>
          )}
          {policy.workspaces.map((item) => (
            <option key={item.id} value={item.id}>
              {workspaceName(item.id)}
            </option>
          ))}
          <option value={ADD_WORKSPACE}>Add another…</option>
        </select>
      </div>
      {draft !== null && (
        <form
          aria-label="Add a workspace"
          className="flex gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!isWorkspaceId(id)) return;
            const patch = { addWorkspace: id, workspaceId: id };
            const refusal = patchProblem(policy, patch);
            setProblem(refusal);
            if (refusal !== null) return;
            onChange(patch);
            setDraft(null);
          }}
        >
          <Input
            aria-label="Workspace ID"
            placeholder="Workspace ID"
            autoComplete="off"
            autoFocus
            spellCheck={false}
            className="h-8 text-xs"
            aria-invalid={problem !== null}
            aria-describedby={problem !== null ? problemId : undefined}
            value={draft}
            onChange={(event) => edit(event.target.value)}
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={disabled || !isWorkspaceId(id)}
          >
            Add
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => edit(null)}>
            Cancel
          </Button>
        </form>
      )}
      {problem !== null && (
        <p id={problemId} role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      )}
      {!own && !policy.problem && (
        <button
          type="button"
          disabled={disabled}
          className="self-end text-xs text-muted-foreground hover:text-foreground"
          onClick={() =>
            onChange({
              removeWorkspace: policy.workspaceId,
              workspaceId: SESSION_SYNC_DEFAULTS.workspaceId,
            })
          }
        >
          Forget this workspace here
        </button>
      )}
    </div>
  );
}

function SyncedRow({
  site,
  disabled,
  asking,
  onAsk,
  onBringBack,
  onRemove,
}: {
  readonly site: SyncedSite;
  readonly disabled: boolean;
  /** Whether the question of "Bring back" is open. */
  readonly asking: boolean;
  /** Opens or closes that question. Without it this copy can't be brought back here. */
  readonly onAsk: ((open: boolean) => void) | undefined;
  readonly onBringBack: () => void;
  readonly onRemove: () => void;
}) {
  if (asking && onAsk) {
    return (
      <li>
        <div
          role="group"
          aria-label={`Bring back ${site.host}`}
          className="my-2 flex flex-col gap-2 rounded-md border border-border bg-muted p-2.5"
        >
          <p className="text-xs">
            Bring back <span className="font-medium">{site.host}</span>, sent by{" "}
            {site.from ?? "another browser"} {when(site.updatedAt)}? It replaces what this browser
            has for the site now.
          </p>
          <div className="flex gap-2">
            <Button type="button" size="xs" disabled={disabled} onClick={onBringBack}>
              Bring back
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={disabled}
              onClick={() => onAsk(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      </li>
    );
  }
  return (
    <li className="flex items-center justify-between gap-2 py-2">
      <div className="min-w-0">
        <p className="truncate text-xs font-medium">{site.host}</p>
        <p className="truncate text-xs text-muted-foreground">
          {when(site.updatedAt)}
          {site.from && ` · ${site.from}`}
          {!site.ownKey && <span className="text-warning"> · Another sync key</span>}
        </p>
      </div>
      <div className="flex shrink-0">
        {onAsk && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label={`Bring back ${site.host}…`}
            disabled={disabled}
            onClick={() => onAsk(true)}
          >
            Bring back
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={`Remove ${site.host} from Tank`}
          disabled={disabled}
          // After the first click another copy or another site may be here, so a double click is one press.
          onClick={(event) => {
            if (event.detail <= 1) onRemove();
          }}
        >
          Remove
        </Button>
      </div>
    </li>
  );
}

type Operation = "review" | "push" | "apply" | "back" | "key" | "list" | "remove" | "clear";
interface Notice {
  readonly text: string;
  readonly bad: boolean;
  /** What went wrong after what `text` says was done. */
  readonly problem?: string | undefined;
}

/** One copy of a site. A newer one of the same site is another copy. */
const copyOf = ({ id, version }: SyncedSite): string => JSON.stringify([id, version]);

/** What an answer or a notice speaks about. Under another workspace, server or sign-in it is not shown. */
const scopeOf = ({ executorUrl, credentialGeneration, workspaceId }: SyncBinding): string =>
  JSON.stringify([executorUrl, credentialGeneration, workspaceId]);

export function SessionSyncCard({
  atoms,
  settings,
  receipts,
  choice,
  activeUrl,
}: {
  readonly atoms: ExtensionAtoms;
  readonly settings: RedactedSettings;
  readonly receipts: SyncReceipts | null | undefined;
  /** The sites sent before in this workspace. "Sync now" sends them again. */
  readonly choice?: SyncChoice | undefined;
  readonly activeUrl?: string | undefined;
}) {
  const policy = settings.sessionSync;
  const patchPolicy = useAtomSet(atoms.patchSessionSyncAtom, { mode: "promiseExit" });
  const requestCookieAccess = useAtomSet(atoms.requestCookieAccessAtom, { mode: "promiseExit" });
  const discover = useAtomSet(atoms.discoverSyncSitesAtom, { mode: "promiseExit" });
  const push = useAtomSet(atoms.pushSessionsAtom, { mode: "promiseExit" });
  const apply = useAtomSet(atoms.applySessionsAtom, { mode: "promiseExit" });
  const getSyncKey = useAtomSet(atoms.getSyncKeyAtom, { mode: "promiseExit" });
  const setSyncKey = useAtomSet(atoms.setSyncKeyAtom, { mode: "promiseExit" });

  const listSynced = useAtomSet(atoms.listSyncedAtom, { mode: "promiseExit" });
  const bringBack = useAtomSet(atoms.bringBackAtom, { mode: "promiseExit" });
  const removeSynced = useAtomSet(atoms.removeSyncedAtom, { mode: "promiseExit" });
  const clearSynced = useAtomSet(atoms.clearSyncedAtom, { mode: "promiseExit" });

  const statusRead = useAtomSet(atoms.statusReadAtom, { mode: "promiseExit" });

  const [listed, setListed] = useState<SyncedSites | null>(null);
  /** The workspace that the question of "Clear" was asked in. It is shown only there. */
  const [confirmClear, setConfirmClear] = useState<string | null>(null);
  /** The copy that "Bring back" asks about. Once another copy of the site is listed, it asks no more. */
  const [asking, setAsking] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [sites, setSites] = useState<readonly SyncSite[] | null>(null);
  /** The choice that the review began with. */
  const [reviewedChoice, setReviewedChoice] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  /** Its scope is null when it is about none of what is shown, so that a switch can't hide it. */
  const [notice, setNotice] = useState<(Notice & { readonly scope: string | null }) | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [saves, setSaves] = useState(0);
  const running = useRef(false);
  const lastSave = useRef<Promise<unknown>>(Promise.resolve());

  const binding = syncBinding(settings);
  const scope = scopeOf(binding);
  /** The one place that decides whether a list is of what the panel shows. */
  const synced = listed && scopeOf(listed) === scope ? listed : null;
  const what = JSON.stringify(policy.what);
  const latest = useRef(settings);
  // Before anything else runs, so that no answer is taken for a workspace that has just been left.
  useLayoutEffect(() => {
    latest.current = settings;
  }, [settings]);

  // What was found under other settings is dropped as soon as those settings stop allowing it.
  const [reviewed, setReviewed] = useState({ binding, scope, what });
  if (!sameBinding(reviewed.binding, binding)) {
    setReviewed({ binding, scope, what });
    if (reviewed.scope !== scope) {
      setNotice((current) => (current?.scope === null ? current : null));
      setListed(null);
      setConfirmClear(null);
    }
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
        else if (exit.value) setNotice({ text: exit.value, bad: true, scope: null });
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
    /** For what the user did not ask for: it leaves the last answer where it is. */
    quiet = false,
  ) => {
    if (running.current) return;
    running.current = true;
    setOperation(name);
    if (!quiet) setNotice(null);
    try {
      const outcome = await work();
      if (outcome) setNotice({ scope, ...outcome });
    } finally {
      running.current = false;
      setOperation(null);
    }
  };

  /** Chrome shows its question only right after a click, so nothing may be awaited before this. */
  const askForCookies = async (): Promise<Notice | null> => {
    if (!policy.what.cookiesAndAuth) return null;
    const exit = await requestCookieAccess();
    if (Exit.isSuccess(exit) && exit.value) return null;
    return {
      text: "Chrome did not allow access to cookies. Try again and allow it, or turn off Sign-in sessions & cookies under Sync controls. Everything else keeps working.",
      bad: true,
    };
  };
  const cookieRefusal = async (): Promise<Notice | null> => {
    const refusal = await askForCookies();
    // Sites on review were found with access to cookies that is gone now.
    if (refusal) closeDrawer();
    return refusal;
  };

  /** The background may find the access to cookies gone after Chrome had just confirmed it. */
  const syncFailure = (exit: Exit.Exit<unknown, unknown>): Notice => {
    if (codeOf(exit) === "no_cookie_access") closeDrawer();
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
          scope: scopeOf(syncBinding(latest.current)),
        };
      }
      setSites(exit.value.sites);
      setReviewedChoice(exit.value.choiceId);
      const before = new Set(choice?.origins);
      setSelected(
        new Set(exit.value.sites.flatMap(({ origin }) => (before.has(origin) ? [origin] : []))),
      );
      return null;
    });

  const toggleSite = (origin: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(origin)) next.add(origin);
      return next;
    });

  /** What Tank has now. Null when the panel has gone on to another workspace, which is not asked for here. */
  const readSynced = async (): Promise<Notice | SyncedSites | null> => {
    const now = syncBinding(latest.current);
    if (scopeOf(now) !== scope) return null;
    const exit = await listSynced(now);
    if (Exit.isFailure(exit)) return { text: failureText(exit), bad: true };
    setListed(exit.value);
    return exit.value;
  };

  /**
   * After an answer that leaves open what is in Tank: the list says it, so it is read again and
   * shown. What is chosen may have changed too.
   */
  const readWhatIsThere = async () => {
    const [answer, status] = await Promise.all([readSynced(), statusRead()]);
    const problem = answer && "text" in answer ? unread(answer) : undefined;
    if (!problem) setListOpen(true);
    const chosen = Exit.isSuccess(status) ? status.value.chosenSites?.origins : undefined;
    return { problem, chosen };
  };
  const showWhatIsThere = async (): Promise<Pick<Notice, "problem">> => {
    const { problem } = await readWhatIsThere();
    return { problem };
  };

  /**
   * After a confirmed removal: the rows go at once, and what is chosen and what is in Tank is read
   * again. Until then the operation goes on, so "Sync now" can't send what was just taken out.
   */
  const readAfterRemoval = async (gone: (site: SyncedSite) => boolean) => {
    setListed((list) => list && { ...list, sites: list.sites.filter((site) => !gone(site)) });
    const [answer] = await Promise.all([readSynced(), statusRead()]);
    return answer && "text" in answer ? { problem: unread(answer) } : { sites: answer?.sites };
  };

  const handleList = () =>
    run("list", async () => {
      const answer = await readSynced();
      return answer && "text" in answer ? answer : null;
    });

  /** The question names the number, so it is asked for first. */
  const handleAskClear = () =>
    run("list", async () => {
      const answer = await readSynced();
      if (!answer || "text" in answer) return answer;
      if (answer.sites.length === 0) {
        return { text: "Nothing is synced in this workspace.", bad: false };
      }
      setConfirmClear(scope);
      return null;
    });

  const handleClear = () =>
    run("clear", async () => {
      const exit = await clearSynced(binding);
      setConfirmClear(null);
      // What was picked before must not go straight back with one more press.
      closeDrawer();
      if (Exit.isFailure(exit)) {
        return { text: failureText(exit), bad: true, ...(await showWhatIsThere()) };
      }
      const { problem } = await readAfterRemoval(() => true);
      return { text: `Removed ${plural(exit.value)} from Tank.`, bad: false, problem };
    });

  const handleRemove = (site: SyncedSite) =>
    run("remove", async () => {
      const { id, version, origin } = site;
      const exit = await removeSynced({ ...binding, id, version, origin });
      // What was picked before the site was taken out must not go back with one more press.
      closeDrawer();
      if (Exit.isFailure(exit)) {
        return { text: failureText(exit), bad: true, ...(await showWhatIsThere()) };
      }
      const replaced = exit.value === "replaced";
      const now = await readAfterRemoval((other) => !replaced && other.origin === origin);
      if (replaced) {
        // Another browser may have taken that one out too, while the list was read.
        const there = now.sites?.some((other) => other.origin === origin);
        const text = there
          ? `${site.host} was synced again meanwhile, so it is still in Tank. Press Remove again to take it out.`
          : `${site.host} was synced again meanwhile, so it was not removed.`;
        return { text, bad: there !== false, problem: now.problem };
      }
      const text =
        exit.value === "absent"
          ? `${site.host} was already gone from Tank.`
          : `Removed ${site.host} from Tank.`;
      return { text, bad: false, problem: now.problem };
    });

  const handlePush = (sending: SyncChoice) =>
    run("push", async () => {
      // Refused, the review stays: only it knows what was taken out.
      const refusal = await askForCookies();
      if (refusal) return refusal;
      const exit = await push({ ...binding, ...sending });
      if (Exit.isFailure(exit)) {
        const { problem, chosen } = await readWhatIsThere();
        // The review is over once its choice is saved. Until then only the review knows what was taken
        // out, and "Sync now" would send the old choice. One of an old choice can only be refused.
        const isSaved =
          chosen?.length === sending.origins.length &&
          sending.origins.every((origin) => chosen.includes(origin));
        if (isSaved || codeOf(exit) === "choice_changed") closeDrawer();
        const text =
          isSaved && codeOf(exit) === "no_answer"
            ? failureSentence(failureText(exit), "unconfirmed", sending.origins.length)
            : failureText(exit);
        return { text, bad: true, problem };
      }
      closeDrawer();
      const text = receiptNotice(exit.value);
      if (hasProblem(exit.value)) return { text, bad: true, ...(await showWhatIsThere()) };
      // A list that is open would otherwise show how things were, and "Sync now" send the old choice.
      await Promise.all([synced && readSynced(), statusRead()]);
      return text ? { text, bad: false } : null;
    });

  const applyFailure = async (exit: Exit.Exit<unknown, unknown>): Promise<Notice> => {
    const failure = syncFailure(exit);
    const code = codeOf(exit);
    // Nobody knows how far it came, so it may be counted as taken.
    const text = code === "no_answer" ? failureSentence(failure.text, "counted") : failure.text;
    return { ...failure, text, ...(NEEDS_THE_LIST.has(code) ? await showWhatIsThere() : {}) };
  };

  const handleApply = () =>
    run("apply", async () => {
      const refusal = await cookieRefusal();
      if (refusal) return refusal;
      const exit = await apply(binding);
      if (Exit.isFailure(exit)) return applyFailure(exit);
      const said = { text: receiptNotice(exit.value), bad: hasProblem(exit.value) };
      return said.bad ? { ...said, ...(await showWhatIsThere()) } : said;
    });

  const handleBringBack = (site: SyncedSite) =>
    run("back", async () => {
      const refusal = await cookieRefusal();
      if (refusal) return refusal;
      const { id, version, origin } = site;
      const exit = await bringBack({ ...binding, id, version, origin });
      setAsking(null);
      if (Exit.isFailure(exit)) return applyFailure(exit);
      const { partial } = exit.value;
      return partial > 0
        ? {
            text: `In part: ${site.host}. ${IN_PART}`,
            bad: hasProblem(exit.value),
          }
        : { text: `Brought ${site.host} back into Chrome.`, bad: false };
    });

  const handleCopyKey = () =>
    run("key", async () => {
      const exit = await getSyncKey();
      if (Exit.isFailure(exit)) return { text: failureText(exit), bad: true };
      try {
        await navigator.clipboard.writeText(exit.value);
        return { text: "Sync key copied. Paste it only in a browser you trust.", bad: false };
      } catch {
        return { text: "Could not copy the sync key.", bad: true };
      }
    });

  const handleUseKey = () =>
    run("key", async () => {
      const exit = await setSyncKey(keyDraft);
      setKeyDraft("");
      if (Exit.isFailure(exit)) return { text: failureText(exit), bad: true };
      return { text: "This browser now uses that sync key.", bad: false };
    });

  // Which sessions have another key was worked out with the old one, so a list on screen is read
  // again, after whatever runs now. This also covers a key that was taken in another panel.
  const keyChanges = useAtomValue(atoms.syncKeyChangesAtom);
  const keySeen = useRef(keyChanges);
  useEffect(() => {
    if (busy || keySeen.current === keyChanges) return;
    keySeen.current = keyChanges;
    if (!synced) return;
    const readAgain = async (): Promise<Notice | null> => {
      setListed(null);
      setConfirmClear(null);
      const answer = await readSynced();
      if (!answer || !("text" in answer)) return null;
      const text = `The sync key changed, but the synced sessions could not be read again: ${answer.text}`;
      return { text, bad: true };
    };
    queueMicrotask(() => void run("list", readAgain, true));
  });

  const activeHost = hostOfUrl(activeUrl);
  const activeExclusions = activeHost ? exclusionsOf(`https://${activeHost}`, policy) : [];
  // An exclusion of the whole parent domain also protects its other sites, so it is not undone here.
  const wider = activeExclusions.find((domain) => domain !== activeHost);
  const ready = policy.enabled && policy.sharedAccessConfirmed;
  const again = (choice?.origins ?? []).filter((origin) => policyAllows(origin, policy));

  const dataLabels =
    WHAT.filter(([key]) => policy.what[key])
      .map(([, label]) => label)
      .join(", ") || "Nothing";

  const picker = <WorkspacePicker policy={policy} disabled={blocked} onChange={save} />;

  return (
    <section
      aria-label="Session sync"
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold">Session sync</h2>
          <p id="syncStatus" role="status" className="mt-0.5 text-xs text-muted-foreground">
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
            policy.enabled ? "border-primary bg-primary" : "border-muted-foreground bg-muted",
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

      {ready && sites === null && (
        <div className="flex flex-col gap-2">
          {choice && again.length > 0 && (
            <Button
              type="button"
              disabled={blocked}
              loading={operation === "push"}
              title={again.map((origin) => new URL(origin).host).join(", ")}
              onClick={() => void handlePush({ origins: again, choiceId: choice.choiceId })}
            >
              Sync now
            </Button>
          )}
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              size={again.length > 0 ? "sm" : "default"}
              variant={again.length > 0 ? "outline" : "default"}
              className={again.length > 0 ? undefined : "col-span-2"}
              disabled={blocked}
              loading={operation === "review"}
              onClick={() => void handleReview()}
            >
              {again.length > 0 ? "Change sites" : "Choose sites to sync"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={again.length > 0 ? undefined : "col-span-2"}
              title="Bring newer sessions from Tank into Chrome"
              disabled={blocked}
              loading={operation === "apply"}
              onClick={() => void handleApply()}
            >
              Bring updates back
            </Button>
          </div>
        </div>
      )}

      {ready && sites !== null && (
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
            className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-xs text-muted-foreground"
          >
            <dt>To</dt>
            <dd className="text-foreground">
              Workspace {workspaceName(policy.workspaceId)}, shared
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
              onClick={() => void handlePush({ origins: [...selected], choiceId: reviewedChoice })}
            >
              Sync {plural(selected.size)}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={closeDrawer}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {notice && (notice.scope === null || notice.scope === scope) && (
        <p
          role={notice.bad ? "alert" : "status"}
          className={cn("text-xs", notice.bad ? "text-destructive" : "text-muted-foreground")}
        >
          {notice.text}
        </p>
      )}
      {notice?.problem && notice.scope === scope && (
        <p role="alert" className="text-xs text-destructive">
          {notice.problem}
        </p>
      )}

      {activeHost && !policy.problem && (
        <div className="flex items-center justify-between gap-2 rounded-md bg-muted px-2.5 py-1.5 text-xs">
          <span className="min-w-0 truncate">
            <span className="font-medium">{activeHost}</span>
            <span className="text-muted-foreground">
              {activeExclusions.length === 0
                ? " · May be synced"
                : wider
                  ? ` · Excluded by ${wider}`
                  : " · Never synced"}
            </span>
          </span>
          {!wider && (
            <button
              type="button"
              disabled={busy}
              className="shrink-0 font-medium underline-offset-4 hover:underline"
              aria-label={
                activeExclusions.length > 0
                  ? `Allow sync of ${activeHost}`
                  : `Exclude ${activeHost}`
              }
              onClick={() =>
                save({
                  excludedDomains:
                    activeExclusions.length > 0 ? { remove: [activeHost] } : { add: [activeHost] },
                })
              }
            >
              {activeExclusions.length > 0 ? "Allow" : "Exclude"}
            </button>
          )}
        </div>
      )}

      {!policy.problem && (
        <details
          className="group border-t border-border pt-2.5"
          open={listOpen}
          onToggle={(event) => {
            setListOpen(event.currentTarget.open);
            if (event.currentTarget.open && !synced) void handleList();
          }}
        >
          <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium select-none [&::-webkit-details-marker]:hidden">
            <span>Synced sessions</span>
            <HugeiconsIcon
              icon={ArrowDown01Icon}
              size={14}
              className="text-muted-foreground transition-transform group-open:rotate-180"
              aria-hidden
            />
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {synced
                  ? `${synced.sites.length} synced session${synced.sites.length === 1 ? "" : "s"} in this workspace`
                  : operation === "list"
                    ? "Reading from Tank…"
                    : "Not read yet"}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void handleList()}
              >
                Refresh
              </Button>
            </div>
            {synced && synced.sites.length > 0 && (
              <ul className="flex max-h-56 flex-col divide-y divide-border overflow-y-auto">
                {synced.sites.map((site) => (
                  <SyncedRow
                    key={site.id}
                    site={site}
                    disabled={blocked}
                    asking={asking === copyOf(site)}
                    onAsk={
                      ready && site.ownKey
                        ? (open) => setAsking(open ? copyOf(site) : null)
                        : undefined
                    }
                    onBringBack={() => void handleBringBack(site)}
                    onRemove={() => void handleRemove(site)}
                  />
                ))}
              </ul>
            )}
            {synced?.otherWorkspaces.map(({ id, count }) => (
              <div key={id} className="flex items-center justify-between gap-2 text-xs">
                <span className="min-w-0 truncate text-muted-foreground" title={id}>
                  Workspace {workspaceName(id)} · {count} more
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-label={`Switch to workspace ${workspaceName(id)}`}
                  disabled={blocked}
                  onClick={() => save({ addWorkspace: id, workspaceId: id })}
                >
                  Switch
                </Button>
              </div>
            ))}
          </div>
        </details>
      )}

      {confirmClear === scope && synced ? (
        <div
          role="group"
          aria-label="Confirm clearing"
          className="flex flex-col gap-2.5 rounded-md border border-destructive bg-destructive-surface p-3"
        >
          <p className="text-xs">
            Remove{" "}
            {synced.sites.length === 1 ? "the session" : `all ${synced.sites.length} sessions`} from
            Tank? Only the workspace{" "}
            <code className="font-mono text-[11px] font-medium break-all">
              {policy.workspaceId}
            </code>{" "}
            is affected. You stay signed in on your browsers.
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={blocked}
              loading={operation === "clear"}
              onClick={() => void handleClear()}
            >
              Clear
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setConfirmClear(null)}
            >
              Keep
            </Button>
          </div>
        </div>
      ) : (
        !policy.problem && (
          <button
            type="button"
            disabled={blocked}
            onClick={() => void handleAskClear()}
            className="self-start text-xs font-medium text-destructive underline-offset-4 hover:underline disabled:opacity-50"
          >
            Clear synced sessions
          </button>
        )
      )}

      <details className="group border-t border-border pt-2.5">
        <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium select-none [&::-webkit-details-marker]:hidden">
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
            <p className="text-xs font-medium">What to sync</p>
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
            <p className="text-xs font-medium">Who can open it</p>
            <p className="text-xs text-muted-foreground">{SHARED_ACCESS}</p>
            <label className="mt-1 flex items-start gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                className="mt-0.5 accent-primary"
                checked={policy.requireVerifiedHardware}
                disabled={busy}
                onChange={(event) => save({ requireVerifiedHardware: event.target.checked })}
              />
              <span>
                Only sync to verified hardware
                <span className="block text-xs text-muted-foreground">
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
                className="self-start text-xs text-muted-foreground hover:text-foreground"
                disabled={busy}
                onClick={() => save({ excludedDomains: { add: missingSensitive } })}
              >
                Exclude banking, crypto & passwords
              </button>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">
              Only share this key with a browser you trust. It can open your saved sign-ins.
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
                placeholder="Paste a sync key"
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

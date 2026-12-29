import { useAtom, useAtomSet } from "@effect/atom-react";
import {
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  Copy01Icon,
  Search01Icon,
  Tick02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Exit } from "effect";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";
import type { ExtensionStatus } from "../contracts/rpc.ts";
import {
  executorOrigin,
  hostLabel,
  keyHandoff,
  keyHelpLine,
  tokensUrl,
} from "../implementation/key-help.ts";
import { Button } from "../ui/components/button.tsx";
import { Input } from "../ui/components/input.tsx";
import { Spinner } from "../ui/components/spinner.tsx";
import { cn } from "../ui/lib/utils.ts";
import { deriveGlance, type ExtensionAtoms } from "./atoms.ts";

/** Whether the server offers a sign-in in the browser. Unknown until it was asked. */
type SignIn = "offered" | "missing" | "unknown";

const isFullUrl = (text: string): boolean => /^https?:\/\//i.test(text);

/** Connects this browser, or changes a connection that is live. One button does the usual case. */
export function ConnectCard({
  atoms,
  status,
  live,
  claimBoot,
  autoBoot,
  onClose,
}: {
  readonly atoms: ExtensionAtoms;
  readonly status: ExtensionStatus | undefined;
  /** The browser is connected, and the user is changing that. */
  readonly live: boolean;
  /** Kept by the panel: looking for a server on its own happens once for each time it opens. */
  /** True once in the life of the panel: only then does it connect by itself. */
  readonly claimBoot: () => boolean;
  readonly autoBoot: boolean;
  readonly onClose: () => void;
}) {
  const [detectResult, runDetect] = useAtom(atoms.detectAtom, { mode: "promiseExit" });
  const discoverOAuth = useAtomSet(atoms.discoverOAuthAtom, { mode: "promiseExit" });
  const [signInResult, startSignIn] = useAtom(atoms.startDeviceSignInAtom, {
    mode: "promiseExit",
  });
  const [cancelResult, cancelSignIn] = useAtom(atoms.cancelDeviceSignInAtom, {
    mode: "promiseExit",
  });
  const [connectResult, runConnect] = useAtom(atoms.connectAtom, { mode: "promiseExit" });
  const saveUrl = useAtomSet(atoms.saveUrlAtom, { mode: "promiseExit" });
  const [disconnectResult, runDisconnect] = useAtom(atoms.disconnectAtom, { mode: "promiseExit" });

  const settings = status?.settings;
  const [typedUrl, setTypedUrl] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const [asked, setAsked] = useState<{ readonly url: string; readonly signIn: SignIn } | null>(
    null,
  );
  const [hint, setHint] = useState("");
  const [candidates, setCandidates] = useState<readonly string[]>([]);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");

  const detecting = AsyncResult.isWaiting(detectResult);
  const startingSignIn = AsyncResult.isWaiting(signInResult);
  const connecting = AsyncResult.isWaiting(connectResult);
  const disconnecting = AsyncResult.isWaiting(disconnectResult);

  const url = typedUrl ?? settings?.executorUrl ?? "";
  const origin = executorOrigin(url);
  const savedOrigin = executorOrigin(settings?.executorUrl);
  const sameServer = origin !== null && origin === savedOrigin;
  const replacing = Boolean(settings?.hasCredential) && sameServer;
  const signIn: SignIn =
    asked?.url === url.trim()
      ? asked.signIn
      : typedUrl === null && status?.executor.ok && settings?.executorUrl
        ? status.oauth.supported
          ? "offered"
          : "missing"
        : "unknown";

  const pending = status?.deviceSignIn ?? null;
  const approving = pending?.status === "pending" || pending?.status === "verifying";
  const approvalUrl = pending?.verificationUriComplete || pending?.verificationUri;

  // A new sign-in replaced the one that was live, so there is nothing left to change.
  const signature = `${settings?.authMethod}:${settings?.registeredAt}:${settings?.executorUrl}`;
  const before = useRef(signature);
  const running = useRef(false);
  const untouched = useRef(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (live && !approving && signature !== before.current) onClose();
  }, [approving, live, onClose, signature]);

  useEffect(() => {
    if (!autoBoot || !status || !claimBoot()) return;
    const saved = status.settings.executorUrl;
    if (!saved) {
      void runDetect([]).then((exit) => {
        // The search takes a while. Whatever the user did meanwhile counts more.
        if (untouched.current && Exit.isSuccess(exit) && exit.value.ok && exit.value.url) {
          void saveUrl(exit.value.url);
        }
      });
    } else if (
      status.settings.hasCredential &&
      status.channel.mode !== "reverse" &&
      !status.channel.authRejected &&
      !status.settings.authRejected &&
      status.executor.ok
    ) {
      void runConnect({ executorUrl: saved, reason: "auto" });
    }
  }, [autoBoot, claimBoot, runConnect, runDetect, saveUrl, status]);

  const askSignIn = async (target: string): Promise<SignIn> => {
    if (!isFullUrl(target)) return "unknown";
    const exit = await discoverOAuth(target);
    if (Exit.isFailure(exit)) return "unknown";
    const found = exit.value.supported ? "offered" : "missing";
    setAsked({ url: target, signIn: found });
    return found;
  };

  /** A full address as it is, or a name that was found on the network. */
  const resolve = async (): Promise<string | null> => {
    const text = url.trim();
    if (!text) {
      setHint("Type your Tank address first.");
      return null;
    }
    if (isFullUrl(text)) return text;
    setHint("Looking for Tank…");
    const exit = await runDetect([text]);
    if (Exit.isSuccess(exit) && exit.value.ok && exit.value.url) {
      setTypedUrl(exit.value.url);
      setCandidates([]);
      setHint("");
      return exit.value.url;
    }
    setCandidates(Exit.isSuccess(exit) ? (exit.value.tried ?? []) : []);
    setHint(
      (Exit.isSuccess(exit) && exit.value.error) || "Nothing found there. Type the full address.",
    );
    return null;
  };

  /**
   * A pasted key is for the address it was pasted under. It goes to another server, such as one that
   * was found on the network, only once the user sees that address and presses the button again.
   */
  const keyIsFor = (target: string): boolean => {
    try {
      const typed = url.trim();
      const found = new URL(target);
      // Another port is another server, also under the same name.
      return isFullUrl(typed)
        ? found.origin === new URL(typed).origin
        : found.host === new URL(`https://${typed}`).host;
    } catch {
      return false;
    }
  };
  const askAgain = (target: string) =>
    setHint(`Found ${hostLabel(target)}. Press Connect to use your key there.`);

  const connect = async (target: string, reuse = false) => {
    if (!key.trim() && !(settings?.hasCredential && (reuse || sameServer))) {
      setKeyOpen(true);
      setHint("Paste the API key.");
      return;
    }
    setHint("");
    const exit = await runConnect({
      executorUrl: target,
      executorApiKey: key.trim() || undefined,
    });
    if (Exit.isFailure(exit)) return setHint("Could not connect. Try again.");
    if (!exit.value.ok) return setHint(exit.value.error || "Could not connect. Try again.");
    setKey("");
    setTypedUrl(null);
    setKeyOpen(false);
    onClose();
  };

  const signInAt = async (target: string) => {
    setHint("");
    const exit = await startSignIn(target);
    if (Exit.isSuccess(exit) && exit.value.ok) return;
    setKeyOpen(true);
    setHint(
      Exit.isSuccess(exit) && !exit.value.ok
        ? exit.value.error
        : "Could not start the sign-in. Try an API key.",
    );
  };

  /** The one button: it finds out itself how this server wants to be asked. */
  const handleMain = async () => {
    const target = await resolve();
    if (!target) return;
    if (key.trim()) return keyIsFor(target) ? connect(target) : askAgain(target);
    const way = signIn === "unknown" || target !== url.trim() ? await askSignIn(target) : signIn;
    if (way === "missing") {
      if (target !== settings?.executorUrl && !settings?.hasCredential) await saveUrl(target);
      return connect(target);
    }
    return signInAt(target);
  };

  const handleKey = async () => {
    const target = await resolve();
    if (!target) return;
    if (key.trim() && !keyIsFor(target)) return askAgain(target);
    await connect(target);
  };

  const choose = async (target: string) => {
    const previous = savedOrigin;
    const mayUseKey = keyIsFor(target);
    setTypedUrl(null);
    setCandidates([]);
    await saveUrl(target);
    await askSignIn(target);
    if (key.trim()) return mayUseKey ? connect(target) : askAgain(target);
    if (settings?.hasCredential && executorOrigin(target) === previous) {
      await connect(target, true);
    }
  };

  const handleFind = async () => {
    setHint("Looking for Tank…");
    const typed = url.trim();
    const saved = settings?.executorUrl ?? "";
    const exit = await runDetect(typed ? [typed] : []);
    if (Exit.isFailure(exit)) return setHint("Could not search. Try again.");
    const found = exit.value;
    // Another server that answers must not take the place of a saved one that is only offline.
    const keepSaved =
      saved !== "" && (!typed || typed === saved) && status?.executor.verdict === "unreachable";
    if (found.ok && found.url && !keepSaved) {
      setHint(`Found ${hostLabel(found.url)}`);
      return choose(found.url);
    }
    setCandidates(found.tried ?? []);
    setHint(
      keepSaved
        ? "Your saved Tank is offline. Pick another only if you mean to switch."
        : found.error || "Nothing found. Type your Tank address.",
    );
  };

  /** One at a time: a second press must not save or send the sign-in twice. */
  const once = async (work: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    untouched.current = false;
    setBusy(true);
    try {
      await work();
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const handleClose = () => {
    if (approving) void cancelSignIn();
    onClose();
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(keyHandoff(url));
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
    setTimeout(() => setCopied("idle"), 1500);
  };

  const busyLabel = detecting
    ? "Looking for Tank…"
    : startingSignIn
      ? "Starting the sign-in…"
      : connecting
        ? "Connecting…"
        : undefined;
  const glance = deriveGlance(status, busyLabel);
  const signInError = pending?.status === "error" ? pending.error : "";
  const tokensLink = tokensUrl(url);

  const keyFields = (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="executorApiKey" className="text-xs font-medium">
          API key
        </label>
        <div className="relative flex items-center">
          <Input
            id="executorApiKey"
            type={showKey ? "text" : "password"}
            placeholder={settings?.hasApiKey ? "Saved. Paste to replace." : "Paste it here"}
            autoComplete="off"
            className="pr-10"
            value={key}
            onChange={(event) => {
              setKey(event.target.value);
              setHint("");
            }}
          />
          <button
            type="button"
            aria-label={showKey ? "Hide API key" : "Show API key"}
            onClick={() => setShowKey((shown) => !shown)}
            className="absolute right-1.5 flex size-7 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
          >
            <HugeiconsIcon icon={showKey ? ViewOffIcon : ViewIcon} size={15} aria-hidden />
          </button>
        </div>
      </div>
      {origin && (
        <div id="keyHelp" className="flex flex-col gap-2 text-xs text-muted-foreground">
          <p>{keyHelpLine(url)}</p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {tokensLink && (
              <a
                id="keyLink"
                href={tokensLink}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-4"
              >
                Create a key
                <HugeiconsIcon icon={ArrowUpRight01Icon} size={12} strokeWidth={2} aria-hidden />
              </a>
            )}
            <button
              type="button"
              id="btnCopyHandoff"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 hover:text-foreground"
            >
              <HugeiconsIcon
                icon={copied === "copied" ? Tick02Icon : Copy01Icon}
                size={12}
                aria-hidden
              />
              {copied === "copied"
                ? "Copied"
                : copied === "failed"
                  ? "Could not copy"
                  : "Copy instructions for an agent"}
            </button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <form
      id="connectForm"
      aria-label={live ? "Change connection" : "Connect"}
      className="flex flex-col gap-3.5 rounded-lg border border-border bg-card p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void once(key.trim() ? handleKey : handleMain);
      }}
    >
      {live ? (
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Change connection</h2>
          <div className="flex gap-1">
            <Button
              type="button"
              id="btnDisconnect"
              variant="ghost"
              size="xs"
              disabled={disconnecting || busy}
              className="text-destructive hover:text-destructive"
              onClick={() => void once(() => runDisconnect().then(onClose))}
            >
              {disconnecting ? "Disconnecting…" : "Disconnect"}
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={handleClose}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <h2 className="text-[17px] leading-snug font-semibold tracking-[-0.02em]">
            Connect this browser
          </h2>
          <p className="text-xs text-muted-foreground">
            Agents work in their own tab group. You can take over at any time.
          </p>
        </div>
      )}

      <p
        id="glance"
        role="status"
        data-state={glance.state}
        className={cn(
          "flex min-w-0 items-start gap-2 text-xs font-medium",
          glance.state === "connected" && "text-live",
          glance.state === "checking" && "text-muted-foreground",
          (glance.state === "offline" || glance.state === "failed") && "text-destructive",
        )}
      >
        {glance.state === "checking" ? (
          <Spinner className="mt-px size-3.5 shrink-0" />
        ) : (
          <span className="mt-[5px] size-2 shrink-0 rounded-full bg-current" aria-hidden />
        )}
        <span className="min-w-0 break-words">{glance.text}</span>
      </p>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="executorUrl" className="text-xs font-medium">
          Tank address
        </label>
        <div className="flex gap-1.5">
          <Input
            id="executorUrl"
            type="text"
            inputMode="url"
            placeholder="https://…"
            autoComplete="off"
            spellCheck={false}
            value={url}
            onChange={(event) => {
              untouched.current = false;
              setTypedUrl(event.target.value);
              setHint("");
            }}
            onBlur={(event) => void askSignIn(event.target.value.trim())}
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-9 shrink-0"
            aria-label="Find Tank"
            title="Look for Tank on this computer and network"
            loading={detecting}
            disabled={busy}
            onClick={() => void once(handleFind)}
          >
            <HugeiconsIcon icon={Search01Icon} size={15} strokeWidth={1.8} aria-hidden />
          </Button>
        </div>
      </div>

      {candidates.length > 0 && (
        <ul aria-label="Addresses" className="flex flex-col gap-1.5">
          {candidates.slice(0, 6).map((candidate) => (
            <li key={candidate}>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full min-w-0 justify-start"
                disabled={busy}
                onClick={() => void once(() => choose(candidate))}
              >
                <span className="truncate">{candidate}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}

      {approving ? (
        <div
          id="deviceSignInBox"
          role="status"
          className="flex flex-col gap-3 rounded-md border border-border bg-muted p-3 text-xs"
        >
          {pending?.userCode && (
            <div className="flex flex-col items-center gap-1 py-1">
              <span className="text-muted-foreground">Check that the page shows this code</span>
              <span
                id="deviceUserCode"
                className="font-mono text-xl font-semibold tracking-[0.12em]"
              >
                {pending.userCode}
              </span>
            </div>
          )}
          <div className="flex items-center gap-2">
            {approvalUrl && (
              <Button asChild size="sm" className="flex-1">
                <a href={approvalUrl} target="_blank" rel="noreferrer">
                  Open approval page
                  <HugeiconsIcon icon={ArrowUpRight01Icon} size={13} strokeWidth={2} aria-hidden />
                </a>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={AsyncResult.isWaiting(cancelResult)}
              onClick={() => void cancelSignIn().then(() => setHint(""))}
            >
              Cancel sign-in
            </Button>
          </div>
        </div>
      ) : signIn === "missing" ? (
        <>
          {keyFields}
          <Button type="submit" id="btnConnect" disabled={busy} loading={connecting}>
            Connect
          </Button>
        </>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <Button
              type="button"
              id="btnSignIn"
              loading={startingSignIn || (connecting && !keyOpen)}
              disabled={busy}
              onClick={() => void once(handleMain)}
            >
              {!replacing
                ? "Connect to Tank"
                : settings?.authMethod === "oauth"
                  ? "Sign in again"
                  : "Switch to Tank sign-in"}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              Approve <span className="font-medium text-foreground">All apps</span> in the tab that
              opens.
            </p>
          </div>
          <details
            open={keyOpen || key.length > 0}
            onToggle={(event) => setKeyOpen(event.currentTarget.open)}
            className="group border-t border-border pt-3"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between text-xs text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
              <span>Use an API key instead</span>
              <HugeiconsIcon
                icon={ArrowDown01Icon}
                size={14}
                className="transition-transform group-open:rotate-180"
                aria-hidden
              />
            </summary>
            <div className="mt-3 flex flex-col gap-3">
              {keyFields}
              <Button
                type="submit"
                id="btnConnect"
                variant="outline"
                disabled={busy}
                loading={connecting}
              >
                Connect with key
              </Button>
            </div>
          </details>
        </>
      )}

      {(hint || signInError) && (
        <p
          id="connectHint"
          role="status"
          className={cn("text-xs", hint ? "text-foreground" : "text-destructive")}
        >
          {hint || signInError}
        </p>
      )}
    </form>
  );
}

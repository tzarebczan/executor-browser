import { useAtom, useAtomValue } from "@effect/atom-react";
import { PauseIcon, PlayIcon, TouchInteraction01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Exit, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState } from "react";
import type { ChannelStatus } from "../contracts/protocol.ts";
import { Button } from "../ui/components/button.tsx";
import { cn } from "../ui/lib/utils.ts";
import type { ExtensionAtoms } from "./atoms.ts";
import { failureText } from "./failure.ts";

/** An agent makes many short calls. Between two of them it is still at work. */
const BETWEEN_CALLS_MS = 4_000;

/** What the agent does now, or null when it is not at work. */
function useAgentWork(channel: Pick<ChannelStatus, "activeUse" | "lastUse">): string | null {
  const { activeUse, lastUse } = channel;
  const until = (lastUse?.t ?? 0) + BETWEEN_CALLS_MS;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (activeUse) return;
    const left = Math.max(0, until - Date.now());
    const timer = setTimeout(() => setNow(Date.now()), left + 20);
    return () => clearTimeout(timer);
  }, [activeUse, until]);
  if (activeUse) return activeUse.summary;
  return now < until ? `${lastUse?.actor || "An agent"} is working…` : null;
}

/** Whose hands are on the browser, and one button to change that. It stays in view while it matters. */
export function AgentControl({
  atoms,
  channel,
  paused,
  problem,
}: {
  readonly atoms: ExtensionAtoms;
  readonly channel: Pick<ChannelStatus, "activeUse" | "lastUse">;
  readonly paused: boolean;
  /** Why the last change does not hold as it should, wherever it was made. */
  readonly problem?: string | undefined;
}) {
  const [result, setPaused] = useAtom(atoms.setAgentsPausedAtom);
  const shortcut = Option.getOrNull(AsyncResult.value(useAtomValue(atoms.shortcutAtom)));
  // The answer to a press here is old once things changed. From then on `problem` tells.
  useEffect(() => setPaused(Atom.Reset), [paused, setPaused]);
  const work = useAgentWork(channel);
  const waiting = AsyncResult.isWaiting(result);
  const state = paused ? "paused" : work ? "active" : "idle";

  return (
    <section
      aria-label="Agent control"
      data-state={state}
      className={cn(
        "flex flex-col gap-2 rounded-lg border p-3",
        state === "idle" && "border-border bg-card",
        state === "active" && "sticky top-2 z-10 border-agent bg-agent-surface shadow-md",
        state === "paused" && "sticky top-2 z-10 border-input bg-muted shadow-md",
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <div role="status" className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden
            className={cn(
              "size-2.5 shrink-0 rounded-full",
              state === "idle" && "bg-live",
              state === "active" && "agent-dot bg-agent",
              state === "paused" && "bg-muted-foreground",
            )}
          />
          <div className="min-w-0">
            <p className={cn("text-[13px] font-semibold", state === "active" && "text-agent")}>
              {state === "paused"
                ? "You're in control"
                : state === "active"
                  ? "Agent active"
                  : "Agents ready"}
            </p>
            <p className="text-xs break-words text-muted-foreground">
              {state === "paused"
                ? "Agents are paused in this browser."
                : (work ?? "Nothing is running.")}
            </p>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant={state === "idle" ? "outline" : "default"}
          loading={waiting}
          title={shortcut || undefined}
          onClick={() => setPaused(paused ? { paused: false } : { paused: true, showTab: !!work })}
        >
          <HugeiconsIcon
            icon={paused ? PlayIcon : work ? TouchInteraction01Icon : PauseIcon}
            size={14}
            strokeWidth={2}
            aria-hidden
          />
          {paused ? "Let agents continue" : work ? "Take over" : "Pause"}
        </Button>
      </div>
      {(AsyncResult.isFailure(result) || problem) && (
        <p role="alert" className="text-xs text-destructive">
          {AsyncResult.isFailure(result) ? failureText(Exit.failCause(result.cause)) : problem}
        </p>
      )}
    </section>
  );
}

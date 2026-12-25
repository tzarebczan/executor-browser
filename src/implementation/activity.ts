import type {
  ActiveUse,
  ActivityEntry,
  ActivityTarget,
  CallerClaim,
} from "../contracts/activity.ts";
import type { WireJob } from "../contracts/protocol.ts";
import { effectiveToolCall, parseHotkey } from "./cua-tools.ts";
import { redactText, redactUrl } from "./redact.ts";

const MAX_DETAIL_LENGTH = 160;

const clean = (value: unknown, max = MAX_DETAIL_LENGTH): string =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

export function displayActor(caller: CallerClaim | undefined): string {
  const raw = clean(caller?.name, 60);
  if (!raw || raw === "unknown") return "Agent via Executor";
  if (/codex/i.test(raw)) return "Codex";
  if (/claude/i.test(raw)) return "Claude";
  if (/grok/i.test(raw)) return "Grok";
  return raw;
}

export function attributionFrom(caller: CallerClaim | undefined): {
  readonly actor: string;
  readonly actorClaimed: true;
  readonly principal: string;
} {
  return {
    actor: displayActor(caller),
    actorClaimed: true,
    principal: clean(caller?.principal, 100),
  };
}

export function activeUseSummary(actor: string, tool: string): string {
  const safeActor = clean(actor, 60) || "An agent";
  const safeTool = clean(tool, 60) || "the browser";
  return `${safeActor} is running ${safeTool}…`;
}

export function buildActiveUse(
  caller: CallerClaim | undefined,
  tool: string,
  startedAt: number,
): ActiveUse {
  const actor = displayActor(caller);
  return {
    startedAt,
    actor,
    tool,
    summary: activeUseSummary(actor, tool),
  };
}

/** A lone character may be part of a password, so only combinations and named keys are kept. */
function hotkeyDetail(keys: unknown): string {
  const parsed = Array.isArray(keys) ? parseHotkey(keys.map(String)) : null;
  if (!parsed?.ok) return "";
  const { key, modifiers } = parsed.value;
  const typesText = key.length < 3 && !modifiers.some((name) => name !== "Shift");
  return typesText ? "Key not retained" : clean([...modifiers, key].join("+"));
}

function operationSummary(
  tool: string,
  args: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
): { readonly summary: string; readonly detail: string } {
  switch (tool) {
    case "ping":
      return { summary: "Checked browser connection", detail: "Agent control channel" };
    case "tabs.list":
    case "list_tabs": {
      const tabs = Array.isArray(result?.tabs) ? result.tabs.length : 0;
      return {
        summary: "Listed controlled tabs",
        detail: `${tabs} tab${tabs === 1 ? "" : "s"}`,
      };
    }
    case "tabs.open":
    case "open_tab":
      return { summary: "Opened a controlled tab", detail: clean(redactUrl(args.url)) };
    case "navigate":
      return { summary: "Navigated a controlled tab", detail: clean(redactUrl(args.url)) };
    case "tabs.activate":
      return { summary: "Activated a controlled tab", detail: `Tab ${args.tabId ?? ""}`.trim() };
    case "tabs.close":
      return { summary: "Closed a controlled tab", detail: `Tab ${args.tabId ?? ""}`.trim() };
    case "back":
    case "forward":
    case "reload":
      return {
        summary: `${tool[0]?.toUpperCase() ?? ""}${tool.slice(1)} on a controlled tab`,
        detail: "",
      };
    case "snapshot":
    case "take_snapshot": {
      const snapshot =
        result?.snapshot && typeof result.snapshot === "object"
          ? (result.snapshot as { nodes?: unknown })
          : undefined;
      const count = Array.isArray(snapshot?.nodes) ? snapshot.nodes.length : undefined;
      return {
        summary: "Inspected page structure",
        detail: count !== undefined ? `${count} accessible nodes` : "Accessibility snapshot",
      };
    }
    case "click": {
      const target = args.selector
        ? `Selector ${clean(args.selector, 80)}`
        : Number.isInteger(args.nodeIndex)
          ? `Snapshot node ${args.nodeIndex}`
          : Number.isFinite(args.x) && Number.isFinite(args.y)
            ? `Page coordinates ${args.x}, ${args.y}`
            : "Page element";
      return { summary: "Clicked a page element", detail: target };
    }
    case "type":
    case "input_text":
      return {
        summary: args.submit ? "Typed into a page and submitted" : "Typed into a page",
        detail: args.selector
          ? `Field ${clean(args.selector, 80)}`
          : "Focused field (text not retained)",
      };
    case "dblclick":
    case "hover":
    case "focus":
    case "press":
    case "select":
    case "check":
    case "scroll":
      return {
        summary: `Used ${tool} on a page`,
        detail: clean(args.selector || args.key || ""),
      };
    case "screenshot":
    case "capture_screenshot":
      return {
        summary: "Captured a page screenshot",
        detail: "Image data not retained in history",
      };
    case "find":
    case "wait":
      return {
        summary: tool === "find" ? "Found page elements" : "Waited for page state",
        detail: clean(args.selector || args.text || redactUrl(args.url || "")),
      };
    case "upload": {
      const count = Array.isArray(args.files) ? args.files.length : 0;
      return {
        summary: "Attached files to a page",
        detail: `${count} file(s); contents not retained`,
      };
    }
    case "clickAt":
      return { summary: "Clicked at page coordinates", detail: `${args.x}, ${args.y}` };
    case "drag":
      return {
        summary: "Dragged on a page",
        detail: `${args.fromX}, ${args.fromY} to ${args.toX}, ${args.toY}`,
      };
    case "hotkey":
      return { summary: "Pressed a key combination", detail: hotkeyDetail(args.keys) };
    case "session.sync.status":
      return { summary: "Checked session sync", detail: "" };
    case "downloads.list": {
      const count = Array.isArray(result?.downloads) ? result.downloads.length : 0;
      return { summary: "Listed browser downloads", detail: `${count} item(s)` };
    }
    case "console.list":
    case "network.list":
      return {
        summary: `Inspected ${tool.startsWith("console") ? "console" : "network"} activity`,
        detail: "Advanced session",
      };
    case "evaluate":
      return {
        summary: "Evaluated page JavaScript",
        detail: "Expression and result not retained",
      };
    case "pdf":
      return { summary: "Printed page to PDF", detail: "PDF data not retained" };
    default:
      return { summary: clean(tool, 80) || "Used a browser tool", detail: "" };
  }
}

function targetFrom(
  args: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
): ActivityTarget {
  const tab =
    result?.tab && typeof result.tab === "object"
      ? (result.tab as { id?: unknown; title?: unknown; url?: unknown })
      : undefined;
  const snapshot =
    result?.snapshot && typeof result.snapshot === "object"
      ? (result.snapshot as { url?: unknown })
      : undefined;
  const rawId = tab?.id ?? result?.tabId ?? args.tabId ?? args.tab_id ?? null;
  const id = typeof rawId === "number" && Number.isFinite(rawId) ? rawId : null;
  return {
    id,
    title: clean(tab?.title, 100),
    url: clean(redactUrl(tab?.url || snapshot?.url || args.url || ""), 300),
  };
}

const RETIRED_PHRASING: ReadonlyArray<readonly [RegExp, string]> = [
  [/^reverse bridge session\b.*/i, "Agent control connected"],
  [/^reverse channel unavailable\b.*/i, "Agent control unavailable on this Executor"],
  [/^reverse session open failed\b.*/i, "Could not open agent control; retrying shortly"],
  [/^reverse (bridge|channel|session) (closed|ended|stopped)\b.*/i, "Agent control disconnected"],
  [/^extension reverse bridge$/i, "Agent control channel"],
  [/reverse|bridge/i, "Agent control activity"],
];

function modernizeText(value: unknown): unknown {
  if (typeof value !== "string" || !value) return value;
  for (const [pattern, replacement] of RETIRED_PHRASING) {
    if (pattern.test(value)) return replacement;
  }
  return value;
}

export function modernizeActivityEntry<T extends Record<string, unknown>>(entry: T): T {
  let changed = false;
  const next: Record<string, unknown> = { ...entry };
  for (const field of ["message", "summary", "detail"] as const) {
    const updated = modernizeText(entry[field]);
    if (updated !== entry[field]) {
      next[field] = updated;
      changed = true;
    }
  }
  return changed ? (next as T) : entry;
}

export function modernizeActivity(entries: unknown): {
  readonly entries: readonly ActivityEntry[];
  readonly changed: boolean;
} {
  if (!Array.isArray(entries)) return { entries: [], changed: false };
  let changed = false;
  const next: ActivityEntry[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") {
      changed = true;
      continue;
    }
    const record = raw as Record<string, unknown>;
    const updated = modernizeActivityEntry(record);
    if (updated !== record) changed = true;
    next.push(updated as unknown as ActivityEntry);
  }
  return { entries: changed ? next : (entries as readonly ActivityEntry[]), changed };
}

export function browserActivityEntry(
  job: WireJob,
  result: Record<string, unknown> | undefined,
  startedAt: number,
  endedAt: number,
): ActivityEntry {
  const tool = clean(job.tool || job.name || job.method, 80);
  const args = job.args ?? job.arguments ?? job.params ?? {};
  const { actor, actorClaimed, principal } = attributionFrom(job.caller);
  const effective = effectiveToolCall(tool, args);
  const operation = operationSummary(effective.tool, effective.args, result);
  const ok = Boolean(result?.ok);

  return {
    id:
      clean(job.id || job.jobId, 100) || `use-${endedAt}-${Math.random().toString(36).slice(2, 8)}`,
    t: endedAt,
    startedAt,
    durationMs: Math.max(0, endedAt - startedAt),
    kind: "browser-use",
    actor,
    actorClaimed,
    principal,
    actorVersion: clean(job.caller?.version, 40),
    tool,
    summary: operation.summary,
    detail: operation.detail,
    target: targetFrom(effective.args, result),
    outcome: ok ? "ok" : "error",
    error: ok ? "" : clean(redactText(result?.error || "Browser tool failed")),
    message: `${actor}: ${operation.summary}`,
  };
}

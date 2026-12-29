import type {
  ActiveUse,
  ActivityEntry,
  ActivityTarget,
  CallerClaim,
} from "../contracts/activity.ts";
import { TOOL_CODES } from "../contracts/errors.ts";
import { TOOL_PREFIX_RE, type WireJob } from "../contracts/protocol.ts";
import { effectiveToolCall, parseHotkey } from "./cua-tools.ts";

const MAX_DETAIL_LENGTH = 160;

const clean = (value: unknown, max = MAX_DETAIL_LENGTH): string =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

export function displayActor(caller: CallerClaim | undefined): string {
  const raw = clean(caller?.name, 60);
  if (!raw || raw === "unknown") return "An agent";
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

/** What the user would call it. Tool names mean nothing to them. */
const DOING: Readonly<Record<string, string>> = {
  "tabs.list": "looking at its tabs",
  "tabs.open": "opening a tab",
  "tabs.activate": "switching tabs",
  "tabs.close": "closing a tab",
  navigate: "opening a page",
  back: "going back",
  forward: "going forward",
  reload: "reloading the page",
  snapshot: "reading the page",
  take_snapshot: "reading the page",
  find: "looking for something on the page",
  wait: "waiting for the page",
  click: "clicking",
  clickAt: "clicking",
  dblclick: "clicking",
  hover: "pointing at something",
  focus: "picking a field",
  press: "pressing a key",
  hotkey: "pressing a key",
  type: "typing",
  fill: "typing",
  input_text: "typing",
  select: "choosing an option",
  check: "ticking a box",
  scroll: "scrolling",
  drag: "dragging",
  upload: "attaching a file",
  screenshot: "taking a screenshot",
  capture_screenshot: "taking a screenshot",
  capture: "taking a screenshot",
  "downloads.list": "looking at downloads",
  "dialog.handle": "answering a dialog",
  "console.list": "reading the console",
  "network.list": "reading network activity",
  evaluate: "running a script",
  pdf: "saving a PDF",
  "viewport.set": "resizing the page",
};

export function activeUseSummary(actor: string, tool: string): string {
  const safeActor = clean(actor, 60) || "An agent";
  const doing = Object.hasOwn(DOING, tool) ? DOING[tool] : "using this browser";
  return `${safeActor} is ${doing}…`;
}

export function buildActiveUse(
  caller: CallerClaim | undefined,
  requestedTool: string,
  requestedArgs: Record<string, unknown>,
  startedAt: number,
): ActiveUse {
  const actor = displayActor(caller);
  const { tool, args } = effectiveToolCall(
    requestedTool.replace(TOOL_PREFIX_RE, ""),
    requestedArgs,
  );
  const tabId = args.tabId ?? args.tab_id;
  return {
    startedAt,
    actor,
    tool,
    summary: activeUseSummary(actor, tool),
    ...(typeof tabId === "number" && Number.isInteger(tabId) ? { tabId } : {}),
  };
}

const KEY_NOT_KEPT = "Key not retained";
const TEXT_NOT_KEPT = "Text not retained";

/** A lone character may be part of a password, so only combinations and named keys are kept. */
function keyDetail(keys: readonly unknown[]): string {
  const parsed = parseHotkey(keys.map(String));
  if (!parsed.ok) return KEY_NOT_KEPT;
  const { key, modifiers } = parsed.value;
  const typesText = key.length < 3 && !modifiers.some((name) => name !== "Shift");
  return typesText ? KEY_NOT_KEPT : clean([...modifiers, key].join("+"));
}

const CLOSER: Readonly<Record<string, string>> = { "(": ")", "[": "]", '"': '"', "'": "'" };
/** What these hold is a selector again. Any other parentheses may hold text of the page. */
const HOLDS_SELECTOR = /(?<!\\):(?:not|is|where|has|host|host-context|slotted|nth-[\w-]+)$/i;
/** Far more than is shown. The rest is dropped like any other unfinished end. */
const MAX_SELECTOR = 500;

/** Where the quote, bracket or parenthesis at `open` ends. Null: it never does, or not in order. */
function closerOf(text: string, open: number): number | null {
  const wanted = [CLOSER[text[open]!]!];
  for (let at = open + 1; at < text.length; at++) {
    const char = text[at]!;
    const next = wanted.at(-1)!;
    if (char === "\\") at++;
    else if (char === next) {
      wanted.pop();
      if (wanted.length === 0) return at;
    } else if (next === '"' || next === "'") continue;
    else if (Object.hasOwn(CLOSER, char)) wanted.push(CLOSER[char]!);
    else if (char === ")" || char === "]") return null;
  }
  return null;
}

/**
 * Without the values that a selector compares with: they are text of the page, such as a code.
 * Whatever comes after something that is not closed is dropped too.
 */
function selectorShape(selector: string): string {
  let shape = "";
  for (let at = 0; at < selector.length; at++) {
    const char = selector[at]!;
    if (char === "\\") {
      shape += selector.slice(at, at + 2);
      at++;
    } else if (char === "=") return `${shape}=…`;
    else if (char === "/" && selector[at + 1] === "*") return `${shape}…`;
    else if (char === ")" || char === "]") return shape;
    else if (!Object.hasOwn(CLOSER, char)) shape += char;
    else {
      const end = closerOf(selector, at);
      const inside = selector.slice(at + 1, end ?? selector.length);
      if (char === "[") {
        shape += `[${/^\s*([\p{L}_-][\p{L}\p{N}_-]*)/u.exec(inside)?.[1] ?? "…"}]`;
      } else if (char === "(") {
        shape += HOLDS_SELECTOR.test(shape) ? `(${selectorShape(inside)})` : "(…)";
      } else shape += "…";
      if (end === null) return shape;
      at = end;
    }
  }
  return shape;
}

const selectorDetail = (selector: unknown, label = "Selector"): string =>
  clean(`${label} ${selectorShape(String(selector).slice(0, MAX_SELECTOR))}`, 90);

const FAILED = "The action failed.";
/** What an error says itself may quote the page, a typed key or an address, so it is not kept. */
const ERROR_TEXT: Readonly<Record<string, string>> = {
  [TOOL_CODES.advancedDisabled]: "Developer tools are off.",
  [TOOL_CODES.sessionRequired]: "The access window is not open.",
  [TOOL_CODES.outsideGroup]: "That tab is not shared with agents.",
  [TOOL_CODES.hostNotAllowed]: "That site is not allowed.",
  [TOOL_CODES.noTab]: "There was no tab to work in.",
  [TOOL_CODES.unsupported]: "This browser does not know that action.",
  [TOOL_CODES.failed]: FAILED,
  [TOOL_CODES.timeout]: "It took too long.",
  [TOOL_CODES.screenshotBlocked]: "That page may not be pictured.",
  [TOOL_CODES.userPaused]: "You took over.",
  RESULT_NOT_RETURNED: "The answer did not reach the server.",
};
const KNOWN_ERRORS = new Set(Object.values(ERROR_TEXT));

const errorText = (code: unknown): string =>
  typeof code === "string" && Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code]! : FAILED;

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
      return { summary: "Opened a controlled tab", detail: siteOf(args.url) };
    case "navigate":
      return { summary: "Navigated a controlled tab", detail: siteOf(args.url) };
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
        ? selectorDetail(args.selector)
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
          ? selectorDetail(args.selector, "Field")
          : "Focused field (text not retained)",
      };
    case "dblclick":
    case "hover":
    case "focus":
    case "select":
    case "check":
    case "scroll":
      return {
        summary: `Used ${tool} on a page`,
        detail: args.selector ? selectorDetail(args.selector) : "",
      };
    case "press":
      return {
        summary: "Used press on a page",
        detail: keyDetail([...(Array.isArray(args.modifiers) ? args.modifiers : []), args.key]),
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
        detail: args.selector
          ? selectorDetail(args.selector)
          : args.text || !siteOf(args.url)
            ? TEXT_NOT_KEPT
            : `Site ${siteOf(args.url)}`,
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
      return {
        summary: "Pressed a key combination",
        detail: keyDetail(Array.isArray(args.keys) ? args.keys : []),
      };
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
    title: "",
    url: siteOf(tab?.url || snapshot?.url || args.url),
  };
}

const RETIRED_PHRASING: ReadonlyArray<readonly [RegExp, string]> = [
  [/^reverse bridge session\b.*/i, "Agent control connected"],
  [/^reverse channel unavailable\b.*/i, "Agent control is not available on this server"],
  [/^reverse session open failed\b.*/i, "Could not open agent control; retrying shortly"],
  [/^reverse (bridge|channel|session) (closed|ended|stopped)\b.*/i, "Agent control disconnected"],
  [/^extension reverse bridge$/i, "Agent control channel"],
  [/reverse|bridge/i, "Agent control activity"],
];

/** Only the site: a path can hold a secret, such as a link to reset a password. */
export function siteOf(url: unknown): string {
  try {
    return new URL(String(url ?? "")).host;
  } catch {
    return "";
  }
}

/** Earlier versions put titles and whole addresses into the list. */
const withoutAddresses = (text: string): string =>
  text
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (url) => siteOf(url) || "a site")
    .replace(/^(Added|Removed) .*[\s/].* (to|from) (?=\S)/, "$1 a tab $2 ");

function modernizeText(raw: unknown): unknown {
  if (typeof raw !== "string" || !raw) return raw;
  const value = withoutAddresses(raw);
  for (const [pattern, replacement] of RETIRED_PHRASING) {
    if (pattern.test(value)) return replacement;
  }
  return value;
}

/** "Control++" is Control and "+". */
const splitKeys = (text: string): readonly string[] => {
  const cut = text.length > 1 ? text.lastIndexOf("+", text.length - 2) : -1;
  return cut < 0 ? [text] : [...text.slice(0, cut).split("+"), text.slice(cut + 1)];
};

/**
 * For an entry of an earlier version, which kept typed keys, searched text and whole selectors.
 * Null: this kind of entry never had any.
 */
function withoutPageText(summary: unknown, detail: string): string | null {
  switch (summary) {
    case "Used press on a page":
    case "Pressed a key combination":
      return keyDetail(splitKeys(detail));
    case "Found page elements":
    case "Waited for page state":
      // It may be the searched text itself, whatever it looks like.
      return TEXT_NOT_KEPT;
    case "Clicked a page element":
      return detail.startsWith("Selector ") ? selectorDetail(detail.slice(9)) : detail;
    case "Typed into a page":
    case "Typed into a page and submitted":
      return detail.startsWith("Field ") ? selectorDetail(detail.slice(6), "Field") : detail;
    case "Used dblclick on a page":
    case "Used hover on a page":
    case "Used focus on a page":
    case "Used select on a page":
    case "Used check on a page":
    case "Used scroll on a page":
      return selectorDetail(detail.replace(/^Selector /, ""));
    default:
      return null;
  }
}

export function modernizeActivityEntry<T extends Record<string, unknown>>(entry: T): T {
  let changed = false;
  const next: Record<string, unknown> = { ...entry };
  const detail =
    entry.scrubbed !== true && typeof entry.detail === "string" && entry.detail
      ? withoutPageText(entry.summary, entry.detail)
      : null;
  if (detail !== null) {
    next.detail = detail;
    next.scrubbed = true;
    changed = true;
  }
  // The detail of a cleaned entry is as it should be.
  const fields = next.scrubbed === true ? ["message", "summary"] : ["message", "summary", "detail"];
  for (const field of fields) {
    const updated = modernizeText(entry[field]);
    if (updated !== entry[field]) {
      next[field] = updated;
      changed = true;
    }
  }
  if (entry.error && !KNOWN_ERRORS.has(String(entry.error))) {
    next.error = FAILED;
    changed = true;
  }
  const target = entry.target as Partial<ActivityTarget> | null | undefined;
  if (target && (target.title || /[/]/.test(String(target.url ?? "")))) {
    next.target = { ...target, title: "", url: siteOf(target.url) };
    changed = true;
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
    error: ok ? "" : errorText(result?.code),
    message: `${actor}: ${operation.summary}`,
    scrubbed: true,
  };
}

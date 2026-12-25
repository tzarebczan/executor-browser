import { Option, Schema } from "effect";
import {
  BrowserAction,
  ClickAtInput,
  DragInput,
  HotkeyInput,
  type MouseButton,
  type PointSpace,
} from "../contracts/cua.ts";
import type { BlockedOriginDescriptor } from "./access-policy.ts";

// ---------------------------------------------------------------------------
// Element tokens

export const elementRef = (index: number): string => `@e${index + 1}`;

/** The place in the snapshot that a token names. Null: it is not a token. */
export function refIndex(ref: string): number | null {
  const match = /^@?e([1-9]\d{0,4})$/.exec(ref.trim());
  return match ? Number(match[1]) - 1 : null;
}

type Args = Record<string, unknown>;
export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

const refused = (error: string) => ({ ok: false as const, error });

/** Turns `ref` into the `nodeIndex` that every element tool already takes. */
export function withResolvedRef(args: Args): Parsed<Args> {
  if (args.ref === undefined) return { ok: true, value: args };
  const index = typeof args.ref === "string" ? refIndex(args.ref) : null;
  if (index === null) {
    return refused('ref must be an element token from the latest snapshot, such as "@e3"');
  }
  if (args.nodeIndex !== undefined || args.selector !== undefined || args.x !== undefined) {
    return refused("Use either ref or another target, not both");
  }
  const { ref: _ref, ...rest } = args;
  return { ok: true, value: { ...rest, nodeIndex: index } };
}

/** The role a screen reader would announce, where the page names none. */
export function implicitRole(tag: string, type: string | undefined): string | undefined {
  if (/^h[1-6]$/.test(tag)) return "heading";
  if (tag === "input") {
    const kind = (type ?? "text").toLowerCase();
    if (kind === "checkbox" || kind === "radio") return kind;
    if (kind === "search") return "searchbox";
    if (kind === "range") return "slider";
    if (kind === "number") return "spinbutton";
    if (["button", "submit", "reset", "image", "file"].includes(kind)) return "button";
    return "textbox";
  }
  const byTag: Record<string, string> = {
    a: "link",
    button: "button",
    textarea: "textbox",
    select: "combobox",
    option: "option",
    summary: "button",
    img: "img",
    nav: "navigation",
    main: "main",
  };
  return byTag[tag];
}

// ---------------------------------------------------------------------------
// Actions

const strict = { onExcessProperty: "error" } as const;
const decodeAction = Schema.decodeUnknownOption(BrowserAction);
const isAction = (value: unknown) => decodeAction(value, strict);

/** The tool an action stands for, so that both ways in pass the same checks. */
export interface ToolCall {
  readonly tool: string;
  readonly args: Args;
}

/**
 * Takes `{ action: { kind, ... } }`, or the action's fields beside `tabId`. The error never quotes
 * the action: it may hold text that was meant for a password field.
 */
export function actionToolCall(input: Args): Parsed<ToolCall> {
  const { tabId, tab_id, snapshotId, action: nested, ...flat } = input;
  const shared: Args = {
    ...(tabId !== undefined ? { tabId } : {}),
    ...(tab_id !== undefined ? { tab_id } : {}),
    ...(snapshotId !== undefined ? { snapshotId } : {}),
  };
  if (nested !== undefined && Object.keys(flat).length > 0) {
    return refused("Give the action either as `action` or as plain fields, not both");
  }
  const action = Option.getOrNull(isAction(nested ?? flat));
  if (!action) return refused("Unknown action, or one with missing or unknown fields");
  const call = (tool: string, args: Args): Parsed<ToolCall> => ({
    ok: true,
    value: { tool, args: { ...args, ...shared } },
  });
  const { kind, ...fields } = action;
  switch (action.kind) {
    case "scroll":
      return call("scroll", {
        ...(action.ref !== undefined ? { ref: action.ref } : {}),
        ...(action.dx !== undefined ? { deltaX: action.dx } : {}),
        ...(action.dy !== undefined ? { deltaY: action.dy } : {}),
      });
    case "waitFor":
      return action.text.trim()
        ? call("wait", {
            text: action.text,
            state: action.gone ? "gone" : "visible",
            ...(action.timeoutMs !== undefined ? { timeoutMs: action.timeoutMs } : {}),
          })
        : refused("Say which text to wait for");
    default:
      return call(kind, fields);
  }
}

/** What a job really does, for time limits and the activity log. */
export function effectiveToolCall(tool: string, args: Args): ToolCall {
  if (tool !== "act") return { tool, args };
  const parsed = actionToolCall(args);
  return parsed.ok ? parsed.value : { tool, args: {} };
}

// ---------------------------------------------------------------------------
// Coordinates and keys

export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

export type PointerGesture =
  | {
      readonly kind: "click";
      readonly at: Point;
      readonly button: MouseButton;
      readonly clicks: number;
    }
  | { readonly kind: "drag"; readonly from: Point; readonly to: Point };

export interface Hotkey {
  readonly key: string;
  readonly modifiers: readonly string[];
}

export type VisualAction =
  | { readonly tool: "clickAt"; readonly points: readonly [Point]; readonly input: ClickAtInput }
  | { readonly tool: "drag"; readonly points: readonly [Point, Point]; readonly input: DragInput }
  | { readonly tool: "hotkey"; readonly points: readonly []; readonly hotkey: Hotkey };

export type VisualTool = VisualAction["tool"];

const MODIFIERS: Readonly<Record<string, string>> = {
  control: "Control",
  ctrl: "Control",
  shift: "Shift",
  alt: "Alt",
  option: "Alt",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
};

const NAMED_KEY =
  /^(?:Enter|Backspace|Tab|Escape|Delete|Insert|Arrow(?:Up|Down|Left|Right)|Home|End|Page(?:Up|Down)|Space|F(?:[1-9]|1[0-2]))$/;

export function parseHotkey(keys: readonly string[]): Parsed<Hotkey> {
  const key = keys.at(-1);
  if (key === undefined) return refused("hotkey requires at least one key");
  const modifiers = keys.slice(0, -1).map((name) => MODIFIERS[name.toLowerCase()]);
  if (modifiers.some((name) => name === undefined)) {
    return refused('hotkey takes modifiers first and one key last, such as ["Control", "k"]');
  }
  if (!NAMED_KEY.test(key) && Array.from(key).length !== 1) {
    return refused("hotkey must end with a named key or one character");
  }
  return { ok: true, value: { key, modifiers: [...new Set(modifiers as string[])] } };
}

const clickAtInput = Schema.decodeUnknownOption(ClickAtInput);
const dragInput = Schema.decodeUnknownOption(DragInput);
const hotkeyInput = Schema.decodeUnknownOption(HotkeyInput);

export function parseVisualAction(tool: VisualTool, args: Args): Parsed<VisualAction> {
  if (tool === "clickAt") {
    const input = Option.getOrNull(clickAtInput(args));
    return input
      ? { ok: true, value: { tool, input, points: [{ x: input.x, y: input.y }] } }
      : refused("clickAt requires x and y, and takes button (left, right, middle), clicks (1-3)");
  }
  if (tool === "drag") {
    const input = Option.getOrNull(dragInput(args));
    return input
      ? {
          ok: true,
          value: {
            tool,
            input,
            points: [
              { x: input.fromX, y: input.fromY },
              { x: input.toX, y: input.toY },
            ],
          },
        }
      : refused("drag requires fromX, fromY, toX, and toY");
  }
  const input = Option.getOrNull(hotkeyInput(args));
  if (!input) return refused("hotkey requires keys, a list of key names");
  const hotkey = parseHotkey(input.keys);
  return hotkey.ok ? { ok: true, value: { tool, points: [], hotkey: hotkey.value } } : hotkey;
}

/** To whole CSS pixels inside the viewport. A point outside is refused, never moved. */
export function toViewportPoint(
  point: Point,
  space: PointSpace | undefined,
  viewport: Viewport,
): Parsed<Point> {
  const normalized = space === "normalized";
  const limit = normalized ? { x: 1, y: 1 } : { x: viewport.width, y: viewport.height };
  if (!(point.x >= 0 && point.y >= 0 && point.x <= limit.x && point.y <= limit.y)) {
    return refused(
      normalized
        ? "Normalized coordinates must be between 0 and 1"
        : `Coordinates must be inside the viewport (${viewport.width} x ${viewport.height})`,
    );
  }
  const pixel = (value: number, size: number) =>
    Math.min(Math.max(0, size - 1), Math.round(normalized ? value * size : value));
  return {
    ok: true,
    value: { x: pixel(point.x, viewport.width), y: pixel(point.y, viewport.height) },
  };
}

// ---------------------------------------------------------------------------
// Looking at a page before a picture or a blind press

/** One frame's answer. It holds no text from the page. */
export interface FrameFacts {
  readonly top: boolean;
  /** A server that this extension may never act on. */
  readonly blocked: boolean;
  /** A password field has the focus, or shows something typed in it. */
  readonly password: boolean;
  readonly viewport: Viewport;
  /** Per point: it lies on an embedded frame. */
  readonly onFrame: readonly boolean[];
  /** The keyboard goes to an embedded frame. */
  readonly focusInFrame: boolean;
}

/** Runs in every frame of the page, so it must not use anything from outside itself. */
export function inspectFrame(
  points: readonly Point[],
  space: string,
  blockedOrigins: readonly BlockedOriginDescriptor[],
): FrameFacts {
  const deepest = (start: Element | null, next: (root: ShadowRoot) => Element | null) => {
    let element = start;
    while (element?.shadowRoot) {
      const inner = next(element.shadowRoot);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  };
  const isFrame = (element: Element | null) =>
    element !== null && /^(?:i?frame|object|embed)$/i.test(element.tagName);
  const isPassword = (element: Element | null) =>
    element !== null &&
    element.tagName.toLowerCase() === "input" &&
    (element as HTMLInputElement).type === "password";
  const passwordFields = (root: Document | ShadowRoot): HTMLInputElement[] => {
    const found = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="password"]'));
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (element.shadowRoot) found.push(...passwordFields(element.shadowRoot));
    }
    return found;
  };
  const host = location.hostname.toLowerCase().replace(/\.+$/, "");
  const port = location.port || (location.protocol === "https:" ? "443" : "80");
  const loopback =
    /(?:^|\.)localhost$/.test(host) ||
    /^127(?:\.\d{1,3}){3}$/.test(host) ||
    ["0.0.0.0", "[::1]", "[::ffff:7f00:1]"].includes(host);
  const active = deepest(document.activeElement, (root) => root.activeElement);
  const width = window.innerWidth;
  const height = window.innerHeight;
  const scaleX = space === "normalized" ? width : 1;
  const scaleY = space === "normalized" ? height : 1;
  return {
    top: window.top === window,
    blocked: blockedOrigins.some(
      (item) =>
        item.protocol === location.protocol &&
        item.port === port &&
        (item.host === host || (item.loopback && loopback)),
    ),
    password:
      isPassword(active) ||
      passwordFields(document).some((field) => {
        const box = field.getBoundingClientRect();
        return field.value.length > 0 && box.width > 0 && box.height > 0;
      }),
    viewport: { width, height, scale: window.devicePixelRatio || 1 },
    onFrame: points.map((point) => {
      const x = Math.min(width - 1, point.x * scaleX);
      const y = Math.min(height - 1, point.y * scaleY);
      return isFrame(
        deepest(document.elementFromPoint(x, y), (root) => root.elementFromPoint(x, y)),
      );
    }),
    focusInFrame: isFrame(active),
  };
}

export function screenshotRefusal(input: {
  readonly frames: readonly (FrameFacts | null)[] | null;
  readonly excluded: boolean;
}): string | null {
  const allow = "The user can allow this in the side panel.";
  if (input.excluded)
    return `Screenshots are off for this site: it is on the excluded list. ${allow}`;
  if (!input.frames?.some((frame) => frame?.top)) {
    return `Could not check this page for password fields, so no screenshot was taken. ${allow}`;
  }
  return input.frames.some((frame) => frame?.password)
    ? `Screenshots are off while a password field is in use. ${allow}`
    : null;
}

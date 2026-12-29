import { Option, Schema } from "effect";
import {
  BrowserAction,
  ClickAtInput,
  DragInput,
  HotkeyInput,
  type MouseButton,
  type PointSpace,
} from "../contracts/cua.ts";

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

/**
 * The whole CSS pixel that holds a point. Worked out once: the same pixel is looked at and then
 * pressed. A point outside the viewport is refused, never moved.
 */
export function toViewportPoint(
  point: Point,
  space: PointSpace | undefined,
  viewport: Viewport,
): Parsed<Point> {
  const { width, height } = viewport;
  if (!(width >= 1 && height >= 1)) return refused("The page has no visible area");
  if (space === "normalized") {
    if (!(point.x >= 0 && point.y >= 0 && point.x <= 1 && point.y <= 1)) {
      return refused("Normalized coordinates must be between 0 and 1");
    }
    // 1 is the far edge, which belongs to the last pixel.
    const pixel = (part: number, size: number) => Math.min(size - 1, Math.floor(part * size));
    return { ok: true, value: { x: pixel(point.x, width), y: pixel(point.y, height) } };
  }
  if (!(point.x >= 0 && point.y >= 0 && point.x < width && point.y < height)) {
    return refused(`Coordinates must be inside the viewport (${width} x ${height})`);
  }
  return { ok: true, value: { x: Math.floor(point.x), y: Math.floor(point.y) } };
}

// ---------------------------------------------------------------------------
// Looking at a page before a picture or a blind press

/** Runs in the top frame only, to place a point before the whole page is looked at. */
export const readViewport = (): Viewport => ({
  width: window.innerWidth,
  height: window.innerHeight,
  scale: window.devicePixelRatio || 1,
});

/** What a frame says about itself. It holds no text from the page. */
export interface FrameReport {
  readonly top: boolean;
  /** Empty for a frame without an origin of its own; its content is that of the frame around it. */
  readonly origin: string;
  /** How many frames lie directly in this one, so that a frame which did not answer is noticed. */
  readonly childFrames: number;
  /** A password field has the focus, or shows something typed in it. */
  readonly password: boolean;
  readonly viewport: Viewport;
  /** Per point: it lies on an embedded frame. */
  readonly onFrame: readonly boolean[];
  /** The keyboard goes to an embedded frame. */
  readonly focusInFrame: boolean;
}

export interface FrameFacts extends FrameReport {
  /** A server that this extension may never act on. */
  readonly blocked: boolean;
  /** A site on the user's excluded list. */
  readonly excluded: boolean;
}

/**
 * Runs in every frame of the page, so it must not use anything from outside itself. The points are
 * pixels from `toViewportPoint`.
 */
export function inspectFrame(points: readonly Point[]): FrameReport {
  // Content scripts may look into closed shadow roots too.
  const shadowOf = (element: Element): ShadowRoot | null => {
    try {
      return chrome.dom.openOrClosedShadowRoot(element as HTMLElement) ?? element.shadowRoot;
    } catch {
      return element.shadowRoot;
    }
  };
  const deepest = (start: Element | null, next: (root: ShadowRoot) => Element | null) => {
    let element = start;
    for (let root = element && shadowOf(element); root; root = element && shadowOf(element)) {
      const inner = next(root);
      if (!inner || inner === element) break;
      element = inner;
    }
    return element;
  };
  const isFrame = (element: Element | null) =>
    element !== null && /^(?:i?frame|object|embed|fencedframe)$/i.test(element.tagName);
  const isPassword = (element: Element | null) =>
    element !== null &&
    element.tagName.toLowerCase() === "input" &&
    (element as HTMLInputElement).type === "password";
  const passwords: HTMLInputElement[] = [];
  // `window.length` counts the frames of the document, but none inside a shadow root.
  let childFrames = window.length;
  const walk = (root: Document | ShadowRoot, inShadow: boolean) => {
    for (const element of Array.from(root.querySelectorAll("*"))) {
      const tag = element.tagName.toLowerCase();
      if (isPassword(element)) passwords.push(element as HTMLInputElement);
      if (tag === "fencedframe") childFrames += 1;
      else if (inShadow && (tag === "iframe" || tag === "frame" || tag === "embed")) {
        childFrames += 1;
      } else if (inShadow && tag === "object" && (element as HTMLObjectElement).contentWindow) {
        childFrames += 1;
      }
      const shadow = shadowOf(element);
      if (shadow) walk(shadow, true);
    }
  };
  walk(document, false);
  const active = deepest(document.activeElement, (root) => root.activeElement);
  return {
    top: window.top === window,
    origin: /^https?:/.test(location.origin) ? location.origin : "",
    childFrames,
    password:
      isPassword(active) ||
      passwords.some((field) => {
        const box = field.getBoundingClientRect();
        return field.value.length > 0 && box.width > 0 && box.height > 0;
      }),
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      scale: window.devicePixelRatio || 1,
    },
    onFrame: points.map(({ x, y }) =>
      isFrame(deepest(document.elementFromPoint(x, y), (root) => root.elementFromPoint(x, y))),
    ),
    focusInFrame: isFrame(active),
  };
}

/** Whether every frame of the page has answered. */
export function coversEveryFrame<T extends FrameReport>(
  frames: readonly (T | null)[] | null,
): frames is readonly T[] {
  if (!frames || frames.filter((frame) => frame?.top).length !== 1) return false;
  const inside = frames.reduce((sum, frame) => sum + (frame?.childFrames ?? Number.NaN), 0);
  return frames.length === inside + 1;
}

export function screenshotRefusal(input: {
  /** A PDF shows the same page. */
  readonly as?: "screenshot" | "pdf";
  readonly frames: readonly (FrameFacts | null)[] | null;
  readonly excluded: boolean;
  /** The user's own setting. It covers neither a protected server nor a frame nobody could check. */
  readonly allowSensitive: boolean;
}): string | null {
  const { frames, excluded, allowSensitive } = input;
  const [off, none] =
    input.as === "pdf"
      ? ["PDFs are off", "no PDF was made"]
      : ["Screenshots are off", "no screenshot was taken"];
  // A frame that did not answer might be a protected server, so this comes before the setting.
  if (!coversEveryFrame(frames)) {
    return `Could not check every part of this page, so ${none}.`;
  }
  if (frames.some((frame) => frame.blocked)) {
    return `${off}: this page shows a protected Tank page.`;
  }
  if (allowSensitive) return null;
  const allow = "The user can allow this in the side panel.";
  if (excluded) {
    return `${off} for this site: it is on the excluded list. ${allow}`;
  }
  if (frames.some((frame) => frame.excluded)) {
    return `${off}: this page shows a site on the excluded list. ${allow}`;
  }
  if (frames.some((frame) => frame.password)) {
    return `${off} while a password field is in use. ${allow}`;
  }
  return null;
}

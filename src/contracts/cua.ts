import { Schema } from "effect";

/**
 * One vocabulary for acting on a page. Kinds, field names and `ref` are those of Desk v2's
 * `BrowserControl` (`BrowserAction`, `SnapshotNode`), so Desk, Tank and a browser-tee can send the
 * same action to any browser. The coordinate kinds are for agents that work from a screenshot.
 */

const Ref = Schema.String;
const optional = Schema.optionalKey;

export const MouseButton = Schema.Literals(["left", "right", "middle"]);
export type MouseButton = typeof MouseButton.Type;

/** `css`: CSS pixels of the viewport. `normalized`: 0 to 1 of its width and height. */
export const PointSpace = Schema.Literals(["css", "normalized"]);
export type PointSpace = typeof PointSpace.Type;

export const ClickAtInput = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  button: optional(MouseButton),
  clicks: optional(Schema.Literals([1, 2, 3])),
  space: optional(PointSpace),
});
export type ClickAtInput = typeof ClickAtInput.Type;

export const DragInput = Schema.Struct({
  fromX: Schema.Number,
  fromY: Schema.Number,
  toX: Schema.Number,
  toY: Schema.Number,
  space: optional(PointSpace),
});
export type DragInput = typeof DragInput.Type;

export const HotkeyInput = Schema.Struct({ keys: Schema.Array(Schema.String) });
export type HotkeyInput = typeof HotkeyInput.Type;

const kind = <K extends string>(name: K) => ({ kind: Schema.Literal(name) });

export const BrowserAction = Schema.Union([
  Schema.Struct({ ...kind("click"), ref: Ref }),
  Schema.Struct({ ...kind("dblclick"), ref: Ref }),
  Schema.Struct({ ...kind("hover"), ref: Ref }),
  Schema.Struct({
    ...kind("type"),
    ref: Ref,
    text: Schema.String,
    submit: optional(Schema.Boolean),
  }),
  Schema.Struct({ ...kind("press"), key: Schema.String, ref: optional(Ref) }),
  Schema.Struct({
    ...kind("scroll"),
    dx: optional(Schema.Number),
    dy: optional(Schema.Number),
    ref: optional(Ref),
  }),
  Schema.Struct({
    ...kind("waitFor"),
    text: Schema.String,
    gone: optional(Schema.Boolean),
    timeoutMs: optional(Schema.Number),
  }),
  Schema.Struct({ ...kind("navigate"), url: Schema.String }),
  Schema.Struct({ ...kind("clickAt"), ...ClickAtInput.fields }),
  Schema.Struct({ ...kind("drag"), ...DragInput.fields }),
  Schema.Struct({ ...kind("hotkey"), ...HotkeyInput.fields }),
  Schema.Struct({
    ...kind("screenshot"),
    format: optional(Schema.Literals(["jpeg", "png"])),
    quality: optional(Schema.Number),
    fullPage: optional(Schema.Boolean),
  }),
]);
export type BrowserAction = typeof BrowserAction.Type;

export interface ElementBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

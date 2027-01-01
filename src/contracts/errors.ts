import { Schema } from "effect";

export const ACCESS_CODES = Object.freeze({
  advancedDisabled: "ADVANCED_MODE_DISABLED",
  sessionRequired: "CONTROL_SESSION_REQUIRED",
  outsideGroup: "TAB_OUTSIDE_EXECUTOR_GROUP",
  hostNotAllowed: "HOST_NOT_IN_ALLOWLIST",
} as const);

export const TOOL_CODES = Object.freeze({
  ...ACCESS_CODES,
  noTab: "NO_TARGET_TAB",
  unsupported: "TOOL_NOT_SUPPORTED",
  failed: "TOOL_FAILED",
  timeout: "TIMEOUT",
  screenshotBlocked: "SCREENSHOT_BLOCKED",
  userPaused: "USER_PAUSED",
} as const);

/** For a request that ended without an answer. Nobody knows how far it came. */
export const NO_ANSWER = "The extension stopped before it answered.";

export const AccessCode = Schema.Literals([
  ACCESS_CODES.advancedDisabled,
  ACCESS_CODES.sessionRequired,
  ACCESS_CODES.outsideGroup,
  ACCESS_CODES.hostNotAllowed,
]);
export type AccessCode = typeof AccessCode.Type;

export const ToolCode = Schema.Literals([
  TOOL_CODES.advancedDisabled,
  TOOL_CODES.sessionRequired,
  TOOL_CODES.outsideGroup,
  TOOL_CODES.hostNotAllowed,
  TOOL_CODES.noTab,
  TOOL_CODES.unsupported,
  TOOL_CODES.failed,
  TOOL_CODES.timeout,
  TOOL_CODES.screenshotBlocked,
  TOOL_CODES.userPaused,
]);
export type ToolCode = typeof ToolCode.Type;

export class BrowserAccessError extends Schema.TaggedError<BrowserAccessError>()(
  "BrowserAccessError",
  {
    message: Schema.String,
    code: AccessCode,
  },
) {}

export class ChromeApiError extends Schema.TaggedError<ChromeApiError>()("ChromeApiError", {
  api: Schema.String,
  message: Schema.String,
}) {}

export class TransportError extends Schema.TaggedError<TransportError>()("TransportError", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Number),
}) {}

export class ExtensionRpcError extends Schema.TaggedError<ExtensionRpcError>()(
  "ExtensionRpcError",
  {
    message: Schema.String,
    /** Why the background refused, where it says so. */
    code: Schema.optionalKey(Schema.String),
  },
) {}

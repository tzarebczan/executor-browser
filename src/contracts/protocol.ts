import { Schema } from "effect";
import { ActiveUse, ActivityEntry, CallerClaim } from "./activity.ts";

export const BRIDGE_PROBE_PATH = "/api/browser-bridge/sessions";
export const BRIDGE_MCP_PATH = "/api/browser-bridge/mcp";
export const BRIDGE_TRANSPORT = "reverse-longpoll";
export const JOB_ID_HEADER = "x-executor-job-id";
export const TOOL_PREFIX_RE = /^tools\.(chrome|browser)\.user\.[A-Za-z0-9_$-]+\./;

export const BROWSER_TOOL_NAMES = Object.freeze([
  "session.status",
  "session.stop",
  "ping",
  "tabs.list",
  "tabs.open",
  "tabs.activate",
  "tabs.close",
  "navigate",
  "back",
  "forward",
  "reload",
  "snapshot",
  "find",
  "wait",
  "click",
  "dblclick",
  "hover",
  "focus",
  "type",
  "press",
  "select",
  "check",
  "scroll",
  "screenshot",
  "upload",
  "downloads.list",
  "dialog.handle",
  "console.list",
  "network.list",
  "evaluate",
  "pdf",
  "viewport.set",
  "act",
  "clickAt",
  "drag",
  "hotkey",
  "session.sync.status",
] as const);

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export const BROWSER_TOOLS_META = Object.freeze({
  protocolVersion: 2,
  mode: "extension-reverse",
  tools: BROWSER_TOOL_NAMES,
} as const);

export const ChannelMode = Schema.Literals(["idle", "reverse", "polling", "unsupported", "error"]);
export type ChannelMode = typeof ChannelMode.Type;

export const ProbeVerdict = Schema.Literals([
  "executor",
  "bridge-missing",
  "not-executor",
  "unreachable",
  "no-url",
]);
export type ProbeVerdict = typeof ProbeVerdict.Type;

export const ProbeResult = Schema.Struct({
  ok: Schema.Boolean,
  verdict: ProbeVerdict,
  error: Schema.optionalKey(Schema.String),
  ms: Schema.optionalKey(Schema.Number),
  status: Schema.optionalKey(Schema.Number),
  url: Schema.optionalKey(Schema.String),
});
export type ProbeResult = typeof ProbeResult.Type;

export const DetectResult = Schema.Struct({
  ok: Schema.Boolean,
  verdict: Schema.optionalKey(ProbeVerdict),
  url: Schema.optionalKey(Schema.String),
  ms: Schema.optionalKey(Schema.Number),
  status: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
  tried: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type DetectResult = typeof DetectResult.Type;

export const CredentialCheckResult = Schema.Struct({
  ok: Schema.Boolean,
  invalid: Schema.Boolean,
  status: Schema.Number,
  error: Schema.optionalKey(Schema.String),
});
export type CredentialCheckResult = typeof CredentialCheckResult.Type;

export const OAuthDiscovery = Schema.Struct({
  supported: Schema.Boolean,
  registrationEndpoint: Schema.optionalKey(Schema.String),
  deviceAuthorizationEndpoint: Schema.optionalKey(Schema.String),
  tokenEndpoint: Schema.optionalKey(Schema.String),
  revocationEndpoint: Schema.optionalKey(Schema.String),
  resource: Schema.optionalKey(Schema.String),
  protectedOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type OAuthDiscovery = typeof OAuthDiscovery.Type;

export const DeviceSignInState = Schema.Struct({
  status: Schema.Literals(["pending", "verifying", "error"]),
  executorUrl: Schema.String,
  userCode: Schema.optionalKey(Schema.String),
  verificationUri: Schema.optionalKey(Schema.String),
  verificationUriComplete: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
});
export type DeviceSignInState = typeof DeviceSignInState.Type;

export const ChannelStatus = Schema.Struct({
  running: Schema.Boolean,
  sessionId: Schema.NullOr(Schema.String),
  mode: ChannelMode,
  lastError: Schema.NullOr(Schema.String),
  lastOkAt: Schema.Number,
  lastProgressAt: Schema.optionalKey(Schema.Number),
  tools: Schema.Array(Schema.String),
  transport: Schema.String,
  activeUse: Schema.NullOr(ActiveUse),
  lastUse: Schema.NullOr(ActivityEntry),
  connection: Schema.NullOr(Schema.String),
  address: Schema.NullOr(Schema.String),
  browser: Schema.NullOr(Schema.String),
  authRejected: Schema.optionalKey(Schema.Boolean),
});
export type ChannelStatus = typeof ChannelStatus.Type;

export const ControlledTab = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  url: Schema.String,
  active: Schema.Boolean,
  windowId: Schema.optionalKey(Schema.Number),
  groupId: Schema.optionalKey(Schema.Number),
  controlled: Schema.optionalKey(Schema.Boolean),
});
export type ControlledTab = typeof ControlledTab.Type;

export interface WireJob {
  readonly id?: string | undefined;
  readonly jobId?: string | undefined;
  readonly tool?: string | undefined;
  readonly name?: string | undefined;
  readonly method?: string | undefined;
  readonly args?: Record<string, unknown> | undefined;
  readonly arguments?: Record<string, unknown> | undefined;
  readonly params?: Record<string, unknown> | undefined;
  readonly caller?: CallerClaim | undefined;
}

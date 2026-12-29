import { Schema } from "effect";

/** In `chrome.storage.session`: changes with each start and end of an agent's call, for the open panel. */
export const AGENT_USE_KEY = "agentUse";

export const IconState = Schema.Literals(["off", "error", "live", "active", "paused"]);
export type IconState = typeof IconState.Type;

export const CallerClaim = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  principal: Schema.optionalKey(Schema.String),
});
export type CallerClaim = typeof CallerClaim.Type;

export const ActivityTarget = Schema.Struct({
  id: Schema.NullOr(Schema.Number),
  title: Schema.String,
  url: Schema.String,
});
export type ActivityTarget = typeof ActivityTarget.Type;

export const ActivityOutcome = Schema.Literals(["ok", "error"]);
export type ActivityOutcome = typeof ActivityOutcome.Type;

export const ActivityEntry = Schema.Struct({
  id: Schema.String,
  t: Schema.Number,
  kind: Schema.String,
  message: Schema.String,
  startedAt: Schema.optionalKey(Schema.Number),
  durationMs: Schema.optionalKey(Schema.Number),
  actor: Schema.optionalKey(Schema.String),
  actorClaimed: Schema.optionalKey(Schema.Boolean),
  principal: Schema.optionalKey(Schema.String),
  actorVersion: Schema.optionalKey(Schema.String),
  tool: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(ActivityTarget),
  outcome: Schema.optionalKey(ActivityOutcome),
  error: Schema.optionalKey(Schema.String),
  /** Written, or cleaned, by a version that keeps no text of a page. Older entries lack it. */
  scrubbed: Schema.optionalKey(Schema.Boolean),
});
export type ActivityEntry = typeof ActivityEntry.Type;

export const ActiveUse = Schema.Struct({
  startedAt: Schema.Number,
  actor: Schema.String,
  tool: Schema.String,
  summary: Schema.String,
  /** The tab that the agent named, so that taking over can show it. */
  tabId: Schema.optionalKey(Schema.Number),
});
export type ActiveUse = typeof ActiveUse.Type;

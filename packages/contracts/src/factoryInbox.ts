import * as Schema from "effect/Schema";

import { FactoryRequestId } from "./factory.ts";
import { NonNegativeInt, ProjectId } from "./baseSchemas.ts";
import { FactoryProjectRole } from "./factoryProjectRole.ts";

/**
 * M5-1: what a request waits on a person for. `status` is any other board state that needs a
 * person (its `reason` says which); `charge` is a budget charge still to confirm.
 */
export const FactoryNeedsYouKind = Schema.Literals([
  "hold",
  "blocked",
  "stop",
  "approval",
  "reconcile",
  "budget",
  "status",
  "charge",
]);
export type FactoryNeedsYouKind = typeof FactoryNeedsYouKind.Type;

/** Every reason the board gives a ticket. A new board state must be added here. */
export const FactoryBoardReason = Schema.Literals([
  "unknown",
  "settled",
  "briefChanged",
  "quarantined",
  "superseded",
  "remote",
  "restored",
  "rollback",
  "reverting",
  "merged",
  "stale",
  "prChanges",
  "prCiFailed",
  "prPendingReview",
  "prPendingChecks",
  "prConflict",
  "prClosed",
  "prBlocked",
  "cancelled",
  "budget",
  "reconcile",
  "paused",
  "repository",
  "verification",
  "failed",
  "tickets",
  "ticketBlocked",
  "retry",
  "intake",
  "verificationFailed",
  "checking",
  "pr",
  "approval",
  "answered",
  "waiting",
  "verified",
  "completed",
  "running",
  "dispatching",
  "deferred",
  "queued",
]);
export type FactoryBoardReason = typeof FactoryBoardReason.Type;

/** Who can take the next action when no one person is named, or which role the named person acts in. */
export const FactoryNeedsYouRole = Schema.Literals([
  "project_owner",
  "operator",
  "server_administrator",
  "project_manager",
  "approver",
  "assignee",
  "requester",
]);
export type FactoryNeedsYouRole = typeof FactoryNeedsYouRole.Type;

/** `unknown` is never shown as on track: the wait's start or the deadlines are unusable. */
export const FactorySlaState = Schema.Literals(["on_track", "due_soon", "overdue", "unknown"]);
export type FactorySlaState = typeof FactorySlaState.Type;

export const FactorySlaReading = Schema.Struct({
  state: FactorySlaState,
  ageMs: Schema.NullOr(NonNegativeInt),
  dueAtMs: Schema.NullOr(NonNegativeInt),
  /** When `state` next changes on its own; clients re-read then. */
  changesAtMs: Schema.NullOr(NonNegativeInt),
});
export type FactorySlaReading = typeof FactorySlaReading.Type;

/** Computed on the server, the same for every viewer. */
export const FactoryNeedsYou = Schema.Struct({
  kind: FactoryNeedsYouKind,
  /** When the earliest wait began; null when it was never recorded. */
  sinceMs: Schema.NullOr(NonNegativeInt),
  also: Schema.Array(FactoryNeedsYouKind),
  /** The person the next action is with; null when nobody can be named. */
  owner: Schema.NullOr(Schema.String),
  /** Who acts, in the board's words: the role when `owner` is null, else the role `owner` acts in. */
  role: Schema.optionalKey(FactoryNeedsYouRole),
  /** The board's reason, for `status` rows. */
  reason: Schema.optionalKey(FactoryBoardReason),
  /** A gate: the role it needs and everyone in the project who can decide it now. */
  deciderRole: Schema.optionalKey(FactoryProjectRole),
  deciders: Schema.optionalKey(Schema.Array(Schema.String)),
  sla: FactorySlaReading,
  /**
   * Set while the owner is in quiet hours, or for a gate while the viewer is a decider in quiet
   * hours: alerts wait until then; the row still shows.
   */
  heldUntilMs: Schema.optionalKey(NonNegativeInt),
});
export type FactoryNeedsYou = typeof FactoryNeedsYou.Type;

export const FACTORY_INBOX_WS_METHODS = {
  /** A scoped tick when a request the caller can read changes; clients re-read the inbox. */
  subscribeChanges: "factory.inbox.subscribeChanges",
} as const;

export const FactoryInboxChange = Schema.Struct({
  /** Server time when sent, for the client's SLA countdown. */
  serverNow: NonNegativeInt,
  /** Absent on older servers and on subscription start. Intake can precede a request binding. */
  changes: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        projectId: ProjectId,
        requestId: Schema.optionalKey(FactoryRequestId),
      }),
    ),
  ),
});
export type FactoryInboxChange = typeof FactoryInboxChange.Type;

export class FactoryInboxError extends Schema.TaggedError<FactoryInboxError>()(
  "FactoryInboxError",
  { message: Schema.String },
) {}

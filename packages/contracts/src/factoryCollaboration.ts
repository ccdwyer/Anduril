import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";
import { FactoryRequestId } from "./factory.ts";
import { FactoryProjectRole } from "./factoryProjectRole.ts";
import { WorkItemId } from "./factoryIntake.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

const Counter = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Actor = Schema.NonEmptyString;
export const QueuedBuildChange = Schema.Struct({
  action: Schema.Literals(["settle", "reopen"]),
  projectId: ProjectId,
  requestId: FactoryRequestId,
  workItemId: WorkItemId,
  expectedActorId: SteeringAuthorId,
  revision: Counter,
  /** True when the Board warned that settlement could stop a live run. */
  expectedStarted: Schema.optionalKey(Schema.Boolean),
  /** Lets a retry after a lost reply be recognized as the same change. */
  mutationId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type QueuedBuildChange = typeof QueuedBuildChange.Type;
// Oldest escalated holds first, then unread activity, assignments and request ID.
export const TeamInboxCursor = Schema.Struct({
  holdSinceMs: Schema.optionalKey(Counter),
  latest: Counter,
  assigned: Schema.Literals([0, 1]),
  requestId: Schema.NonEmptyString,
});
export type TeamInboxCursor = typeof TeamInboxCursor.Type;
export const TeamInboxEscalation = Schema.Struct({
  kind: Schema.Literals(["hold", "blocked", "quarantine", "stop"]),
  sinceMs: Counter,
});
export type TeamInboxEscalation = typeof TeamInboxEscalation.Type;
const Activity = Schema.Struct({
  id: Counter,
  actorId: Actor,
  /** `defer` carries the deferral's reason as its text; `resume` has none. */
  kind: Schema.Literals(["comment", "assign", "note", "defer", "resume"]),
  text: Schema.String,
  assigneeId: Schema.NullOr(Actor),
  mentions: Schema.Array(Actor),
  atMs: Counter,
});

/** Scoped to the authenticated actor. Never cache across principals or requests. */
export const CollaborationSnapshot = Schema.Struct({
  projectId: Schema.NonEmptyString,
  canEditShared: Schema.Boolean,
  requestId: Schema.NonEmptyString,
  actorId: Actor,
  members: Schema.Array(
    Schema.Struct({
      actorId: Actor,
      displayName: Schema.String,
      roles: Schema.optionalKey(Schema.Array(FactoryProjectRole)),
    }),
  ),
  present: Schema.Array(Actor),
  locations: Schema.Array(
    Schema.Struct({
      actorId: Actor,
      requestId: Schema.NonEmptyString,
      location: Schema.Literals(["request", "run"]),
      runId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  revision: Counter,
  note: Schema.String,
  assigneeId: Schema.NullOr(Actor),
  privateNote: Schema.String,
  privateRevision: Counter,
  deferRevision: Schema.optionalKey(Counter),
  deferredUntilMs: Schema.optionalKey(Schema.NullOr(Counter)),
  quarantine: Schema.optionalKey(
    Schema.Struct({
      failedSequence: Counter,
      canRelease: Schema.Boolean,
      reason: Schema.optionalKey(
        Schema.Literals(["unreadable_history", "repeated_failure", "unbound_request"]),
      ),
    }),
  ),
  /** Settled past its PR, open or merged, with workflow steps that reopen will not run again. */
  settledStepsLeft: Schema.optionalKey(Schema.Literals(["review", "merged"])),
  /**
   * The request is deferred for everyone: it starts no turn until it is resumed or `untilMs`
   * passes. Present only while in force. Not the member's own snooze (`deferredUntilMs`).
   */
  deferral: Schema.optionalKey(
    Schema.Struct({
      reason: Schema.String,
      untilMs: Schema.NullOr(Counter),
      byActorId: Actor,
      atMs: Counter,
    }),
  ),
  /** A project owner or the request's assignee can defer and resume it. */
  canDeferRequest: Schema.optionalKey(Schema.Boolean),
  events: Schema.Array(Activity),
  /** Oldest personal notifications outside the recent activity window, in cursor order. */
  earlierUnread: Schema.optionalKey(Schema.Array(Activity).check(Schema.isMaxLength(100))),
  readThrough: Counter,
});
export type CollaborationSnapshot = typeof CollaborationSnapshot.Type;

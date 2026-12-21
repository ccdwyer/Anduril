import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  FactoryQueueProblem,
  FactoryAttemptId,
  FactoryRequestId,
  FactoryRunId,
} from "./factory.ts";
import { SteeringAuthorId } from "./factorySteering.ts";
import { FactoryVerifierHold } from "./factoryRoles.ts";
import { WorkflowDefId } from "./factoryAuthoring.ts";
import { Sha256Hex } from "./factoryEvidence.ts";
import { FactoryNeedsYou } from "./factoryInbox.ts";
import {
  FactoryCandidateReverifyReason,
  FactoryKnownRunStatus,
  FactoryKnownExecutionStatus,
  FactoryKnownVerificationStatus,
  FactoryExecutionRevertStatus,
} from "./factoryExecution.ts";

/**
 * C2-1 / C2-2 / C2-3 / C2-6 / C2-8: Intake plugin work items, N11 idempotency keys,
 * durable cursors, manual PM push, and intake WS RPC contracts.
 *
 * `FactoryWorkItem` stores only redacted summaries and digest references (`externalPayloadRef`),
 * never raw vendor JSON payloads.
 */

export const WorkItemId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryWorkItemId"));
export type WorkItemId = typeof WorkItemId.Type;

export const IntakeOutboxId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryIntakeOutboxId"));
export type IntakeOutboxId = typeof IntakeOutboxId.Type;

export const IntakeSourceId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryIntakeSourceId"));
export type IntakeSourceId = typeof IntakeSourceId.Type;

export const IntakeTriggerKind = Schema.Literals(["first_seen", "reopened", "manual"]);
export type IntakeTriggerKind = typeof IntakeTriggerKind.Type;

export const IntakeSeverity = Schema.Literals(["critical", "high", "medium", "low", "info"]);
export type IntakeSeverity = typeof IntakeSeverity.Type;

/**
 * Exact N11 idempotency key components:
 * `installation / project / source / incidentKey / occurrenceKey / trigger`.
 */
export const IntakeIdempotencyKeyParts = Schema.Struct({
  installationId: TrimmedNonEmptyString,
  projectId: ProjectId,
  source: TrimmedNonEmptyString,
  incidentKey: TrimmedNonEmptyString,
  occurrenceKey: TrimmedNonEmptyString,
  trigger: IntakeTriggerKind,
});
export type IntakeIdempotencyKeyParts = typeof IntakeIdempotencyKeyParts.Type;

export const formatIntakeIdempotencyKey = (parts: IntakeIdempotencyKeyParts): string =>
  [
    parts.installationId,
    parts.projectId,
    parts.source,
    parts.incidentKey,
    parts.occurrenceKey,
    parts.trigger,
  ]
    .map(encodeURIComponent)
    .join("/");

export const nextIntakeRestartKey = (key: string) => {
  const base = key.replace(/#restart-\d+$/, "");
  const generation = Number(/#restart-(\d+)$/.exec(key)?.[1] ?? 0) + 1;
  return `${base}#restart-${generation}`;
};

/** Redacted payload reference persisted instead of raw vendor JSON (C2-8). */
export const ExternalPayloadRef = Schema.Struct({
  digestSha256: Sha256Hex,
  redactedFieldCount: NonNegativeInt,
  vendorEventId: Schema.NullOr(TrimmedNonEmptyString),
});
export type ExternalPayloadRef = typeof ExternalPayloadRef.Type;

export const FactoryWorkItemKind = Schema.Literals(["bug", "not_bug"]);
export type FactoryWorkItemKind = typeof FactoryWorkItemKind.Type;

/**
 * Why a ticket's fix must prove itself: an owner marked it, its GitHub issue carried the bug label,
 * or an error tracker opened it. `not_bug` is an owner's override of those.
 */
export const FactoryBugTicketReason = Schema.Literals([
  "marked",
  "github_label",
  "error_tracker",
  "not_bug",
]);
export type FactoryBugTicketReason = typeof FactoryBugTicketReason.Type;

/** Unified work-item contract for PM manual push, Bugsnag, Sentry, and external SDK plugins. */
export const FactoryWorkItem = Schema.Struct({
  workItemId: WorkItemId,
  projectId: ProjectId,
  source: TrimmedNonEmptyString,
  incidentKey: TrimmedNonEmptyString,
  occurrenceKey: TrimmedNonEmptyString,
  trigger: IntakeTriggerKind,
  idempotencyKey: TrimmedNonEmptyString,
  redactedSummary: Schema.String.check(Schema.isMaxLength(2_048)),
  /** One plain line for lists, redacted. Older servers leave it out; show `redactedSummary` then. */
  name: Schema.optionalKey(Schema.String),
  sourceRecordUrl: Schema.NullOr(TrimmedNonEmptyString),
  externalPayloadRef: ExternalPayloadRef,
  severity: IntakeSeverity,
  firstSeenAtMs: NonNegativeInt,
  lastSeenAtMs: NonNegativeInt,
  occurrenceCount: PositiveInt,
  workflowRunId: Schema.NullOr(FactoryRunId),
  requestId: Schema.NullOr(FactoryRequestId),
  pmActorId: Schema.optionalKey(SteeringAuthorId),
  /** An owner's choice: `bug` forces the bug-fix proof, `not_bug` turns it off. Absent is automatic. */
  kind: Schema.optionalKey(FactoryWorkItemKind),
  createdAtMs: NonNegativeInt,
  updatedAtMs: NonNegativeInt,
});
export type FactoryWorkItem = typeof FactoryWorkItem.Type;

/** Durable per-(project, plugin) intake polling cursor and rate-limit backoff state. */
export const IntakeCursorState = Schema.Struct({
  projectId: ProjectId,
  pluginName: TrimmedNonEmptyString,
  cursorToken: Schema.NullOr(Schema.String),
  lastPolledAtMs: Schema.NullOr(NonNegativeInt),
  rateLimitResetAtMs: Schema.NullOr(NonNegativeInt),
  backoffAttempt: NonNegativeInt,
  enabled: Schema.Boolean,
});
export type IntakeCursorState = typeof IntakeCursorState.Type;

export const MANUAL_PM_PUSH_PLUGIN_NAME = "factory.intake.manual" as const;
export const MANUAL_PM_PUSH_OCCURRENCE_KEY = "v1" as const;
export const MAX_INTAKE_IDENTIFIER_LENGTH = 256;

/** PM manual push submission producing the unified `FactoryWorkItem` contract (C2-2). */
export const ManualPmPushInput = Schema.Struct({
  workflow: Schema.optional(
    Schema.Struct({ workflowId: WorkflowDefId, version: PositiveInt, canonicalSha256: Sha256Hex }),
  ),
  requestId: Schema.optional(FactoryRequestId),
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  summary: Schema.String.check(Schema.isMaxLength(2_048)),
  severity: IntakeSeverity,
  targetPlatforms: Schema.Array(TrimmedNonEmptyString),
  clientSubmissionId: TrimmedNonEmptyString,
  /** Marks the ticket as a bug, so its fix must prove itself on the base and head commits. */
  kind: Schema.optional(Schema.Literal("bug")),
});
export type ManualPmPushInput = typeof ManualPmPushInput.Type;

export const FACTORY_INTAKE_WS_METHODS = {
  listWorkItems: "factory.intake.listWorkItems",
  getWorkItem: "factory.intake.getWorkItem",
  submitManualPush: "factory.intake.submitManualPush",
  listCursors: "factory.intake.listCursors",
  triggerPollNow: "factory.intake.triggerPollNow",
  restartWorkItem: "factory.intake.restartWorkItem",
  setWorkItemKind: "factory.intake.setWorkItemKind",
} as const;

/** Project board projection. It never carries raw payload, provider output, or error text. */
export const FactoryFeatureNotice = Schema.Struct({
  code: Schema.Literals([
    "repository",
    "builds_off",
    "paused",
    "plan",
    "branch",
    "conflict",
    "base",
    "check",
    "checking",
    "overlap",
    "verification",
    "proof",
    "settings",
    "prerequisites",
  ]),
  ticket: Schema.optionalKey(Schema.String),
  check: Schema.optionalKey(Schema.String),
  tickets: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const FactoryCheckComparison = Schema.Struct({
  criterionId: Schema.String,
  state: Schema.Literals(["comparing", "already_true", "not_already_true", "not_compared"]),
  reason: Schema.optionalKey(Schema.Literals(["build", "page", "timeout", "phone", "unavailable"])),
});
export type FactoryCheckComparison = typeof FactoryCheckComparison.Type;

/**
 * Passed checks of a build that don't show what it changed: they passed before it too, or Factory is
 * still finding out. The server then approves this build only with a person's tick for each.
 */
export const FactoryUnprovenChange = Schema.Struct({
  candidateId: Schema.String,
  checks: Schema.Array(
    Schema.Struct({
      criterionId: Schema.String,
      /** False while Factory is still comparing. Not a list of values: those would lock out older apps. */
      alreadyTrue: Schema.Boolean,
    }),
  ),
  /** The account that ticked all of them when it approved this build. */
  judgedBy: Schema.optionalKey(Schema.String),
});
export type FactoryUnprovenChange = typeof FactoryUnprovenChange.Type;

export const FactoryFeatureProgress = Schema.Struct({
  id: Schema.String,
  generation: NonNegativeInt,
  canRebuild: Schema.optionalKey(Schema.Literal(true)),
  tickets: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      state: Schema.Literals([
        "queued",
        "verified",
        "failed",
        "budget",
        "waiting",
        "shared",
        "unknown",
        "building",
        "proof",
      ]),
      requestId: Schema.optionalKey(Schema.String),
      checkingResult: Schema.optionalKey(Schema.Literal(true)),
      restartAttemptId: Schema.optionalKey(FactoryAttemptId),
      restartStopped: Schema.optionalKey(Schema.Literal(true)),
      reviewSkipped: Schema.optionalKey(Schema.Literal(true)),
      candidateId: Schema.optionalKey(Schema.String),
      checks: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            criterionId: Schema.String,
            expectation: Schema.String,
            comparison: Schema.optionalKey(FactoryCheckComparison),
            result: Schema.optionalKey(Schema.Literals(["pass", "fail", "blocked"])),
            artifactId: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
      workflowChangedFrom: Schema.optionalKey(PositiveInt),
      waitingFor: Schema.optionalKey(Schema.Array(Schema.String)),
      revision: Schema.optionalKey(NonNegativeInt),
      rebuilds: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  notice: Schema.NullOr(FactoryFeatureNotice),
});
export type FactoryFeatureProgress = typeof FactoryFeatureProgress.Type;

const buildNotice = Schema.optionalKey(
  Schema.Union([
    Schema.Literals([
      "result_frozen",
      "checks_frozen",
      "checks_restarting",
      "restart_limit",
      "remote_unknown",
    ]),
    // Job contact is measured on the queue clock. A null builder means the server built it.
    Schema.Tuple([Schema.Literal("remote_check"), Schema.String, NonNegativeInt, Schema.Boolean]),
    Schema.Tuple([
      Schema.Literal("locations"),
      Schema.NullOr(Schema.String),
      Schema.Array(Schema.String),
    ]),
  ]),
);

// Add new Board states here too. Only clients and tests narrow the open wire fields below.
export const FactoryKnownBoardStates = Schema.Struct({
  buildNotice,
  intake: Schema.NullOr(
    Schema.Literals([
      "brief_changed",
      "settled",
      "quarantined",
      "retry_pending",
      "pending",
      "claimed",
      "dispatched",
      "failed",
    ]),
  ),
  run: Schema.NullOr(FactoryKnownRunStatus),
  execution: Schema.NullOr(FactoryKnownExecutionStatus),
  verification: Schema.NullOr(FactoryKnownVerificationStatus),
  rollback: Schema.NullOr(
    Schema.Literals([...FactoryExecutionRevertStatus.literals, "remote_unknown_parked"]),
  ),
});

const FactoryBuilderQuestion = Schema.Struct({
  threadId: ThreadId,
  askedAtMs: NonNegativeInt,
  answerByMs: Schema.optionalKey(NonNegativeInt),
  /** When to remind the person once. Absent if no reminder is due for this question, or in a freeze. */
  remindAtMs: Schema.optionalKey(NonNegativeInt),
});
/** With less time than this left, a reminder comes too late to act on. */
export const QUESTION_REMINDER_MIN_LEFT_MS = 2 * 60_000;
export type FactoryBuilderQuestion = typeof FactoryBuilderQuestion.Type;

export const FactoryWorkItemOperation = Schema.Struct({
  buildNotice,
  feature: Schema.optionalKey(FactoryFeatureProgress),
  comparisonCandidateId: Schema.optionalKey(Schema.String),
  comparisons: Schema.optionalKey(Schema.Array(FactoryCheckComparison)),
  workItemId: WorkItemId,
  projectId: ProjectId,
  requestId: Schema.NullOr(FactoryRequestId),
  chatId: Schema.NullOr(FactoryRequestId),
  workflow: Schema.NullOr(Schema.String),
  runId: Schema.NullOr(FactoryRunId),
  currentNode: Schema.NullOr(Schema.String),
  intake: Schema.NullOr(Schema.String),
  controlHold: Schema.optionalKey(Schema.NullOr(Schema.Literals(["drain", "freeze"]))),
  waitingForBuilder: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      requiredModel: Schema.optionalKey(Schema.String),
      builderModel: Schema.optionalKey(Schema.String),
      reason: Schema.Literals(["away", "setup", "model", "removed"]),
    }),
  ),
  /** The computer a restart would build on, null for this server. Set only with `restartable`. */
  restartsOn: Schema.optionalKey(Schema.NullOr(Schema.String)),
  queueWait: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        building: Schema.String,
        /** That build waits for an answer. */
        question: Schema.optionalKey(FactoryBuilderQuestion),
      }),
      Schema.Struct({
        running: NonNegativeInt,
        workerSlotsFull: Schema.optionalKey(Schema.Literal(true)),
      }),
    ]),
  ),
  /** The builder waits for an answer on this thread. `answerByMs` is when its turn runs out of time. */
  question: Schema.optionalKey(FactoryBuilderQuestion),
  /** This server's worker is paused, so the build waits without spending attempts. */
  workerPaused: Schema.optionalKey(Schema.Literal(true)),
  settlementRevision: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** Settlement cancels the starter, which can outlive the interpreter or delivery. */
  settlementMayStop: Schema.optionalKey(Schema.Boolean),
  reopenQueuesBuild: Schema.optionalKey(Schema.Boolean),
  /** Settled past its PR, open or merged, with workflow steps that reopen will not run again. */
  stepsLeftAfterPr: Schema.optionalKey(Schema.Literals(["review", "merged"])),
  /** A queued build held by its request's deferral; `untilMs` null waits for someone to resume. */
  deferral: Schema.optionalKey(Schema.Struct({ untilMs: Schema.NullOr(NonNegativeInt) })),
  attempts: NonNegativeInt,
  /** For owners: they may choose whether this work item is a bug. */
  kindEditable: Schema.optionalKey(Schema.Literal(true)),
  /** Whether the build needs the bug-fix proof and why; null when it does not. */
  bugTicket: Schema.optionalKey(Schema.NullOr(FactoryBugTicketReason)),
  /** A refused continuation can leave a running interpreter cursor behind. */
  restoreWorkflow: Schema.optionalKey(Schema.Literals(["owner", "ask"])),
  stoppedStartAction: Schema.optionalKey(Schema.Literals(["retry", "resubmit"])),
  /** Why the latest start failed. Sent to project owners only. */
  startError: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * For owners: start this build again as the same submission or a new run of the request.
   * `pull_request` means its run failed but the request has a pull request to continue from.
   */
  restartable: Schema.optionalKey(Schema.NullOr(Schema.Literals(["start", "run", "pull_request"]))),
  /** Why the latest run failed. Sent to project owners only. */
  runError: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The latest start error names a turn whose estimated cost an owner has since accepted. */
  costAccepted: Schema.optionalKey(Schema.Boolean),
  /** How often a reviewer asked for a fix on this request. */
  fixesRequested: Schema.optionalKey(NonNegativeInt),
  /** The page opens, and a person judges the change. `judgedBy` is the account that has done so. */
  personLook: Schema.optionalKey(Schema.Struct({ judgedBy: Schema.optionalKey(Schema.String) })),
  unprovenChange: Schema.optionalKey(FactoryUnprovenChange),
  /** This viewer can review the current build now, also when a check failed. */
  reviewOpen: Schema.optionalKey(Schema.Boolean),
  /** A reviewer ended the run. The note is sent to project owners only. */
  reviewStopped: Schema.optionalKey(Schema.Struct({ note: Schema.NullOr(Schema.String) })),
  /** The run failed and Factory is still saving the result a restart needs. */
  finishing: Schema.optionalKey(Schema.Boolean),
  run: Schema.NullOr(Schema.String),
  deliveryTarget: Schema.optionalKey(Schema.NullOr(Schema.Literals(["local", "github"]))),
  deliveryKind: Schema.optional(Schema.NullOr(Schema.Literal("local"))),
  deliveryUndone: Schema.optionalKey(Schema.Literal(true)),
  execution: Schema.NullOr(Schema.String),
  verification: Schema.NullOr(Schema.String),
  checkingResult: Schema.optionalKey(Schema.Literal(true)),
  resuming: Schema.optional(Schema.Boolean),
  revising: Schema.optional(Schema.Boolean),
  /** Why a verified build must be verified again, from the review's read-time checks. */
  reverify: Schema.optionalKey(FactoryCandidateReverifyReason),
  repositoryHold: Schema.optionalKey(Schema.Boolean),
  webVerifierHold: Schema.optionalKey(FactoryVerifierHold),
  mobileVerifierPlatform: Schema.optionalKey(Schema.Literals(["ios", "android"])),
  mobileVerifierHold: Schema.optionalKey(FactoryVerifierHold),
  /** A worker check that did not run. The build waits here until it runs again or the time is up. */
  checkPause: Schema.optionalKey(
    Schema.Struct({
      runId: FactoryRunId,
      nodeId: Schema.String,
      check: Schema.String,
      /** False once it is queued again. */
      waiting: Schema.Boolean,
      /** Sent back with a press, so one offer is taken once. */
      presses: NonNegativeInt,
      pressesLeft: NonNegativeInt,
      endsAtMs: NonNegativeInt,
      hostName: Schema.NullOr(Schema.String),
      /** A `CheckNotRunReason`, open so an older client can still read a newer one. */
      reason: Schema.NullOr(Schema.String),
      program: Schema.optionalKey(Schema.String),
      /** Why the latest press started nothing. Sent to project owners only. */
      note: Schema.optionalKey(Schema.String),
      /** An approval in another branch opens only after this check has passed. */
      approvalWaiting: Schema.Boolean,
      canRerun: Schema.Boolean,
    }),
  ),
  /** The run ended at a worker check that did not run, so nothing was judged. */
  checkNotRun: Schema.optionalKey(Schema.Boolean),
  pendingApprovals: NonNegativeInt,
  approvalOpenedAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  reviewedAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  releaseAction: Schema.optionalKey(Schema.NullOr(Schema.Literals(["approve", "reject"]))),
  /** Owner-only display text from the settled builder, never a workflow instruction. */
  builderNote: Schema.optionalKey(Schema.NullOr(Schema.String)),
  approvalResumeFailedAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  dispatchHold: Schema.optionalKey(
    Schema.NullOr(
      Schema.Literals([
        "outcome_unknown",
        "debit_pending",
        "second_review",
        "review_builds",
        "review_started",
      ]),
    ),
  ),
  approver: Schema.NullOr(Schema.String),
  assignee: Schema.optionalKey(Schema.NullOr(Schema.String)),
  holdSinceMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  ownerEscalationDueAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  blockedEscalationAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  stopEscalationAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  requester: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  prNumber: Schema.NullOr(PositiveInt),
  prUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  prCorrections: Schema.optionalKey(NonNegativeInt),
  rollback: Schema.NullOr(Schema.String),
  revertPrNumber: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  revertPrUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** An owner published this rollback without its build check. */
  rollbackCheck: Schema.optionalKey(Schema.NullOr(Schema.Literal("skipped"))),
  /** The owner who published this rollback without its build check. */
  checkSkippedBy: Schema.optionalKey(Schema.NullOr(Schema.String)),
  spendUsd: Schema.NullOr(Schema.Number),
  /** A partial total leaves spendUsd null for clients that cannot label a lower bound. */
  spendAtLeastUsd: Schema.optionalKey(Schema.Number),
  spendIncludedIn: Schema.optionalKey(FactoryRequestId),
  pendingCharges: Schema.optionalKey(NonNegativeInt),
  estimatedCharges: Schema.optionalKey(NonNegativeInt),
  capUsd: Schema.NullOr(Schema.Number),
  budgetHold: Schema.NullOr(Schema.String),
  budgetHoldRunId: Schema.optionalKey(Schema.NullOr(FactoryRunId)),
  budgetHoldScope: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["request", "project", "member"])),
  ),
  updatedAtMs: NonNegativeInt,
  /**
   * M5-1: who the request waits on, since when, and its SLA; null when nobody has to act. Absent
   * from servers that do not derive it, where the board falls back to its own rules.
   */
  needsYou: Schema.optionalKey(Schema.NullOr(FactoryNeedsYou)),
});
export type FactoryWorkItemOperation = typeof FactoryWorkItemOperation.Type;

export const MAX_HISTORY_SEARCH_LENGTH = 200;

export const FactoryIntakeListWorkItemsInput = Schema.Struct({
  requestId: Schema.optional(FactoryRequestId),
  includeOperations: Schema.optional(Schema.Boolean),
  controlsFor: Schema.optional(SteeringAuthorId),
  /** Opt into the oldest-first inbox across this actor's readable projects. */
  inboxActorId: Schema.optional(SteeringAuthorId),
  historyActorId: Schema.optional(SteeringAuthorId),
  historySearch: Schema.optional(
    Schema.String.check(Schema.isMaxLength(MAX_HISTORY_SEARCH_LENGTH)),
  ),
  projectId: Schema.optional(ProjectId),
  source: Schema.optional(TrimmedNonEmptyString),
  severity: Schema.optional(IntakeSeverity),
  limit: Schema.optional(PositiveInt),
});
export type FactoryIntakeListWorkItemsInput = typeof FactoryIntakeListWorkItemsInput.Type;

export const FactoryIntakeListWorkItemsResult = Schema.Struct({
  controls: Schema.optionalKey(
    Schema.Struct({
      actorId: SteeringAuthorId,
      projectId: ProjectId,
      canPoll: Schema.Boolean,
      canSteer: Schema.Boolean,
    }),
  ),
  queueUnavailable: Schema.optionalKey(FactoryQueueProblem),
  operations: Schema.optional(Schema.Array(FactoryWorkItemOperation)),
  workItems: Schema.Array(FactoryWorkItem),
});
export type FactoryIntakeListWorkItemsResult = typeof FactoryIntakeListWorkItemsResult.Type;

export const FactoryIntakeGetWorkItemInput = Schema.Struct({
  workItemId: WorkItemId,
});
export type FactoryIntakeGetWorkItemInput = typeof FactoryIntakeGetWorkItemInput.Type;

export const FactoryIntakeGetWorkItemResult = Schema.Struct({
  workItem: FactoryWorkItem,
});
export type FactoryIntakeGetWorkItemResult = typeof FactoryIntakeGetWorkItemResult.Type;

export const FactoryIntakeSubmitManualPushInput = ManualPmPushInput;
export type FactoryIntakeSubmitManualPushInput = typeof FactoryIntakeSubmitManualPushInput.Type;

export const FactoryIntakeSubmitManualPushResult = Schema.Struct({
  workItem: FactoryWorkItem,
  deduplicated: Schema.Boolean,
});
export type FactoryIntakeSubmitManualPushResult = typeof FactoryIntakeSubmitManualPushResult.Type;

export const FactoryIntakeListCursorsInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  pluginName: Schema.optional(TrimmedNonEmptyString),
});
export type FactoryIntakeListCursorsInput = typeof FactoryIntakeListCursorsInput.Type;

export const FactoryIntakeListCursorsResult = Schema.Struct({
  cursors: Schema.Array(IntakeCursorState),
});
export type FactoryIntakeListCursorsResult = typeof FactoryIntakeListCursorsResult.Type;

export const FactoryIntakeTriggerPollNowInput = Schema.Struct({
  projectId: ProjectId,
  pluginName: TrimmedNonEmptyString,
});
export type FactoryIntakeTriggerPollNowInput = typeof FactoryIntakeTriggerPollNowInput.Type;

export const FactoryIntakeTriggerPollNowResult = Schema.Struct({
  cursor: IntakeCursorState,
  ingestedCount: NonNegativeInt,
  deduplicatedCount: NonNegativeInt,
});
export type FactoryIntakeTriggerPollNowResult = typeof FactoryIntakeTriggerPollNowResult.Type;

/** An owner puts a build that failed to start, or whose run failed, back in the queue. */
export const FactoryIntakeRestartWorkItemInput = Schema.Struct({
  movedCandidateId: Schema.optionalKey(TrimmedNonEmptyString),
  feature: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      generation: NonNegativeInt,
      ticketId: Schema.String,
      note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
    }),
  ),
  projectId: ProjectId,
  workItemId: WorkItemId,
});
export type FactoryIntakeRestartWorkItemInput = typeof FactoryIntakeRestartWorkItemInput.Type;

export const FactoryIntakeRestartWorkItemResult = Schema.Struct({
  workItemId: WorkItemId,
  /** What was restarted: the same submission, or a new run of the same approved request. */
  restarted: Schema.Literals(["start", "run"]),
});
export type FactoryIntakeRestartWorkItemResult = typeof FactoryIntakeRestartWorkItemResult.Type;

/** An owner marks a work item as a bug, as not a bug, or (`null`) leaves it to the automatic rules. */
export const FactoryIntakeSetWorkItemKindInput = Schema.Struct({
  projectId: ProjectId,
  workItemId: WorkItemId,
  kind: Schema.NullOr(FactoryWorkItemKind),
});
export type FactoryIntakeSetWorkItemKindInput = typeof FactoryIntakeSetWorkItemKindInput.Type;

export const FactoryIntakeSetWorkItemKindResult = Schema.Struct({
  workItemId: WorkItemId,
  kind: Schema.NullOr(FactoryWorkItemKind),
});
export type FactoryIntakeSetWorkItemKindResult = typeof FactoryIntakeSetWorkItemKindResult.Type;

export class FactoryIntakeError extends Schema.TaggedError<FactoryIntakeError>()(
  "FactoryIntakeError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "plugin_not_found",
      "plugin_disabled",
      "repository_required",
      "invalid_signature",
      "rate_limited",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
    webVerifierHold: FactoryWorkItemOperation.fields.webVerifierHold,
    mobileVerifierPlatform: FactoryWorkItemOperation.fields.mobileVerifierPlatform,
    mobileVerifierHold: FactoryWorkItemOperation.fields.mobileVerifierHold,
    requiredWorkflowId: Schema.optionalKey(WorkflowDefId),
    requiredWorkflowVersion: Schema.optionalKey(PositiveInt),
    excludedChat: Schema.optionalKey(Schema.Literal(true)),
  },
) {}

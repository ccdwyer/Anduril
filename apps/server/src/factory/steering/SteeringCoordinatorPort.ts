import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryLeaseFence,
  FactoryTurnEpoch,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type { SteeringAuthorId, SteeringEventPayload } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { StepTargetView } from "./conflictRules.ts";

export class SteeringCoordinatorError extends Schema.TaggedError<SteeringCoordinatorError>()(
  "SteeringCoordinatorError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Coordinator call from steering failed (${this.operation}).`;
  }
}

/** The compare-and-set lost: another material command advanced the revision first. */
export class SteeringStaleRevision extends Schema.TaggedError<SteeringStaleRevision>()(
  "SteeringStaleRevision",
  { commandId: Schema.String },
) {
  override get message(): string {
    return `Intent revision moved before command ${this.commandId} could advance it.`;
  }
}

/**
 * What steering needs from the coordinator (owned by the Live Progress module). Every call runs
 * on the caller's SQL client, so inside a steering transaction it joins that transaction.
 */
export class SteeringCoordinatorPort extends Context.Service<
  SteeringCoordinatorPort,
  {
    readonly currentIntentRevision: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<FactoryIntentRevision, SteeringCoordinatorError>;
    readonly stepTarget: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
    }) => Effect.Effect<StepTargetView, SteeringCoordinatorError>;
    /** A single recipient for escalation, even when the project has multiple owners. */
    readonly projectOwner: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<SteeringAuthorId | null, SteeringCoordinatorError>;
    readonly isProjectOwner: (
      requestId: FactoryRequestId,
      actor: SteeringAuthorId,
    ) => Effect.Effect<boolean, SteeringCoordinatorError>;
    /** The PM whose thread the request is; with the project owner, may Stop a step. */
    readonly requestPm: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<SteeringAuthorId | null, SteeringCoordinatorError>;
    /** B1-14: the attempt registered for an upstream run, if the ingestor has seen it. */
    readonly attemptOfRun: (
      runId: string,
    ) => Effect.Effect<FactoryAttemptId | null, SteeringCoordinatorError>;
    /** The attempt's latest turn epoch, open or ended; null before its first turn. */
    readonly latestTurnEpoch: (
      attemptId: FactoryAttemptId,
    ) => Effect.Effect<number | null, SteeringCoordinatorError>;
    /** The epoch of the attempt's open turn; null when no turn is open. */
    readonly openTurnEpoch: (
      attemptId: FactoryAttemptId,
    ) => Effect.Effect<number | null, SteeringCoordinatorError>;
    /**
     * The open tool wait the attempt's turn is in, from the activity projection; else null. When
     * `waitId` is given, returns that exact wait if it is still open, else null. The deadline is
     * the class's frozen one (build_link, test_run, lint) and null for other classes.
     */
    readonly openToolWait: (
      attemptId: FactoryAttemptId,
      waitId?: string,
    ) => Effect.Effect<
      {
        readonly waitId: string;
        readonly waitClass: string;
        readonly label: string;
        readonly deadlineAtMs: number | null;
      } | null,
      SteeringCoordinatorError
    >;
    /**
     * The request and step the attempt runs, and the intent revision its work is under: the
     * revision it started at, advanced by steers it has applied. Null for an unknown attempt.
     */
    readonly attemptBinding: (attemptId: FactoryAttemptId) => Effect.Effect<
      {
        readonly requestId: FactoryRequestId;
        readonly stepId: FactoryStepId;
        readonly intentRevision: FactoryIntentRevision;
      } | null,
      SteeringCoordinatorError
    >;
    /** Plan 3.6 check 3: the lease, emitter epoch and an open turn epoch are all current. */
    readonly fenceCurrent: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly leaseFence: FactoryLeaseFence;
      readonly emitterId: FactoryEmitterId;
      readonly emitterEpoch: FactoryEmitterEpoch;
      readonly turnEpoch: FactoryTurnEpoch;
    }) => Effect.Effect<boolean, SteeringCoordinatorError>;
    readonly advanceIntentRevision: (input: {
      readonly requestId: FactoryRequestId;
      readonly expected: FactoryIntentRevision;
      readonly commandId: CommandId;
    }) => Effect.Effect<FactoryIntentRevision, SteeringStaleRevision | SteeringCoordinatorError>;
    /**
     * A `steer` event from emitter `coordinator:steering:<requestId>`, epoch 1. `sourceSeq` is
     * steering's per-request counter, assigned in the same transaction.
     */
    /** One entry per request with an active attempt; the attempt is the request's lowest id. */
    readonly activeRequests: () => Effect.Effect<
      ReadonlyArray<{ readonly requestId: FactoryRequestId; readonly attemptId: FactoryAttemptId }>,
      SteeringCoordinatorError
    >;
    readonly appendSteeringEvent: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId | null;
      readonly attemptId: FactoryAttemptId | null;
      readonly sourceSeq: number;
      readonly payload: SteeringEventPayload;
      /** `steer.withdrawn` of a hand-off that failed with adapter_error (Fable 01:00 UTC). */
      readonly handOffUnknown?: true | undefined;
    }) => Effect.Effect<void, SteeringCoordinatorError>;
  }
>()("t3/factory/steering/SteeringCoordinatorPort") {}

// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 payload digests for optional E-11 audit events.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryActivityProjection,
  type FactoryActivityStreamItem,
  type FactoryAttemptId,
  type FactoryEmitterEpoch,
  type FactoryEmitterId,
  FactoryEvent,
  type FactoryEventInput,
  type FactoryIntentRevision,
  type FactoryLeaseFence,
  type FactoryRequestId,
  type FactoryRunId,
  type FactoryStepId,
  type FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import {
  applyFactoryEvent,
  emptyFactoryActivityProjection,
  FACTORY_ATTEMPT_ENDED,
  FACTORY_COORDINATOR_EMITTER_PREFIX,
} from "@t3tools/shared/factoryActivity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { LeaseFenceVerifierPort } from "./fleet/leases/LeaseFenceVerifierPort.ts";
import { AuditLogPort } from "./ops/audit/AuditLogPort.ts";
import { BudgetEnforcementPort } from "./org/budgets/BudgetEnforcementPort.ts";
import { CredentialStatusPort } from "./org/credentials/CredentialStatusPort.ts";
import { ReadOnlyRecoveryGuardPort } from "./ops/backup/ReadOnlyRecoveryGuardPort.ts";

/**
 * The factory coordinator (B1-1): the durable owner of request, attempt, turn and emitter
 * identities, the per-request `seq`, deduplication and the N2 fencing rule. Every write joins the
 * caller's transaction when one is open, so B1 Steering commits a receipt, a hold and its event
 * atomically.
 */

export class FactoryCoordinatorError extends Schema.TaggedError<FactoryCoordinatorError>()(
  "FactoryCoordinatorError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Factory coordinator ${this.operation} failed.`;
  }
}

export class FactoryStaleRevision extends Schema.TaggedError<FactoryStaleRevision>()(
  "FactoryStaleRevision",
  { requestId: Schema.String, expected: Schema.Number, current: Schema.Number },
) {
  override get message(): string {
    return `Intent revision ${this.expected} is stale; ${this.requestId} is at ${this.current}.`;
  }
}

export class FactoryTurnStillOpen extends Schema.TaggedError<FactoryTurnStillOpen>()(
  "FactoryTurnStillOpen",
  { attemptId: Schema.String, turnEpoch: Schema.Number },
) {
  override get message(): string {
    return `Turn ${this.turnEpoch} of ${this.attemptId} has not been confirmed ended or killed.`;
  }
}

export class FactoryStaleEmitter extends Schema.TaggedError<FactoryStaleEmitter>()(
  "FactoryStaleEmitter",
  {
    reason: Schema.Literal("stale_emitter"),
    emitterId: Schema.String,
    emitterEpoch: Schema.Number,
    currentEpoch: Schema.NullOr(Schema.Number),
  },
) {
  override get message(): string {
    return `Emitter ${this.emitterId} epoch ${this.emitterEpoch} is stale (current: ${this.currentEpoch ?? "none"}).`;
  }
}

export interface FactoryTarget {
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly parentStepId: FactoryStepId | null;
  readonly attemptId: FactoryAttemptId;
  readonly leaseFence: FactoryLeaseFence;
  readonly turnEpoch: FactoryTurnEpoch | null;
  readonly turnOpen: boolean;
  readonly emitterId: FactoryEmitterId | null;
  readonly emitterEpoch: FactoryEmitterEpoch | null;
  readonly label: string;
}

/** The tuple a provider turn ran under; a turn of a superseded attempt fences as late. */
export interface FactoryTurnOwner {
  readonly attemptId: FactoryAttemptId;
  readonly runId: FactoryRunId;
  readonly leaseFence: FactoryLeaseFence;
  readonly turnEpoch: FactoryTurnEpoch;
}

export type FactoryTurnEndReason = "completed" | "interrupted" | "failed" | "killed";

/** Events after a cursor are replayed only this far back; older cursors get the projection. */
export const FACTORY_REPLAY_MAX_EVENTS = 256;
const READ_BATCH = 256;

export interface FactoryCoordinatorShape {
  /**
   * Coordinator time, epoch milliseconds. Monotonic within a process (anchored to the wall clock
   * at start), so durations with both ends here survive host clock changes (A-11 clock rule).
   */
  readonly now: Effect.Effect<number>;
  readonly appendEvent: (
    input: FactoryEventInput,
  ) => Effect.Effect<
    { readonly event: FactoryEvent; readonly duplicate: boolean },
    FactoryCoordinatorError
  >;
  /**
   * Picks the emitter's next epoch and appends its opening handshake (source sequence 0) in one
   * transaction, so concurrent openers never share an epoch.
   */
  readonly openEmitterEpoch: (
    emitterId: FactoryEmitterId,
    handshake: (emitterEpoch: FactoryEmitterEpoch) => FactoryEventInput,
  ) => Effect.Effect<
    { readonly event: FactoryEvent; readonly duplicate: boolean },
    FactoryCoordinatorError
  >;
  /** The next source sequence for an emitter epoch the coordinator emits for. */
  readonly allocateSourceSeq: (
    emitterId: FactoryEmitterId,
    emitterEpoch: FactoryEmitterEpoch,
  ) => Effect.Effect<number, FactoryCoordinatorError | FactoryStaleEmitter>;
  /**
   * The epoch after any the emitter has used, opened or stored late, so a retried handshake never
   * reuses a key a rejected one consumed.
   */
  readonly nextEmitterEpoch: (
    emitterId: FactoryEmitterId,
  ) => Effect.Effect<FactoryEmitterEpoch, FactoryCoordinatorError>;
  readonly currentIntentRevision: (
    requestId: FactoryRequestId,
  ) => Effect.Effect<FactoryIntentRevision, FactoryCoordinatorError>;
  readonly advanceIntentRevision: (input: {
    readonly requestId: FactoryRequestId;
    readonly expected: FactoryIntentRevision;
    readonly commandId: string;
  }) => Effect.Effect<FactoryIntentRevision, FactoryCoordinatorError | FactoryStaleRevision>;
  /** Registers an attempt; a new attempt of the same step gets the next lease fence. */
  readonly registerAttempt: (input: {
    readonly requestId: FactoryRequestId;
    readonly runId: FactoryRunId;
    readonly stepId: FactoryStepId;
    readonly parentStepId: FactoryStepId | null;
    readonly attemptId: FactoryAttemptId;
    readonly label: string;
  }) => Effect.Effect<FactoryLeaseFence, FactoryCoordinatorError>;
  readonly bindEmitter: (input: {
    readonly attemptId: FactoryAttemptId;
    readonly emitterId: FactoryEmitterId;
  }) => Effect.Effect<void, FactoryCoordinatorError>;
  readonly endAttempt: (
    attemptId: FactoryAttemptId,
  ) => Effect.Effect<void, FactoryCoordinatorError>;
  /** N2 for authorization: the same check append uses, with an open turn required. */
  readonly isCurrent: (input: {
    readonly attemptId: FactoryAttemptId;
    readonly leaseFence: FactoryLeaseFence;
    readonly emitterId: FactoryEmitterId;
    readonly emitterEpoch: FactoryEmitterEpoch;
    readonly turnEpoch: FactoryTurnEpoch;
  }) => Effect.Effect<boolean, FactoryCoordinatorError>;
  readonly beginTurn: (
    attemptId: FactoryAttemptId,
    nativeTurnRef?: string,
  ) => Effect.Effect<FactoryTurnEpoch, FactoryCoordinatorError | FactoryTurnStillOpen>;
  readonly endTurn: (input: {
    readonly attemptId: FactoryAttemptId;
    readonly turnEpoch: FactoryTurnEpoch;
    readonly reason: FactoryTurnEndReason;
  }) => Effect.Effect<void, FactoryCoordinatorError>;
  /** The epoch an upstream provider turn was given, if it began one. */
  readonly turnEpochFor: (input: {
    readonly attemptId: FactoryAttemptId;
    readonly nativeTurnRef: string;
  }) => Effect.Effect<FactoryTurnEpoch | null, FactoryCoordinatorError>;
  /** The attempt and epoch an upstream provider turn ran under, in any attempt of the step. */
  readonly turnOwner: (input: {
    readonly requestId: FactoryRequestId;
    readonly stepId: FactoryStepId;
    readonly nativeTurnRef: string;
  }) => Effect.Effect<FactoryTurnOwner | null, FactoryCoordinatorError>;
  /**
   * B1-15: the request, step and intent revision an attempt started under, whether or not it is
   * still current. Null for an unknown attempt or one registered before revisions were recorded.
   */
  readonly attemptBinding: (attemptId: FactoryAttemptId) => Effect.Effect<
    {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly intentRevision: FactoryIntentRevision;
    } | null,
    FactoryCoordinatorError
  >;
  readonly currentTargets: (
    requestId: FactoryRequestId,
  ) => Effect.Effect<ReadonlyArray<FactoryTarget>, FactoryCoordinatorError>;
  readonly activeEmitters: () => Effect.Effect<
    ReadonlyArray<{
      readonly requestId: FactoryRequestId;
      readonly attemptId: FactoryAttemptId;
      readonly emitterId: FactoryEmitterId;
    }>,
    FactoryCoordinatorError
  >;
  readonly readProjection: (
    requestId: FactoryRequestId,
  ) => Effect.Effect<FactoryActivityProjection, FactoryCoordinatorError>;
  readonly readEvents: (input: {
    readonly requestId: FactoryRequestId;
    readonly afterSeq: number;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<FactoryEvent>, FactoryCoordinatorError>;
  /** Snapshot when the cursor is missing or past the replay window, then every later event. */
  readonly subscribeActivity: (input: {
    readonly requestId: FactoryRequestId;
    readonly afterSeq?: number | undefined;
  }) => Stream.Stream<FactoryActivityStreamItem, FactoryCoordinatorError>;
  /** Status writes without an activity event still invalidate authorized inbox and Board reads. */
  readonly notifyStatusChange: (requestId: FactoryRequestId) => Effect.Effect<void>;
  readonly notifyProjectChange: (projectId: ProjectId) => Effect.Effect<void>;
  readonly openBoardChanges: Effect.Effect<
    Stream.Stream<FactoryRequestId | { projectId: ProjectId }>,
    never,
    Scope.Scope
  >;
  readonly subscribeCommits: Stream.Stream<FactoryRequestId>;
}

export class FactoryCoordinator extends Context.Service<
  FactoryCoordinator,
  FactoryCoordinatorShape
>()("t3/factory/FactoryCoordinator") {}

const isFactoryCoordinatorError = Schema.is(FactoryCoordinatorError);
const isFactoryStaleEmitter = Schema.is(FactoryStaleEmitter);
const CLOCK_REANCHOR_THRESHOLD_MS = 5_000;
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(FactoryEvent));
const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(FactoryEvent));
const decodeProjection = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FactoryActivityProjection),
);
const encodeProjection = Schema.encodeEffect(Schema.fromJsonString(FactoryActivityProjection));

const isCoordinatorEmitter = (emitterId: string) =>
  emitterId.startsWith(FACTORY_COORDINATOR_EMITTER_PREFIX);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const constructedLeaseFenceVerifier = yield* Effect.serviceOption(LeaseFenceVerifierPort);
  const constructedRecoveryGuard = yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort);
  const constructedCredentialStatus = yield* Effect.serviceOption(CredentialStatusPort);
  const constructedBudgetEnforcement = yield* Effect.serviceOption(BudgetEnforcementPort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  const assertCoordinatorWriteAllowed = Effect.fn(
    "FactoryCoordinator.assertCoordinatorWriteAllowed",
  )(function* (requestId: FactoryRequestId, operation: string) {
    const recoveryGuard = Option.orElse(
      yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort),
      () => constructedRecoveryGuard,
    );
    if (Option.isNone(recoveryGuard)) return;
    const check = yield* recoveryGuard.value.assertWriteAllowed(requestId).pipe(
      Effect.orElseSucceed(() => ({
        allowed: false,
        mode: "read_only_recovery" as const,
        reason: "Recovery guard check failed.",
      })),
    );
    if (!check.allowed) {
      return yield* new FactoryCoordinatorError({
        operation: `${operation}:read_only_recovery`,
        cause: check.reason ?? "Coordinator is in read-only recovery mode.",
      });
    }
  });

  const writeCoordinatorAuditRow = Effect.fn("FactoryCoordinator.writeCoordinatorAuditRow")(
    function* (input: {
      readonly entityId: string;
      readonly summary: string;
      readonly payloadText: string;
    }) {
      const auditLog = Option.orElse(
        yield* Effect.serviceOption(AuditLogPort),
        () => constructedAuditLog,
      );
      if (Option.isNone(auditLog)) return;
      const payloadSha256 = NodeCrypto.createHash("sha256").update(input.payloadText).digest("hex");
      yield* auditLog.value
        .append({
          actorId: SteeringAuthorId.make("system:factory-coordinator"),
          projectId: null,
          category: "command",
          entityId: input.entityId,
          summary: input.summary,
          payloadSha256,
        })
        .pipe(Effect.ignore);
    },
  );

  const appendCoordinatorAuditIfPresent = Effect.fn(
    "FactoryCoordinator.appendCoordinatorAuditIfPresent",
  )(function* (input: {
    readonly entityId: string;
    readonly summary: string;
    readonly payloadText: string;
  }) {
    const auditLog = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isNone(auditLog)) return;
    const payloadSha256 = NodeCrypto.createHash("sha256").update(input.payloadText).digest("hex");
    yield* sql.afterCommit(
      auditLog.value
        .append({
          actorId: SteeringAuthorId.make("system:factory-coordinator"),
          projectId: null,
          category: "command",
          entityId: input.entityId,
          summary: input.summary,
          payloadSha256,
        })
        .pipe(Effect.ignore),
    );
  });
  let anchorWallMs = yield* Clock.currentTimeMillis;
  let anchorMonotonicNs = yield* Clock.monotonicTimeNanos;
  const now = Effect.gen(function* () {
    const [wallMs, monotonicNs] = yield* Effect.all([
      Clock.currentTimeMillis,
      Clock.monotonicTimeNanos,
    ]);
    const derivedMs = anchorWallMs + Number((monotonicNs - anchorMonotonicNs) / 1_000_000n);
    // S1-19: Re-anchor when wall clock and monotonic clock diverge beyond threshold (e.g. host sleep).
    if (Math.abs(wallMs - derivedMs) > CLOCK_REANCHOR_THRESHOLD_MS) {
      anchorWallMs = wallMs;
      anchorMonotonicNs = monotonicNs;
      return wallMs;
    }
    return derivedMs;
  });

  // A nudge per committed append. Subscribers read the store, so an uncommitted or rolled-back
  // write in a caller's transaction is never delivered.
  const nudges = yield* PubSub.unbounded<FactoryRequestId>();

  const projects = yield* PubSub.unbounded<{ projectId: ProjectId }>();
  const notifyStatusChange = (requestId: FactoryRequestId) =>
    sql.afterCommit(PubSub.publish(nudges, requestId).pipe(Effect.asVoid));

  const fail = (operation: string) => (cause: unknown) =>
    new FactoryCoordinatorError({ operation, cause });

  const ensureRequest = (requestId: FactoryRequestId, now: number) =>
    sql`
      INSERT INTO factory_requests (request_id, created_at) VALUES (${requestId}, ${now})
      ON CONFLICT (request_id) DO NOTHING
    `;

  const readProjectionRow = Effect.fn("FactoryCoordinator.readProjectionRow")(function* (
    requestId: FactoryRequestId,
  ) {
    const rows = yield* sql<{ readonly projection_json: string }>`
        SELECT projection_json FROM factory_projections WHERE request_id = ${requestId}
      `;
    const row = rows[0];
    return row === undefined
      ? emptyFactoryActivityProjection
      : yield* decodeProjection(row.projection_json);
  });

  /**
   * Plan 3.1 N2 for one attempt, read in one statement: it is active, belongs to the named request
   * (and run and step, when named), the lease fence and emitter binding match, and the turn epoch
   * is current. Runner work needs that turn open; liveness may come between turns.
   */
  const attemptIsCurrent = Effect.fn("FactoryCoordinator.attemptIsCurrent")(function* (input: {
    readonly requestId: FactoryRequestId | null;
    readonly runId: FactoryRunId | null;
    readonly stepId: FactoryStepId | null;
    readonly attemptId: FactoryAttemptId;
    readonly leaseFence: FactoryLeaseFence | null;
    readonly emitterId: FactoryEmitterId;
    readonly emitterEpoch: FactoryEmitterEpoch | null;
    readonly turnEpoch: FactoryTurnEpoch | null;
    readonly requireOpenTurn: boolean;
  }) {
    const rows = yield* sql<{
      readonly request_id: string;
      readonly run_id: string;
      readonly step_id: string;
      readonly lease_fence: number;
      readonly turn_epoch: number | null;
      readonly turn_open: number;
      readonly emitter_id: string | null;
      readonly epoch: number | null;
    }>`
      SELECT a.request_id, a.run_id, a.step_id, a.lease_fence, a.turn_epoch, a.turn_open,
        a.emitter_id, e.epoch
      FROM factory_attempts a
      LEFT JOIN factory_emitters e ON e.emitter_id = a.emitter_id
      WHERE a.attempt_id = ${input.attemptId} AND a.active = 1
    `;
    const attempt = rows[0];
    if (attempt === undefined) return false;
    if (input.requestId !== null && input.requestId !== attempt.request_id) return false;
    if (input.runId !== null && input.runId !== attempt.run_id) return false;
    if (input.stepId !== null && input.stepId !== attempt.step_id) return false;
    if (input.leaseFence === null || input.leaseFence !== attempt.lease_fence) return false;
    if (attempt.emitter_id !== input.emitterId) return false;
    if (input.emitterEpoch !== null && input.emitterEpoch !== attempt.epoch) return false;
    const locallyCurrent = input.requireOpenTurn
      ? input.turnEpoch !== null &&
        attempt.turn_open === 1 &&
        input.turnEpoch === attempt.turn_epoch
      : input.turnEpoch === null || input.turnEpoch === attempt.turn_epoch;
    if (!locallyCurrent) return false;
    const leaseFenceVerifier = Option.orElse(
      yield* Effect.serviceOption(LeaseFenceVerifierPort),
      () => constructedLeaseFenceVerifier,
    );
    if (Option.isSome(leaseFenceVerifier)) {
      const leaseCheck = yield* leaseFenceVerifier.value.verifyLeaseForEffect({
        requestId: attempt.request_id as FactoryRequestId,
        stepId: attempt.step_id as FactoryStepId,
        attemptId: input.attemptId,
        leaseFence: input.leaseFence,
        emitterId: input.emitterId,
        emitterEpoch: input.emitterEpoch,
      });
      if (!leaseCheck.valid) return false;
    }
    return true;
  });

  /** Plan 3.1 fencing: anything not current under N2 is stored late and changes nothing. */
  const fence = Effect.fn("FactoryCoordinator.fence")(function* (input: FactoryEventInput) {
    const coordinatorEmitter = isCoordinatorEmitter(input.emitterId);
    const isLiveness = input.kind === "liveness";
    const isHandshake =
      isLiveness && (input.payload as { readonly type?: unknown }).type === "handshake";
    // The attempt check comes first, so a rejected event never touches emitter state. The
    // coordinator's own emitters name targets only for attribution.
    // A runner's epoch-opening handshake must carry its attempt and fence, so a superseded
    // process cannot open a newer epoch over the live one.
    let late = false;
    if (!coordinatorEmitter) {
      late =
        input.attemptId === null
          ? !isLiveness || isHandshake
          : !(yield* attemptIsCurrent({
              requestId: input.requestId,
              runId: input.runId,
              stepId: input.stepId,
              attemptId: input.attemptId,
              leaseFence: input.leaseFence,
              emitterId: input.emitterId,
              // The epoch is checked below, where a handshake may open a newer one.
              emitterEpoch: null,
              turnEpoch: input.turnEpoch,
              requireOpenTurn: !isLiveness,
            }));
    }
    const emitters = yield* sql<{ readonly epoch: number }>`
      SELECT epoch FROM factory_emitters WHERE emitter_id = ${input.emitterId}
    `;
    const currentEpoch = emitters[0]?.epoch;
    // Only a runner's handshake opens a newer epoch; coordinator emitters open on first use.
    const opens =
      !late &&
      (isHandshake
        ? currentEpoch === undefined || input.emitterEpoch > currentEpoch
        : coordinatorEmitter && currentEpoch === undefined);
    if (opens) {
      yield* sql`
        INSERT INTO factory_emitters (emitter_id, epoch, next_source_seq)
        VALUES (${input.emitterId}, ${input.emitterEpoch}, ${input.sourceSeq + 1})
        ON CONFLICT (emitter_id) DO UPDATE SET
          epoch = excluded.epoch, next_source_seq = excluded.next_source_seq
      `;
    } else if (input.emitterEpoch !== currentEpoch) {
      late = true;
    }
    return late;
  });

  const appendEvent: FactoryCoordinatorShape["appendEvent"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* sql<{ readonly event_json: string }>`
            SELECT event_json FROM factory_events
            WHERE emitter_id = ${input.emitterId}
              AND emitter_epoch = ${input.emitterEpoch}
              AND source_seq = ${input.sourceSeq}
          `;
          if (existing[0] !== undefined) {
            return { event: yield* decodeEvent(existing[0].event_json), duplicate: true };
          }
          yield* assertCoordinatorWriteAllowed(input.requestId, "appendEvent");
          const receivedAt = yield* now;
          yield* ensureRequest(input.requestId, receivedAt);
          const late = yield* fence(input);
          const counters = yield* sql<{
            readonly last_seq: number;
            readonly intent_revision: number;
          }>`
            UPDATE factory_requests SET last_seq = last_seq + 1
            WHERE request_id = ${input.requestId}
            RETURNING last_seq, intent_revision
          `;
          const counter = counters[0];
          if (counter === undefined) {
            return yield* Effect.die(new Error(`factory request ${input.requestId} vanished`));
          }
          // Plan 3.2: the revision the emitter worked under; never one that does not exist yet.
          const intentRevision =
            input.intentRevision !== undefined && input.intentRevision <= counter.intent_revision
              ? input.intentRevision
              : (counter.intent_revision as FactoryIntentRevision);
          const event = FactoryEvent.make({
            ...input,
            seq: counter.last_seq as FactoryEvent["seq"],
            receivedAt,
            intentRevision,
            late,
          });
          yield* sql`
            INSERT INTO factory_events (
              request_id, seq, event_id, emitter_id, emitter_epoch, source_seq, event_json
            ) VALUES (
              ${event.requestId}, ${event.seq}, ${event.eventId}, ${event.emitterId},
              ${event.emitterEpoch}, ${event.sourceSeq}, ${yield* encodeEvent(event)}
            )
          `;
          const projection = applyFactoryEvent(yield* readProjectionRow(event.requestId), event);
          yield* sql`
            INSERT INTO factory_projections (request_id, projection_json)
            VALUES (${event.requestId}, ${yield* encodeProjection(projection)})
            ON CONFLICT (request_id) DO UPDATE SET projection_json = excluded.projection_json
          `;
          // Published only when the outermost transaction commits, including a caller's.
          yield* notifyStatusChange(event.requestId);
          return { event, duplicate: false };
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isFactoryCoordinatorError(cause) ? cause : fail("appendEvent")(cause),
        ),
        Effect.withSpan("FactoryCoordinator.appendEvent"),
      );

  /** Coordinator-authored closure, in the caller's transaction, so snapshot and replay agree. */
  const appendAttemptEnded = Effect.fn("FactoryCoordinator.appendAttemptEnded")(function* (row: {
    readonly attempt_id: string;
    readonly request_id: string;
    readonly run_id: string;
    readonly step_id: string;
  }) {
    const emitterId =
      `${FACTORY_COORDINATOR_EMITTER_PREFIX}attempts:${row.request_id}` as FactoryEmitterId;
    const seqs = yield* sql<{ readonly next_source_seq: number }>`
      SELECT next_source_seq FROM factory_emitters WHERE emitter_id = ${emitterId}
    `;
    const sourceSeq = seqs[0]?.next_source_seq ?? 0;
    if (seqs[0] !== undefined) {
      yield* sql`
        UPDATE factory_emitters SET next_source_seq = ${sourceSeq + 1} WHERE emitter_id = ${emitterId}
      `;
    }
    yield* appendEvent({
      eventId: `${emitterId}:${sourceSeq}` as FactoryEventInput["eventId"],
      requestId: row.request_id as FactoryRequestId,
      runId: row.run_id as FactoryRunId,
      stepId: row.step_id as FactoryStepId,
      attemptId: row.attempt_id as FactoryAttemptId,
      turnEpoch: null,
      leaseFence: null,
      emitterId,
      emitterEpoch: 1 as FactoryEmitterEpoch,
      sourceSeq: sourceSeq as FactoryEventInput["sourceSeq"],
      observedAt: yield* now,
      replayed: false,
      kind: "action",
      label: "Attempt ended",
      payload: { type: "action", itemKind: FACTORY_ATTEMPT_ENDED },
    });
  });

  const allocateSourceSeq: FactoryCoordinatorShape["allocateSourceSeq"] = Effect.fn(
    "FactoryCoordinator.allocateSourceSeq",
  )(
    function* (emitterId, emitterEpoch) {
      const updated = yield* sql<{ readonly next_source_seq: number; readonly epoch: number }>`
        UPDATE factory_emitters SET next_source_seq = next_source_seq + 1
        WHERE emitter_id = ${emitterId} AND epoch = ${emitterEpoch}
        RETURNING next_source_seq - 1 AS next_source_seq, epoch
      `;
      if (updated[0] !== undefined) {
        return updated[0].next_source_seq;
      }
      // Coordinator-owned emitters open implicitly at epoch 1 on first use.
      if (isCoordinatorEmitter(emitterId) && emitterEpoch === 1) {
        const opened = yield* sql<{ readonly next_source_seq: number }>`
          INSERT INTO factory_emitters (emitter_id, epoch, next_source_seq)
          VALUES (${emitterId}, 1, 1)
          ON CONFLICT (emitter_id) DO NOTHING
          RETURNING 0 AS next_source_seq
        `;
        if (opened[0] !== undefined) {
          return opened[0].next_source_seq;
        }
        const retryUpdated = yield* sql<{
          readonly next_source_seq: number;
          readonly epoch: number;
        }>`
          UPDATE factory_emitters SET next_source_seq = next_source_seq + 1
          WHERE emitter_id = ${emitterId} AND epoch = ${emitterEpoch}
          RETURNING next_source_seq - 1 AS next_source_seq, epoch
        `;
        if (retryUpdated[0] !== undefined) {
          return retryUpdated[0].next_source_seq;
        }
      }
      const existing = yield* sql<{ readonly epoch: number }>`
        SELECT epoch FROM factory_emitters WHERE emitter_id = ${emitterId} LIMIT 1
      `;
      return yield* new FactoryStaleEmitter({
        reason: "stale_emitter",
        emitterId,
        emitterEpoch,
        currentEpoch: existing[0]?.epoch ?? null,
      });
    },
    Effect.mapError((cause) =>
      isFactoryStaleEmitter(cause) ? cause : fail("allocateSourceSeq")(cause),
    ),
  );

  const nextEmitterEpoch: FactoryCoordinatorShape["nextEmitterEpoch"] = (emitterId) =>
    sql<{ readonly epoch: number | null }>`
      SELECT MAX(epoch) AS epoch FROM (
        SELECT epoch FROM factory_emitters WHERE emitter_id = ${emitterId}
        UNION ALL
        SELECT emitter_epoch AS epoch FROM factory_events WHERE emitter_id = ${emitterId}
      )
    `.pipe(
      Effect.map((rows) => ((rows[0]?.epoch ?? 0) + 1) as FactoryEmitterEpoch),
      Effect.mapError(fail("nextEmitterEpoch")),
    );

  const currentIntentRevision: FactoryCoordinatorShape["currentIntentRevision"] = (requestId) =>
    sql<{ readonly intent_revision: number }>`
      SELECT intent_revision FROM factory_requests WHERE request_id = ${requestId}
    `.pipe(
      Effect.map((rows) => (rows[0]?.intent_revision ?? 0) as FactoryIntentRevision),
      Effect.mapError(fail("currentIntentRevision")),
    );

  const advanceIntentRevision: FactoryCoordinatorShape["advanceIntentRevision"] = ({
    requestId,
    expected,
    commandId,
  }) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* assertCoordinatorWriteAllowed(requestId, "advanceIntentRevision");
          yield* ensureRequest(requestId, yield* now);
          const rows = yield* sql<{ readonly intent_revision: number }>`
            UPDATE factory_requests SET intent_revision = intent_revision + 1
            WHERE request_id = ${requestId} AND intent_revision = ${expected}
            RETURNING intent_revision
          `;
          const advanced = rows[0];
          if (advanced !== undefined) {
            yield* appendCoordinatorAuditIfPresent({
              entityId: requestId,
              summary: `Advanced intent revision for ${requestId} to ${advanced.intent_revision}`,
              payloadText: `${requestId}|${commandId}|${advanced.intent_revision}`,
            });
            return advanced.intent_revision as FactoryIntentRevision;
          }
          const current = yield* currentIntentRevision(requestId);
          return yield* new FactoryStaleRevision({ requestId, expected, current });
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) => Effect.fail(fail("advanceIntentRevision")(cause)),
        }),
      );

  const registerAttempt: FactoryCoordinatorShape["registerAttempt"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* sql<{ readonly lease_fence: number }>`
            SELECT lease_fence FROM factory_attempts WHERE attempt_id = ${input.attemptId}
          `;
          if (existing[0] !== undefined) return existing[0].lease_fence as FactoryLeaseFence;
          yield* assertCoordinatorWriteAllowed(input.requestId, "registerAttempt");
          const credentialStatus = Option.orElse(
            yield* Effect.serviceOption(CredentialStatusPort),
            () => constructedCredentialStatus,
          );
          if (Option.isSome(credentialStatus)) {
            const credCheck = yield* credentialStatus.value
              .assertNotRevokedForEffect({
                requestId: input.requestId,
                effectType: "coordinator.registerAttempt",
              })
              .pipe(
                Effect.orElseSucceed(() => ({
                  allowed: false,
                  credentialId: null,
                  reason: "Credential status check failed.",
                })),
              );
            if (!credCheck.allowed) {
              return yield* new FactoryCoordinatorError({
                operation: "registerAttempt:credential_revoked",
                cause: credCheck.reason ?? "Credential revoked.",
              });
            }
          }
          const budgetEnforcement = Option.orElse(
            yield* Effect.serviceOption(BudgetEnforcementPort),
            () => constructedBudgetEnforcement,
          );
          if (Option.isSome(budgetEnforcement)) {
            const budgetCheck = yield* budgetEnforcement.value
              .checkCanProceed({ requestId: input.requestId })
              .pipe(
                Effect.orElseSucceed((cause) => ({
                  allowed: false as const,
                  message: `Budget enforcement check failed closed: ${String(cause)}`,
                })),
              );
            if (!budgetCheck.allowed) {
              return yield* new FactoryCoordinatorError({
                operation: "registerAttempt:budget_cap_reached",
                cause: budgetCheck.message,
              });
            }
          }
          const updatedAt = yield* now;
          const fences = yield* sql<{ readonly fence: number | null }>`
            SELECT MAX(lease_fence) AS fence FROM factory_attempts
            WHERE request_id = ${input.requestId} AND step_id = ${input.stepId}
          `;
          const leaseFence = ((fences[0]?.fence ?? 0) + 1) as FactoryLeaseFence;
          // Reassignment: the step's earlier attempts stop being current, and their projected
          // turns and waits close with them.
          const superseded = yield* sql<{
            readonly attempt_id: string;
            readonly request_id: string;
            readonly run_id: string;
            readonly step_id: string;
          }>`
            UPDATE factory_attempts SET active = 0, turn_open = 0, updated_at = ${updatedAt}
            WHERE request_id = ${input.requestId} AND step_id = ${input.stepId} AND active = 1
            RETURNING attempt_id, request_id, run_id, step_id
          `;
          yield* Effect.forEach(superseded, appendAttemptEnded, { discard: true });
          yield* sql`
            INSERT INTO factory_attempts (
              attempt_id, request_id, run_id, step_id, parent_step_id, lease_fence, label,
              updated_at, intent_revision
            ) VALUES (
              ${input.attemptId}, ${input.requestId}, ${input.runId}, ${input.stepId},
              ${input.parentStepId}, ${leaseFence}, ${input.label}, ${updatedAt},
              (SELECT COALESCE(MAX(intent_revision), 0) FROM factory_requests
                WHERE request_id = ${input.requestId})
            )
          `;
          yield* appendCoordinatorAuditIfPresent({
            entityId: input.attemptId,
            summary: `Registered attempt ${input.attemptId} for request ${input.requestId} (leaseFence=${leaseFence})`,
            payloadText: `${input.requestId}|${input.stepId}|${input.attemptId}|${leaseFence}`,
          });
          return leaseFence;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          isFactoryCoordinatorError(cause) ? cause : fail("registerAttempt")(cause),
        ),
        Effect.tapError((error) =>
          error.operation.startsWith("registerAttempt:")
            ? writeCoordinatorAuditRow({
                entityId: input.attemptId,
                summary: `Refused attempt ${input.attemptId} for request ${input.requestId} (${error.operation})`,
                payloadText: `${input.requestId}|${input.attemptId}|${error.operation}|${String(error.cause ?? "")}`,
              })
            : Effect.void,
        ),
      );

  const bindEmitter: FactoryCoordinatorShape["bindEmitter"] = ({ attemptId, emitterId }) =>
    sql`UPDATE factory_attempts SET emitter_id = ${emitterId} WHERE attempt_id = ${attemptId}`.pipe(
      Effect.asVoid,
      Effect.mapError(fail("bindEmitter")),
    );

  const endAttempt: FactoryCoordinatorShape["endAttempt"] = (attemptId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const ended = yield* sql<{
            readonly attempt_id: string;
            readonly request_id: string;
            readonly run_id: string;
            readonly step_id: string;
          }>`
            UPDATE factory_attempts SET active = 0, turn_open = 0
            WHERE attempt_id = ${attemptId} AND active = 1
            RETURNING attempt_id, request_id, run_id, step_id
          `;
          yield* Effect.forEach(ended, appendAttemptEnded, { discard: true });
        }),
      )
      .pipe(Effect.mapError(fail("endAttempt")));

  const openEmitterEpoch: FactoryCoordinatorShape["openEmitterEpoch"] = (emitterId, handshake) =>
    sql
      .withTransaction(
        Effect.flatMap(nextEmitterEpoch(emitterId), (emitterEpoch) =>
          appendEvent(handshake(emitterEpoch)),
        ),
      )
      .pipe(
        Effect.catchTags({ SqlError: (cause) => Effect.fail(fail("openEmitterEpoch")(cause)) }),
      );

  const isCurrent: FactoryCoordinatorShape["isCurrent"] = Effect.fn("FactoryCoordinator.isCurrent")(
    function* (input) {
      return yield* attemptIsCurrent({
        ...input,
        requestId: null,
        runId: null,
        stepId: null,
        requireOpenTurn: true,
      });
    },
    Effect.mapError(fail("isCurrent")),
  );

  const beginTurn: FactoryCoordinatorShape["beginTurn"] = (attemptId, nativeTurnRef) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly turn_epoch: number | null;
            readonly turn_open: number;
          }>`SELECT turn_epoch, turn_open FROM factory_attempts WHERE attempt_id = ${attemptId}`;
          const row = rows[0];
          if (row === undefined) {
            return yield* Effect.die(new Error(`unknown factory attempt ${attemptId}`));
          }
          if (row.turn_open === 1 && row.turn_epoch !== null) {
            return yield* new FactoryTurnStillOpen({ attemptId, turnEpoch: row.turn_epoch });
          }
          const epoch = ((row.turn_epoch ?? 0) + 1) as FactoryTurnEpoch;
          yield* sql`
            UPDATE factory_attempts SET turn_epoch = ${epoch}, turn_open = 1
            WHERE attempt_id = ${attemptId}
          `;
          if (nativeTurnRef !== undefined) {
            yield* sql`
              INSERT INTO factory_turns (attempt_id, native_turn_ref, turn_epoch)
              VALUES (${attemptId}, ${nativeTurnRef}, ${epoch})
              ON CONFLICT (attempt_id, native_turn_ref) DO NOTHING
            `;
          }
          return epoch;
        }),
      )
      .pipe(Effect.catchTags({ SqlError: (cause) => Effect.fail(fail("beginTurn")(cause)) }));

  const endTurn: FactoryCoordinatorShape["endTurn"] = ({ attemptId, turnEpoch }) =>
    sql`
      UPDATE factory_attempts SET turn_open = 0
      WHERE attempt_id = ${attemptId} AND turn_epoch = ${turnEpoch}
    `.pipe(Effect.asVoid, Effect.mapError(fail("endTurn")));

  const turnEpochFor: FactoryCoordinatorShape["turnEpochFor"] = ({ attemptId, nativeTurnRef }) =>
    sql<{ readonly turn_epoch: number }>`
      SELECT turn_epoch FROM factory_turns
      WHERE attempt_id = ${attemptId} AND native_turn_ref = ${nativeTurnRef}
    `.pipe(
      Effect.map((rows) => (rows[0]?.turn_epoch ?? null) as FactoryTurnEpoch | null),
      Effect.mapError(fail("turnEpochFor")),
    );

  const attemptBinding: FactoryCoordinatorShape["attemptBinding"] = (attemptId) =>
    sql<{
      readonly request_id: string;
      readonly step_id: string;
      readonly intent_revision: number | null;
    }>`
      SELECT request_id, step_id, intent_revision FROM factory_attempts
      WHERE attempt_id = ${attemptId}
    `.pipe(
      Effect.map((rows) => {
        const row = rows[0];
        return row === undefined || row.intent_revision === null
          ? null
          : {
              requestId: row.request_id as FactoryRequestId,
              stepId: row.step_id as FactoryStepId,
              intentRevision: row.intent_revision as FactoryIntentRevision,
            };
      }),
      Effect.mapError(fail("attemptBinding")),
    );

  const turnOwner: FactoryCoordinatorShape["turnOwner"] = ({ requestId, stepId, nativeTurnRef }) =>
    sql<{
      readonly attempt_id: string;
      readonly run_id: string;
      readonly lease_fence: number;
      readonly turn_epoch: number;
    }>`
      SELECT t.attempt_id, a.run_id, a.lease_fence, t.turn_epoch
      FROM factory_turns t
      JOIN factory_attempts a ON a.attempt_id = t.attempt_id
      WHERE t.native_turn_ref = ${nativeTurnRef} AND a.request_id = ${requestId}
        AND a.step_id = ${stepId}
      ORDER BY a.lease_fence DESC
      LIMIT 1
    `.pipe(
      Effect.map((rows) => {
        const row = rows[0];
        return row === undefined
          ? null
          : {
              attemptId: row.attempt_id as FactoryAttemptId,
              runId: row.run_id as FactoryRunId,
              leaseFence: row.lease_fence as FactoryLeaseFence,
              turnEpoch: row.turn_epoch as FactoryTurnEpoch,
            };
      }),
      Effect.mapError(fail("turnOwner")),
    );

  const currentTargets: FactoryCoordinatorShape["currentTargets"] = (requestId) =>
    sql<{
      readonly run_id: string;
      readonly step_id: string;
      readonly parent_step_id: string | null;
      readonly attempt_id: string;
      readonly lease_fence: number;
      readonly turn_epoch: number | null;
      readonly turn_open: number;
      readonly emitter_id: string | null;
      readonly epoch: number | null;
      readonly label: string;
    }>`
      SELECT a.run_id, a.step_id, a.parent_step_id, a.attempt_id, a.lease_fence, a.turn_epoch,
        a.turn_open, a.emitter_id, e.epoch, a.label
      FROM factory_attempts a
      LEFT JOIN factory_emitters e ON e.emitter_id = a.emitter_id
      WHERE a.request_id = ${requestId} AND a.active = 1
      ORDER BY a.updated_at
    `.pipe(
      Effect.map((rows) =>
        rows.map((row): FactoryTarget => ({
          runId: row.run_id as FactoryRunId,
          stepId: row.step_id as FactoryStepId,
          parentStepId: row.parent_step_id as FactoryStepId | null,
          attemptId: row.attempt_id as FactoryAttemptId,
          leaseFence: row.lease_fence as FactoryLeaseFence,
          turnEpoch: row.turn_epoch as FactoryTurnEpoch | null,
          turnOpen: row.turn_open === 1,
          emitterId: row.emitter_id as FactoryEmitterId | null,
          emitterEpoch: row.epoch as FactoryEmitterEpoch | null,
          label: row.label,
        })),
      ),
      Effect.mapError(fail("currentTargets")),
    );

  const activeEmitters: FactoryCoordinatorShape["activeEmitters"] = () =>
    sql<{ readonly request_id: string; readonly attempt_id: string; readonly emitter_id: string }>`
      SELECT request_id, attempt_id, emitter_id FROM factory_attempts
      WHERE active = 1 AND turn_open = 1 AND emitter_id IS NOT NULL
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          requestId: row.request_id as FactoryRequestId,
          attemptId: row.attempt_id as FactoryAttemptId,
          emitterId: row.emitter_id as FactoryEmitterId,
        })),
      ),
      Effect.mapError(fail("activeEmitters")),
    );

  const readProjection: FactoryCoordinatorShape["readProjection"] = (requestId) =>
    readProjectionRow(requestId).pipe(Effect.mapError(fail("readProjection")));

  const readEvents: FactoryCoordinatorShape["readEvents"] = ({ requestId, afterSeq, limit }) =>
    sql<{ readonly event_json: string }>`
      SELECT event_json FROM factory_events
      WHERE request_id = ${requestId} AND seq > ${afterSeq}
      ORDER BY seq LIMIT ${limit ?? READ_BATCH}
    `.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeEvent(row.event_json))),
      Effect.mapError(fail("readEvents")),
    );

  const subscribeActivity: FactoryCoordinatorShape["subscribeActivity"] = ({
    requestId,
    afterSeq,
  }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Inside a caller's transaction the reads would see uncommitted rows, and reading outside
        // it would deadlock on the single SQLite connection: refuse instead.
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
          return yield* new FactoryCoordinatorError({
            operation: "subscribeActivity in a transaction",
          });
        }
        // Subscribe before the first read so no commit between them is missed.
        const subscription = yield* PubSub.subscribe(nudges);
        const counters = yield* sql<{ readonly last_seq: number }>`
          SELECT last_seq FROM factory_requests WHERE request_id = ${requestId}
        `.pipe(Effect.mapError(fail("subscribeActivity")));
        const latest = counters[0]?.last_seq ?? 0;
        const needsSnapshot =
          afterSeq === undefined ||
          afterSeq > latest ||
          latest - afterSeq > FACTORY_REPLAY_MAX_EVENTS;
        const initial: FactoryActivityStreamItem[] = [];
        let cursor = afterSeq ?? 0;
        if (needsSnapshot) {
          const projection = yield* readProjection(requestId);
          cursor = projection.cursor;
          initial.push({
            type: "snapshot",
            projection,
            serverNow: yield* now,
          });
        }
        const sent = yield* Ref.make(cursor);
        // Reads every committed event after the cursor, in batches, as one item.
        const drain = Effect.gen(function* () {
          const events: FactoryEvent[] = [];
          while (true) {
            const batch = yield* readEvents({ requestId, afterSeq: yield* Ref.get(sent) });
            if (batch.length === 0) break;
            events.push(...batch);
            yield* Ref.set(sent, batch[batch.length - 1]!.seq);
            if (batch.length < READ_BATCH) break;
          }
          if (events.length === 0) return [];
          const item: FactoryActivityStreamItem = {
            type: "events",
            events,
            serverNow: yield* now,
          };
          return [item];
        });
        const first = yield* drain;
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((nudged) => nudged === requestId),
          Stream.mapEffect(() => drain),
          Stream.flatMap((items) => Stream.fromIterable(items)),
        );
        return Stream.concat(Stream.fromIterable([...initial, ...first]), live);
      }),
    );

  return FactoryCoordinator.of({
    now,
    appendEvent,
    openEmitterEpoch,
    allocateSourceSeq,
    nextEmitterEpoch,
    currentIntentRevision,
    advanceIntentRevision,
    registerAttempt,
    bindEmitter,
    endAttempt,
    isCurrent,
    beginTurn,
    endTurn,
    turnEpochFor,
    turnOwner,
    attemptBinding,
    currentTargets,
    activeEmitters,
    readProjection,
    readEvents,
    subscribeActivity,
    notifyStatusChange,
    notifyProjectChange: Effect.fn("FactoryCoordinator.notifyProjectChange")(
      (projectId: ProjectId) =>
        sql.afterCommit(PubSub.publish(projects, { projectId }).pipe(Effect.asVoid)),
    ),
    openBoardChanges: Effect.gen(function* () {
      const requests = yield* PubSub.subscribe(nudges);
      const intake = yield* PubSub.subscribe(projects);
      return Stream.merge(Stream.fromSubscription(requests), Stream.fromSubscription(intake));
    }),
    subscribeCommits: Stream.fromPubSub(nudges),
  });
});

export const layer = Layer.effect(FactoryCoordinator, make);

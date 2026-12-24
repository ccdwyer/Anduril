// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 payload digests for optional E-11 audit events.
import * as NodeCrypto from "node:crypto";

import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import type { OrgCredentialId } from "@t3tools/contracts/factoryOrg";
import {
  SteeringAuthorId,
  SteeringEffectKey,
  type SteeringEffectRefusal,
  type SteeringEffectState,
  type SteeringUnboundCause,
} from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as OutboundEffectSender from "./OutboundEffectSender.ts";
import { makeRevisionsLeaveSteps } from "./revisionScope.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";
import {
  OutboundSenderRegistryPort,
  type RegisteredOutboundEffectHandler,
} from "./OutboundSenderRegistryPort.ts";
import { LeaseFenceVerifierPort } from "../fleet/leases/LeaseFenceVerifierPort.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import { CredentialStatusPort } from "../org/credentials/CredentialStatusPort.ts";
import { ReadOnlyRecoveryGuardPort } from "../ops/backup/ReadOnlyRecoveryGuardPort.ts";

/** A send with no answer by then is ambiguous: it may or may not have happened. */
export const DEFAULT_SEND_TIMEOUT_MS = 60_000;

export class OutboundDispatcherStoreError extends Schema.TaggedError<OutboundDispatcherStoreError>()(
  "OutboundDispatcherStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Outbound dispatcher store failed.";
  }
}

export class OutboundResolveRefused extends Schema.TaggedError<OutboundResolveRefused>()(
  "OutboundResolveRefused",
  { effectKey: SteeringEffectKey, reason: Schema.Literals(["not_found", "not_permitted"]) },
) {
  override get message(): string {
    return `Resolving effect ${this.effectKey} was refused (${this.reason}).`;
  }
}

export type DispatchError =
  | OutboundDispatcherStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError
  | FactoryDrainControl.FactoryDrainControlError;

const OutboundFence = Schema.Struct({
  attemptIntentRevision: Schema.optionalKey(FactoryIntentRevision),
  leaseFence: FactoryLeaseFence,
  emitterId: FactoryEmitterId,
  emitterEpoch: FactoryEmitterEpoch,
  turnEpoch: FactoryTurnEpoch,
});
export type OutboundFence = typeof OutboundFence.Type;

export interface OutboundEffectRequest {
  readonly effectKey: SteeringEffectKey;
  readonly effectType: string;
  readonly requestId: FactoryRequestId;
  readonly stepId: FactoryStepId;
  /** Must run `requestId`/`stepId`; its intent revision comes from the coordinator. */
  readonly attemptId: FactoryAttemptId;
  /** The lease, emitter and turn the request came from. */
  readonly fence: OutboundFence;
  readonly payload: string;
  /** Optional B2-10 durable readback lookup key recorded with the effect claim. */
  readonly readbackKey?: string | null;
  /** Optional Milestone E enforcement context checked when E ports are provided. */
  readonly projectId?: ProjectId | null;
  readonly secretName?: string | null;
  readonly credentialId?: OrgCredentialId | null;
  readonly actorId?: SteeringAuthorId | null;
}

export interface OutboundEffectRecord {
  readonly effectKey: SteeringEffectKey;
  readonly effectType: string;
  readonly payload: string;
  readonly requestId: FactoryRequestId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly intentRevision: FactoryIntentRevision;
  readonly state: SteeringEffectState;
  readonly claim: number;
  readonly remoteRef: string | null;
  readonly outcome: "sent" | "not_sent" | null;
  readonly settledBy: "readback" | "remote_rejected" | "person" | "send_check" | null;
  readonly readbackKey: string | null;
  readonly readbackConfirmedAt: string | null;
}

export type OutboundClaimOutcome =
  | { readonly _tag: "Claimed" }
  | { readonly _tag: "Duplicate"; readonly state: SteeringEffectState }
  /** The key is already claimed for a different request, step, type or payload. */
  | { readonly _tag: "KeyConflict" }
  | { readonly _tag: "Refused"; readonly reason: SteeringEffectRefusal };

export type OutboundDispatchOutcome =
  | { readonly _tag: "Confirmed"; readonly remoteRef: string }
  | { readonly _tag: "Rejected" }
  | { readonly _tag: "Ambiguous" }
  /** A hold or intent change arrived after the claim; settled as not sent. */
  | { readonly _tag: "Refused"; readonly reason: SteeringEffectRefusal }
  /** Not a claimed effect that has never been sent. */
  | { readonly _tag: "NotDispatchable"; readonly state: SteeringEffectState | null };

export type OutboundReconcileOutcome =
  | { readonly _tag: "Reconciled"; readonly outcome: "sent" | "not_sent" }
  /** Nothing was sent and the checks still pass: claimed again, to be dispatched. */
  | { readonly _tag: "Reclaimed" }
  | { readonly _tag: "StillAmbiguous" }
  /** No readback or idempotency, or the checks no longer pass: a person decides. */
  | { readonly _tag: "NeedsPerson"; readonly refusal: SteeringEffectRefusal | null }
  | { readonly _tag: "NotAmbiguous"; readonly state: SteeringEffectState | null }
  /** Freeze allows readback only: a claim again waits for the lift and another reconcile. */
  | { readonly _tag: "Frozen" };

/**
 * B1-15, plan 3.6: the only path to a remote effect. The claim transaction is the linearization
 * point: it checks hold, intent revision and fences and inserts the key, so a claim attempted
 * after a hold fails. At most one claim per key, a visible state for every uncertain send, and
 * no blind retry.
 */
export class OutboundDispatcher extends Context.Service<
  OutboundDispatcher,
  {
    readonly claim: (
      request: OutboundEffectRequest,
    ) => Effect.Effect<OutboundClaimOutcome, DispatchError>;
    /** Outside any transaction, so the send always follows a committed claim. */
    readonly dispatch: (
      effectKey: SteeringEffectKey,
    ) => Effect.Effect<OutboundDispatchOutcome, DispatchError>;
    /**
     * § 7: records a call refused before any claim because it could not be tied to its turn,
     * with the cause and harness (Fable 18:51 UTC, condition 3). Nothing is claimed.
     */
    readonly refuseUnbound: (input: {
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
      readonly effectKey: SteeringEffectKey;
      readonly cause: SteeringUnboundCause;
      readonly harness: string;
    }) => Effect.Effect<void, DispatchError>;
    /** At startup only, before any dispatch: a send that a crash interrupted is ambiguous. */
    readonly markInterruptedAmbiguous: () => Effect.Effect<number, DispatchError>;
    readonly reconcile: (
      effectKey: SteeringEffectKey,
      mayReclaim?: Effect.Effect<boolean>,
    ) => Effect.Effect<OutboundReconcileOutcome, DispatchError>;
    /**
     * B1-18, after a lift: each request refused under freeze, in arrival order, claimed again
     * with every check run afresh. The caller dispatches the ones `Claimed`. Claims an earlier
     * call made but nobody dispatched come first, again, in any mode.
     */
    readonly releaseFrozen: () => Effect.Effect<
      ReadonlyArray<{
        readonly effectKey: SteeringEffectKey;
        readonly outcome: OutboundClaimOutcome;
      }>,
      DispatchError
    >;
    /** A person settles an ambiguous effect; the request's PM or the project owner. */
    readonly resolve: (input: {
      readonly effectKey: SteeringEffectKey;
      readonly outcome: "sent" | "not_sent";
      readonly actor: SteeringAuthorId;
    }) => Effect.Effect<{ readonly resolved: boolean }, DispatchError | OutboundResolveRefused>;
    /** B2-10: read the persisted effect record including `readbackKey` and `readbackConfirmedAt`. */
    readonly getEffect: (
      effectKey: SteeringEffectKey,
    ) => Effect.Effect<Option.Option<OutboundEffectRecord>, DispatchError>;
    /** B2-10: record or update the remote readback key (and optional confirmation timestamp). */
    readonly recordReadbackKey: (input: {
      readonly effectKey: SteeringEffectKey;
      readonly readbackKey: string;
      readonly confirmedAt?: string | null;
    }) => Effect.Effect<boolean, DispatchError>;
  }
>()("t3/factory/steering/OutboundDispatcher") {}

interface EffectRow {
  readonly effect_key: string;
  readonly effect_type: string;
  readonly request_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly intent_revision: number;
  readonly fence_json: string;
  readonly payload_json: string;
  readonly state: SteeringEffectState;
  readonly claim: number;
  readonly remote_ref: string | null;
  readonly outcome: "sent" | "not_sent" | null;
  readonly settled_by: "readback" | "remote_rejected" | "person" | "send_check" | null;
  readonly idempotent_retry: "pending" | "rejected" | null;
  readonly readback_key: string | null;
  readonly readback_confirmed_at: string | null;
}

// Frozen rows predate readback keys and have no separate readback column.
const fenceJson = Schema.fromJsonString(
  Schema.Struct({
    ...OutboundFence.fields,
    readbackKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
const encodeFenceJson = Schema.encodeSync(fenceJson);
const decodeFenceJson = Schema.decodeSync(fenceJson);

interface FrozenRow {
  readonly seq: number;
  readonly effect_key: string;
  readonly effect_type: string;
  readonly request_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly fence_json: string;
  readonly payload_json: string;
}

const requestOf = (row: FrozenRow): OutboundEffectRequest => {
  const { readbackKey, ...fence } = decodeFenceJson(row.fence_json);
  return {
    effectKey: SteeringEffectKey.make(row.effect_key),
    effectType: row.effect_type,
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    attemptId: FactoryAttemptId.make(row.attempt_id),
    fence,
    readbackKey: readbackKey ?? null,
    payload: row.payload_json,
  };
};

const makeWith = Effect.fn("OutboundDispatcher.make")(function* (options: {
  readonly sendTimeoutMs: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const sender = yield* OutboundEffectSender.OutboundEffectSender;
  const appendEvent = yield* makeAppendSteeringEvent;
  const revisionsLeaveSteps = yield* makeRevisionsLeaveSteps;
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  const constructedLeaseFenceVerifier = yield* Effect.serviceOption(LeaseFenceVerifierPort);
  const constructedCredentialStatus = yield* Effect.serviceOption(CredentialStatusPort);
  const constructedBudgetEnforcement = yield* Effect.serviceOption(BudgetEnforcementPort);
  const constructedRecoveryGuard = yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  const appendAuditIfPresent = Effect.fn("OutboundDispatcher.appendAuditIfPresent")(
    function* (input: {
      readonly actorId: SteeringAuthorId;
      readonly projectId: ProjectId | null;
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
            actorId: input.actorId,
            projectId: input.projectId,
            category: "effect",
            entityId: input.entityId,
            summary: input.summary,
            payloadSha256,
          })
          .pipe(Effect.ignore),
      );
    },
  );

  const store = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, Exclude<E, SqlError.SqlError> | OutboundDispatcherStoreError, R> =>
    effect.pipe(
      Effect.mapError((error) =>
        SqlError.isSqlError(error)
          ? new OutboundDispatcherStoreError({ cause: error })
          : (error as Exclude<E, SqlError.SqlError>),
      ),
    );

  const readEffect = (effectKey: string) =>
    sql<EffectRow>`
      SELECT effect_key, effect_type, request_id, step_id, attempt_id, intent_revision,
             fence_json, payload_json, state, claim, remote_ref, outcome, settled_by,
             idempotent_retry, readback_key, readback_confirmed_at
      FROM factory_steering_effects WHERE effect_key = ${effectKey}
    `.pipe(Effect.map(([row]) => row));

  const recordOf = (row: EffectRow): OutboundEffectRecord => ({
    effectKey: SteeringEffectKey.make(row.effect_key),
    effectType: row.effect_type,
    payload: row.payload_json,
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    attemptId: FactoryAttemptId.make(row.attempt_id),
    intentRevision: FactoryIntentRevision.make(row.intent_revision),
    state: row.state,
    claim: row.claim,
    remoteRef: row.remote_ref,
    outcome: row.outcome,
    settledBy: row.settled_by,
    readbackKey: row.readback_key,
    readbackConfirmedAt: row.readback_confirmed_at,
  });

  const eventFor = (row: { readonly request_id: string; readonly step_id: string }) => ({
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    attemptId: null,
  });

  const effectOf = (row: EffectRow): OutboundEffectSender.OutboundEffect => ({
    effectKey: SteeringEffectKey.make(row.effect_key),
    effectType: row.effect_type,
    requestId: FactoryRequestId.make(row.request_id),
    stepId: FactoryStepId.make(row.step_id),
    payload: row.payload_json,
  });

  // The claim checks less the key. The attempt must run the named target; the intent revision
  // is the stored one on a retry, else the attempt's. `fence: null` skips check 3 (send time).
  const refusalFor = Effect.fn("OutboundDispatcher.refusalFor")(function* (input: {
    readonly requestId: FactoryRequestId;
    readonly stepId: FactoryStepId;
    readonly attemptId: FactoryAttemptId;
    readonly intentRevision: number | null;
    readonly fence: OutboundFence | null;
    readonly effectType?: string;
    readonly projectId?: ProjectId | null;
    readonly secretName?: string | null;
    readonly credentialId?: OrgCredentialId | null;
  }) {
    const binding = yield* coordinator.attemptBinding(input.attemptId);
    if (
      binding === null ||
      binding.requestId !== input.requestId ||
      binding.stepId !== input.stepId
    ) {
      return { refusal: "attempt_mismatch", intentRevision: 0 } as const;
    }
    const intentRevision = input.intentRevision ?? binding.intentRevision;
    if (
      input.fence?.attemptIntentRevision !== undefined &&
      input.fence.attemptIntentRevision !== intentRevision
    ) {
      return { refusal: "stale_intent", intentRevision } as const;
    }
    const recoveryGuard = Option.orElse(
      yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort),
      () => constructedRecoveryGuard,
    );
    if (Option.isSome(recoveryGuard)) {
      const recoveryCheck = yield* recoveryGuard.value.assertWriteAllowed(input.requestId).pipe(
        Effect.orElseSucceed(() => ({
          allowed: false,
          mode: "read_only_recovery" as const,
          reason: "Recovery guard check failed.",
        })),
      );
      if (!recoveryCheck.allowed) {
        return { refusal: "read_only_recovery", intentRevision } as const;
      }
    }
    const credentialStatus = Option.orElse(
      yield* Effect.serviceOption(CredentialStatusPort),
      () => constructedCredentialStatus,
    );
    if (Option.isSome(credentialStatus)) {
      const credCheck = yield* credentialStatus.value
        .assertNotRevokedForEffect({
          requestId: input.requestId,
          effectType: input.effectType ?? "outbound.effect",
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.secretName === undefined ? {} : { secretName: input.secretName }),
          ...(input.credentialId === undefined ? {} : { credentialId: input.credentialId }),
        })
        .pipe(
          Effect.orElseSucceed(() => ({
            allowed: false,
            credentialId: null,
            reason: "Credential status check failed.",
          })),
        );
      if (!credCheck.allowed) {
        return { refusal: "credential_revoked", intentRevision } as const;
      }
    }
    const budgetEnforcement = Option.orElse(
      yield* Effect.serviceOption(BudgetEnforcementPort),
      () => constructedBudgetEnforcement,
    );
    if (Option.isSome(budgetEnforcement)) {
      const budgetCheck = yield* budgetEnforcement.value
        .checkCanProceed({
          requestId: input.requestId,
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        })
        .pipe(
          Effect.orElseSucceed((cause) => ({
            allowed: false as const,
            message: `Budget enforcement check failed closed: ${String(cause)}`,
          })),
        );
      if (!budgetCheck.allowed) {
        return { refusal: "budget_cap_reached", intentRevision } as const;
      }
    }
    const held = yield* sql`
      SELECT 1 AS held FROM factory_steering_holds
      WHERE request_id = ${input.requestId} AND state = 'held'
        AND (step_id = ${input.stepId} OR ${input.effectType ?? ""} = 'preview.web')
      LIMIT 1
    `;
    if (held.length > 0) return { refusal: "hold_active", intentRevision } as const;
    const intentCurrent = yield* revisionsLeaveSteps({
      requestId: input.requestId,
      from: intentRevision,
      stepIds: [input.stepId],
    });
    if (!intentCurrent) return { refusal: "stale_intent", intentRevision } as const;
    if (input.fence !== null) {
      const fenceCurrent = yield* coordinator.fenceCurrent({
        attemptId: input.attemptId,
        ...input.fence,
      });
      if (!fenceCurrent) return { refusal: "stale_fence", intentRevision } as const;
      const leaseFenceVerifier = Option.orElse(
        yield* Effect.serviceOption(LeaseFenceVerifierPort),
        () => constructedLeaseFenceVerifier,
      );
      if (Option.isSome(leaseFenceVerifier)) {
        const leaseCheck = yield* leaseFenceVerifier.value.verifyLeaseForEffect({
          requestId: input.requestId,
          stepId: input.stepId,
          attemptId: input.attemptId,
          leaseFence: input.fence.leaseFence,
          emitterId: input.fence.emitterId,
          emitterEpoch: input.fence.emitterEpoch,
        });
        if (!leaseCheck.valid) return { refusal: "stale_fence", intentRevision } as const;
      }
    }
    return { refusal: null, intentRevision } as const;
  });

  const duplicateOf = (row: EffectRow, request: OutboundEffectRequest) =>
    row.request_id === request.requestId &&
    row.step_id === request.stepId &&
    row.effect_type === request.effectType &&
    row.payload_json === request.payload
      ? ({ _tag: "Duplicate", state: row.state } as const)
      : ({ _tag: "KeyConflict" } as const);

  // A send whose result is unknown; a retry on idempotency alone keeps its marker.
  const markAmbiguous = Effect.fn("OutboundDispatcher.markAmbiguous")(function* (
    row: EffectRow,
    idempotentRetry: EffectRow["idempotent_retry"],
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const changed = yield* sql`
      UPDATE factory_steering_effects
      SET state = 'ambiguous', finished_at = ${now}, idempotent_retry = ${idempotentRetry}
      WHERE effect_key = ${row.effect_key} AND state = 'claimed' AND claim = ${row.claim}
      RETURNING effect_key
    `;
    if (changed.length === 0) return;
    yield* appendEvent({
      ...eventFor(row),
      payload: { type: "effect.ambiguous", effectKey: SteeringEffectKey.make(row.effect_key) },
    });
  });

  const blockedEvent = (
    row: { readonly request_id: string; readonly step_id: string },
    effectKey: SteeringEffectKey,
    reason: SteeringEffectRefusal,
  ) => appendEvent({ ...eventFor(row), payload: { type: "effect.blocked", effectKey, reason } });

  const settleEvent = (
    row: EffectRow,
    outcome: "sent" | "not_sent",
    settledBy: "readback" | "remote_rejected" | "person" | "send_check",
  ) =>
    appendEvent({
      ...eventFor(row),
      payload: {
        type: "effect.reconciled",
        effectKey: SteeringEffectKey.make(row.effect_key),
        outcome,
        settledBy,
      },
    });

  // Settles one claim generation from the state it expects; false when something else did.
  const settle = Effect.fn("OutboundDispatcher.settle")(function* (
    row: EffectRow,
    from: SteeringEffectState,
    outcome: "sent" | "not_sent",
    settledBy: "readback" | "remote_rejected" | "person" | "send_check",
    remoteRef: string | null,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const readbackConfirmedAt = settledBy === "readback" ? now : null;
    const changed = yield* sql`
        UPDATE factory_steering_effects
        SET state = 'reconciled', outcome = ${outcome}, settled_by = ${settledBy},
            remote_ref = COALESCE(${remoteRef}, remote_ref), finished_at = ${now},
            readback_confirmed_at = COALESCE(${readbackConfirmedAt}, readback_confirmed_at)
        WHERE effect_key = ${row.effect_key} AND state = ${from} AND claim = ${row.claim}
        RETURNING effect_key
      `;
    if (changed.length === 0) return false;
    yield* settleEvent(row, outcome, settledBy);
    return true;
  });

  // Fable Q5 (c): under freeze a new claim is refused on the record and the request kept.
  const keepFrozen = Effect.fn("OutboundDispatcher.keepFrozen")(function* (
    request: OutboundEffectRequest,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const kept = yield* sql`
      INSERT INTO factory_steering_frozen_effects (
        effect_key, effect_type, request_id, step_id, attempt_id, fence_json, payload_json,
        refused_at
      ) VALUES (
        ${request.effectKey}, ${request.effectType}, ${request.requestId}, ${request.stepId},
        ${request.attemptId}, ${encodeFenceJson({ ...request.fence, readbackKey: request.readbackKey ?? null })}, ${request.payload}, ${now}
      )
      ON CONFLICT (effect_key) DO NOTHING
      RETURNING effect_key
    `;
    if (kept.length === 0) {
      const [held] = yield* sql<FrozenRow>`
        SELECT * FROM factory_steering_frozen_effects WHERE effect_key = ${request.effectKey}
      `;
      if (
        held !== undefined &&
        !(
          held.request_id === request.requestId &&
          held.step_id === request.stepId &&
          held.effect_type === request.effectType &&
          held.payload_json === request.payload
        )
      ) {
        return { _tag: "KeyConflict" } as const;
      }
    }
    yield* blockedEvent(
      { request_id: request.requestId, step_id: request.stepId },
      request.effectKey,
      "frozen",
    );
    return { _tag: "Refused", reason: "frozen" } as const;
  });

  const claimInTransaction = Effect.fn("OutboundDispatcher.claimInTransaction")(function* (
    request: OutboundEffectRequest,
  ) {
    const existing = yield* readEffect(request.effectKey);
    if (existing !== undefined) return duplicateOf(existing, request);
    // A key still kept from the freeze waits for releaseFrozen, in any mode.
    const [queued] = yield* sql<{ readonly seq: number }>`
      SELECT seq FROM factory_steering_frozen_effects
      WHERE effect_key = ${request.effectKey} AND released = 0
    `;
    if (queued !== undefined || !(yield* control.admitsNewWork)) {
      return yield* keepFrozen(request);
    }
    const row = { request_id: request.requestId, step_id: request.stepId };
    const { refusal, intentRevision } = yield* refusalFor({
      ...request,
      intentRevision: null,
    });
    if (refusal !== null) {
      yield* blockedEvent(row, request.effectKey, refusal);
      return { _tag: "Refused", reason: refusal } as const;
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const readbackKey = request.readbackKey ?? null;
    const inserted = yield* sql`
              INSERT INTO factory_steering_effects (
                effect_key, effect_type, request_id, step_id, attempt_id, intent_revision,
                fence_json, payload_json, state, claim, claimed_at, readback_key
              ) VALUES (
                ${request.effectKey}, ${request.effectType}, ${request.requestId},
                ${request.stepId}, ${request.attemptId}, ${intentRevision},
                ${encodeFenceJson(request.fence)}, ${request.payload}, 'claimed', 1, ${now},
                ${readbackKey}
              )
              ON CONFLICT (effect_key) DO NOTHING
              RETURNING effect_key
            `;
    if (inserted.length === 0) {
      const raced = yield* readEffect(request.effectKey);
      return raced === undefined
        ? ({ _tag: "Duplicate", state: "claimed" } as const)
        : duplicateOf(raced, request);
    }
    yield* appendEvent({
      ...eventFor(row),
      payload: {
        type: "effect.claimed",
        effectKey: request.effectKey,
        effectType: request.effectType,
        intentRevision: FactoryIntentRevision.make(intentRevision),
        claim: 1,
      },
    });
    yield* appendAuditIfPresent({
      actorId: request.actorId ?? SteeringAuthorId.make("system:outbound-dispatcher"),
      projectId: request.projectId ?? null,
      entityId: request.effectKey,
      summary: `Claimed outbound effect ${request.effectType} for request ${request.requestId}`,
      payloadText: request.payload,
    });
    return { _tag: "Claimed" } as const;
  });

  const claim: OutboundDispatcher["Service"]["claim"] = Effect.fn("OutboundDispatcher.claim")(
    function* (request) {
      return yield* store(sql.withTransaction(claimInTransaction(request)));
    },
  );

  const releaseFrozen: OutboundDispatcher["Service"]["releaseFrozen"] = Effect.fn(
    "OutboundDispatcher.releaseFrozen",
  )(function* () {
    // Claimed by an earlier release but never dispatched: a crash, or a failure later in that run.
    const undispatched = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM factory_steering_frozen_effects
            WHERE released = 1 AND effect_key NOT IN (
              SELECT effect_key FROM factory_steering_effects
              WHERE state = 'claimed' AND send_started_at IS NULL
            )
          `;
          return yield* sql<{ readonly effect_key: string }>`
            SELECT effect_key FROM factory_steering_frozen_effects WHERE released = 1 ORDER BY seq
          `;
        }),
      ),
    );
    const released: Array<{
      readonly effectKey: SteeringEffectKey;
      readonly outcome: OutboundClaimOutcome;
    }> = undispatched.map((row) => ({
      effectKey: SteeringEffectKey.make(row.effect_key),
      outcome: { _tag: "Claimed" },
    }));
    const kept = yield* store(sql<FrozenRow>`
      SELECT * FROM factory_steering_frozen_effects WHERE released = 0 ORDER BY seq
    `);
    for (const held of kept) {
      // Frozen again mid-way: the rest stay kept, in order, for the next lift.
      const outcome = yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            if (!(yield* control.admitsNewWork)) return "frozen" as const;
            const taken = yield* sql`
              UPDATE factory_steering_frozen_effects SET released = 1
              WHERE seq = ${held.seq} AND released = 0
              RETURNING seq
            `;
            if (taken.length === 0) return null;
            const claimed = yield* claimInTransaction(requestOf(held));
            if (claimed._tag !== "Claimed") {
              yield* sql`DELETE FROM factory_steering_frozen_effects WHERE seq = ${held.seq}`;
            }
            return claimed;
          }),
        ),
      );
      if (outcome === "frozen") break;
      if (outcome !== null) {
        released.push({ effectKey: SteeringEffectKey.make(held.effect_key), outcome });
      }
    }
    return released;
  });

  const dispatch: OutboundDispatcher["Service"]["dispatch"] = Effect.fn(
    "OutboundDispatcher.dispatch",
  )(function* (effectKey) {
    // From the committed send marker to the handler below nothing may interrupt; the send and
    // its result are interruptible again, under that handler.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const started = yield* store(
          sql.withTransaction(
            Effect.gen(function* () {
              const now = DateTime.formatIso(yield* DateTime.now);
              // A released claim is handed over once its dispatch begins.
              yield* sql`
                DELETE FROM factory_steering_frozen_effects
                WHERE effect_key = ${effectKey} AND released = 1
              `;
              const [row] = yield* sql<EffectRow>`
            UPDATE factory_steering_effects SET send_started_at = ${now}
            WHERE effect_key = ${effectKey} AND state = 'claimed' AND send_started_at IS NULL
            RETURNING effect_key, effect_type, request_id, step_id, attempt_id, intent_revision,
                      fence_json, payload_json, state, claim, remote_ref, outcome, settled_by,
                      idempotent_retry, readback_key, readback_confirmed_at
          `;
              if (row === undefined) {
                const current = yield* readEffect(effectKey);
                return { _tag: "NotDispatchable", state: current?.state ?? null } as const;
              }
              // A hold or intent change since the claim stops a send that has not begun.
              const { refusal } = yield* refusalFor({
                requestId: FactoryRequestId.make(row.request_id),
                stepId: FactoryStepId.make(row.step_id),
                attemptId: FactoryAttemptId.make(row.attempt_id),
                intentRevision: row.intent_revision,
                fence: null,
                effectType: row.effect_type,
              });
              if (refusal === null) return { _tag: "Send", row } as const;
              // A stopped resend leaves the earlier send's outcome as unknown as it was.
              if (row.idempotent_retry === null) {
                yield* settle(row, "claimed", "not_sent", "send_check", null);
              } else {
                yield* markAmbiguous(row, row.idempotent_retry);
              }
              yield* blockedEvent(row, effectKey, refusal);
              return { _tag: "Refused", reason: refusal } as const;
            }),
          ),
        );
        if (started._tag !== "Send") return started;
        const row = started.row;

        return yield* restore(
          Effect.gen(function* () {
            const result = yield* sender.send(effectOf(row)).pipe(
              Effect.timeoutOption(Duration.millis(options.sendTimeoutMs)),
              Effect.map(Option.getOrElse(() => ({ _tag: "Unanswered" }) as const)),
              Effect.catchTags({
                OutboundSendError: () => Effect.succeed({ _tag: "Unanswered" } as const),
              }),
            );

            return yield* store(
              sql.withTransaction(
                Effect.gen(function* () {
                  const now = DateTime.formatIso(yield* DateTime.now);
                  switch (result._tag) {
                    case "Confirmed": {
                      const changed = yield* sql`
                UPDATE factory_steering_effects
                SET state = 'confirmed', remote_ref = ${result.remoteRef}, finished_at = ${now}
                WHERE effect_key = ${effectKey} AND state = 'claimed' AND claim = ${row.claim}
                RETURNING effect_key
              `;
                      if (changed.length > 0) {
                        yield* appendEvent({
                          ...eventFor(row),
                          payload: {
                            type: "effect.confirmed",
                            effectKey,
                            remoteRef: result.remoteRef,
                          },
                        });
                      }
                      return { _tag: "Confirmed", remoteRef: result.remoteRef } as const;
                    }
                    case "Rejected":
                      // Refusing a resend says nothing about the earlier send it repeats.
                      if (row.idempotent_retry !== null) {
                        yield* markAmbiguous(row, "rejected");
                        return { _tag: "Ambiguous" } as const;
                      }
                      yield* settle(row, "claimed", "not_sent", "remote_rejected", null);
                      return { _tag: "Rejected" } as const;
                    case "Unanswered":
                      yield* markAmbiguous(row, row.idempotent_retry);
                      return { _tag: "Ambiguous" } as const;
                  }
                }),
              ),
            );
          }),
        ).pipe(
          // Interrupted or failed once the send began, before its result is stored: ambiguous now.
          Effect.onError(() =>
            store(sql.withTransaction(markAmbiguous(row, row.idempotent_retry))).pipe(
              Effect.ignore,
            ),
          ),
        );
      }),
    );
  });

  const markInterruptedAmbiguous: OutboundDispatcher["Service"]["markInterruptedAmbiguous"] =
    Effect.fn("OutboundDispatcher.markInterruptedAmbiguous")(function* () {
      return yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const now = DateTime.formatIso(yield* DateTime.now);
            const rows = yield* sql<{
              readonly effect_key: string;
              readonly request_id: string;
              readonly step_id: string;
            }>`
              UPDATE factory_steering_effects SET state = 'ambiguous', finished_at = ${now}
              WHERE state = 'claimed' AND send_started_at IS NOT NULL
              RETURNING effect_key, request_id, step_id
            `;
            for (const row of rows) {
              yield* appendEvent({
                ...eventFor(row),
                payload: {
                  type: "effect.ambiguous",
                  effectKey: SteeringEffectKey.make(row.effect_key),
                },
              });
            }
            return rows.length;
          }),
        ),
      );
    });

  // Claim the same key again only if the checks still pass now. A readback proved nothing was
  // sent; idempotency alone did not, so that resend stays marked.
  const reclaim = (row: EffectRow, via: "readback" | "idempotency") =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const { refusal } = yield* refusalFor({
            requestId: FactoryRequestId.make(row.request_id),
            stepId: FactoryStepId.make(row.step_id),
            attemptId: FactoryAttemptId.make(row.attempt_id),
            intentRevision: row.intent_revision,
            fence: decodeFenceJson(row.fence_json),
          });
          const effectKey = SteeringEffectKey.make(row.effect_key);
          if (refusal !== null) {
            if (via === "idempotency") return { _tag: "NeedsPerson", refusal } as const;
            if (!(yield* settle(row, "ambiguous", "not_sent", "readback", null))) {
              return { _tag: "StillAmbiguous" } as const;
            }
            yield* blockedEvent(row, effectKey, refusal);
            return { _tag: "Reconciled", outcome: "not_sent" } as const;
          }
          if (!(yield* control.admitsNewWork)) return { _tag: "Frozen" } as const;
          const changed = yield* sql`
            UPDATE factory_steering_effects
            SET state = 'claimed', claim = claim + 1, send_started_at = NULL, finished_at = NULL,
                idempotent_retry = ${via === "idempotency" ? "pending" : null}
            WHERE effect_key = ${row.effect_key} AND state = 'ambiguous' AND claim = ${row.claim}
            RETURNING effect_key
          `;
          if (changed.length === 0) return { _tag: "StillAmbiguous" } as const;
          yield* appendEvent({
            ...eventFor(row),
            payload: {
              type: "effect.claimed",
              effectKey,
              effectType: row.effect_type,
              intentRevision: FactoryIntentRevision.make(row.intent_revision),
              claim: row.claim + 1,
            },
          });
          return { _tag: "Reclaimed" } as const;
        }),
      ),
    );

  const reconcile: OutboundDispatcher["Service"]["reconcile"] = Effect.fn(
    "OutboundDispatcher.reconcile",
  )(function* (effectKey, mayReclaim) {
    const row = yield* store(readEffect(effectKey));
    if (row === undefined || row.state !== "ambiguous") {
      return { _tag: "NotAmbiguous", state: row?.state ?? null } as const;
    }
    const capabilities = sender.capabilities(row.effect_type);
    if (capabilities?.readback === true) {
      const readback = yield* sender.readback(effectOf(row)).pipe(
        Effect.catchTags({
          OutboundSendError: () => Effect.succeed({ _tag: "Unknown" } as const),
        }),
      );
      switch (readback._tag) {
        case "Unknown":
          return { _tag: "StillAmbiguous" } as const;
        case "Sent":
          return (yield* store(
            sql.withTransaction(settle(row, "ambiguous", "sent", "readback", readback.remoteRef)),
          ))
            ? ({ _tag: "Reconciled", outcome: "sent" } as const)
            : ({ _tag: "StillAmbiguous" } as const);
        case "NotSent":
          if (mayReclaim && !(yield* mayReclaim)) return { _tag: "StillAmbiguous" } as const;
          return yield* reclaim(row, "readback");
      }
    }
    if (capabilities?.idempotent === true && row.idempotent_retry !== "rejected") {
      if (mayReclaim && !(yield* mayReclaim)) return { _tag: "StillAmbiguous" } as const;
      return yield* reclaim(row, "idempotency");
    }
    return { _tag: "NeedsPerson", refusal: null } as const;
  });

  const resolve: OutboundDispatcher["Service"]["resolve"] = Effect.fn("OutboundDispatcher.resolve")(
    function* ({ effectKey, outcome, actor }) {
      const row = yield* store(readEffect(effectKey));
      if (row === undefined)
        return yield* new OutboundResolveRefused({ effectKey, reason: "not_found" });
      const requestId = FactoryRequestId.make(row.request_id);
      const pm = yield* coordinator.requestPm(requestId);
      if (actor !== pm && !(yield* coordinator.isProjectOwner(requestId, actor))) {
        return yield* new OutboundResolveRefused({ effectKey, reason: "not_permitted" });
      }
      if (row.state !== "ambiguous") return { resolved: false };
      const resolved = yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const ok = yield* settle(row, "ambiguous", outcome, "person", null);
            if (ok) {
              yield* appendAuditIfPresent({
                actorId: actor,
                projectId: null,
                entityId: effectKey,
                summary: `Resolved ambiguous effect ${row.effect_type} as ${outcome}`,
                payloadText: `${effectKey}|${outcome}|${actor}`,
              });
            }
            return ok;
          }),
        ),
      );
      return { resolved };
    },
  );

  const refuseUnbound: OutboundDispatcher["Service"]["refuseUnbound"] = Effect.fn(
    "OutboundDispatcher.refuseUnbound",
  )(function* ({ requestId, stepId, effectKey, cause, harness }) {
    yield* store(
      appendEvent({
        requestId,
        stepId,
        attemptId: null,
        payload: {
          type: "effect.blocked",
          effectKey,
          reason: "unbound_turn",
          unboundCause: cause,
          ...(harness.trim().length === 0
            ? {}
            : { harness: TrimmedNonEmptyString.make(harness.trim()) }),
        },
      }),
    );
  });

  const getEffect: OutboundDispatcher["Service"]["getEffect"] = Effect.fn(
    "OutboundDispatcher.getEffect",
  )(function* (effectKey) {
    const row = yield* store(readEffect(effectKey));
    return row === undefined ? Option.none() : Option.some(recordOf(row));
  });

  const recordReadbackKey: OutboundDispatcher["Service"]["recordReadbackKey"] = Effect.fn(
    "OutboundDispatcher.recordReadbackKey",
  )(function* ({ effectKey, readbackKey, confirmedAt }) {
    const rows = yield* store(sql<{ readonly effect_key: string }>`
      UPDATE factory_steering_effects
      SET readback_key = ${readbackKey},
          readback_confirmed_at = COALESCE(${confirmedAt ?? null}, readback_confirmed_at)
      WHERE effect_key = ${effectKey}
      RETURNING effect_key
    `);
    return rows.length > 0;
  });

  return OutboundDispatcher.of({
    claim,
    dispatch,
    refuseUnbound,
    markInterruptedAmbiguous,
    reconcile,
    releaseFrozen,
    resolve,
    getEffect,
    recordReadbackKey,
  });
});

export const layerWith = (options: { readonly sendTimeoutMs: number }) =>
  Layer.effect(OutboundDispatcher, makeWith(options));

export interface CompositeOutboundEffectSenderOptions {
  readonly fallback?: OutboundEffectSender.OutboundEffectSender["Service"];
  readonly initialHandlers?: ReadonlyArray<RegisteredOutboundEffectHandler>;
}

type OutboundSenderRegistryService = OutboundSenderRegistryPort["Service"];

/**
 * B2-9 / B2-10: routes per-`effectType` outbound sends and readbacks to registered handlers
 * (e.g. `preview.web`, `preview.eas_update`, `build.eas_submit`) while implementing Wave 0
 * `OutboundSenderRegistryPort` and exposing a single `OutboundEffectSender` service.
 */
export class CompositeOutboundEffectSender implements OutboundSenderRegistryService {
  private readonly handlers = new Map<string, RegisteredOutboundEffectHandler>();
  private readonly fallback: OutboundEffectSender.OutboundEffectSender["Service"] | undefined;
  readonly sender: OutboundEffectSender.OutboundEffectSender["Service"];

  constructor(options?: CompositeOutboundEffectSenderOptions) {
    this.fallback = options?.fallback;
    for (const handler of options?.initialHandlers ?? []) {
      this.handlers.set(handler.effectType, handler);
    }
    this.sender = OutboundEffectSender.OutboundEffectSender.of({
      capabilities: (effectType) =>
        this.handlers.get(effectType)?.capabilities ??
        this.fallback?.capabilities(effectType) ??
        null,
      send: Effect.fn("CompositeOutboundEffectSender.send")((effect) => {
        const handler = this.handlers.get(effect.effectType);
        if (handler !== undefined) return handler.send(effect);
        if (this.fallback !== undefined) return this.fallback.send(effect);
        return Effect.fail(
          new OutboundEffectSender.OutboundSendError({
            operation: `send:unregistered:${effect.effectType}`,
          }),
        );
      }),
      readback: Effect.fn("CompositeOutboundEffectSender.readback")((effect) => {
        const handler = this.handlers.get(effect.effectType);
        if (handler !== undefined) return handler.readback(effect);
        if (this.fallback !== undefined) return this.fallback.readback(effect);
        return Effect.succeed({ _tag: "Unknown" } as const);
      }),
    });
  }

  readonly register = (handler: RegisteredOutboundEffectHandler): Effect.Effect<void> =>
    Effect.sync(() => {
      this.handlers.set(handler.effectType, handler);
    });

  readonly unregister = (effectType: string): Effect.Effect<void> =>
    Effect.sync(() => {
      this.handlers.delete(effectType);
    });

  readonly get = (
    effectType: string,
  ): Effect.Effect<Option.Option<RegisteredOutboundEffectHandler>> =>
    Effect.sync(() => Option.fromUndefinedOr(this.handlers.get(effectType)));

  readonly listEffectTypes = (): Effect.Effect<ReadonlyArray<string>> =>
    Effect.sync(() => [...this.handlers.keys()].toSorted());
}

export const compositeSenderRegistryLayer = (options?: CompositeOutboundEffectSenderOptions) =>
  Layer.sync(OutboundSenderRegistryPort, () => new CompositeOutboundEffectSender(options));

export const compositeSenderLayer = Layer.effect(
  OutboundEffectSender.OutboundEffectSender,
  Effect.map(OutboundSenderRegistryPort, (registry) => registry.sender),
);

import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryStepId,
  FactoryTurnEpoch,
  SteeringEffectKey,
  type SteeringAuthorId,
  type SteeringEffectRefusal,
  type SteeringEffectState,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as OutboundEffectSender from "./OutboundEffectSender.ts";
import { makeRevisionsLeaveSteps } from "./revisionScope.ts";
import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";
import { makeAppendSteeringEvent } from "./steeringEvents.ts";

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

type DispatchError =
  | OutboundDispatcherStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError;

const OutboundFence = Schema.Struct({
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
  readonly attemptId: FactoryAttemptId;
  /** The intent revision the work was built under. */
  readonly intentRevision: FactoryIntentRevision;
  /** The lease, emitter and turn the request came from. */
  readonly fence: OutboundFence;
  readonly payload: string;
}

export type OutboundClaimOutcome =
  | { readonly _tag: "Claimed" }
  | { readonly _tag: "Duplicate"; readonly state: SteeringEffectState }
  | { readonly _tag: "Refused"; readonly reason: SteeringEffectRefusal };

export type OutboundDispatchOutcome =
  | { readonly _tag: "Confirmed"; readonly remoteRef: string }
  | { readonly _tag: "Rejected" }
  | { readonly _tag: "Ambiguous" }
  /** Not a claimed effect that has never been sent. */
  | { readonly _tag: "NotDispatchable"; readonly state: SteeringEffectState | null };

export type OutboundReconcileOutcome =
  | { readonly _tag: "Reconciled"; readonly outcome: "sent" | "not_sent" }
  /** Nothing was sent and the checks still pass: claimed again, to be dispatched. */
  | { readonly _tag: "Reclaimed" }
  | { readonly _tag: "StillAmbiguous" }
  /** No readback or idempotency, or the checks no longer pass: a person decides. */
  | { readonly _tag: "NeedsPerson"; readonly refusal: SteeringEffectRefusal | null }
  | { readonly _tag: "NotAmbiguous"; readonly state: SteeringEffectState | null };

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
    readonly dispatch: (
      effectKey: SteeringEffectKey,
    ) => Effect.Effect<OutboundDispatchOutcome, DispatchError>;
    /** At startup only, before any dispatch: a send that a crash interrupted is ambiguous. */
    readonly markInterruptedAmbiguous: () => Effect.Effect<number, DispatchError>;
    readonly reconcile: (
      effectKey: SteeringEffectKey,
    ) => Effect.Effect<OutboundReconcileOutcome, DispatchError>;
    /** A person settles an ambiguous effect; the request's PM or the project owner. */
    readonly resolve: (input: {
      readonly effectKey: SteeringEffectKey;
      readonly outcome: "sent" | "not_sent";
      readonly actor: SteeringAuthorId;
    }) => Effect.Effect<{ readonly resolved: boolean }, DispatchError | OutboundResolveRefused>;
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
}

const fenceJson = Schema.fromJsonString(OutboundFence);
const encodeFenceJson = Schema.encodeSync(fenceJson);
const decodeFenceJson = Schema.decodeSync(fenceJson);

const makeWith = Effect.fn("OutboundDispatcher.make")(function* (options: {
  readonly sendTimeoutMs: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  const sender = yield* OutboundEffectSender.OutboundEffectSender;
  const appendEvent = yield* makeAppendSteeringEvent;
  const revisionsLeaveSteps = yield* makeRevisionsLeaveSteps;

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
             fence_json, payload_json, state, claim
      FROM factory_steering_effects WHERE effect_key = ${effectKey}
    `.pipe(Effect.map(([row]) => row));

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

  // The four claim checks less the key, run inside the claiming transaction.
  const refusalFor = Effect.fn("OutboundDispatcher.refusalFor")(function* (input: {
    readonly requestId: FactoryRequestId;
    readonly stepId: FactoryStepId;
    readonly attemptId: FactoryAttemptId;
    readonly intentRevision: number;
    readonly fence: OutboundFence;
  }) {
    const held = yield* sql`
      SELECT 1 AS held FROM factory_steering_holds
      WHERE request_id = ${input.requestId} AND step_id = ${input.stepId} AND state = 'held'
      LIMIT 1
    `;
    if (held.length > 0) return "hold_active" as const;
    const intentCurrent = yield* revisionsLeaveSteps({
      requestId: input.requestId,
      from: input.intentRevision,
      stepIds: [input.stepId],
    });
    if (!intentCurrent) return "stale_intent" as const;
    const fenceCurrent = yield* coordinator.fenceCurrent({
      attemptId: input.attemptId,
      ...input.fence,
    });
    if (!fenceCurrent) return "stale_fence" as const;
    return null;
  });

  const blockedEvent = (
    row: { readonly request_id: string; readonly step_id: string },
    effectKey: SteeringEffectKey,
    reason: SteeringEffectRefusal,
  ) => appendEvent({ ...eventFor(row), payload: { type: "effect.blocked", effectKey, reason } });

  const settleEvent = (
    row: EffectRow,
    outcome: "sent" | "not_sent",
    settledBy: "readback" | "remote_rejected" | "person",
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
    settledBy: "readback" | "remote_rejected" | "person",
    remoteRef: string | null,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const changed = yield* sql`
        UPDATE factory_steering_effects
        SET state = 'reconciled', outcome = ${outcome}, settled_by = ${settledBy},
            remote_ref = COALESCE(${remoteRef}, remote_ref), finished_at = ${now}
        WHERE effect_key = ${row.effect_key} AND state = ${from} AND claim = ${row.claim}
        RETURNING effect_key
      `;
    if (changed.length === 0) return false;
    yield* settleEvent(row, outcome, settledBy);
    return true;
  });

  const claim: OutboundDispatcher["Service"]["claim"] = Effect.fn("OutboundDispatcher.claim")(
    function* (request) {
      return yield* store(
        sql.withTransaction(
          Effect.gen(function* () {
            const existing = yield* readEffect(request.effectKey);
            if (existing !== undefined)
              return { _tag: "Duplicate", state: existing.state } as const;
            const row = { request_id: request.requestId, step_id: request.stepId };
            const refusal = yield* refusalFor(request);
            if (refusal !== null) {
              yield* blockedEvent(row, request.effectKey, refusal);
              return { _tag: "Refused", reason: refusal } as const;
            }
            const now = DateTime.formatIso(yield* DateTime.now);
            const inserted = yield* sql`
              INSERT INTO factory_steering_effects (
                effect_key, effect_type, request_id, step_id, attempt_id, intent_revision,
                fence_json, payload_json, state, claim, claimed_at
              ) VALUES (
                ${request.effectKey}, ${request.effectType}, ${request.requestId},
                ${request.stepId}, ${request.attemptId}, ${request.intentRevision},
                ${encodeFenceJson(request.fence)}, ${request.payload}, 'claimed', 1, ${now}
              )
              ON CONFLICT (effect_key) DO NOTHING
              RETURNING effect_key
            `;
            if (inserted.length === 0) {
              const raced = yield* readEffect(request.effectKey);
              return { _tag: "Duplicate", state: raced?.state ?? "claimed" } as const;
            }
            yield* appendEvent({
              ...eventFor(row),
              payload: {
                type: "effect.claimed",
                effectKey: request.effectKey,
                effectType: request.effectType,
                intentRevision: request.intentRevision,
                claim: 1,
              },
            });
            return { _tag: "Claimed" } as const;
          }),
        ),
      );
    },
  );

  const dispatch: OutboundDispatcher["Service"]["dispatch"] = Effect.fn(
    "OutboundDispatcher.dispatch",
  )(function* (effectKey) {
    const started = yield* store(
      sql.withTransaction(
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          const [row] = yield* sql<EffectRow>`
            UPDATE factory_steering_effects SET send_started_at = ${now}
            WHERE effect_key = ${effectKey} AND state = 'claimed' AND send_started_at IS NULL
            RETURNING effect_key, effect_type, request_id, step_id, attempt_id, intent_revision,
                      fence_json, payload_json, state, claim
          `;
          if (row !== undefined) return row;
          const current = yield* readEffect(effectKey);
          return current?.state ?? null;
        }),
      ),
    );
    if (started === null || typeof started === "string") {
      return { _tag: "NotDispatchable", state: started } as const;
    }
    const row = started;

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
                  payload: { type: "effect.confirmed", effectKey, remoteRef: result.remoteRef },
                });
              }
              return { _tag: "Confirmed", remoteRef: result.remoteRef } as const;
            }
            case "Rejected":
              yield* settle(row, "claimed", "not_sent", "remote_rejected", null);
              return { _tag: "Rejected" } as const;
            case "Unanswered": {
              const changed = yield* sql`
                UPDATE factory_steering_effects SET state = 'ambiguous', finished_at = ${now}
                WHERE effect_key = ${effectKey} AND state = 'claimed' AND claim = ${row.claim}
                RETURNING effect_key
              `;
              if (changed.length > 0) {
                yield* appendEvent({
                  ...eventFor(row),
                  payload: { type: "effect.ambiguous", effectKey },
                });
              }
              return { _tag: "Ambiguous" } as const;
            }
          }
        }),
      ),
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

  // Nothing was sent: claim the same key again only if the checks still pass now.
  const reclaim = (row: EffectRow, settleIfRefused: boolean) =>
    store(
      sql.withTransaction(
        Effect.gen(function* () {
          const refusal = yield* refusalFor({
            requestId: FactoryRequestId.make(row.request_id),
            stepId: FactoryStepId.make(row.step_id),
            attemptId: FactoryAttemptId.make(row.attempt_id),
            intentRevision: row.intent_revision,
            fence: decodeFenceJson(row.fence_json),
          });
          const effectKey = SteeringEffectKey.make(row.effect_key);
          if (refusal !== null) {
            if (!settleIfRefused) return { _tag: "NeedsPerson", refusal } as const;
            if (!(yield* settle(row, "ambiguous", "not_sent", "readback", null))) {
              return { _tag: "StillAmbiguous" } as const;
            }
            yield* blockedEvent(row, effectKey, refusal);
            return { _tag: "Reconciled", outcome: "not_sent" } as const;
          }
          const changed = yield* sql`
            UPDATE factory_steering_effects
            SET state = 'claimed', claim = claim + 1, send_started_at = NULL, finished_at = NULL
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
  )(function* (effectKey) {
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
          return yield* reclaim(row, true);
      }
    }
    if (capabilities?.idempotent === true) return yield* reclaim(row, false);
    return { _tag: "NeedsPerson", refusal: null } as const;
  });

  const resolve: OutboundDispatcher["Service"]["resolve"] = Effect.fn("OutboundDispatcher.resolve")(
    function* ({ effectKey, outcome, actor }) {
      const row = yield* store(readEffect(effectKey));
      if (row === undefined)
        return yield* new OutboundResolveRefused({ effectKey, reason: "not_found" });
      const requestId = FactoryRequestId.make(row.request_id);
      const pm = yield* coordinator.requestPm(requestId);
      const owner = yield* coordinator.projectOwner(requestId);
      if (actor !== pm && actor !== owner) {
        return yield* new OutboundResolveRefused({ effectKey, reason: "not_permitted" });
      }
      if (row.state !== "ambiguous") return { resolved: false };
      return {
        resolved: yield* store(
          sql.withTransaction(settle(row, "ambiguous", outcome, "person", null)),
        ),
      };
    },
  );

  return OutboundDispatcher.of({ claim, dispatch, markInterruptedAmbiguous, reconcile, resolve });
});

export const layerWith = (options: { readonly sendTimeoutMs: number }) =>
  Layer.effect(OutboundDispatcher, makeWith(options));

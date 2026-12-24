import {
  FactoryIntentRevision,
  type FactoryAttemptId,
  type FactoryRequestId,
  type FactoryRunId,
  type FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  SteeringEffectKey,
  type SteeringEffectRefusal,
  type SteeringEffectState,
} from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  OutboundDispatcher,
  type OutboundDispatchOutcome,
  type OutboundFence,
} from "../steering/OutboundDispatcher.ts";

export interface CompositeEffectKeyParts {
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly logicalEffectName: string;
  readonly attemptIntentRevision: FactoryIntentRevision;
}

/**
 * Deterministic C2-12 composite effect key with percent-encoded segments so `:` inside
 * runIds, stepIds, or logical effect names can never collide across boundaries:
 * `${encodeURIComponent(runId)}:${encodeURIComponent(stepId)}:${encodeURIComponent(logicalEffectName)}:${attemptIntentRevision}`.
 */
export const buildCompositeEffectKey = (parts: CompositeEffectKeyParts): SteeringEffectKey => {
  const logical = parts.logicalEffectName.trim();
  if (logical.length === 0) {
    throw new Error("logicalEffectName must be a non-empty string.");
  }
  return SteeringEffectKey.make(
    `${encodeURIComponent(parts.runId)}:${encodeURIComponent(parts.stepId)}:${encodeURIComponent(logical)}:${parts.attemptIntentRevision}`,
  );
};

export class ReplaySafeEffectError extends Schema.TaggedError<ReplaySafeEffectError>()(
  "ReplaySafeEffectError",
  {
    reason: Schema.Literals(["key_conflict", "invalid_input", "dispatcher", "store"]),
    message: Schema.String,
    effectKey: Schema.optional(Schema.String),
  },
) {}

export interface ReplaySafeEffectRequest {
  readonly runId: FactoryRunId;
  readonly requestId: FactoryRequestId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly attemptIntentRevision: FactoryIntentRevision;
  readonly logicalEffectName: string;
  readonly effectType: string;
  readonly fence: OutboundFence;
  readonly payload: Schema.Json;
  readonly readbackKey?: string | null;
}

export type ReplaySafeEffectOutcome =
  | {
      readonly _tag: "Dispatched";
      readonly effectKey: SteeringEffectKey;
      readonly newClaimsCreated: 0 | 1;
      readonly dispatchOutcome: OutboundDispatchOutcome;
    }
  | {
      readonly _tag: "ReplayedDuplicate";
      readonly effectKey: SteeringEffectKey;
      readonly newClaimsCreated: 0;
      readonly existingState: SteeringEffectState;
      readonly remoteRef: string | null;
    }
  | {
      readonly _tag: "Refused";
      readonly effectKey: SteeringEffectKey;
      readonly newClaimsCreated: 0;
      readonly reason: SteeringEffectRefusal;
    };

export interface RunEffectClaimStats {
  readonly totalRows: number;
  readonly totalClaims: number;
  readonly duplicateClaims: number;
  readonly effectKeys: ReadonlyArray<SteeringEffectKey>;
}

/**
 * C2-12 replay-safe outbound effect router for composed workflows.
 * Routes every parent, child `Call`, and detached `Send Task` side effect through B1
 * `OutboundDispatcher` under a deterministic composite key so replaying a completed or mid-crash
 * composed workflow produces strictly `0` second claims in `factory_steering_effects`.
 */
export class ReplaySafeEffect extends Context.Service<
  ReplaySafeEffect,
  {
    readonly executeEffect: (
      input: ReplaySafeEffectRequest,
    ) => Effect.Effect<ReplaySafeEffectOutcome, ReplaySafeEffectError>;
    readonly inspectRunClaims: (
      runIds: ReadonlyArray<FactoryRunId>,
    ) => Effect.Effect<RunEffectClaimStats, ReplaySafeEffectError>;
  }
>()("t3/factory/workflows/ReplaySafeEffect") {}

const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const make = Effect.gen(function* () {
  const dispatcher = yield* OutboundDispatcher;
  const sql = yield* SqlClient.SqlClient;

  const executeEffect: ReplaySafeEffect["Service"]["executeEffect"] = Effect.fn(
    "ReplaySafeEffect.executeEffect",
  )(function* (input) {
    if (
      input.logicalEffectName.trim().length === 0 ||
      input.effectType.trim().length === 0 ||
      ![input.runId, input.stepId, input.logicalEffectName, input.effectType].every((part) =>
        part.isWellFormed(),
      )
    ) {
      return yield* new ReplaySafeEffectError({
        reason: "invalid_input",
        message: "Effect identifiers must be non-empty and well-formed.",
      });
    }

    const effectKey = buildCompositeEffectKey({
      runId: input.runId,
      stepId: input.stepId,
      logicalEffectName: input.logicalEffectName,
      attemptIntentRevision: input.attemptIntentRevision,
    });

    const payloadJson = yield* encodePayload(input.payload).pipe(
      Effect.mapError(
        (err) =>
          new ReplaySafeEffectError({
            reason: "invalid_input",
            effectKey,
            message: `Failed to encode effect payload as JSON: ${String(err)}`,
          }),
      ),
    );
    const claimOutcome = yield* dispatcher
      .claim({
        effectKey,
        effectType: input.effectType,
        requestId: input.requestId,
        stepId: input.stepId,
        attemptId: input.attemptId,
        fence: { ...input.fence, attemptIntentRevision: input.attemptIntentRevision },
        payload: payloadJson,
        ...(input.readbackKey === undefined ? {} : { readbackKey: input.readbackKey }),
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new ReplaySafeEffectError({
              reason: "dispatcher",
              effectKey,
              message: `OutboundDispatcher.claim failed for ${effectKey}: ${err.message}`,
            }),
        ),
      );

    switch (claimOutcome._tag) {
      case "Duplicate": {
        // S2-26: If a previous crash occurred after claiming but BEFORE dispatching, re-dispatch now
        // so the effect is delivered exactly once with 0 new claims created.
        if (claimOutcome.state === "claimed") {
          const dispatchOutcome = yield* dispatcher.dispatch(effectKey).pipe(
            Effect.mapError(
              (err) =>
                new ReplaySafeEffectError({
                  reason: "dispatcher",
                  effectKey,
                  message: `OutboundDispatcher.dispatch recovery failed for ${effectKey}: ${err.message}`,
                }),
            ),
          );
          // Another sender may already own the send marker or have finished since claim().
          if (dispatchOutcome._tag !== "NotDispatchable") {
            return {
              _tag: "Dispatched" as const,
              effectKey,
              newClaimsCreated: 0 as const,
              dispatchOutcome,
            };
          }
        }
        const existingOpt = yield* dispatcher.getEffect(effectKey).pipe(
          Effect.mapError(
            (err) =>
              new ReplaySafeEffectError({
                reason: "dispatcher",
                effectKey,
                message: `OutboundDispatcher.getEffect failed for ${effectKey}: ${err.message}`,
              }),
          ),
        );
        const remoteRef = Option.isSome(existingOpt) ? existingOpt.value.remoteRef : null;
        return {
          _tag: "ReplayedDuplicate" as const,
          effectKey,
          newClaimsCreated: 0 as const,
          existingState: Option.isSome(existingOpt) ? existingOpt.value.state : claimOutcome.state,
          remoteRef,
        };
      }
      case "KeyConflict":
        return yield* new ReplaySafeEffectError({
          reason: "key_conflict",
          effectKey,
          message: `Composite effect key "${effectKey}" collided with a different request/step/payload.`,
        });
      case "Refused":
        return {
          _tag: "Refused" as const,
          effectKey,
          newClaimsCreated: 0 as const,
          reason: claimOutcome.reason,
        };
      case "Claimed": {
        const dispatchOutcome = yield* dispatcher.dispatch(effectKey).pipe(
          Effect.mapError(
            (err) =>
              new ReplaySafeEffectError({
                reason: "dispatcher",
                effectKey,
                message: `OutboundDispatcher.dispatch failed for ${effectKey}: ${err.message}`,
              }),
          ),
        );
        return {
          _tag: "Dispatched" as const,
          effectKey,
          newClaimsCreated: 1 as const,
          dispatchOutcome,
        };
      }
    }
  });

  const inspectRunClaims: ReplaySafeEffect["Service"]["inspectRunClaims"] = Effect.fn(
    "ReplaySafeEffect.inspectRunClaims",
  )(function* (runIds) {
    if (runIds.some((id) => !id.isWellFormed())) {
      return yield* new ReplaySafeEffectError({
        reason: "invalid_input",
        message: "Run identifiers must be well-formed.",
      });
    }
    const rows = yield* sql<{ readonly effect_key: string; readonly claim: number }>`
      SELECT effect_key, claim
      FROM factory_steering_effects
      ORDER BY effect_key ASC
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ReplaySafeEffectError({
            reason: "store",
            message: `Failed to query factory_steering_effects: ${String(cause)}`,
          }),
      ),
    );

    const prefixes = runIds.map((id) => `${encodeURIComponent(id)}:`);
    const matched =
      prefixes.length === 0
        ? rows
        : rows.filter((row) => prefixes.some((prefix) => row.effect_key.startsWith(prefix)));

    let totalClaims = 0;
    let duplicateClaims = 0;
    for (const row of matched) {
      totalClaims += row.claim;
      if (row.claim > 1) {
        duplicateClaims += row.claim - 1;
      }
    }

    return {
      totalRows: matched.length,
      totalClaims,
      duplicateClaims,
      effectKeys: matched.map((row) => SteeringEffectKey.make(row.effect_key)),
    };
  });

  return ReplaySafeEffect.of({
    executeEffect,
    inspectRunClaims,
  });
});

export const layer = Layer.effect(ReplaySafeEffect, make);

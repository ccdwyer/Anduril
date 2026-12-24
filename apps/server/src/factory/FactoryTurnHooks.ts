import type { FactoryAttemptId, FactoryTurnEpoch } from "@t3tools/contracts/factory";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { FactoryTurnEndReason } from "./FactoryCoordinator.ts";

/** A hook failure rolls the ingest step back with it, so the ingestor retries the whole step. */
export class FactoryTurnHookError extends Schema.TaggedError<FactoryTurnHookError>()(
  "FactoryTurnHookError",
  { hook: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Factory turn hook ${this.hook} failed.`;
  }
}

export interface FactoryTurnHooksShape {
  /**
   * Runs inside the ingest transaction, right after the coordinator records the turn's end, so a
   * hook's writes commit or roll back with it (B1-14 continuation, agreed with B1 Steering).
   */
  readonly turnEnded: (input: {
    readonly attemptId: FactoryAttemptId;
    readonly turnEpoch: FactoryTurnEpoch;
    readonly reason: FactoryTurnEndReason;
  }) => Effect.Effect<void, FactoryTurnHookError>;
  /** B1-14: right after the coordinator begins the turn, in the same transaction. */
  readonly turnStarted: (input: {
    readonly attemptId: FactoryAttemptId;
    readonly turnEpoch: FactoryTurnEpoch;
    /** When upstream saw the turn begin. */
    readonly observedAtMs: number;
  }) => Effect.Effect<void, FactoryTurnHookError>;
  /** B1-14: right after the attempt stops being current (ended or superseded), same transaction. */
  readonly attemptEnded: (input: {
    readonly attemptId: FactoryAttemptId;
  }) => Effect.Effect<void, FactoryTurnHookError>;
  /** B1-14: right after the coordinator registers the attempt for its run, same transaction. */
  readonly attemptRegistered: (input: {
    readonly attemptId: FactoryAttemptId;
    readonly runId: string;
  }) => Effect.Effect<void, FactoryTurnHookError>;
}

export class FactoryTurnHooks extends Context.Service<FactoryTurnHooks, FactoryTurnHooksShape>()(
  "t3/factory/FactoryTurnHooks",
) {}

/** Until B1 Steering wires its own layer, a turn's and attempt's changes need nothing more. */
export const layerNoop = Layer.succeed(FactoryTurnHooks, {
  turnEnded: Effect.fn("FactoryTurnHooks.turnEnded")(function* () {}),
  turnStarted: Effect.fn("FactoryTurnHooks.turnStarted")(function* () {}),
  attemptEnded: Effect.fn("FactoryTurnHooks.attemptEnded")(function* () {}),
  attemptRegistered: Effect.fn("FactoryTurnHooks.attemptRegistered")(function* () {}),
});

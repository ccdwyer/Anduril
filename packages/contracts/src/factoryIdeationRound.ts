import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryIdeationErrorReason,
  FactoryIdeationSessionView,
  FactoryIdeationStage,
} from "./factoryIdeation.ts";

/** One metered ideation round: a recipe step run as provider turns with a typed, validated output. */
export const FACTORY_IDEATION_ROUND_WS_METHODS = {
  runRound: "factory.ideation.runRound",
} as const;

export const FactoryIdeationRunRoundInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  /** Chosen by the client once per intent; a resend returns the stored round without a new turn. */
  roundKey: TrimmedNonEmptyString,
  /** Required on the first round of a session. */
  brief: Schema.optionalKey(TrimmedNonEmptyString),
  /** Supersedes a version still waiting for a decision. */
  revisionReason: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FactoryIdeationRunRoundInput = typeof FactoryIdeationRunRoundInput.Type;

export const FactoryIdeationRoundStatus = Schema.Literals(["recorded", "escalated", "malformed"]);
export type FactoryIdeationRoundStatus = typeof FactoryIdeationRoundStatus.Type;

export const FactoryIdeationRoundView = Schema.Struct({
  sessionId: Schema.String,
  roundKey: Schema.String,
  stage: FactoryIdeationStage,
  nodeId: Schema.String,
  status: FactoryIdeationRoundStatus,
  versionNumber: Schema.NullOr(Schema.Number),
  dispatchId: Schema.NullOr(Schema.String),
  repairDispatchId: Schema.NullOr(Schema.String),
  turnsUsed: Schema.Number,
  costUsd: Schema.Number,
  /** Why the output was not recorded; empty unless malformed. */
  errors: Schema.Array(Schema.String),
  createdAtMs: Schema.Number,
});
export type FactoryIdeationRoundView = typeof FactoryIdeationRoundView.Type;

export const FactoryIdeationRoundChange = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["added", "removed", "changed"]),
  /** Canonical JSON of the value; null when absent on that side. */
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
});
export type FactoryIdeationRoundChange = typeof FactoryIdeationRoundChange.Type;

export const FactoryIdeationRoundDiff = Schema.Struct({
  /** The last accepted version of this stage, else the previous candidate; null for a first version. */
  baseline: Schema.NullOr(
    Schema.Struct({ versionNumber: Schema.Number, accepted: Schema.Boolean }),
  ),
  changes: Schema.Array(FactoryIdeationRoundChange),
});
export type FactoryIdeationRoundDiff = typeof FactoryIdeationRoundDiff.Type;

export const FactoryIdeationRunRoundResult = Schema.Struct({
  session: FactoryIdeationSessionView,
  round: FactoryIdeationRoundView,
  diff: FactoryIdeationRoundDiff,
});
export type FactoryIdeationRunRoundResult = typeof FactoryIdeationRunRoundResult.Type;

export const FactoryIdeationRoundErrorReason = Schema.Union([
  FactoryIdeationErrorReason,
  Schema.Literal("spend_refused"),
]);
export type FactoryIdeationRoundErrorReason = typeof FactoryIdeationRoundErrorReason.Type;

export class FactoryIdeationRoundError extends Schema.TaggedError<FactoryIdeationRoundError>()(
  "FactoryIdeationRoundError",
  {
    reason: FactoryIdeationRoundErrorReason,
    message: Schema.String,
    /** The dispatcher's refusal when reason is spend_refused, e.g. budget_cap_reached. */
    dispatchReason: Schema.optionalKey(Schema.String),
  },
) {}

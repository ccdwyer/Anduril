import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import { type SteeringDecide, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class DecisionReadPortError extends Schema.TaggedError<DecisionReadPortError>()(
  "DecisionReadPortError",
  {
    decisionId: Schema.optional(SteeringDecisionId),
    reason: Schema.Literals([
      "not_found",
      "card_conflict",
      "command_id_reused",
      "not_open",
      "not_permitted",
      "action_not_permitted",
      "rationale_required",
      "stale_binding",
      "store",
    ]),
    message: Schema.String,
  },
) {}

/** B2-11 port: read and settle reason-bearing decision records for a request. */
export class DecisionReadPort extends Context.Service<
  DecisionReadPort,
  {
    readonly listForRequest: (
      requestId: FactoryRequestId,
    ) => Effect.Effect<ReadonlyArray<DecisionRecordView>, DecisionReadPortError>;
    readonly getDecision: (
      decisionId: SteeringDecisionId,
    ) => Effect.Effect<Option.Option<DecisionRecordView>, DecisionReadPortError>;
    readonly validateDecision?: (
      command: SteeringDecide,
    ) => Effect.Effect<void, DecisionReadPortError>;
    readonly decide: (
      command: SteeringDecide,
    ) => Effect.Effect<
      { readonly duplicate: boolean; readonly decision: DecisionRecordView },
      DecisionReadPortError
    >;
    /** Whether exactly this command, actor included, has already settled its decision. */
    readonly isCommittedReplay?: (
      command: SteeringDecide,
    ) => Effect.Effect<boolean, DecisionReadPortError>;
  }
>()("t3/factory/evidence/decisions/DecisionReadPort") {}

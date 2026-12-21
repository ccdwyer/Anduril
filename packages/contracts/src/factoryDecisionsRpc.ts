import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryIntentRevision, FactoryRequestId, FactoryStepId } from "./factory.ts";
import {
  SteeringAuthorId,
  SteeringDecisionAction,
  SteeringDecide,
  SteeringDecisionBinding,
  SteeringDecisionId,
} from "./factorySteering.ts";
import { SteeringCommandId } from "./factorySteeringRpc.ts";
import { FactoryProjectRole } from "./factoryProjectRole.ts";

/**
 * B2-11: reason-bearing decision records surfaced in the PM thread, with typed approval /
 * rejection commands whose actor is stamped from the authenticated session on the server.
 */

/** Recorded as the reason when somebody approves a build that passed every check without a note. */
export const APPROVED_WITHOUT_NOTE = "Approved without a note";

export const DecisionRecordView = Schema.Struct({
  decisionId: SteeringDecisionId,
  requestId: FactoryRequestId,
  project: TrimmedNonEmptyString,
  stepId: FactoryStepId,
  title: TrimmedNonEmptyString,
  owner: SteeringAuthorId,
  /** The gate role settlement requires, when the card records one. */
  requiredRole: Schema.optionalKey(FactoryProjectRole),
  permittedActions: Schema.NonEmptyArray(SteeringDecisionAction),
  rationale: Schema.NullOr(Schema.String),
  alternativesConsidered: Schema.Array(Schema.String),
  scopeStepIds: Schema.NonEmptyArray(FactoryStepId),
  sourceThreadId: ThreadId,
  intentRevision: FactoryIntentRevision,
  headRevision: Schema.NullOr(TrimmedNonEmptyString),
  build: Schema.NullOr(TrimmedNonEmptyString),
  supersedes: Schema.NullOr(SteeringDecisionId),
  supersededBy: Schema.NullOr(SteeringDecisionId),
  state: Schema.Literals(["open", "closed"]),
  action: Schema.NullOr(Schema.Literals(["approve", "reject", "superseded"])),
  openedAtMs: NonNegativeInt,
  decidedAt: Schema.NullOr(NonNegativeInt),
  /** Who settled the card, as an actor id; clients resolve display names as elsewhere. */
  decidedBy: Schema.optionalKey(Schema.NullOr(SteeringAuthorId)),
  /** The command id that settled the card. */
  commandId: Schema.optionalKey(Schema.NullOr(SteeringCommandId)),
  approvalValid: Schema.Boolean,
  /** This card approves a build that passed every check, so approving it needs no note. */
  approvalNoteOptional: Schema.optionalKey(Schema.Boolean),
  sentBackNote: Schema.optionalKey(Schema.String),
  sendBack: Schema.optionalKey(
    Schema.Struct({
      candidateId: Schema.String,
      blocked: Schema.NullOr(Schema.String),
      tickets: Schema.Array(
        Schema.Struct({ id: Schema.String, title: Schema.String, rebuilds: Schema.Number }),
      ),
      version: Schema.Number,
      previousNote: Schema.NullOr(Schema.String),
    }),
  ),
});
export type DecisionRecordView = typeof DecisionRecordView.Type;

export const FACTORY_DECISION_WS_METHODS = {
  listForRequest: "factory.decisions.listForRequest",
  getDecision: "factory.decisions.getDecision",
  decide: "factory.decisions.decide",
} as const;

export const FactoryDecisionsListForRequestInput = Schema.Struct({
  requestId: FactoryRequestId,
});
export type FactoryDecisionsListForRequestInput = typeof FactoryDecisionsListForRequestInput.Type;

export const FactoryDecisionsListForRequestResult = Schema.Struct({
  decisions: Schema.Array(DecisionRecordView),
});
export type FactoryDecisionsListForRequestResult = typeof FactoryDecisionsListForRequestResult.Type;

export const FactoryDecisionsGetInput = Schema.Struct({
  decisionId: SteeringDecisionId,
});
export type FactoryDecisionsGetInput = typeof FactoryDecisionsGetInput.Type;

export const FactoryDecisionsGetResult = Schema.Struct({
  decision: Schema.NullOr(DecisionRecordView),
});
export type FactoryDecisionsGetResult = typeof FactoryDecisionsGetResult.Type;

/** Client-side SteeringDecide without actor; the server stamps actor from SteeringIdentity. */
export const FactoryDecisionsDecideInput = Schema.Struct({
  commandId: SteeringCommandId,
  decisionId: SteeringDecisionId,
  action: Schema.Literals(["approve", "reject", "send_back"]),
  correction: Schema.optionalKey(
    Schema.Struct({ candidateId: Schema.String, ticketId: Schema.optionalKey(Schema.String) }),
  ),
  seenBinding: SteeringDecisionBinding,
  projectJudgment: SteeringDecide.fields.projectJudgment,
  rationale: Schema.String,
  alternativesConsidered: Schema.Array(Schema.String),
});
export type FactoryDecisionsDecideInput = typeof FactoryDecisionsDecideInput.Type;

export const FactoryDecisionsDecideResult = Schema.Struct({
  duplicate: Schema.Boolean,
  decision: DecisionRecordView,
});
export type FactoryDecisionsDecideResult = typeof FactoryDecisionsDecideResult.Type;

export class FactoryDecisionError extends Schema.TaggedError<FactoryDecisionError>()(
  "FactoryDecisionError",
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
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}

import {
  FactoryDecisionError,
  type FactoryDecisionsDecideInput,
  type FactoryDecisionsDecideResult,
  type FactoryDecisionsGetInput,
  type FactoryDecisionsGetResult,
  type FactoryDecisionsListForRequestInput,
  type FactoryDecisionsListForRequestResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { B2RpcSession } from "../../b2/ports/B2Gateways.ts";
import { DecisionReadPort, DecisionReadPortError } from "../../b2/ports/DecisionReadPort.ts";
import type * as SteeringCoordinatorPort from "../../steering/SteeringCoordinatorPort.ts";
import * as SteeringDecisions from "../../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";

/**
 * B2-11 WS RPC handler implementing `FACTORY_DECISION_WS_METHODS`:
 * - `factory.decisions.listForRequest`
 * - `factory.decisions.getDecision`
 * - `factory.decisions.decide` (stamps `actor` from `SteeringIdentity`, never trusts client)
 */
export class DecisionRpc extends Context.Service<
  DecisionRpc,
  {
    readonly listDecisionsForRequest: (
      input: FactoryDecisionsListForRequestInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsListForRequestResult, FactoryDecisionError>;
    readonly getDecision: (
      input: FactoryDecisionsGetInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsGetResult, FactoryDecisionError>;
    readonly decide: (
      input: FactoryDecisionsDecideInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryDecisionsDecideResult, FactoryDecisionError>;
  }
>()("t3/factory/evidence/decisions/DecisionRpc") {}

const mapSteeringDecisionError = (
  error:
    | SteeringDecisions.SteeringDecisionRefused
    | SteeringDecisions.SteeringDecisionStoreError
    | SteeringCoordinatorPort.SteeringCoordinatorError,
): DecisionReadPortError => {
  switch (error._tag) {
    case "SteeringDecisionRefused":
      return new DecisionReadPortError({
        decisionId: error.decisionId,
        reason: error.reason,
        message: error.message,
      });
    case "SteeringDecisionStoreError":
      return new DecisionReadPortError({
        decisionId: error.decisionId,
        reason: "store",
        message: error.message,
      });
    case "SteeringCoordinatorError":
      return new DecisionReadPortError({
        reason: "store",
        message: error.message,
      });
  }
};

const mapPortError = (error: DecisionReadPortError): FactoryDecisionError =>
  new FactoryDecisionError({
    ...(error.decisionId === undefined ? {} : { decisionId: error.decisionId }),
    reason: error.reason,
    message: error.message,
  });

const makeDecisionReadPort = Effect.gen(function* () {
  const decisions = yield* SteeringDecisions.SteeringDecisions;

  const listForRequest: DecisionReadPort["Service"]["listForRequest"] = Effect.fn(
    "DecisionReadPort.listForRequest",
  )(function* (requestId) {
    return yield* decisions
      .listForRequest(requestId)
      .pipe(Effect.mapError(mapSteeringDecisionError));
  });

  const getDecision: DecisionReadPort["Service"]["getDecision"] = Effect.fn(
    "DecisionReadPort.getDecision",
  )(function* (decisionId) {
    return yield* decisions
      .getDecisionView(decisionId)
      .pipe(Effect.mapError(mapSteeringDecisionError));
  });

  const decide: DecisionReadPort["Service"]["decide"] = Effect.fn("DecisionReadPort.decide")(
    function* (command) {
      const { duplicate } = yield* decisions
        .decide(command)
        .pipe(Effect.mapError(mapSteeringDecisionError));
      const view = yield* decisions
        .getDecisionView(command.decisionId)
        .pipe(Effect.mapError(mapSteeringDecisionError));
      if (Option.isNone(view)) {
        return yield* new DecisionReadPortError({
          decisionId: command.decisionId,
          reason: "not_found",
          message: `Decision ${command.decisionId} not found after settlement.`,
        });
      }
      return { duplicate, decision: view.value };
    },
  );

  return DecisionReadPort.of({
    listForRequest,
    getDecision,
    decide,
  });
});

/** Live Wave 0 `DecisionReadPort` layer backed by `SteeringDecisions`. */
export const decisionReadPortLayer = Layer.effect(DecisionReadPort, makeDecisionReadPort);

const makeRpc = Effect.gen(function* () {
  const port = yield* DecisionReadPort;
  const identity = yield* SteeringIdentity.SteeringIdentity;

  const listDecisionsForRequest: DecisionRpc["Service"]["listDecisionsForRequest"] = Effect.fn(
    "DecisionRpc.listDecisionsForRequest",
  )(function* (input, _session) {
    const decisions = yield* port
      .listForRequest(input.requestId)
      .pipe(Effect.mapError(mapPortError));
    return { decisions: [...decisions] };
  });

  const getDecision: DecisionRpc["Service"]["getDecision"] = Effect.fn("DecisionRpc.getDecision")(
    function* (input, _session) {
      const found = yield* port.getDecision(input.decisionId).pipe(Effect.mapError(mapPortError));
      return { decision: Option.getOrNull(found) };
    },
  );

  const decide: DecisionRpc["Service"]["decide"] = Effect.fn("DecisionRpc.decide")(
    function* (input, session) {
      const actor = identity.actorOf(session);
      if (actor === null) {
        return yield* new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "not_permitted",
          message: "Authenticated session has no permitted decision actor.",
        });
      }
      return yield* port
        .decide({
          commandId: input.commandId,
          decisionId: input.decisionId,
          actor,
          action: input.action,
          seenBinding: input.seenBinding,
          rationale: input.rationale,
          alternativesConsidered: input.alternativesConsidered,
        })
        .pipe(Effect.mapError(mapPortError));
    },
  );

  return DecisionRpc.of({
    listDecisionsForRequest,
    getDecision,
    decide,
  });
});

export const layer = Layer.effect(DecisionRpc, makeRpc);

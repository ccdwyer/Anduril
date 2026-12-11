import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FactoryDecisionError,
  type FactoryDecisionsDecideInput,
  type FactoryDecisionsDecideResult,
  type FactoryDecisionsGetInput,
  type FactoryDecisionsGetResult,
  type FactoryDecisionsListForRequestInput,
  type FactoryDecisionsListForRequestResult,
  type FactoryRequestId,
  type SteeringAuthorId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { B2RpcSession } from "../../b2/ports/B2Gateways.ts";
import { DecisionReadPort, DecisionReadPortError } from "../../b2/ports/DecisionReadPort.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { DurableApprovalResumeService } from "../../execution/DurableApprovalResumeService.ts";
import { ExecutionLedgerStore } from "../../execution/ExecutionLedgerStore.ts";
import { ApprovalWakeupBridge } from "../../execution/ExecutionRuntime.ts";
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
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedExecutionLedger = yield* Effect.serviceOption(ExecutionLedgerStore);
  const constructedResumeService = yield* Effect.serviceOption(DurableApprovalResumeService);
  const constructedWakeupBridge = yield* Effect.serviceOption(ApprovalWakeupBridge);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );
  const resolveExecutionLedger = () =>
    Effect.serviceOption(ExecutionLedgerStore).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedExecutionLedger)),
    );
  const resolveApprovalResume = Effect.fn("DecisionRpc.resolveApprovalResume")(function* () {
    const direct = yield* Effect.serviceOption(DurableApprovalResumeService);
    if (Option.isSome(direct)) return direct;
    if (Option.isSome(constructedResumeService)) return constructedResumeService;
    const bridgeOpt = yield* Effect.serviceOption(ApprovalWakeupBridge).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedWakeupBridge)),
    );
    if (Option.isSome(bridgeOpt)) {
      const delegate = bridgeOpt.value.getDelegate();
      if (delegate !== null) return Option.some(delegate);
    }
    return Option.none();
  });

  const requireRequestRead = Effect.fn("DecisionRpc.requireRequestRead")(function* (
    requestId: FactoryRequestId,
    session: B2RpcSession,
  ) {
    if (!session.scopes.includes(AuthOrchestrationReadScope)) {
      return yield* new FactoryDecisionError({
        reason: "not_permitted",
        message: "Authenticated session lacks orchestration read scope.",
      });
    }
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isNone(projectRoles)) return;
    const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
      Effect.mapError(
        (error) =>
          new FactoryDecisionError({
            reason: "not_permitted",
            message: `Project role resolution failed: ${error.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryDecisionError({
        reason: "not_permitted",
        message: "Authenticated session has no registered project principal.",
      });
    }
    const allowed = yield* projectRoles.value
      .canAccessRequest(principalOpt.value.actorId, requestId, "read_request")
      .pipe(
        Effect.mapError(
          (error) =>
            new FactoryDecisionError({
              reason: "not_permitted",
              message: `Project access check failed: ${error.message}`,
            }),
        ),
      );
    if (!allowed) {
      return yield* new FactoryDecisionError({
        reason: "not_permitted",
        message: `Principal ${principalOpt.value.actorId} is not permitted to read decisions for request ${requestId}.`,
      });
    }
  });

  const listDecisionsForRequest: DecisionRpc["Service"]["listDecisionsForRequest"] = Effect.fn(
    "DecisionRpc.listDecisionsForRequest",
  )(function* (input, session) {
    yield* requireRequestRead(input.requestId, session);
    const decisions = yield* port
      .listForRequest(input.requestId)
      .pipe(Effect.mapError(mapPortError));
    return { decisions: [...decisions] };
  });

  const getDecision: DecisionRpc["Service"]["getDecision"] = Effect.fn("DecisionRpc.getDecision")(
    function* (input, session) {
      if (!session.scopes.includes(AuthOrchestrationReadScope)) {
        return yield* new FactoryDecisionError({
          decisionId: input.decisionId,
          reason: "not_permitted",
          message: "Authenticated session lacks orchestration read scope.",
        });
      }
      const found = yield* port.getDecision(input.decisionId).pipe(Effect.mapError(mapPortError));
      if (Option.isSome(found)) {
        yield* requireRequestRead(found.value.requestId, session);
      }
      return { decision: Option.getOrNull(found) };
    },
  );

  const decide: DecisionRpc["Service"]["decide"] = Effect.fn("DecisionRpc.decide")(
    function* (input, session) {
      const projectRoles = yield* resolveProjectRoles();
      let actor: SteeringAuthorId | null;
      if (Option.isSome(projectRoles)) {
        if (
          session.subject === MCP_CLIENT_SUBJECT ||
          !session.scopes.includes(AuthOrchestrationOperateScope)
        ) {
          return yield* new FactoryDecisionError({
            decisionId: input.decisionId,
            reason: "not_permitted",
            message: "Authenticated session has no permitted decision actor.",
          });
        }
        const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
          Effect.mapError(
            (error) =>
              new FactoryDecisionError({
                decisionId: input.decisionId,
                reason: "not_permitted",
                message: `Principal resolution failed: ${error.message}`,
              }),
          ),
        );
        if (Option.isNone(principalOpt)) {
          return yield* new FactoryDecisionError({
            decisionId: input.decisionId,
            reason: "not_permitted",
            message: "Authenticated session is not mapped to a registered project principal.",
          });
        }
        actor = principalOpt.value.actorId;
        const found = yield* port.getDecision(input.decisionId).pipe(Effect.mapError(mapPortError));
        if (Option.isSome(found)) {
          const allowed = yield* projectRoles.value
            .canAccessRequest(actor, found.value.requestId, "approve")
            .pipe(
              Effect.mapError(
                (error) =>
                  new FactoryDecisionError({
                    decisionId: input.decisionId,
                    reason: "not_permitted",
                    message: `Project approval access check failed: ${error.message}`,
                  }),
              ),
            );
          if (!allowed) {
            return yield* new FactoryDecisionError({
              decisionId: input.decisionId,
              reason: "not_permitted",
              message: `Principal ${actor} is not permitted to decide gates for request ${found.value.requestId}.`,
            });
          }
        }
      } else {
        actor = identity.actorOf(session);
        if (actor === null) {
          return yield* new FactoryDecisionError({
            decisionId: input.decisionId,
            reason: "not_permitted",
            message: "Authenticated session has no permitted decision actor.",
          });
        }
      }
      const result = yield* port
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

      // Astra Handoff 3: Durably enqueue approval wakeup so waiting Milestone D runs resume across restarts.
      if (input.action === "approve") {
        const ledgerOpt = yield* resolveExecutionLedger();
        if (Option.isSome(ledgerOpt)) {
          const corrOpt = yield* ledgerOpt.value
            .getCorrelationByRequest(result.decision.requestId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(corrOpt) && corrOpt.value.interpretedRunId !== null) {
            const wakeupInput = {
              decisionId: result.decision.decisionId,
              correlationId: corrOpt.value.correlationId,
              interpretedRunId: corrOpt.value.interpretedRunId,
              gateId: result.decision.decisionId,
              intentRevision: result.decision.intentRevision,
            };
            const resumeOpt = yield* resolveApprovalResume();
            if (Option.isSome(resumeOpt)) {
              const notified = yield* resumeOpt.value.notifyDecisionApproved(wakeupInput).pipe(
                Effect.as(true),
                Effect.catchCause((cause) =>
                  Effect.logWarning("DecisionRpc.decide approval wakeup notification failed", {
                    decisionId: result.decision.decisionId,
                    correlationId: corrOpt.value.correlationId,
                    cause,
                  }).pipe(Effect.as(false)),
                ),
              );
              if (notified) {
                // C-3 & N-2: Fork immediate drain as a detached daemon fiber after durable enqueue so
                // `decide` returns promptly and client disconnect never interrupts a resumed run.
                yield* Effect.forkDetach(
                  resumeOpt.value
                    .processPendingWakeups({
                      projectId: corrOpt.value.projectId,
                      claimerId: `decision-rpc:${result.decision.decisionId}`,
                      limit: 10,
                    })
                    .pipe(
                      Effect.asVoid,
                      Effect.catchCause((cause) =>
                        Effect.logWarning("DecisionRpc.decide approval wakeup drain failed", {
                          decisionId: result.decision.decisionId,
                          correlationId: corrOpt.value.correlationId,
                          cause,
                        }),
                      ),
                    ),
                );
              }
            } else {
              yield* ledgerOpt.value.enqueueApprovalWakeup(wakeupInput).pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("DecisionRpc.decide approval wakeup enqueue failed", {
                    decisionId: result.decision.decisionId,
                    correlationId: corrOpt.value.correlationId,
                    cause,
                  }),
                ),
              );
            }
          }
        }
      }

      return result;
    },
  );

  return DecisionRpc.of({
    listDecisionsForRequest,
    getDecision,
    decide,
  });
});

export const layer = Layer.effect(DecisionRpc, makeRpc);

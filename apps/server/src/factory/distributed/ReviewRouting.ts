import { savedBuilder } from "./BuilderChoice.ts";
import { builderSetting, reviewRoutes } from "./AgentRoutes.ts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  AgentTurnTransportError,
  type AgentTurnTransportPort,
  type AgentTurnDispatchRequest,
} from "../execution/ProviderMeteredDispatcher.ts";
import { makeReviewTransport } from "./ReviewTransport.ts";

export { reviewRoutes } from "./AgentRoutes.ts";

type Transport = AgentTurnTransportPort["Service"];
export const routeReviews = Effect.fn("Factory.routeReviews")(function* (
  local: Transport,
  sql: SqlClient.SqlClient | undefined,
  stateSql?: SqlClient.SqlClient,
) {
  const reviews = yield* reviewRoutes;
  const configured = yield* builderSetting;
  const builders = configured === undefined ? [] : configured;
  const reviewerIds = new Set(reviews?.map((r) => r.workerId));
  const conflict = builders?.some((r) => reviewerIds.has(r.workerId)) ?? false;
  const routed: Transport = sql
    ? makeReviewTransport(
        local,
        sql,
        reviews ?? [],
        builders ?? [],
        stateSql,
        configured === undefined && stateSql
          ? (projectId) =>
              savedBuilder(stateSql, projectId, reviews).pipe(
                Effect.tapError((error) =>
                  Effect.logWarning("Could not resolve the selected builder", error._tag),
                ),
                Effect.mapError(
                  (error) =>
                    new AgentTurnTransportError({
                      reason: "invalid_input",
                      rejectedBeforeLaunch: "provider_failed",
                      message:
                        error._tag === "FactoryFleetError"
                          ? error.message
                          : "Check the selected computer in Connections → Workers before building.",
                    }),
                ),
              )
          : undefined,
      )
    : local;
  if (reviews && builders && sql && !conflict) return routed;
  const reject = (request: AgentTurnDispatchRequest) => {
    if (/^factory-(review|build):/.test(request.threadId ?? "")) return true;
    const routes =
      request.role === "reviewer" ? reviews : request.role === "builder" ? builders : undefined;
    return routes !== undefined && (routes === null || conflict || (!sql && routes.length > 0));
  };
  // Do not silently switch a configured role to a local provider. Recovery can
  // still read previously accepted turns while an operator repairs the config.
  const invalid = () =>
    Effect.fail(
      new AgentTurnTransportError({
        reason: "invalid_input",
        message:
          "Remote agent routes require valid project pins, a dedicated worker per role and a durable job store.",
      }),
    );
  const blocked: Transport = {
    ...routed,
    preflight: (request) =>
      reject(request) ? invalid() : (routed.preflight?.(request) ?? Effect.void),
    dispatchTurn: (request) => (reject(request) ? invalid() : routed.dispatchTurn(request)),
  };
  return blocked;
});

import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  AgentTurnTransportError,
  type AgentTurnTransportPort,
  type AgentTurnDispatchRequest,
} from "../execution/ProviderMeteredDispatcher.ts";
import { makeReviewTransport, ReviewRoute } from "./ReviewTransport.ts";

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ReviewRoute)), {
  onExcessProperty: "error",
});
const readRoutes = Effect.fn("Factory.readRoutes")(
  function* (name: "REVIEWS" | "BUILDERS") {
    const provider = yield* ConfigProvider.ConfigProvider;
    const key = "T3CODE_FACTORY_REMOTE_" + name;
    const raw = yield* provider.load([key]);
    if (raw === undefined) {
      const root = yield* provider.load([]);
      const parent = yield* provider.load(["T3CODE", "FACTORY", "REMOTE"]);
      if (
        (root?._tag === "Record" && root.keys.has(key)) ||
        (parent?._tag === "Record" && parent.keys.has(name))
      )
        return null;
      return [];
    }
    if (raw._tag !== "Value") return null;
    const routes = yield* decode(raw.value);
    if (
      new Set(routes.map((r) => r.projectId)).size !== routes.length ||
      new Set(routes.map((r) => r.workerId)).size !== routes.length
    )
      return null;
    return routes;
  },
  Effect.orElseSucceed(() => null),
);

export const reviewRoutes = readRoutes("REVIEWS");
export const builderRoutes = readRoutes("BUILDERS");

type Transport = AgentTurnTransportPort["Service"];
export const routeReviews = Effect.fn("Factory.routeReviews")(function* (
  local: Transport,
  sql: SqlClient.SqlClient | undefined,
  stateSql?: SqlClient.SqlClient,
) {
  const reviews = yield* reviewRoutes;
  const builders = yield* builderRoutes;
  const reviewerIds = new Set(reviews?.map((r) => r.workerId));
  const conflict = builders?.some((r) => reviewerIds.has(r.workerId)) ?? false;
  const routed: Transport = sql
    ? makeReviewTransport(local, sql, reviews ?? [], builders ?? [], stateSql)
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

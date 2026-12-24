import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";

export class SourceClosuresError extends Schema.TaggedError<SourceClosuresError>()(
  "SourceClosuresError",
  {
    reason: Schema.Literals(["not_permitted", "unavailable"]),
    message: Schema.String,
  },
) {}

export type ContinueAfterCloseResult =
  | { readonly _tag: "Continued" }
  | { readonly _tag: "NotAsking"; readonly message: string };

/**
 * A closed source never settles or cancels its request; it asks the owner. The owner either
 * keeps the request going here, or cancels the request the usual way.
 */
export class SourceClosures extends Context.Service<
  SourceClosures,
  {
    /** A closing of a linked source asks once; later events on the same closing do nothing. */
    readonly askOwner: (input: {
      readonly projectId: ProjectId;
      readonly threadKey: string;
      readonly requestId: string;
      readonly closedEventKey: string;
    }) => Effect.Effect<void, SourceClosuresError>;
    /** The source is open again: an unanswered question is withdrawn and the closing ends. */
    readonly endClosing: (input: {
      readonly projectId: ProjectId;
      readonly threadKey: string;
    }) => Effect.Effect<void, SourceClosuresError>;
    /** Subscribed when this runs, so no change after it is missed; one id per change. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<FactoryRequestId>, never, Scope.Scope>;
    readonly continueRequest: (input: {
      readonly projectId: ProjectId;
      readonly requestId: string;
      readonly actorId: SteeringAuthorId;
    }) => Effect.Effect<ContinueAfterCloseResult, SourceClosuresError>;
  }
>()("t3/factory/sources/SourceClosures") {}

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const hasClosuresTable = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string }>`SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name = 'factory_source_closures'`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

/** For the needs-you inbox: requests whose closed source waits on an answer, and since when. */
export const readClosedSourceWaits = Effect.fn("SourceClosures.readClosedSourceWaits")(function* (
  sql: SqlClient.SqlClient,
  requestIds: ReadonlyArray<string>,
) {
  if (requestIds.length === 0 || !(yield* hasClosuresTable(sql))) return [];
  return yield* sql<{ readonly requestId: string; readonly sinceMs: number }>`
    SELECT request_id AS requestId, closed_at_ms AS sinceMs FROM factory_source_closures
    WHERE state = 'asking' AND request_id IN (SELECT value FROM json_each(${encodeIds(requestIds)}))
    ORDER BY closed_at_ms, request_id`;
});

/** For the needs-you inbox's ordering: every request whose closed source waits on an answer. */
export const readClosedSourceRequestIds = Effect.fn("SourceClosures.readClosedSourceRequestIds")(
  function* (sql: SqlClient.SqlClient) {
    if (!(yield* hasClosuresTable(sql))) return [];
    const rows = yield* sql<{ readonly requestId: string }>`
      SELECT DISTINCT request_id AS requestId FROM factory_source_closures
      WHERE state = 'asking' ORDER BY request_id`;
    return rows.map((row) => row.requestId);
  },
);

const unavailable = (message: string) => () =>
  new SourceClosuresError({ reason: "unavailable", message });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roles = yield* ProjectRolePort;
  const changes = yield* PubSub.unbounded<FactoryRequestId>();
  const changed = (requestId: string) =>
    PubSub.publish(changes, FactoryRequestId.make(requestId)).pipe(Effect.asVoid);

  const askOwner: SourceClosures["Service"]["askOwner"] = Effect.fn("SourceClosures.askOwner")(
    function* ({ projectId, threadKey, requestId, closedEventKey }) {
      const nowMs = yield* Clock.currentTimeMillis;
      const asked = yield* sql`INSERT INTO factory_source_closures (project_id, closed_event_key,
          thread_key, request_id, closed_at_ms, state)
        VALUES (${projectId}, ${closedEventKey}, ${threadKey}, ${requestId}, ${nowMs}, 'asking')
        ON CONFLICT DO NOTHING
        RETURNING request_id`.pipe(
        Effect.mapError(unavailable("The closed source could not be recorded.")),
      );
      if (asked.length > 0) yield* changed(requestId);
    },
  );

  const endClosing: SourceClosures["Service"]["endClosing"] = Effect.fn(
    "SourceClosures.endClosing",
  )(function* ({ projectId, threadKey }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const withdrawn = yield* sql<{ readonly requestId: string; readonly withdrawn: number }>`
      UPDATE factory_source_closures
      SET ended_at_ms = ${nowMs},
          state = CASE WHEN state = 'asking' THEN 'withdrawn' ELSE state END
      WHERE project_id = ${projectId} AND thread_key = ${threadKey} AND ended_at_ms IS NULL
      RETURNING request_id AS requestId, state = 'withdrawn' AS withdrawn`.pipe(
      Effect.mapError(unavailable("The reopened source could not be recorded.")),
    );
    for (const row of withdrawn) if (row.withdrawn) yield* changed(row.requestId);
  });

  const subscribeChanges = PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription));

  const continueRequest: SourceClosures["Service"]["continueRequest"] = Effect.fn(
    "SourceClosures.continueRequest",
  )(function* ({ projectId, requestId, actorId }) {
    const request = FactoryRequestId.make(requestId);
    const may = (action: "steer" | "approve") =>
      roles
        .canAccessRequest(actorId, request, action)
        .pipe(Effect.mapError(unavailable("Project roles could not be read; try again.")));
    if (!(yield* may("steer")) || !(yield* may("approve")))
      return yield* new SourceClosuresError({
        reason: "not_permitted",
        message:
          "Only a member who may steer and approve this request can answer for its closed source.",
      });
    const nowMs = yield* Clock.currentTimeMillis;
    const answered = yield* sql`UPDATE factory_source_closures
      SET state = 'continued', decided_by = ${actorId}, decided_at_ms = ${nowMs}
      WHERE project_id = ${projectId} AND request_id = ${requestId} AND state = 'asking'
      RETURNING closed_event_key`.pipe(
      Effect.mapError(unavailable("The answer could not be saved; try again.")),
    );
    if (answered.length > 0) {
      yield* changed(requestId);
      return { _tag: "Continued" } as const;
    }
    return {
      _tag: "NotAsking",
      message:
        "This request's source is not waiting on an answer: it was already answered or the source was reopened.",
    } as const;
  });

  return SourceClosures.of({ askOwner, endClosing, subscribeChanges, continueRequest });
});

export const layer: Layer.Layer<SourceClosures, never, SqlClient.SqlClient | ProjectRolePort> =
  Layer.effect(SourceClosures, make);

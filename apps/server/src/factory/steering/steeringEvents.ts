import type { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import type { SteeringEventPayload } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";

/** Builds the appender; call it inside the steering transaction that made the change. */
export const makeAppendSteeringEvent = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  return Effect.fn("SteeringEvents.append")(function* (input: {
    readonly requestId: FactoryRequestId;
    readonly stepId: FactoryStepId | null;
    readonly attemptId: FactoryAttemptId | null;
    readonly payload: SteeringEventPayload;
    readonly handOffUnknown?: true | undefined;
  }) {
    const [row] = yield* sql<{ readonly last_source_seq: number }>`
      INSERT INTO factory_steering_emitters (request_id, last_source_seq)
      VALUES (${input.requestId}, 1)
      ON CONFLICT (request_id) DO UPDATE SET last_source_seq = last_source_seq + 1
      RETURNING last_source_seq
    `;
    if (row === undefined) return yield* Effect.die("Steering emitter sequence returned no row.");
    yield* coordinator.appendSteeringEvent({ ...input, sourceSeq: row.last_source_seq });
  });
});

import { FactoryStepId, type FactoryRequestId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";

const decodeStepIdsJson = Schema.decodeSync(Schema.fromJsonString(Schema.Array(FactoryStepId)));

/**
 * Plan 3.6 check 2 and 3.7 binding: true when the intent revision is still `from`, or every
 * revision since is in steering's log and leaves `stepIds` alone. A revision steering cannot
 * account for counts as affecting them.
 */
export const makeRevisionsLeaveSteps = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const coordinator = yield* SteeringCoordinatorPort.SteeringCoordinatorPort;
  return Effect.fn("SteeringRevisionScope.leavesSteps")(function* (input: {
    readonly requestId: FactoryRequestId;
    readonly from: number;
    readonly stepIds: ReadonlyArray<string>;
  }) {
    const current = yield* coordinator.currentIntentRevision(input.requestId);
    if (current === input.from) return true;
    if (current < input.from) return false;
    const later = yield* sql<{ readonly affected_step_ids_json: string }>`
      SELECT affected_step_ids_json FROM factory_steering_revisions
      WHERE request_id = ${input.requestId}
        AND intent_revision > ${input.from} AND intent_revision <= ${current}
    `;
    if (later.length !== current - input.from) return false;
    const scope = new Set(input.stepIds);
    return later.every((row) =>
      decodeStepIdsJson(row.affected_step_ids_json).every((stepId) => !scope.has(stepId)),
    );
  });
});

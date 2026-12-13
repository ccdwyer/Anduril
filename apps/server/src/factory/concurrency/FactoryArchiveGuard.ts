import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { factoryWorkDeleteRefusal, openFactoryWorkOf } from "../execution/FactoryThreadGuards.ts";

const stoppedStepRefusal = (requestTitle: string) =>
  `Factory still counts a step for "${requestTitle}" as running in this thread, but the step stopped without finishing, for example because the server restarted. You can archive this thread once Factory recovery settles that step.`;

/**
 * Why a thread may not be archived yet. An open step that took a lease and holds none now stopped
 * without finishing and waits for recovery, so it is not the person's to stop. Steps that never
 * take a lease (ideation rounds) are not judged by one.
 */
export const factoryArchiveRefusal = Effect.fn("factoryArchiveRefusal")(function* (
  threadId: string,
  worktreePath: string | null,
) {
  const request = yield* openFactoryWorkOf(threadId, worktreePath);
  if (Option.isNone(request)) return Option.none<string>();
  const sql = yield* SqlClient.SqlClient;
  const nowMs = yield* Clock.currentTimeMillis;
  const stopped = yield* sql<{ readonly dispatchId: string }>`
      SELECT o.dispatch_id AS dispatchId FROM factory_dispatch_outbox o
      WHERE o.thread_id = ${threadId} AND o.status IN ('reserved', 'dispatched')
        AND EXISTS (SELECT 1 FROM factory_fleet_leases l
          WHERE l.request_id = o.request_id AND l.step_id = o.step_id)
        AND NOT EXISTS (SELECT 1 FROM factory_fleet_leases l
          WHERE l.request_id = o.request_id AND l.step_id = o.step_id
            AND l.active = 1 AND l.expires_at_ms > ${nowMs})
      LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
  return Option.some(
    stopped.length > 0
      ? stoppedStepRefusal(request.value)
      : factoryWorkDeleteRefusal(request.value),
  );
});

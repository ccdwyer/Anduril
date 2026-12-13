import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { factoryContinuationAttemptOf } from "../steering/SteeringMessageIds.ts";

export const dispatchHash = (request: {
  readonly dispatchId: string;
  readonly correlationId: string;
  readonly stepId: string;
}) => sha256Hex(`factory-exec:${request.dispatchId}:${request.correlationId}:${request.stepId}`);

export const reservedDispatch = Effect.fn("Factory.reservedDispatch")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  messageId: string,
  threadId: string | null,
) {
  const pending = yield* sql<{
    dispatchId: string;
    correlationId: string;
    stepId: string;
    threadId: string | null;
    requestId: string | null;
    status: string;
  }>`
    SELECT dispatch_id AS dispatchId, correlation_id AS correlationId, step_id AS stepId,
      thread_id AS threadId, request_id AS requestId, status
    FROM factory_dispatch_outbox WHERE turn_id IS NULL AND input_digest IS NOT NULL
      AND project_id=${projectId} AND (thread_id IS NULL OR thread_id=${threadId})
      -- An owner-settled reservation already charged its estimate. A late turn must not charge again.
      AND (status='reserved' OR dispatch_id IN (
        SELECT dispatch_id FROM factory_dispatch_resolutions WHERE outcome='settled_estimate'))
  `;
  return pending.find((row) => messageId === `factory:${dispatchHash(row)}`);
});

// The outbox owns the entire charge, including any restart continuations.
// The native turn seen by the ingestor is only a segment of the accepted run.
export const isMeteredRun = (
  sql: SqlClient.SqlClient,
  projectId: string,
  threadId: string,
  runId: string,
) =>
  meteredRequestOf(sql, projectId, threadId, runId).pipe(
    Effect.map((metered) => metered !== undefined),
  );

/**
 * The metered dispatch a run belongs to: its own, a restart continuation's, or, for a correction
 * steering carried to its own turn, the corrected attempt's. `settled` once its charge is taken.
 */
export const meteredRequestOf = Effect.fn("Factory.meteredRequestOf")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  threadId: string,
  runId: string,
): Effect.fn.Return<
  { readonly requestId: string | null; readonly settled: boolean } | undefined,
  SqlError.SqlError
> {
  const [run] = yield* sql<{ id: string; message: string | null }>`
    WITH RECURSIVE chain(id) AS (
      SELECT ${runId}
      UNION
      SELECT json_extract(r.payload_json,'$.restartContinuationOfRunId')
      FROM chain JOIN orchestration_v2_projection_runs r ON r.run_id=chain.id
      WHERE r.thread_id=${threadId} AND json_extract(r.payload_json,'$.userMessageId') =
        'message:restart-continuation:' || json_extract(r.payload_json,'$.restartContinuationOfRunId')
    )
    SELECT id, json_extract(r.payload_json,'$.userMessageId') AS message
    FROM chain LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=chain.id AND r.thread_id=${threadId}
    WHERE json_extract(r.payload_json,'$.restartContinuationOfRunId') IS NULL
  `;
  if (!run) return undefined;
  const carriedFor = factoryContinuationAttemptOf(run.message);
  if (carriedFor !== null) {
    const corrected = yield* attemptRunOf(sql, carriedFor);
    return corrected === undefined || corrected === run.id
      ? undefined
      : yield* meteredRequestOf(sql, projectId, threadId, corrected);
  }
  const [accepted] = yield* sql<{ requestId: string | null; status: string }>`
    SELECT request_id AS requestId, status FROM factory_dispatch_outbox
    WHERE thread_id=${threadId} AND turn_id=${run.id} AND project_id=${projectId} AND input_digest IS NOT NULL
  `;
  if (accepted) return { requestId: accepted.requestId, settled: !OPEN.has(accepted.status) };
  // A fast provider can finish before onAccepted saves the upstream run ID.
  if (!run.message?.startsWith("factory:")) return undefined;
  const pending = yield* reservedDispatch(sql, projectId, run.message, threadId);
  return pending !== undefined && (pending.threadId ?? run.message) === threadId
    ? { requestId: pending.requestId, settled: !OPEN.has(pending.status) }
    : undefined;
});

const OPEN = new Set(["reserved", "dispatched"]);

/** The run a Factory attempt's turn started as. */
export const attemptRunOf = Effect.fn("Factory.attemptRunOf")(function* (
  sql: SqlClient.SqlClient,
  attemptId: string,
) {
  const [attempt] = yield* sql<{ runId: string | null }>`
    SELECT run_id AS runId FROM factory_attempts WHERE attempt_id=${attemptId}
  `;
  return attempt?.runId ?? undefined;
});

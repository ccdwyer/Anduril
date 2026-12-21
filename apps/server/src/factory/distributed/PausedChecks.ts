import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { CheckNotRunReason } from "./Protocol.ts";

export const RERUN_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CHECK_RERUNS = 10;

/** The queue holds one job for each step of a run, so a later try needs its own step. */
export const tryStep = (nodeId: string, attempt: number) =>
  attempt === 1 ? nodeId : `${nodeId}#${attempt}`;

/**
 * Worker checks that did not run and can run again on the same build. The rows stay after the run
 * goes on: a check is paused only while its run is still `running` at it and `paused_at_ms` is set.
 * Losing a row can't pass a check, because the step then reads its first job, which did not run.
 */
export const pausedChecksMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE factory_paused_checks (
    run_id TEXT NOT NULL, node_id TEXT NOT NULL,
    project_id TEXT NOT NULL, request_id TEXT NOT NULL, action_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK(attempt >= 1),
    presses INTEGER NOT NULL DEFAULT 0 CHECK(presses >= 0),
    reason TEXT, program TEXT, host_name TEXT, message TEXT NOT NULL,
    note TEXT,
    paused_at_ms INTEGER, ends_at_ms INTEGER NOT NULL,
    PRIMARY KEY(run_id, node_id)
  ) WITHOUT ROWID`;
});

export interface PausedCheckRow {
  readonly run_id: string;
  readonly node_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly action_id: string;
  readonly revision: string;
  /** Which job of this step counts now. */
  readonly attempt: number;
  readonly presses: number;
  /** Why the last job did not run, as the worker reported it. */
  readonly reason: CheckNotRunReason | null;
  readonly program: string | null;
  readonly host_name: string | null;
  /** What the run says when it ends here. */
  readonly message: string;
  /** Why the latest press started nothing. */
  readonly note: string | null;
  /** Null while a press is being carried out. */
  readonly paused_at_ms: number | null;
  readonly ends_at_ms: number;
}

const present = (sql: SqlClient.SqlClient) =>
  sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_paused_checks'`.pipe(
    Effect.map((rows) => rows.length > 0),
  );

/** The row of this step, also when the check is running again. */
export const readPausedCheck = Effect.fn("PausedChecks.read")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
  nodeId: string,
) {
  if (!(yield* present(sql))) return null;
  const [row] = yield* sql<PausedCheckRow>`SELECT * FROM factory_paused_checks
    WHERE run_id=${runId} AND node_id=${nodeId}`;
  return row ?? null;
});

/**
 * The one question every reader asks: is run `r` stopped at check `p`, or running it again?
 * `p.paused_at_ms` tells the two apart.
 */
export const openCheck = (sql: SqlClient.SqlClient) =>
  sql`p.run_id=r.run_id AND r.status='running'
    AND p.node_id NOT IN (SELECT value FROM json_each(r.completed_node_ids_json))`;

const waitingFirst = (sql: SqlClient.SqlClient) =>
  sql`ORDER BY p.paused_at_ms IS NULL,p.paused_at_ms,p.node_id`;

/** The check this run stopped at, without the decisions, which a server may not have yet. */
export const readOpenCheck = Effect.fn("PausedChecks.readOpenOne")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
) {
  if (!(yield* present(sql))) return null;
  const [row] = yield* sql<Pick<PausedCheckRow, "node_id" | "paused_at_ms">>`
    SELECT p.node_id,p.paused_at_ms FROM factory_paused_checks p
    JOIN factory_interpreter_runs r ON ${openCheck(sql)}
    WHERE p.run_id=${runId} ${waitingFirst(sql)} LIMIT 1`;
  return row ?? null;
});

/** The check each of these runs stopped at. One still waiting for a person comes first. */
export const readOpenChecks = Effect.fn("PausedChecks.readOpen")(function* (
  sql: SqlClient.SqlClient,
  runIds: readonly string[],
) {
  const open = new Map<string, PausedCheckRow & { readonly approval_waiting: number }>();
  if (!runIds.length || !(yield* present(sql))) return open;
  const rows = yield* sql<PausedCheckRow & { readonly approval_waiting: number }>`
    SELECT p.*,EXISTS(SELECT 1 FROM factory_steering_decisions d WHERE d.request_id=p.request_id
      AND d.state='open' AND d.superseded_by IS NULL
      AND instr(d.decision_id,'gate:'||p.run_id||':')=1) AS approval_waiting
    FROM factory_paused_checks p JOIN factory_interpreter_runs r ON ${openCheck(sql)}
    WHERE p.run_id IN ${sql.in(runIds)}
    ${waitingFirst(sql)}`;
  for (const row of rows) if (!open.has(row.run_id)) open.set(row.run_id, row);
  return open;
});

/**
 * The checks these failed runs stopped at. One that is still marked as paused ended its run because
 * it never ran. A try that failed, or builds that went off, leaves no mark.
 */
export const readLastTries = Effect.fn("PausedChecks.readLastTries")(function* (
  sql: SqlClient.SqlClient,
  runIds: readonly string[],
) {
  if (!runIds.length || !(yield* present(sql))) return new Map<string, PausedCheckRow>();
  const rows = yield* sql<PausedCheckRow>`SELECT p.* FROM factory_paused_checks p
    JOIN factory_interpreter_runs r ON r.run_id=p.run_id AND r.status='failed'
      AND r.current_node_id=p.node_id
    WHERE p.run_id IN ${sql.in(runIds)}`;
  return new Map(rows.map((row) => [row.run_id, row]));
});

/**
 * The request behind a run that may pause here. A parent waits in place for its tickets and for the
 * workflows it starts, so a pause there would hold the project. Those end as before.
 */
export const pausableRequest = Effect.fn("PausedChecks.pausableRequest")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
) {
  if (!(yield* present(sql))) return null;
  const [row] = yield* sql<{ request_id: string; project_id: string }>`
    SELECT c.request_id,c.project_id FROM factory_execution_correlations c
    JOIN factory_workflow_starter_runs s ON s.run_id=c.outer_run_id AND s.project_id=c.project_id
    JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
    WHERE c.interpreted_run_id=${runId} AND c.request_id NOT GLOB 'freq:*'
      AND c.status IN ('running','waiting_approval') AND r.status IN ('running','waiting_approval')
      AND s.parent_run_id IS NULL AND s.status IN ('pending','running')`;
  return row ?? null;
});

/**
 * Saves the pause, or refreshes it. The end stays seven days after the first one. `presses` is the
 * count before the try started, so its result can't undo a press that came later.
 */
export const pauseCheck = (
  sql: SqlClient.SqlClient,
  input: Omit<PausedCheckRow, "ends_at_ms" | "paused_at_ms"> & {
    readonly nowMs: number;
  },
) =>
  sql`INSERT INTO factory_paused_checks
      (run_id,node_id,project_id,request_id,action_id,revision,attempt,reason,program,host_name,
       message,note,paused_at_ms,ends_at_ms)
    VALUES (${input.run_id},${input.node_id},${input.project_id},${input.request_id},
      ${input.action_id},${input.revision},${input.attempt},${input.reason},${input.program},
      ${input.host_name},${input.message},${input.note},${input.nowMs},${input.nowMs + RERUN_WAIT_MS})
    ON CONFLICT(run_id,node_id) DO UPDATE SET reason=excluded.reason,program=excluded.program,
      host_name=excluded.host_name,message=excluded.message,note=excluded.note,
      paused_at_ms=excluded.paused_at_ms
    WHERE factory_paused_checks.presses=${input.presses}`;

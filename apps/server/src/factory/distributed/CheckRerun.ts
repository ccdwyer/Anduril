import { FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import type {
  FactoryCheckRerunRefusal,
  FactoryCheckRerunResult,
} from "@t3tools/contracts/factoryExecution";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { buildsConfirmedOff, buildsDecision, buildsOffMessage } from "../execution/BuildsSwitch.ts";
import type { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import {
  type BeforeTrustedAction,
  StepFailed,
  StepPaused,
  type TrustedActionHandler,
} from "../interpreter/ControlFlowExecutor.ts";
import { readInstalledControlMode } from "../steering/FactoryDrainControl.ts";
import * as JobStore from "./JobStore.ts";
import {
  MAX_CHECK_RERUNS,
  openCheck,
  pausableRequest,
  pauseCheck,
  type PausedCheckRow,
  readPausedCheck,
} from "./PausedChecks.ts";
import { CheckDidNotRun, checkJob, rerunRefusal } from "./RemoteCheck.ts";

const didNotRun = Schema.is(CheckDidNotRun);
// Not a StepFailed: a store that can't be read now must not end the build.
const storeFailed = () =>
  new FactoryAuthoringError({
    reason: "store",
    message: "Could not read or save the paused check.",
  });
const paused = (row: Pick<PausedCheckRow, "action_id">) =>
  new StepPaused({
    reason: "store",
    message: `Check “${row.action_id}” waits for someone to run it again.`,
  });

/** Turns a worker check that did not run into a pause, where the run has someone to wait for. */
export const pauseWhenNotRun =
  (
    options: { readonly sql: SqlClient.SqlClient; readonly stateSql: SqlClient.SqlClient },
    inner: TrustedActionHandler,
  ): TrustedActionHandler =>
  (context) =>
    Effect.gen(function* () {
      const { runId, node, definition } = context;
      const row = yield* readPausedCheck(options.stateSql, runId, node.nodeId).pipe(
        Effect.mapError(storeFailed),
      );
      const attempt = row?.attempt ?? 1;
      return yield* inner(context).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            // This version of the project can never run on a worker, so another try can't help.
            if (didNotRun(error) && error.notRun?.reason !== "source_refused") {
              const request = yield* pausableRequest(options.stateSql, runId);
              if (!request) return yield* error;
              // No computer took this try: keep what the last computer reported.
              const last = error.notRun ?? row;
              yield* pauseCheck(options.stateSql, {
                run_id: runId,
                node_id: node.nodeId,
                project_id: definition.projectId,
                request_id: request.request_id,
                action_id: node.trustedAction.actionId,
                revision: error.revision,
                attempt,
                presses: row?.presses ?? 0,
                reason: last?.reason ?? null,
                program: last?.program ?? null,
                host_name: error.hostName ?? row?.host_name ?? null,
                message: error.message,
                note: error.note,
                nowMs,
              });
              return yield* paused({ action_id: node.trustedAction.actionId });
            }
            if (!row || error.reason === "builds_disabled") return yield* error;
            // The first job proves nothing ran. While this try has no job of its own, that still holds,
            // so whatever kept it from being queued must not end the build.
            const queued = yield* JobStore.status(checkJob(runId, node.nodeId, attempt).jobId).pipe(
              Effect.provideService(SqlClient.SqlClient, options.sql),
            );
            if (queued || !(yield* pausableRequest(options.stateSql, runId))) return yield* error;
            yield* pauseCheck(options.stateSql, {
              ...row,
              message: `Check “${row.action_id}” could not be started again: ${error.message}`,
              note: error.message,
              nowMs,
            });
            return yield* paused(row);
          }).pipe(
            Effect.mapError((failure) =>
              failure._tag === "FactoryAuthoringError" ? failure : storeFailed(),
            ),
          ),
        ),
      );
    });

const waitIsOver = (row: PausedCheckRow, nowMs: number) =>
  row.presses >= MAX_CHECK_RERUNS || nowMs >= row.ends_at_ms;

/** Keeps a paused check where it is, or ends it. It goes before the lookup of the check itself. */
export const holdPausedCheck =
  (stateSql: SqlClient.SqlClient): BeforeTrustedAction =>
  ({ runId, projectId, nodeId }) =>
    Effect.gen(function* () {
      const row = yield* readPausedCheck(stateSql, runId, nodeId);
      if (!row || row.paused_at_ms === null) return;
      const off = yield* buildsDecision(stateSql, projectId);
      if (buildsConfirmedOff(off)) {
        // The switch ends the build here, not the check.
        yield* stateSql`UPDATE factory_paused_checks SET paused_at_ms=NULL
          WHERE run_id=${runId} AND node_id=${nodeId}`;
        return yield* new StepFailed({ reason: "builds_disabled", message: buildsOffMessage(off) });
      }
      if (waitIsOver(row, yield* Clock.currentTimeMillis))
        return yield* new StepFailed({
          reason: "store",
          message: `${row.message} ${
            row.presses >= MAX_CHECK_RERUNS
              ? `It was tried again ${MAX_CHECK_RERUNS} times.`
              : row.presses > 0
                ? "It did not run within 7 days."
                : "Nobody ran it again within 7 days."
          }`,
        });
      return yield* paused(row);
    }).pipe(Effect.catchTags({ SqlError: () => Effect.fail(storeFailed()) }));

type Ledger = Pick<ExecutionLedgerStore["Service"], "enqueueApprovalWakeup">;
interface Stores {
  readonly sql: SqlClient.SqlClient;
  readonly queue: SqlClient.SqlClient;
  readonly ledger: Ledger;
}
// A press has one wake-up, so a second click on the same offer can't queue a second check.
const wakeupId = (row: Pick<PausedCheckRow, "run_id" | "node_id">, suffix: string | number) =>
  `check:${row.run_id}:${row.node_id}:${suffix}`;

/**
 * Runs a paused check again on the same build. It starts no agent, so it costs nothing. `presses` is
 * the count the person saw, so an offer can be taken once.
 */
export const rerunCheck = Effect.fn("CheckRerun.rerunCheck")(function* (
  { sql, queue, ledger }: Stores,
  seen: PausedCheckRow,
  presses: number,
) {
  const refuse = (refused: FactoryCheckRerunRefusal): FactoryCheckRerunResult => ({ refused });
  const binding = sql<{ correlation_id: string; intent_revision: number }>`
    SELECT c.correlation_id,c.intent_revision FROM factory_execution_correlations c
    JOIN factory_interpreter_runs r ON r.run_id=c.interpreted_run_id
    JOIN factory_paused_checks p ON ${openCheck(sql)}
    WHERE p.run_id=${seen.run_id} AND p.node_id=${seen.node_id}
      AND c.status IN ('running','waiting_approval')`;
  const held = Effect.gen(function* () {
    if ((yield* readInstalledControlMode(sql)) === "freeze") return "frozen" as const;
    const off = yield* buildsDecision(sql, seen.project_id);
    if (off === "unreadable" || off === "unchecked") return "unavailable" as const;
    if (off) return "builds_off" as const;
    return waitIsOver(seen, yield* Clock.currentTimeMillis) ? ("expired" as const) : null;
  });
  if (!(yield* binding).length) return refuse("ended");
  // An earlier press already took this offer.
  if (seen.presses > presses) return {};
  if (seen.presses < presses || seen.paused_at_ms === null) return refuse("stale");
  const early = yield* held;
  if (early) return refuse(early);
  const changed = yield* rerunRefusal(sql, seen);
  if (changed) return refuse(changed);
  const last = yield* JobStore.status(checkJob(seen.run_id, seen.node_id, seen.attempt).jobId).pipe(
    Effect.provideService(SqlClient.SqlClient, queue),
  );
  // Only a try that surely ran nothing gets a new job. Any other one is read again.
  const ranNothing =
    last !== null && (!!last.checkNotRun || (last.state === "cancelled" && last.workerId === null));
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [bound] = yield* binding;
      if (!bound) return refuse("ended");
      // Reading Git and the queue takes time, and any of this can change meanwhile.
      const late = yield* held;
      if (late) return refuse(late);
      const [taken] = yield* sql<PausedCheckRow>`UPDATE factory_paused_checks
        SET attempt=${seen.attempt + (ranNothing ? 1 : 0)},presses=presses+1,paused_at_ms=NULL,note=NULL
        WHERE run_id=${seen.run_id} AND node_id=${seen.node_id} AND presses=${presses}
          AND attempt=${seen.attempt} AND paused_at_ms IS NOT NULL
        RETURNING *`;
      if (!taken) return {};
      yield* ledger.enqueueApprovalWakeup({
        decisionId: wakeupId(taken, taken.presses),
        correlationId: bound.correlation_id,
        interpretedRunId: taken.run_id,
        gateId: `check:${taken.node_id}`,
        intentRevision: bound.intent_revision,
      });
      return {};
    }),
  );
});

const WAKEUP_GAP_MS = 10 * 60_000;

/**
 * Ends paused checks whose time or tries are used up or whose builds were switched off, and gives the
 * button back when a press could not be carried out. A freeze only holds: nothing ends or starts under it.
 */
export const sweepPausedChecks = Effect.fn("CheckRerun.sweepPausedChecks")(function* ({
  sql,
  ledger,
}: Omit<Stores, "queue">) {
  const changed = new Set<string>();
  const wake = new Set<string>();
  const [table] =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_paused_checks'`;
  if (!table) return { changed, wake };
  const nowMs = yield* Clock.currentTimeMillis;
  const stuck = yield* sql<{ project_id: string }>`UPDATE factory_paused_checks AS p
    SET paused_at_ms=${nowMs},
      note='The server could not start the check. Try again, or stop this build if it keeps happening.'
    WHERE p.paused_at_ms IS NULL
      AND EXISTS (SELECT 1 FROM factory_interpreter_runs r WHERE ${openCheck(sql)})
      AND EXISTS (SELECT 1 FROM factory_approval_wakeups w
        WHERE w.decision_id='check:'||p.run_id||':'||p.node_id||':'||p.presses
          AND w.status='failed' AND w.attempt_count>=3)
    RETURNING project_id`;
  for (const row of stuck) changed.add(row.project_id);
  if ((yield* readInstalledControlMode(sql)) === "freeze") return { changed, wake };
  const waiting = yield* sql<
    PausedCheckRow & { correlation_id: string; intent_revision: number }
  >`SELECT p.*,c.correlation_id,c.intent_revision FROM factory_paused_checks p
    JOIN factory_interpreter_runs r ON ${openCheck(sql)}
    JOIN factory_execution_correlations c ON c.interpreted_run_id=r.run_id
      AND c.status IN ('running','waiting_approval')
    WHERE p.paused_at_ms IS NOT NULL AND NOT EXISTS (SELECT 1 FROM factory_approval_wakeups w
      WHERE w.interpreted_run_id=p.run_id AND (w.status IN ('pending','claimed')
        OR (w.gate_id='check:end' AND w.created_at_ms>${nowMs - WAKEUP_GAP_MS})))`;
  const off = new Map<string, boolean>();
  for (const row of waiting) {
    if (!off.has(row.project_id))
      off.set(row.project_id, buildsConfirmedOff(yield* buildsDecision(sql, row.project_id)));
    if (!off.get(row.project_id) && !waitIsOver(row, nowMs)) continue;
    yield* ledger.enqueueApprovalWakeup({
      decisionId: wakeupId(row, `end:${nowMs}`),
      correlationId: row.correlation_id,
      interpretedRunId: row.run_id,
      gateId: "check:end",
      intentRevision: row.intent_revision,
    });
    wake.add(row.project_id);
  }
  return { changed, wake };
});

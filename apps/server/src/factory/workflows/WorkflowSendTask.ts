// oxlint-disable-next-line effecttsgo/node-builtin-import -- Collision-free UUIDs for durable detached task and edge identifiers across restarts.
import * as NodeCrypto from "node:crypto";

import { PositiveInt, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId, type FactoryStepId } from "@t3tools/contracts/factory";
import type { SlotId } from "@t3tools/contracts/factoryFleet";
import {
  DetachedTaskId,
  FactoryWorkflowCompError,
  WorkflowEdgeId,
  type DetachedCancellationPolicy,
  type WorkflowBudget,
  type WorkflowCompositionNodeStatus,
  type WorkflowPin,
  type WorkflowSendTaskSpec,
} from "@t3tools/contracts/factoryWorkflows";
import * as Equal from "effect/Equal";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { WorkflowSendTaskResult } from "./WorkflowCompositionPort.ts";
import { WorkflowStarterPort, type WorkflowRunStatusRecord } from "./WorkflowStarterPort.ts";
import { mapStarterError, stopWorkflowChild } from "./ChildWorkflowStarter.ts";
import {
  detachedBudgetExceededMessage as budgetExceededMessage,
  recordDetachedTurn,
  type BudgetExceededReason,
  type DetachedBudgetRow as BudgetRow,
} from "./DetachedTaskBudget.ts";
import { makeAncestryCheck } from "./WorkflowAncestry.ts";
import { WorkflowResourceManager } from "./WorkflowResourceManager.ts";

export interface DetachedTaskRecord {
  readonly taskId: DetachedTaskId;
  readonly edgeId: WorkflowEdgeId;
  readonly parentRunId: FactoryRunId;
  readonly parentStepId: FactoryStepId;
  readonly projectId: ProjectId;
  readonly parentCorrelationId: string;
  readonly dedupKey: string;
  readonly childRunId: FactoryRunId;
  readonly targetWorkflowName: string;
  readonly targetVersion: number;
  readonly cancellationPolicy: DetachedCancellationPolicy;
  readonly budget: WorkflowBudget;
  readonly exceededReason: BudgetExceededReason | null;
  readonly status: WorkflowCompositionNodeStatus;
  readonly errorMessage: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

export interface BudgetUsageDelta {
  readonly turns?: number;
  readonly durationMs?: number;
  readonly costUsd?: number;
}

export interface DetachedBudgetRecord {
  readonly runId: FactoryRunId;
  readonly taskId: DetachedTaskId;
  readonly projectId: ProjectId;
  readonly budget: WorkflowBudget;
  readonly turnsUsed: number;
  readonly durationMsUsed: number;
  readonly costUsdUsed: number;
  readonly exceededReason: BudgetExceededReason | null;
  readonly updatedAtMs: number;
}

export interface HandleParentCancelledResult {
  readonly cancelledRunIds: ReadonlyArray<FactoryRunId>;
  readonly preservedIndependentRunIds: ReadonlyArray<FactoryRunId>;
  readonly releasedSlotIds: ReadonlyArray<SlotId>;
}

export interface WorkflowSendTaskInput extends WorkflowSendTaskSpec {
  readonly depth?: number;
  readonly ancestors?: ReadonlyArray<WorkflowPin>;
}

export interface WorkflowSendTaskOptions {
  readonly maxDepth?: number;
  readonly allowedWorkflows?: ReadonlyArray<WorkflowPin>;
}

/**
 * C2-10 detached `Send Task` primitive (project/parent-scoped `UNIQUE(project_id, parent_run_id, dedup_key)`
 * idempotency, atomic independent budgets, depth/cycle limits, and `independent` vs `cancel_with_parent`
 * cancellation policies).
 */
export class WorkflowSendTask extends Context.Service<
  WorkflowSendTask,
  {
    readonly sendTask: (
      spec: WorkflowSendTaskInput,
    ) => Effect.Effect<WorkflowSendTaskResult, FactoryWorkflowCompError>;
    readonly recordBudgetUsage: (
      runId: FactoryRunId,
      delta: BudgetUsageDelta,
    ) => Effect.Effect<DetachedBudgetRecord, FactoryWorkflowCompError>;
    readonly getBudget: (
      runId: FactoryRunId,
    ) => Effect.Effect<Option.Option<DetachedBudgetRecord>, FactoryWorkflowCompError>;
    readonly getTaskByRunId: (
      runId: FactoryRunId,
    ) => Effect.Effect<Option.Option<DetachedTaskRecord>, FactoryWorkflowCompError>;
    readonly listTasksForParent: (
      parentRunId: FactoryRunId,
    ) => Effect.Effect<ReadonlyArray<DetachedTaskRecord>, FactoryWorkflowCompError>;
    readonly completeTask: (runId: FactoryRunId) => Effect.Effect<void, FactoryWorkflowCompError>;
    readonly handleParentCancelled: (
      parentRunId: FactoryRunId,
      reason: string,
    ) => Effect.Effect<HandleParentCancelledResult, FactoryWorkflowCompError>;
    readonly cancelTask: (
      runId: FactoryRunId,
      reason: string,
    ) => Effect.Effect<
      { cancelled: boolean; releasedSlotIds: readonly SlotId[] },
      FactoryWorkflowCompError
    >;
  }
>()("t3/factory/workflows/WorkflowSendTask") {}

interface DetachedTaskRow {
  readonly task_id: string;
  readonly edge_id: string;
  readonly parent_run_id: string;
  readonly parent_step_id: string;
  readonly project_id: string;
  readonly parent_correlation_id: string;
  readonly dedup_key: string;
  readonly child_run_id: string;
  readonly target_workflow_name: string;
  readonly target_version: number;
  readonly cancellation_policy: DetachedCancellationPolicy;
  readonly status: WorkflowCompositionNodeStatus;
  readonly error_message: string | null;
  readonly started_at_ms: number;
  readonly ended_at_ms: number | null;
  readonly exceeded_reason: BudgetExceededReason | null;
  readonly max_turns: number | null;
  readonly max_duration_ms: number | null;
  readonly max_cost_usd: number | null;
}

const storeError = (message: string, cause: unknown): FactoryWorkflowCompError =>
  new FactoryWorkflowCompError({
    reason: "store",
    message: `${message}: ${String(cause)}`,
  });

const budgetFromColumns = (row: {
  readonly max_turns: number | null;
  readonly max_duration_ms: number | null;
  readonly max_cost_usd: number | null;
}): WorkflowBudget => ({
  ...(row.max_turns === null ? {} : { maxTurns: PositiveInt.make(row.max_turns) }),
  ...(row.max_duration_ms === null ? {} : { maxDurationMs: PositiveInt.make(row.max_duration_ms) }),
  ...(row.max_cost_usd === null ? {} : { maxCostUsd: row.max_cost_usd }),
});

const taskOfRow = (row: DetachedTaskRow): DetachedTaskRecord => ({
  taskId: DetachedTaskId.make(row.task_id),
  edgeId: WorkflowEdgeId.make(row.edge_id),
  parentRunId: FactoryRunId.make(row.parent_run_id),
  parentStepId: row.parent_step_id as FactoryStepId,
  projectId: row.project_id as ProjectId,
  parentCorrelationId: row.parent_correlation_id,
  dedupKey: row.dedup_key,
  childRunId: FactoryRunId.make(row.child_run_id),
  targetWorkflowName: row.target_workflow_name,
  targetVersion: row.target_version,
  cancellationPolicy: row.cancellation_policy,
  budget: budgetFromColumns(row),
  exceededReason: row.exceeded_reason,
  status: row.status,
  errorMessage: row.error_message,
  startedAtMs: row.started_at_ms,
  endedAtMs: row.ended_at_ms,
});

const budgetRecordOfRow = (row: BudgetRow): DetachedBudgetRecord => ({
  runId: FactoryRunId.make(row.run_id),
  taskId: DetachedTaskId.make(row.task_id),
  projectId: row.project_id as ProjectId,
  budget: budgetFromColumns(row),
  turnsUsed: row.turns_used,
  durationMsUsed: row.duration_ms_used,
  costUsdUsed: row.cost_usd_used,
  exceededReason: row.exceeded_reason,
  updatedAtMs: row.updated_at_ms,
});

const encodeInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

export const recordTaskStop = Effect.fn("WorkflowSendTask.recordTaskStop")(function* (
  sql: SqlClient.SqlClient,
  runId: FactoryRunId,
  reason: string,
  stopped?: WorkflowRunStatusRecord,
) {
  const status = stopped?.status ?? "cancelled";
  const endedAtMs = stopped?.endedAtMs ?? (yield* Clock.currentTimeMillis);
  yield* sql`
    UPDATE factory_workflow_detached_tasks
    SET status = ${status},
        error_message = COALESCE(error_message, ${status === "cancelled" ? reason : (stopped?.errorMessage ?? null)}),
        ended_at_ms = COALESCE(ended_at_ms, ${endedAtMs})
    WHERE child_run_id = ${runId} AND status IN ('pending', 'running')
  `.pipe(Effect.mapError((cause) => storeError("Failed to cancel detached task", cause)));
  return status;
});

const makeWith = Effect.fn("WorkflowSendTask.makeWith")(function* (
  options: WorkflowSendTaskOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const starter = yield* WorkflowStarterPort;
  const resources = yield* WorkflowResourceManager;

  const allowedPins =
    options.allowedWorkflows !== undefined
      ? new Set(options.allowedWorkflows.map((pin) => `${pin.workflowName}@v${pin.version}`))
      : null;

  const checkAncestry = makeAncestryCheck(sql, starter, options.maxDepth);

  const decodeInput = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));
  const findReservation = Effect.fn("WorkflowSendTask.findReservation")(function* (
    spec: WorkflowSendTaskSpec,
  ) {
    const [row] = yield* sql<DetachedTaskRow & { input_json: string; budget_id: string | null }>`
      SELECT t.*, b.max_turns, b.max_duration_ms, b.max_cost_usd, b.exceeded_reason, b.task_id AS budget_id
      FROM factory_workflow_detached_tasks t
      LEFT JOIN factory_workflow_budgets b ON b.task_id=t.task_id AND b.run_id=t.child_run_id AND b.project_id=t.project_id
      WHERE t.project_id=${spec.projectId} AND t.parent_run_id=${spec.parentRunId} AND t.dedup_key=${spec.dedupKey}
    `.pipe(Effect.mapError((cause) => storeError("Failed to read task reservation", cause)));
    if (!row) return;
    const input = yield* decodeInput(row.input_json).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Stored task input failed to decode", { cause }),
      ),
      Effect.mapError(
        () =>
          new FactoryWorkflowCompError({
            reason: "store",
            message: "Stored task input is invalid.",
          }),
      ),
    );
    if (
      row.budget_id === null ||
      row.parent_step_id !== spec.parentStepId ||
      row.parent_correlation_id !== spec.correlationId ||
      row.target_workflow_name !== spec.target.workflowName ||
      row.target_version !== spec.target.version ||
      row.cancellation_policy !== spec.cancellationPolicy ||
      !Equal.equals(input, spec.input) ||
      row.max_turns !== (spec.budget.maxTurns ?? null) ||
      row.max_duration_ms !== (spec.budget.maxDurationMs ?? null) ||
      row.max_cost_usd !== (spec.budget.maxCostUsd ?? null)
    ) {
      return yield* new FactoryWorkflowCompError({
        reason: "invalid_input",
        message:
          "Task key already reserved for different work. Restore the original task or use a new key.",
      });
    }
    return row;
  });

  const sendTask: WorkflowSendTask["Service"]["sendTask"] = Effect.fn("WorkflowSendTask.sendTask")(
    function* (spec) {
      if (
        spec.dedupKey.trim().length === 0 ||
        spec.correlationId.trim().length === 0 ||
        ![
          spec.projectId,
          spec.parentRunId,
          spec.parentStepId,
          spec.target.workflowName,
          spec.dedupKey,
          spec.correlationId,
        ].every((part) => part.isWellFormed() && !part.includes("\0"))
      ) {
        return yield* new FactoryWorkflowCompError({
          reason: "invalid_input",
          message: "Send Task requires non-empty, well-formed identifiers.",
        });
      }
      if (
        spec.budget.maxCostUsd !== undefined &&
        (!Number.isFinite(spec.budget.maxCostUsd) || spec.budget.maxCostUsd < 0)
      ) {
        return yield* new FactoryWorkflowCompError({
          reason: "invalid_input",
          message: `Send Task maxCostUsd must be non-negative, got ${spec.budget.maxCostUsd}.`,
        });
      }

      const targetPinKey = `${spec.target.workflowName}@v${spec.target.version}`;
      if (allowedPins !== null && !allowedPins.has(targetPinKey)) {
        return yield* new FactoryWorkflowCompError({
          reason: "not_found",
          message: `Detached target workflow contract "${targetPinKey}" is not registered.`,
        });
      }

      let reservation = yield* findReservation(spec);
      yield* checkAncestry(spec, targetPinKey, !!reservation && reservation.status !== "pending");
      if (!reservation) {
        const encodedInputJson = yield* encodeInput(spec.input).pipe(
          Effect.mapError(
            (err) =>
              new FactoryWorkflowCompError({
                reason: "invalid_input",
                message: `Failed to serialize Send Task input JSON: ${String(err)}`,
              }),
          ),
        );

        const startedAtMs = yield* Clock.currentTimeMillis;
        const taskId = DetachedTaskId.make(`detached-task:${NodeCrypto.randomUUID()}`);
        const edgeId = WorkflowEdgeId.make(`send-edge:${NodeCrypto.randomUUID()}`);
        const preallocatedChildRunId = FactoryRunId.make(`detached-run:${NodeCrypto.randomUUID()}`);

        // S2-10 & S2-21: Reserve detached task + budget rows atomically FIRST under UNIQUE(project_id, parent_run_id, dedup_key)
        // so a failed insert NEVER orphans a started child run.
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const inserted = yield* sql<{ readonly task_id: string }>`
                INSERT INTO factory_workflow_detached_tasks (
                  task_id, edge_id, parent_run_id, parent_step_id, project_id,
                  parent_correlation_id, dedup_key, child_run_id, target_workflow_name,
                  target_version, input_json, cancellation_policy, status, error_message,
                  started_at_ms, ended_at_ms
                ) VALUES (
                  ${taskId}, ${edgeId}, ${spec.parentRunId}, ${spec.parentStepId}, ${spec.projectId},
                  ${spec.correlationId}, ${spec.dedupKey}, ${preallocatedChildRunId},
                  ${spec.target.workflowName}, ${spec.target.version}, ${encodedInputJson},
                  ${spec.cancellationPolicy}, 'pending', NULL, ${startedAtMs}, NULL
                )
                ON CONFLICT (project_id, parent_run_id, dedup_key) DO NOTHING
                RETURNING task_id
              `;

              if (inserted.length === 0) return;

              yield* sql`
                INSERT INTO factory_workflow_budgets (
                  run_id, task_id, project_id, max_turns, max_duration_ms, max_cost_usd,
                  turns_used, duration_ms_used, cost_usd_used, exceeded_reason, updated_at_ms
                ) VALUES (
                  ${preallocatedChildRunId}, ${taskId}, ${spec.projectId},
                  ${spec.budget.maxTurns ?? null}, ${spec.budget.maxDurationMs ?? null},
                  ${spec.budget.maxCostUsd ?? null}, 0, 0, 0, NULL, ${startedAtMs}
                )
              `;
            }),
          )
          .pipe(
            Effect.mapError((cause) => storeError("Failed to reserve detached Send Task", cause)),
          );

        reservation = yield* findReservation(spec);
        if (!reservation)
          return yield* new FactoryWorkflowCompError({
            reason: "store",
            message: "Task reservation disappeared before dispatch.",
          });
      }
      const taskId = DetachedTaskId.make(reservation.task_id);
      const edgeId = WorkflowEdgeId.make(reservation.edge_id);
      const preallocatedChildRunId = FactoryRunId.make(reservation.child_run_id);
      if (reservation.status !== "pending")
        return {
          taskId,
          edgeId,
          childRunId: preallocatedChildRunId,
          deduplicated: true,
        } satisfies WorkflowSendTaskResult;

      const scopedStarterKey = `${encodeURIComponent(spec.projectId)}/${encodeURIComponent(spec.parentRunId)}/${encodeURIComponent(spec.dedupKey)}`;
      const started = yield* starter
        .startWorkflow({
          runId: preallocatedChildRunId,
          workflowName: spec.target.workflowName,
          version: spec.target.version,
          idempotencyKey: scopedStarterKey,
          input: spec.input,
          parentRunId: spec.parentRunId,
          projectId: spec.projectId,
        })
        .pipe(Effect.mapError(mapStarterError));

      const actualChildRunId = started.runId;
      if (started.version !== spec.target.version) {
        yield* cancelTask(actualChildRunId, "version_mismatch");
        return yield* new FactoryWorkflowCompError({
          reason: "version_mismatch",
          message: "Detached workflow did not honor the requested version.",
        });
      }
      const finalized = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql`
          UPDATE factory_workflow_detached_tasks SET child_run_id=${actualChildRunId}, status='running'
          WHERE task_id=${taskId} AND status='pending' RETURNING task_id
        `;
            if (updated.length === 0) {
              const [current] = yield* sql<{
                status: string;
                child_run_id: string;
              }>`SELECT status,child_run_id FROM factory_workflow_detached_tasks WHERE task_id=${taskId}`;
              return (
                current?.child_run_id === actualChildRunId &&
                (current.status === "running" || current.status === "completed")
              );
            }
            if (actualChildRunId !== preallocatedChildRunId)
              yield* sql`UPDATE factory_workflow_budgets SET run_id=${actualChildRunId} WHERE task_id=${taskId}`;
            return true;
          }),
        )
        .pipe(
          Effect.mapError((cause) => storeError("Failed finalizing detached Send Task", cause)),
        );
      if (!finalized) {
        yield* cancelTask(actualChildRunId, "cancelled_during_start");
        const exceeded = Option.getOrUndefined(
          yield* getBudget(preallocatedChildRunId),
        )?.exceededReason;
        if (exceeded) {
          return yield* new FactoryWorkflowCompError({
            reason: "budget_exceeded",
            message: budgetExceededMessage(exceeded),
          });
        }
        return yield* new FactoryWorkflowCompError({
          reason: "cancelled",
          message: "Detached workflow was cancelled during startup.",
        });
      }

      return {
        taskId,
        edgeId,
        childRunId: actualChildRunId,
        deduplicated: started.deduplicated,
      } satisfies WorkflowSendTaskResult;
    },
  );

  const cancelTask: WorkflowSendTask["Service"]["cancelTask"] = Effect.fn(
    "WorkflowSendTask.cancelTask",
  )(function* (runId, reason) {
    const stopped = yield* stopWorkflowChild(starter, runId, reason);
    const status = yield* recordTaskStop(sql, runId, reason, stopped);
    const cleaned = yield* resources.releaseRunResources(runId, reason);
    return { cancelled: status === "cancelled", releasedSlotIds: cleaned.releasedSlotIds };
  });

  const recordBudgetUsage: WorkflowSendTask["Service"]["recordBudgetUsage"] = Effect.fn(
    "WorkflowSendTask.recordBudgetUsage",
  )(function* (runId, delta) {
    if (
      (delta.turns !== undefined && (!Number.isSafeInteger(delta.turns) || delta.turns < 0)) ||
      (delta.durationMs !== undefined &&
        (!Number.isSafeInteger(delta.durationMs) || delta.durationMs < 0)) ||
      (delta.costUsd !== undefined && (!Number.isFinite(delta.costUsd) || delta.costUsd < 0))
    ) {
      return yield* new FactoryWorkflowCompError({
        reason: "invalid_input",
        message: "Budget usage deltas must be non-negative.",
      });
    }

    const nowMs = yield* Clock.currentTimeMillis;
    // S2-21: Atomic SQL increment inside a transaction so concurrent reports NEVER lose updates.
    const updatedRow = yield* sql
      .withTransaction(recordDetachedTurn(sql, runId, delta, nowMs))
      .pipe(Effect.mapError((cause) => storeError("Failed to update detached task budget", cause)));
    if (updatedRow === undefined) {
      return yield* new FactoryWorkflowCompError({
        reason: "not_found",
        message: `No detached task budget found for run "${runId}".`,
      });
    }

    const exceeded = updatedRow.exceeded_reason;
    if (exceeded !== null) {
      const reasonText = budgetExceededMessage(exceeded);
      yield* cancelTask(runId, reasonText);
      return yield* new FactoryWorkflowCompError({
        reason: "budget_exceeded",
        message: reasonText,
      });
    }

    return budgetRecordOfRow(updatedRow);
  });

  const getBudget: WorkflowSendTask["Service"]["getBudget"] = Effect.fn(
    "WorkflowSendTask.getBudget",
  )(function* (runId) {
    const [row] = yield* sql<BudgetRow>`
      SELECT run_id, task_id, project_id, max_turns, max_duration_ms, max_cost_usd,
             turns_used, duration_ms_used, cost_usd_used, exceeded_reason, updated_at_ms
      FROM factory_workflow_budgets
      WHERE run_id = ${runId}
    `.pipe(Effect.mapError((cause) => storeError("Failed to query detached task budget", cause)));
    return row === undefined ? Option.none() : Option.some(budgetRecordOfRow(row));
  });

  const getTaskByRunId: WorkflowSendTask["Service"]["getTaskByRunId"] = Effect.fn(
    "WorkflowSendTask.getTaskByRunId",
  )(function* (runId) {
    const [row] = yield* sql<DetachedTaskRow>`
      SELECT t.task_id, t.edge_id, t.parent_run_id, t.parent_step_id, t.project_id,
             t.parent_correlation_id, t.dedup_key, t.child_run_id, t.target_workflow_name,
             t.target_version, t.cancellation_policy, t.status, t.error_message,
             t.started_at_ms, t.ended_at_ms,
             b.max_turns, b.max_duration_ms, b.max_cost_usd, b.exceeded_reason
      FROM factory_workflow_detached_tasks t
      LEFT JOIN factory_workflow_budgets b ON b.run_id = t.child_run_id
      WHERE t.child_run_id = ${runId}
    `.pipe(Effect.mapError((cause) => storeError("Failed to read detached task", cause)));
    return row === undefined ? Option.none() : Option.some(taskOfRow(row));
  });

  const listTasksForParent: WorkflowSendTask["Service"]["listTasksForParent"] = Effect.fn(
    "WorkflowSendTask.listTasksForParent",
  )(function* (parentRunId) {
    const rows = yield* sql<DetachedTaskRow>`
      SELECT t.task_id, t.edge_id, t.parent_run_id, t.parent_step_id, t.project_id,
             t.parent_correlation_id, t.dedup_key, t.child_run_id, t.target_workflow_name,
             t.target_version, t.cancellation_policy, t.status, t.error_message,
             t.started_at_ms, t.ended_at_ms,
             b.max_turns, b.max_duration_ms, b.max_cost_usd, b.exceeded_reason
      FROM factory_workflow_detached_tasks t
      LEFT JOIN factory_workflow_budgets b ON b.run_id = t.child_run_id
      WHERE t.parent_run_id = ${parentRunId}
      ORDER BY t.started_at_ms ASC, t.task_id ASC
    `.pipe(Effect.mapError((cause) => storeError("Failed to list detached tasks", cause)));
    return rows.map(taskOfRow);
  });

  const completeTask: WorkflowSendTask["Service"]["completeTask"] = Effect.fn(
    "WorkflowSendTask.completeTask",
  )(function* (runId) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE factory_workflow_detached_tasks
      SET status = 'completed',
          ended_at_ms = COALESCE(ended_at_ms, ${nowMs})
      WHERE child_run_id = ${runId} AND status IN ('pending', 'running')
    `.pipe(Effect.mapError((cause) => storeError("Failed to complete detached task", cause)));
    yield* resources.releaseRunResources(runId, "task_completed");
  });

  const handleParentCancelled: WorkflowSendTask["Service"]["handleParentCancelled"] = Effect.fn(
    "WorkflowSendTask.handleParentCancelled",
  )(function* (parentRunId, reason) {
    const tasks = yield* listTasksForParent(parentRunId);
    const cancelledRunIds: Array<FactoryRunId> = [];
    const preservedIndependentRunIds: Array<FactoryRunId> = [];
    const releasedSlotIds: Array<SlotId> = [];
    let stopFailure: FactoryWorkflowCompError | undefined;

    for (const task of tasks) {
      let needsStop = task.status === "pending" || task.status === "running";
      if (task.cancellationPolicy === "independent") {
        if (needsStop) preservedIndependentRunIds.push(task.childRunId);
        continue;
      }
      // A budget failure is recorded before the starter confirms the stop.
      if (task.status === "failed" || task.status === "timed_out") {
        const run = yield* starter
          .getRunStatus(task.childRunId)
          .pipe(Effect.mapError(mapStarterError));
        if (Option.isNone(run)) continue;
        if (run.value.status === "pending" || run.value.status === "running") {
          if (task.exceededReason === null) continue;
          needsStop = true;
        }
      }
      const stopped = needsStop
        ? yield* Effect.result(cancelTask(task.childRunId, reason))
        : yield* Effect.result(resources.releaseRunResources(task.childRunId, reason));
      if (stopped._tag === "Failure") {
        stopFailure ??= stopped.failure;
        continue;
      }
      const result = stopped.success;
      if ("cancelled" in result && result.cancelled) cancelledRunIds.push(task.childRunId);
      releasedSlotIds.push(...result.releasedSlotIds);
    }

    if (stopFailure) return yield* stopFailure;
    return {
      cancelledRunIds,
      preservedIndependentRunIds,
      releasedSlotIds,
    };
  });

  return WorkflowSendTask.of({
    sendTask,
    recordBudgetUsage,
    getBudget,
    getTaskByRunId,
    listTasksForParent,
    completeTask,
    handleParentCancelled,
    cancelTask,
  });
});

export const layer = Layer.effect(WorkflowSendTask, makeWith());
export const layerWith = (options: WorkflowSendTaskOptions) =>
  Layer.effect(WorkflowSendTask, makeWith(options));

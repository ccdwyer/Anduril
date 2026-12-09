import {
  DetachedTaskId,
  FactoryRunId,
  FactoryWorkflowCompError,
  PositiveInt,
  WorkflowEdgeId,
  type DetachedCancellationPolicy,
  type FactoryStepId,
  type ProjectId,
  type SlotId,
  type WorkflowBudget,
  type WorkflowCompositionNodeStatus,
  type WorkflowSendTaskSpec,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { WorkflowSendTaskResult } from "../c2/ports/WorkflowCompositionPort.ts";
import { WorkflowStarterPort, type WorkflowStarterError } from "../c2/ports/WorkflowStarterPort.ts";
import { WorkflowResourceManager } from "./WorkflowResourceManager.ts";

export type BudgetExceededReason = "max_turns" | "max_duration_ms" | "max_cost_usd";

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

/**
 * C2-10 detached `Send Task` primitive (`UNIQUE(dedup_key)` idempotency, independent budgets,
 * and `independent` vs `cancel_with_parent` cancellation policies).
 */
export class WorkflowSendTask extends Context.Service<
  WorkflowSendTask,
  {
    readonly sendTask: (
      spec: WorkflowSendTaskSpec,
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
    ) => Effect.Effect<ReadonlyArray<SlotId>, FactoryWorkflowCompError>;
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
  readonly max_turns: number | null;
  readonly max_duration_ms: number | null;
  readonly max_cost_usd: number | null;
}

interface BudgetRow {
  readonly run_id: string;
  readonly task_id: string;
  readonly project_id: string;
  readonly max_turns: number | null;
  readonly max_duration_ms: number | null;
  readonly max_cost_usd: number | null;
  readonly turns_used: number;
  readonly duration_ms_used: number;
  readonly cost_usd_used: number;
  readonly exceeded_reason: BudgetExceededReason | null;
  readonly updated_at_ms: number;
}

const mapStarterError = (error: WorkflowStarterError): FactoryWorkflowCompError => {
  switch (error.reason) {
    case "version_mismatch":
      return new FactoryWorkflowCompError({ reason: "version_mismatch", message: error.message });
    case "timeout":
      return new FactoryWorkflowCompError({ reason: "timeout", message: error.message });
    case "cancelled":
      return new FactoryWorkflowCompError({ reason: "cancelled", message: error.message });
    case "not_found":
      return new FactoryWorkflowCompError({ reason: "not_found", message: error.message });
    case "invalid_input":
      return new FactoryWorkflowCompError({ reason: "invalid_input", message: error.message });
    case "engine":
      return new FactoryWorkflowCompError({ reason: "store", message: error.message });
  }
};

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

const encodeUnknownJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const starter = yield* WorkflowStarterPort;
  const resources = yield* WorkflowResourceManager;

  let seq = 0;

  const findExistingByDedupKey = (dedupKey: string) =>
    sql<{
      readonly task_id: string;
      readonly edge_id: string;
      readonly child_run_id: string;
    }>`
      SELECT task_id, edge_id, child_run_id
      FROM factory_workflow_detached_tasks
      WHERE dedup_key = ${dedupKey}
    `.pipe(
      Effect.map(([row]) => row),
      Effect.mapError((cause) => storeError("Failed to look up detached task by dedup_key", cause)),
    );

  const sendTask: WorkflowSendTask["Service"]["sendTask"] = Effect.fn("WorkflowSendTask.sendTask")(
    function* (spec) {
      if (spec.dedupKey.trim().length === 0 || spec.correlationId.trim().length === 0) {
        return yield* new FactoryWorkflowCompError({
          reason: "invalid_input",
          message: "Send Task requires non-empty dedupKey and correlationId.",
        });
      }
      if (spec.budget.maxCostUsd !== undefined && spec.budget.maxCostUsd < 0) {
        return yield* new FactoryWorkflowCompError({
          reason: "invalid_input",
          message: `Send Task maxCostUsd must be non-negative, got ${spec.budget.maxCostUsd}.`,
        });
      }

      // Fast-path dedup check: resending the same dedupKey returns existing childRunId and starts NOTHING.
      const existingBeforeStart = yield* findExistingByDedupKey(spec.dedupKey);
      if (existingBeforeStart !== undefined) {
        return {
          taskId: DetachedTaskId.make(existingBeforeStart.task_id),
          edgeId: WorkflowEdgeId.make(existingBeforeStart.edge_id),
          childRunId: FactoryRunId.make(existingBeforeStart.child_run_id),
          deduplicated: true,
        } satisfies WorkflowSendTaskResult;
      }

      const startedAtMs = yield* Clock.currentTimeMillis;
      const started = yield* starter
        .startWorkflow({
          workflowName: spec.target.workflowName,
          version: spec.target.version,
          idempotencyKey: spec.dedupKey,
          input: spec.input,
          parentRunId: spec.parentRunId,
          projectId: spec.projectId,
        })
        .pipe(Effect.mapError(mapStarterError));

      const taskId = DetachedTaskId.make(`detached-task:${++seq}`);
      const edgeId = WorkflowEdgeId.make(`send-edge:${seq}`);

      const encodedInputJson = yield* encodeUnknownJsonString(spec.input).pipe(
        Effect.mapError(
          (err) =>
            new FactoryWorkflowCompError({
              reason: "invalid_input",
              message: `Failed to serialize Send Task input JSON: ${String(err)}`,
            }),
        ),
      );

      // Commit detached task + independent budget atomically, honoring UNIQUE(dedup_key) on concurrent races.
      const persisted = yield* sql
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
                ${spec.correlationId}, ${spec.dedupKey}, ${started.runId},
                ${spec.target.workflowName}, ${started.version}, ${encodedInputJson},
                ${spec.cancellationPolicy}, 'running', NULL, ${startedAtMs}, NULL
              )
              ON CONFLICT (dedup_key) DO NOTHING
              RETURNING task_id
            `;

            if (inserted.length === 0) {
              const [raced] = yield* sql<{
                readonly task_id: string;
                readonly edge_id: string;
                readonly child_run_id: string;
              }>`
                SELECT task_id, edge_id, child_run_id
                FROM factory_workflow_detached_tasks
                WHERE dedup_key = ${spec.dedupKey}
              `;
              return {
                taskId: DetachedTaskId.make(raced!.task_id),
                edgeId: WorkflowEdgeId.make(raced!.edge_id),
                childRunId: FactoryRunId.make(raced!.child_run_id),
                deduplicated: true,
              } satisfies WorkflowSendTaskResult;
            }

            yield* sql`
              INSERT INTO factory_workflow_budgets (
                run_id, task_id, project_id, max_turns, max_duration_ms, max_cost_usd,
                turns_used, duration_ms_used, cost_usd_used, exceeded_reason, updated_at_ms
              ) VALUES (
                ${started.runId}, ${taskId}, ${spec.projectId},
                ${spec.budget.maxTurns ?? null}, ${spec.budget.maxDurationMs ?? null},
                ${spec.budget.maxCostUsd ?? null}, 0, 0, 0, NULL, ${startedAtMs}
              )
            `;

            return {
              taskId,
              edgeId,
              childRunId: started.runId,
              deduplicated: started.deduplicated,
            } satisfies WorkflowSendTaskResult;
          }),
        )
        .pipe(
          Effect.mapError((cause) => storeError("Failed to persist detached Send Task", cause)),
        );

      return persisted;
    },
  );

  const cancelTask: WorkflowSendTask["Service"]["cancelTask"] = Effect.fn(
    "WorkflowSendTask.cancelTask",
  )(function* (runId, reason) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* starter.cancelRun(runId, reason).pipe(Effect.ignore);
    yield* sql`
      UPDATE factory_workflow_detached_tasks
      SET status = 'cancelled',
          error_message = COALESCE(error_message, ${reason}),
          ended_at_ms = COALESCE(ended_at_ms, ${nowMs})
      WHERE child_run_id = ${runId} AND status IN ('pending', 'running')
    `.pipe(Effect.mapError((cause) => storeError("Failed to cancel detached task", cause)));
    const cleaned = yield* resources.releaseRunResources(runId, reason);
    return cleaned.releasedSlotIds;
  });

  const recordBudgetUsage: WorkflowSendTask["Service"]["recordBudgetUsage"] = Effect.fn(
    "WorkflowSendTask.recordBudgetUsage",
  )(function* (runId, delta) {
    if (
      (delta.turns !== undefined && delta.turns < 0) ||
      (delta.durationMs !== undefined && delta.durationMs < 0) ||
      (delta.costUsd !== undefined && delta.costUsd < 0)
    ) {
      return yield* new FactoryWorkflowCompError({
        reason: "invalid_input",
        message: "Budget usage deltas must be non-negative.",
      });
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const [row] = yield* sql<BudgetRow>`
      SELECT run_id, task_id, project_id, max_turns, max_duration_ms, max_cost_usd,
             turns_used, duration_ms_used, cost_usd_used, exceeded_reason, updated_at_ms
      FROM factory_workflow_budgets
      WHERE run_id = ${runId}
    `.pipe(Effect.mapError((cause) => storeError("Failed to read detached task budget", cause)));

    if (row === undefined) {
      return yield* new FactoryWorkflowCompError({
        reason: "not_found",
        message: `No detached task budget found for run "${runId}".`,
      });
    }

    const nextTurns = row.turns_used + (delta.turns ?? 0);
    const nextDurationMs = row.duration_ms_used + (delta.durationMs ?? 0);
    const nextCostUsd = row.cost_usd_used + (delta.costUsd ?? 0);

    let exceeded: BudgetExceededReason | null = row.exceeded_reason;
    if (exceeded === null) {
      if (row.max_turns !== null && nextTurns > row.max_turns) {
        exceeded = "max_turns";
      } else if (row.max_duration_ms !== null && nextDurationMs > row.max_duration_ms) {
        exceeded = "max_duration_ms";
      } else if (row.max_cost_usd !== null && nextCostUsd > row.max_cost_usd) {
        exceeded = "max_cost_usd";
      }
    }

    yield* sql`
      UPDATE factory_workflow_budgets
      SET turns_used = ${nextTurns},
          duration_ms_used = ${nextDurationMs},
          cost_usd_used = ${nextCostUsd},
          exceeded_reason = ${exceeded},
          updated_at_ms = ${nowMs}
      WHERE run_id = ${runId}
    `.pipe(Effect.mapError((cause) => storeError("Failed to update detached task budget", cause)));

    if (exceeded !== null) {
      const reasonText = `Detached task budget exceeded (${exceeded}).`;
      const nextStatus: WorkflowCompositionNodeStatus =
        exceeded === "max_duration_ms" ? "timed_out" : "failed";
      yield* starter.cancelRun(runId, reasonText).pipe(Effect.ignore);
      yield* sql`
        UPDATE factory_workflow_detached_tasks
        SET status = ${nextStatus},
            error_message = COALESCE(error_message, ${reasonText}),
            ended_at_ms = COALESCE(ended_at_ms, ${nowMs})
        WHERE child_run_id = ${runId} AND status IN ('pending', 'running')
      `.pipe(Effect.mapError((cause) => storeError("Failed to mark budget-exceeded task", cause)));
      yield* resources.releaseRunResources(runId, reasonText).pipe(Effect.ignore);
      return yield* new FactoryWorkflowCompError({
        reason: "budget_exceeded",
        message: reasonText,
      });
    }

    return {
      runId: FactoryRunId.make(row.run_id),
      taskId: DetachedTaskId.make(row.task_id),
      projectId: row.project_id as ProjectId,
      budget: budgetFromColumns(row),
      turnsUsed: nextTurns,
      durationMsUsed: nextDurationMs,
      costUsdUsed: nextCostUsd,
      exceededReason: null,
      updatedAtMs: nowMs,
    };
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
             b.max_turns, b.max_duration_ms, b.max_cost_usd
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
             b.max_turns, b.max_duration_ms, b.max_cost_usd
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
    yield* resources.releaseRunResources(runId, "task_completed").pipe(Effect.ignore);
  });

  const handleParentCancelled: WorkflowSendTask["Service"]["handleParentCancelled"] = Effect.fn(
    "WorkflowSendTask.handleParentCancelled",
  )(function* (parentRunId, reason) {
    const tasks = yield* listTasksForParent(parentRunId);
    const cancelledRunIds: Array<FactoryRunId> = [];
    const preservedIndependentRunIds: Array<FactoryRunId> = [];
    const releasedSlotIds: Array<SlotId> = [];

    for (const task of tasks) {
      if (task.status !== "pending" && task.status !== "running") continue;
      if (task.cancellationPolicy === "independent") {
        preservedIndependentRunIds.push(task.childRunId);
        continue;
      }
      const slots = yield* cancelTask(task.childRunId, reason);
      cancelledRunIds.push(task.childRunId);
      releasedSlotIds.push(...slots);
    }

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

export const layer = Layer.effect(WorkflowSendTask, make);

// @effect-diagnostics-next-line nodeBuiltinImport:off -- Collision-free UUIDs for durable detached task and edge identifiers across restarts.
import * as NodeCrypto from "node:crypto";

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
  type WorkflowPin,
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

const DEFAULT_MAX_DETACHED_DEPTH = 8;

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

const makeWith = Effect.fn("WorkflowSendTask.makeWith")(function* (
  options: WorkflowSendTaskOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const starter = yield* WorkflowStarterPort;
  const resources = yield* WorkflowResourceManager;

  const maxDepth = Math.max(1, Math.trunc(options.maxDepth ?? DEFAULT_MAX_DETACHED_DEPTH));
  const allowedPins =
    options.allowedWorkflows !== undefined
      ? new Set(options.allowedWorkflows.map((pin) => `${pin.workflowName}@v${pin.version}`))
      : null;

  const inspectAncestry = Effect.fn("WorkflowSendTask.inspectAncestry")(function* (
    spec: WorkflowSendTaskInput,
  ) {
    const ancestorKeys = new Set<string>(
      (spec.ancestors ?? []).map((pin) => `${pin.workflowName}@v${pin.version}`),
    );
    let cursorRunId: FactoryRunId | null = spec.parentRunId;
    const visitedRuns = new Set<string>();
    let walkedDepth = 0;

    while (cursorRunId !== null && !visitedRuns.has(cursorRunId) && walkedDepth <= maxDepth + 2) {
      visitedRuns.add(cursorRunId);

      const statusOpt = yield* starter
        .getRunStatus(cursorRunId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(statusOpt)) {
        ancestorKeys.add(`${statusOpt.value.workflowName}@v${statusOpt.value.version}`);
      }

      const taskParentRows = yield* sql<{
        readonly parent_run_id: string;
        readonly target_workflow_name: string;
        readonly target_version: number;
      }>`
        SELECT parent_run_id, target_workflow_name, target_version
        FROM factory_workflow_detached_tasks
        WHERE child_run_id = ${cursorRunId}
        LIMIT 1
      `.pipe(
        Effect.mapError((cause) => storeError("Failed walking detached task ancestry", cause)),
      );

      if (taskParentRows[0] !== undefined) {
        ancestorKeys.add(
          `${taskParentRows[0].target_workflow_name}@v${taskParentRows[0].target_version}`,
        );
        walkedDepth += 1;
        cursorRunId = FactoryRunId.make(taskParentRows[0].parent_run_id);
        continue;
      }

      const callParentRows = yield* sql<{
        readonly parent_run_id: string;
        readonly child_workflow_name: string;
        readonly child_version: number;
      }>`
        SELECT parent_run_id, child_workflow_name, child_version
        FROM factory_workflow_calls
        WHERE child_run_id = ${cursorRunId}
        LIMIT 1
      `.pipe(Effect.mapError((cause) => storeError("Failed walking call ancestry", cause)));

      if (callParentRows[0] !== undefined) {
        ancestorKeys.add(
          `${callParentRows[0].child_workflow_name}@v${callParentRows[0].child_version}`,
        );
        walkedDepth += 1;
        cursorRunId = FactoryRunId.make(callParentRows[0].parent_run_id);
        continue;
      }

      cursorRunId = null;
    }

    return {
      depth: Math.max(spec.depth ?? 0, walkedDepth),
      ancestorKeys,
    };
  });

  const findExistingByScopedDedupKey = (
    projectId: ProjectId,
    parentRunId: FactoryRunId,
    dedupKey: string,
  ) =>
    sql<{
      readonly task_id: string;
      readonly edge_id: string;
      readonly child_run_id: string;
      readonly status: WorkflowCompositionNodeStatus;
    }>`
      SELECT task_id, edge_id, child_run_id, status
      FROM factory_workflow_detached_tasks
      WHERE project_id = ${projectId}
        AND parent_run_id = ${parentRunId}
        AND dedup_key = ${dedupKey}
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

      const targetPinKey = `${spec.target.workflowName}@v${spec.target.version}`;
      if (allowedPins !== null && !allowedPins.has(targetPinKey)) {
        return yield* new FactoryWorkflowCompError({
          reason: "not_found",
          message: `Detached target workflow contract "${targetPinKey}" is not registered.`,
        });
      }

      // S2-22: Enforce depth limit and ancestor cycle detection before starting any detached task.
      const { depth, ancestorKeys } = yield* inspectAncestry(spec);
      if (ancestorKeys.has(targetPinKey)) {
        return yield* new FactoryWorkflowCompError({
          reason: "invalid_input",
          message: `Workflow composition cycle detected: "${targetPinKey}" is already an active ancestor of run "${spec.parentRunId}".`,
        });
      }
      if (depth >= maxDepth) {
        return yield* new FactoryWorkflowCompError({
          reason: "invalid_input",
          message: `Workflow composition max depth (${maxDepth}) exceeded at "${targetPinKey}" (current depth: ${depth}).`,
        });
      }

      // Fast-path scoped dedup check: resending the same (projectId, parentRunId, dedupKey) returns
      // existing childRunId and starts NOTHING once already started (`status !== 'pending'`).
      // R2-S2-16: If an existing row is still `'pending'` (process crashed after reserving the row
      // before `startWorkflow` succeeded), recover by starting the child instead of returning fake dedup!
      const existingBeforeStart = yield* findExistingByScopedDedupKey(
        spec.projectId,
        spec.parentRunId,
        spec.dedupKey,
      );
      let taskId: DetachedTaskId;
      let edgeId: WorkflowEdgeId;
      let preallocatedChildRunId: FactoryRunId;

      if (existingBeforeStart !== undefined) {
        if (existingBeforeStart.status !== "pending") {
          return {
            taskId: DetachedTaskId.make(existingBeforeStart.task_id),
            edgeId: WorkflowEdgeId.make(existingBeforeStart.edge_id),
            childRunId: FactoryRunId.make(existingBeforeStart.child_run_id),
            deduplicated: true,
          } satisfies WorkflowSendTaskResult;
        }
        taskId = DetachedTaskId.make(existingBeforeStart.task_id);
        edgeId = WorkflowEdgeId.make(existingBeforeStart.edge_id);
        preallocatedChildRunId = FactoryRunId.make(existingBeforeStart.child_run_id);
      } else {
        const encodedInputJson = yield* encodeUnknownJsonString(spec.input).pipe(
          Effect.mapError(
            (err) =>
              new FactoryWorkflowCompError({
                reason: "invalid_input",
                message: `Failed to serialize Send Task input JSON: ${String(err)}`,
              }),
          ),
        );

        const startedAtMs = yield* Clock.currentTimeMillis;
        taskId = DetachedTaskId.make(`detached-task:${NodeCrypto.randomUUID()}`);
        edgeId = WorkflowEdgeId.make(`send-edge:${NodeCrypto.randomUUID()}`);
        preallocatedChildRunId = FactoryRunId.make(`detached-run:${NodeCrypto.randomUUID()}`);

        // S2-10 & S2-21: Reserve detached task + budget rows atomically FIRST under UNIQUE(project_id, parent_run_id, dedup_key)
        // so a failed insert NEVER orphans a started child run.
        const reservation = yield* sql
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

              if (inserted.length === 0) {
                const [raced] = yield* sql<{
                  readonly task_id: string;
                  readonly edge_id: string;
                  readonly child_run_id: string;
                  readonly status: WorkflowCompositionNodeStatus;
                }>`
                  SELECT task_id, edge_id, child_run_id, status
                  FROM factory_workflow_detached_tasks
                  WHERE project_id = ${spec.projectId}
                    AND parent_run_id = ${spec.parentRunId}
                    AND dedup_key = ${spec.dedupKey}
                `;
                if (raced!.status === "pending") {
                  return {
                    _tag: "PendingRecovery" as const,
                    taskId: DetachedTaskId.make(raced!.task_id),
                    edgeId: WorkflowEdgeId.make(raced!.edge_id),
                    childRunId: FactoryRunId.make(raced!.child_run_id),
                  };
                }
                return {
                  _tag: "Existing" as const,
                  result: {
                    taskId: DetachedTaskId.make(raced!.task_id),
                    edgeId: WorkflowEdgeId.make(raced!.edge_id),
                    childRunId: FactoryRunId.make(raced!.child_run_id),
                    deduplicated: true,
                  } satisfies WorkflowSendTaskResult,
                };
              }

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

              return { _tag: "Reserved" as const };
            }),
          )
          .pipe(
            Effect.mapError((cause) => storeError("Failed to reserve detached Send Task", cause)),
          );

        if (reservation._tag === "Existing") {
          return reservation.result;
        }
        if (reservation._tag === "PendingRecovery") {
          taskId = reservation.taskId;
          edgeId = reservation.edgeId;
          preallocatedChildRunId = reservation.childRunId;
        }
      }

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
        .pipe(
          Effect.mapError(mapStarterError),
          Effect.tapError((err) =>
            sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                    DELETE FROM factory_workflow_budgets WHERE task_id = ${taskId}
                  `;
                  yield* sql`
                    DELETE FROM factory_workflow_detached_tasks WHERE task_id = ${taskId}
                  `;
                }),
              )
              .pipe(Effect.ignore, Effect.as(err)),
          ),
        );

      const actualChildRunId = started.runId;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE factory_workflow_detached_tasks
              SET child_run_id = ${actualChildRunId},
                  target_version = ${started.version},
                  status = 'running'
              WHERE task_id = ${taskId} AND status = 'pending'
            `;
            if (actualChildRunId !== preallocatedChildRunId) {
              yield* sql`
                UPDATE factory_workflow_budgets
                SET run_id = ${actualChildRunId}
                WHERE task_id = ${taskId}
              `;
            }
          }),
        )
        .pipe(
          Effect.mapError((cause) => storeError("Failed finalizing detached Send Task", cause)),
        );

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
    const deltaTurns = delta.turns ?? 0;
    const deltaDurationMs = delta.durationMs ?? 0;
    const deltaCostUsd = delta.costUsd ?? 0;
    const isCompError = Schema.is(FactoryWorkflowCompError);

    // S2-21: Atomic SQL increment inside a transaction so concurrent reports NEVER lose updates.
    const updatedRow = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<BudgetRow>`
            UPDATE factory_workflow_budgets
            SET turns_used = turns_used + ${deltaTurns},
                duration_ms_used = duration_ms_used + ${deltaDurationMs},
                cost_usd_used = cost_usd_used + ${deltaCostUsd},
                updated_at_ms = ${nowMs}
            WHERE run_id = ${runId}
            RETURNING run_id, task_id, project_id, max_turns, max_duration_ms, max_cost_usd,
                      turns_used, duration_ms_used, cost_usd_used, exceeded_reason, updated_at_ms
          `;

          if (row === undefined) {
            return yield* new FactoryWorkflowCompError({
              reason: "not_found",
              message: `No detached task budget found for run "${runId}".`,
            });
          }

          let exceeded: BudgetExceededReason | null = row.exceeded_reason;
          if (exceeded === null) {
            if (row.max_turns !== null && row.turns_used > row.max_turns) {
              exceeded = "max_turns";
            } else if (row.max_duration_ms !== null && row.duration_ms_used > row.max_duration_ms) {
              exceeded = "max_duration_ms";
            } else if (row.max_cost_usd !== null && row.cost_usd_used > row.max_cost_usd) {
              exceeded = "max_cost_usd";
            }
            if (exceeded !== null) {
              yield* sql`
                UPDATE factory_workflow_budgets
                SET exceeded_reason = ${exceeded}, updated_at_ms = ${nowMs}
                WHERE run_id = ${runId} AND exceeded_reason IS NULL
              `;
            }
          }

          return {
            ...row,
            exceeded_reason: exceeded,
          } satisfies BudgetRow;
        }),
      )
      .pipe(
        Effect.catchIf(
          (err): err is Exclude<typeof err, FactoryWorkflowCompError> => !isCompError(err),
          (cause) => Effect.fail(storeError("Failed to update detached task budget", cause)),
        ),
      );

    const exceeded = updatedRow.exceeded_reason;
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

export const layer = Layer.effect(WorkflowSendTask, makeWith());
export const layerWith = (options: WorkflowSendTaskOptions) =>
  Layer.effect(WorkflowSendTask, makeWith(options));

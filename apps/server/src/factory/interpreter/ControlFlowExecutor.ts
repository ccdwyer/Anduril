import { selectBranchTarget } from "./BranchRouting.ts";
export { evaluateBranchExpression } from "./BranchRouting.ts";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type FactoryRequestId,
  type FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  FactoryAuthoringError,
  type TrustedActionDescriptor,
  type WorkflowDefinitionV1,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowNodeId,
  type WorkflowNodeKind,
} from "@t3tools/contracts/factoryAuthoring";
import type { SlotId } from "@t3tools/contracts/factoryFleet";
import type {
  SteeringAuthorId,
  SteeringDecisionBinding,
  SteeringDecisionId,
} from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import {
  MAX_FANOUT_BRANCHES,
  MAX_FANOUT_CONCURRENCY,
} from "../authoring/validator/WorkflowValidator.ts";
import { WorkflowCompositionPort } from "../workflows/WorkflowCompositionPort.ts";
import { TrustedActionRegistryPort } from "../authoring/registry/TrustedActionRegistryPort.ts";
import type { InterpretedRunStatus } from "./WorkflowInterpreterPort.ts";
import {
  StepGovernance,
  type StepBudgetExceededEvent,
  type WorkerCapabilityProfile,
} from "./StepGovernance.ts";

/** A step failure that a resume would replay unchanged. The run fails instead of retrying. */
export class StepFailed extends FactoryAuthoringError.extend<StepFailed>("StepFailed")({}) {}
const isStepFailed = Schema.is(StepFailed);

/** The step did not run and a person can start it again. The run stays `running` at this step. */
export class StepPaused extends FactoryAuthoringError.extend<StepPaused>("StepPaused")({}) {}
const isStepPaused = Schema.is(StepPaused);
// `running` as a stop means a paused step. Neither pause is a failure.
const isPause = (status: InterpretedRunStatus) =>
  status === "waiting_approval" || status === "running";
// An ended sibling is final. A paused step comes before an approval, so nobody can approve
// while a check beside it has not run.
const stopRank = (status: InterpretedRunStatus) =>
  status === "waiting_approval" ? 0 : status === "running" ? 1 : 2;

export interface StepHandlerResult {
  readonly output: Schema.Json;
  readonly turnsUsed?: number;
  readonly durationMs?: number;
  readonly costUsd?: number;
}

export type StepHandler = (context: {
  readonly runId: FactoryRunId;
  readonly requestId?: FactoryRequestId;
  readonly definition: WorkflowDefinitionV1;
  readonly node: Extract<WorkflowGraphNode, { readonly kind: "step" }>;
  readonly pinnedTemplateVersion: number | null;
  readonly input: Schema.Json;
  readonly outputs: Readonly<Record<string, Schema.Json>>;
}) => Effect.Effect<StepHandlerResult, FactoryAuthoringError>;

export type TrustedActionHandler = (context: {
  readonly requestId?: FactoryRequestId;
  readonly writeLocalReceipt?: (
    verify: Effect.Effect<void, FactoryAuthoringError>,
    result?: StepHandlerResult,
  ) => Effect.Effect<void, FactoryAuthoringError>;
  readonly runId: FactoryRunId;
  readonly definition: WorkflowDefinitionV1;
  readonly node: Extract<WorkflowGraphNode, { readonly kind: "trusted_action" }>;
  readonly descriptor: TrustedActionDescriptor;
  readonly input: Schema.Json;
  readonly outputs: Readonly<Record<string, Schema.Json>>;
}) => Effect.Effect<StepHandlerResult, FactoryAuthoringError>;

/** Runs before a trusted action is looked up. Fails with `StepPaused` or `StepFailed` to stop there. */
export type BeforeTrustedAction = (context: {
  readonly runId: FactoryRunId;
  readonly projectId: string;
  readonly nodeId: WorkflowNodeId;
}) => Effect.Effect<void, FactoryAuthoringError>;

export interface ExecutionNodeTrace {
  readonly nodeId: WorkflowNodeId;
  readonly nodeKind: WorkflowNodeKind;
  readonly status: "completed" | "waiting_approval" | "paused" | "budget_exceeded" | "failed";
  readonly detail: string;
  readonly recordedAtMs: number;
}

export type FanOutBranchCursors = Readonly<
  Record<string, Readonly<Record<string, WorkflowNodeId | null>>>
>;

export interface NodeCheckpointSnapshot {
  readonly currentNodeId: WorkflowNodeId | null;
  readonly completedNodeIds: ReadonlyArray<WorkflowNodeId>;
  readonly outputs: Readonly<Record<string, Schema.Json>>;
  readonly fanOutCursors: FanOutBranchCursors;
  readonly activeFanOutNodeId: WorkflowNodeId | null;
}

export interface ExecuteGraphInput {
  readonly runId: FactoryRunId;
  readonly definition: WorkflowDefinitionV1;
  readonly input: Schema.Json;
  readonly startNodeId?: WorkflowNodeId;
  readonly initialCompletedNodeIds?: ReadonlyArray<WorkflowNodeId>;
  readonly initialOutputs?: Readonly<Record<string, Schema.Json>>;
  readonly initialFanOutCursors?: FanOutBranchCursors;
  readonly onNodeCheckpoint?: (
    snapshot: NodeCheckpointSnapshot,
  ) => Effect.Effect<void, FactoryAuthoringError>;
  readonly workerProfile?: WorkerCapabilityProfile;
  readonly activeSlotId?: SlotId | null;
  readonly requestId?: FactoryRequestId;
  readonly approvalOwner?: SteeringAuthorId;
  readonly approvalBinding?: SteeringDecisionBinding;
  readonly stepHandler?: StepHandler;
  readonly trustedActionHandler?: TrustedActionHandler;
  readonly beforeTrustedAction?: BeforeTrustedAction;
}

export interface ExecuteGraphResult {
  readonly status: InterpretedRunStatus;
  readonly currentNodeId: WorkflowNodeId | null;
  readonly completedNodeIds: ReadonlyArray<WorkflowNodeId>;
  readonly outputs: Readonly<Record<string, Schema.Json>>;
  readonly fanOutCursors: FanOutBranchCursors;
  readonly activeFanOutNodeId: WorkflowNodeId | null;
  readonly traces: ReadonlyArray<ExecutionNodeTrace>;
  readonly pendingDecisionId: SteeringDecisionId | null;
  readonly budgetExceededEvent: StepBudgetExceededEvent | null;
  readonly peakFanOutConcurrency: number;
  readonly failureReason: string | null;
}

/**
 * D-5 service: executes all 8 declarative workflow node kinds (`step`, `call`, `send_task`,
 * `branch`, `fanout`, `join`, `approval_gate`, `trusted_action`) with C2 composition delegation,
 * B1 approval gates, D-6 capability/budget governance, and pre-execution SHA-256 re-verification
 * of trusted actions.
 */
export class ControlFlowExecutor extends Context.Service<
  ControlFlowExecutor,
  {
    readonly executeGraph: (
      input: ExecuteGraphInput,
    ) => Effect.Effect<ExecuteGraphResult, FactoryAuthoringError>;
  }
>()("t3/factory/interpreter/ControlFlowExecutor") {}

const storeError = (message: string, cause: unknown): FactoryAuthoringError =>
  new FactoryAuthoringError({
    reason: "store",
    message: `${message}: ${String(cause)}`,
  });

const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeLocalResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      output: Schema.Json,
      turnsUsed: Schema.Number,
      durationMs: Schema.Number,
      costUsd: Schema.Number,
    }),
  ),
);

const defaultStepHandler: StepHandler = Effect.fn("ControlFlowExecutor.defaultStepHandler")(
  ({ definition, node }) =>
    Effect.fail(
      new FactoryAuthoringError({
        reason: "unimplemented",
        message: `No step executor configured for workflow "${definition.workflowId}" node "${node.nodeId}". Provide an explicit stepHandler.`,
      }),
    ),
);

const defaultTrustedActionHandler: TrustedActionHandler = Effect.fn(
  "ControlFlowExecutor.defaultTrustedActionHandler",
)(({ node, descriptor }) =>
  Effect.fail(
    new FactoryAuthoringError({
      reason: "unimplemented",
      message: `No trusted action executor configured for action "${descriptor.actionId}@v${descriptor.version}" at node "${node.nodeId}". Provide an explicit trustedActionHandler.`,
    }),
  ),
);

const makeControlFlowExecutor = Effect.gen(function* () {
  const governance = yield* StepGovernance;
  const compositionOpt = yield* Effect.serviceOption(WorkflowCompositionPort);
  const trustedRegistryOpt = yield* Effect.serviceOption(TrustedActionRegistryPort);
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);

  const persistFanOutJoin = Effect.fn("ControlFlowExecutor.persistFanOutJoin")(function* (row: {
    readonly runId: FactoryRunId;
    readonly fanOutNodeId: WorkflowNodeId;
    readonly joinNodeId: WorkflowNodeId;
    readonly maxBranches: number;
    readonly maxConcurrency: number;
    readonly joinPolicy: "all" | "fail_fast";
    readonly branchStates: Readonly<Record<string, unknown>>;
    readonly status: "running" | "completed" | "failed";
    readonly startedAtMs: number;
    readonly completedAtMs: number | null;
  }) {
    if (Option.isNone(sqlOpt)) return;
    const sql = sqlOpt.value;
    const branchStatesJson = encodeJsonUnknown(row.branchStates);
    yield* sql`
      INSERT INTO factory_interpreter_fanout_joins (
        run_id, fanout_node_id, join_node_id, max_branches, max_concurrency,
        join_policy, branch_states_json, status, started_at_ms, completed_at_ms
      ) VALUES (
        ${row.runId}, ${row.fanOutNodeId}, ${row.joinNodeId}, ${row.maxBranches},
        ${row.maxConcurrency}, ${row.joinPolicy}, ${branchStatesJson},
        ${row.status}, ${row.startedAtMs}, ${row.completedAtMs}
      )
      ON CONFLICT (run_id, fanout_node_id, join_node_id) DO UPDATE SET
        branch_states_json = excluded.branch_states_json,
        status = excluded.status,
        completed_at_ms = excluded.completed_at_ms
    `.pipe(Effect.mapError((cause) => storeError("Failed to persist fanout/join state", cause)));
  });

  const executeGraph: ControlFlowExecutor["Service"]["executeGraph"] = Effect.fn(
    "ControlFlowExecutor.executeGraph",
  )(function* (execInput) {
    const { definition, runId } = execInput;
    const nodesById = new Map<WorkflowNodeId, WorkflowGraphNode>(
      definition.nodes.map((n) => [n.nodeId, n]),
    );
    const outgoingEdges = new Map<WorkflowNodeId, Array<WorkflowGraphEdge>>();
    for (const edge of definition.edges) {
      const list = outgoingEdges.get(edge.fromNodeId) ?? [];
      list.push(edge);
      outgoingEdges.set(edge.fromNodeId, list);
    }

    const completedSet = new Set<WorkflowNodeId>(execInput.initialCompletedNodeIds ?? []);
    for (const node of definition.nodes) {
      if (
        node.kind === "fanout" &&
        completedSet.has(node.nodeId) !== completedSet.has(node.fanOutBounds.joinNodeId)
      ) {
        return yield* new FactoryAuthoringError({
          reason: "validation_failed",
          message: `Fanout "${node.nodeId}" and join "${node.fanOutBounds.joinNodeId}" disagree. Inspect the last complete checkpoint before resuming.`,
        });
      }
    }
    const completedOrder: Array<WorkflowNodeId> = [...(execInput.initialCompletedNodeIds ?? [])];
    const outputs: Record<string, Schema.Json> = { ...execInput.initialOutputs };
    const fanOutCursors: Record<string, Record<string, WorkflowNodeId | null>> = {};
    if (execInput.initialFanOutCursors !== undefined) {
      for (const [fanId, branchMap] of Object.entries(execInput.initialFanOutCursors)) {
        fanOutCursors[fanId] = { ...branchMap };
      }
    }
    const checkpointLock = yield* Semaphore.make(1);
    const traces: Array<ExecutionNodeTrace> = [];
    const stepHandler = execInput.stepHandler ?? defaultStepHandler;
    const handleAction = execInput.trustedActionHandler ?? defaultTrustedActionHandler;
    const trustedActionHandler: TrustedActionHandler = Effect.fn(
      "ControlFlowExecutor.trustedAction",
    )(function* (context) {
      if (!execInput.onNodeCheckpoint || Option.isNone(sqlOpt)) return yield* handleAction(context);
      const sql = sqlOpt.value;
      const nodeId = context.node.nodeId;
      const hold = () =>
        new FactoryAuthoringError({
          reason: "store",
          message:
            "Could not save the workflow receipt. Reconcile the existing run before resubmitting.",
        });
      const [prior] = yield* sql<{ result_json: string | null }>`
          SELECT result_json FROM factory_interpreter_local_actions
          WHERE run_id=${runId} AND node_id=${nodeId}
        `.pipe(Effect.mapError(hold));
      if (prior) {
        if (!prior.result_json) return yield* hold();
        return yield* decodeLocalResult(prior.result_json).pipe(Effect.mapError(hold));
      }
      // Remote checks reattach through their own job queue. Local scripts claim only
      // after validation, immediately before spawn. A missing result requires review.
      const writeLocalReceipt = (
        verify: Effect.Effect<void, FactoryAuthoringError>,
        result?: StepHandlerResult,
      ) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const rows =
                result === undefined
                  ? yield* sql`INSERT INTO factory_interpreter_local_actions (run_id, node_id)
                  SELECT run_id, ${nodeId} FROM factory_interpreter_runs
                  WHERE run_id=${runId} AND status IN ('running','waiting_approval')
                  ON CONFLICT DO NOTHING RETURNING run_id`
                  : yield* sql`UPDATE factory_interpreter_local_actions SET result_json=${encodeJsonUnknown(result)}
                  WHERE run_id=${runId} AND node_id=${nodeId} AND result_json IS NULL
                  AND EXISTS (SELECT 1 FROM factory_interpreter_runs
                    WHERE run_id=${runId} AND status IN ('running','waiting_approval'))
                  RETURNING run_id`;
              if (!rows.length) return yield* hold();
              yield* verify;
            }),
          )
          .pipe(Effect.catchTags({ SqlError: () => Effect.fail(hold()) }));
      return yield* handleAction({ ...context, writeLocalReceipt });
    });

    let peakFanOutConcurrency = 0;

    const markCompleted = (nodeId: WorkflowNodeId) => {
      if (!completedSet.has(nodeId)) {
        completedSet.add(nodeId);
        completedOrder.push(nodeId);
      }
    };

    const checkpointIfHooked = Effect.fn("ControlFlowExecutor.checkpointIfHooked")(function* (
      nextNodeId: WorkflowNodeId | null,
      outerFanOut: WorkflowNodeId | null,
    ) {
      if (execInput.onNodeCheckpoint === undefined) return;
      const clonedCursors: Record<string, Readonly<Record<string, WorkflowNodeId | null>>> = {};
      for (const [fanId, branchMap] of Object.entries(fanOutCursors)) {
        clonedCursors[fanId] = { ...branchMap };
      }
      yield* execInput.onNodeCheckpoint({
        currentNodeId: outerFanOut ?? nextNodeId,
        completedNodeIds: [...completedOrder],
        outputs: { ...outputs },
        fanOutCursors: clonedCursors,
        activeFanOutNodeId: outerFanOut,
      });
    });

    const recordTrace = Effect.fn("ControlFlowExecutor.recordTrace")(function* (
      nodeId: WorkflowNodeId,
      nodeKind: WorkflowNodeKind,
      status: ExecutionNodeTrace["status"],
      detail: string,
    ) {
      const nowMs = yield* Clock.currentTimeMillis;
      traces.push({ nodeId, nodeKind, status, detail, recordedAtMs: nowMs });
    });

    interface SegmentStop {
      readonly resumeFanOut?: WorkflowNodeId;
      readonly status: InterpretedRunStatus;
      readonly currentNodeId: WorkflowNodeId | null;
      readonly pendingDecisionId: SteeringDecisionId | null;
      readonly budgetExceededEvent: StepBudgetExceededEvent | null;
      readonly failureReason: string | null;
    }

    const executeSegment: (
      startId: WorkflowNodeId,
      stopBeforeNodeId: WorkflowNodeId | null,
      outerFanOut: WorkflowNodeId | null,
    ) => Effect.Effect<SegmentStop, FactoryAuthoringError> = Effect.fn(
      "ControlFlowExecutor.executeSegment",
    )(function* (startId, stopBeforeNodeId, outerFanOut) {
      let currentId: WorkflowNodeId | null = startId;
      const visitedInSegment = new Set<WorkflowNodeId>();

      while (currentId !== null && currentId !== stopBeforeNodeId) {
        if (visitedInSegment.has(currentId)) {
          return yield* new FactoryAuthoringError({
            reason: "validation_failed",
            message: `Runtime cycle detected at node "${currentId}".`,
          });
        }
        visitedInSegment.add(currentId);

        const node = nodesById.get(currentId);
        if (node === undefined) {
          return yield* new FactoryAuthoringError({
            reason: "validation_failed",
            message: `Node "${currentId}" not found in workflow ${definition.workflowId}@${definition.version}.`,
          });
        }

        const edgesFromCurrent = outgoingEdges.get(node.nodeId) ?? [];

        // S3-18: Never re-execute an already-checkpointed completed node on crash recovery/resume.
        if (completedSet.has(node.nodeId)) {
          if (node.kind === "branch") {
            const savedBranch = outputs[node.nodeId];
            const target =
              savedBranch !== null &&
              typeof savedBranch === "object" &&
              "selectedTarget" in savedBranch
                ? savedBranch.selectedTarget
                : undefined;
            const route =
              edgesFromCurrent.find((edge) => edge.toNodeId === target)?.toNodeId ??
              (target === node.defaultEdgeTarget ? node.defaultEdgeTarget : undefined);
            if (!route)
              return yield* new FactoryAuthoringError({
                reason: "validation_failed",
                message: `Branch "${node.nodeId}" has no valid saved route. Inspect its checkpoint before resuming.`,
              });
            currentId = route;
            continue;
          }
          if (node.kind === "fanout") {
            const joinOutgoing = outgoingEdges.get(node.fanOutBounds.joinNodeId) ?? [];
            currentId = joinOutgoing[0]?.toNodeId ?? null;
            continue;
          }
          currentId = edgesFromCurrent[0]?.toNodeId ?? null;
          continue;
        }

        // Enforce required worker capabilities before scheduling any executable node
        if (execInput.workerProfile !== undefined) {
          const capCheck = yield* governance.checkCapabilities(node, execInput.workerProfile);
          if (!capCheck.eligible) {
            yield* recordTrace(node.nodeId, node.kind, "failed", capCheck.reason);
            return {
              status: "failed" as const,
              currentNodeId: node.nodeId,
              pendingDecisionId: null,
              budgetExceededEvent: null,
              failureReason: capCheck.reason,
            };
          }
        }

        switch (node.kind) {
          case "step": {
            const pinnedTemplateVersion =
              node.templateId !== undefined
                ? (definition.pinnedTemplates[node.templateId] ?? null)
                : null;
            const result = yield* stepHandler({
              runId,
              ...(execInput.requestId !== undefined ? { requestId: execInput.requestId } : {}),
              definition,
              node,
              pinnedTemplateVersion,
              input: execInput.input,
              outputs,
            }).pipe(Effect.catchIf(isStepFailed, Effect.succeed));
            if (isStepFailed(result)) {
              yield* recordTrace(node.nodeId, node.kind, "failed", result.message);
              return {
                status: "failed" as const,
                currentNodeId: node.nodeId,
                pendingDecisionId: null,
                budgetExceededEvent: null,
                failureReason: result.message,
              };
            }

            if (node.budget !== undefined) {
              const budgetCheck = yield* governance.recordAndCheckBudget({
                runId,
                nodeId: node.nodeId,
                budget: node.budget,
                nodeCompletion: execInput.onNodeCheckpoint !== undefined,
                turnsDelta: result.turnsUsed ?? 1,
                durationMsDelta: result.durationMs ?? 1,
                costUsdDelta: result.costUsd ?? 0,
              });
              if (budgetCheck.status === "budget_exceeded") {
                yield* recordTrace(
                  node.nodeId,
                  node.kind,
                  "budget_exceeded",
                  budgetCheck.event.trace,
                );
                return {
                  status: "budget_exceeded" as const,
                  currentNodeId: node.nodeId,
                  pendingDecisionId: null,
                  budgetExceededEvent: budgetCheck.event,
                  failureReason: budgetCheck.event.trace,
                };
              }
            }

            outputs[node.nodeId] = result.output;
            markCompleted(node.nodeId);
            yield* recordTrace(node.nodeId, node.kind, "completed", `Executed step ${node.label}`);
            currentId = edgesFromCurrent[0]?.toNodeId ?? null;
            break;
          }

          case "call": {
            if (Option.isNone(compositionOpt)) {
              return yield* new FactoryAuthoringError({
                reason: "unimplemented",
                message: `WorkflowCompositionPort is required to execute call node "${node.nodeId}".`,
              });
            }
            const callResult = yield* compositionOpt.value
              .callChild({
                parentRunId: runId,
                parentStepId: FactoryStepId.make(node.nodeId),
                projectId: definition.projectId,
                child: node.callTarget,
                input: execInput.input,
                timeoutMs: node.timeoutMs,
                slotHandoff: node.slotHandoff,
                slotId: execInput.activeSlotId ?? null,
              })
              .pipe(
                Effect.mapError(
                  (err) =>
                    new FactoryAuthoringError({
                      reason: "store",
                      message: `Child call "${node.nodeId}" failed (${err.reason}): ${err.message}`,
                    }),
                ),
              );

            if (callResult.status !== "completed") {
              const failureReason = `Child call "${node.nodeId}" (${callResult.childRunId}) did not complete (status=${callResult.status}).`;
              yield* recordTrace(node.nodeId, node.kind, "failed", failureReason);
              return {
                status: "failed" as const,
                currentNodeId: node.nodeId,
                pendingDecisionId: null,
                budgetExceededEvent: null,
                failureReason,
              };
            }

            if (node.budget !== undefined) {
              const budgetCheck = yield* governance.recordAndCheckBudget({
                runId,
                nodeId: node.nodeId,
                budget: node.budget,
                nodeCompletion: execInput.onNodeCheckpoint !== undefined,
                turnsDelta: 1,
                durationMsDelta: 1,
                costUsdDelta: 0,
              });
              if (budgetCheck.status === "budget_exceeded") {
                yield* recordTrace(
                  node.nodeId,
                  node.kind,
                  "budget_exceeded",
                  budgetCheck.event.trace,
                );
                return {
                  status: "budget_exceeded" as const,
                  currentNodeId: node.nodeId,
                  pendingDecisionId: null,
                  budgetExceededEvent: budgetCheck.event,
                  failureReason: budgetCheck.event.trace,
                };
              }
            }

            outputs[node.nodeId] = {
              edgeId: callResult.edgeId,
              childRunId: callResult.childRunId,
              version: callResult.version,
              status: callResult.status,
              slotTransferred: callResult.slotTransferred,
              output: callResult.output,
            };
            markCompleted(node.nodeId);
            yield* recordTrace(
              node.nodeId,
              node.kind,
              "completed",
              `Called ${node.callTarget.workflowName}@v${callResult.version} (${callResult.childRunId})`,
            );
            currentId = edgesFromCurrent[0]?.toNodeId ?? null;
            break;
          }

          case "send_task": {
            if (Option.isNone(compositionOpt)) {
              return yield* new FactoryAuthoringError({
                reason: "unimplemented",
                message: `WorkflowCompositionPort is required to execute send_task node "${node.nodeId}".`,
              });
            }
            const correlationId = TrimmedNonEmptyString.make(
              node.correlationKey ?? `${runId}:${node.nodeId}`,
            );
            const dedupKey = TrimmedNonEmptyString.make(
              `${definition.projectId}/${runId}/${node.nodeId}/${node.taskTarget.workflowName}@v${node.taskTarget.version}`,
            );
            const taskResult = yield* compositionOpt.value
              .sendTask({
                parentRunId: runId,
                parentStepId: FactoryStepId.make(node.nodeId),
                projectId: definition.projectId,
                correlationId,
                dedupKey,
                target: node.taskTarget,
                input: execInput.input,
                budget: node.taskBudget,
                cancellationPolicy: node.cancellationPolicy,
              })
              .pipe(
                Effect.mapError(
                  (err) =>
                    new FactoryAuthoringError({
                      reason: "store",
                      message: `Detached send_task "${node.nodeId}" failed (${err.reason}): ${err.message}`,
                    }),
                ),
              );

            outputs[node.nodeId] = {
              taskId: taskResult.taskId,
              edgeId: taskResult.edgeId,
              childRunId: taskResult.childRunId,
              deduplicated: taskResult.deduplicated,
            };
            markCompleted(node.nodeId);
            yield* recordTrace(
              node.nodeId,
              node.kind,
              "completed",
              `Dispatched detached task ${node.taskTarget.workflowName}@v${node.taskTarget.version} (${taskResult.taskId})`,
            );
            currentId = edgesFromCurrent[0]?.toNodeId ?? null;
            break;
          }

          case "branch": {
            const chosen = selectBranchTarget(node, edgesFromCurrent, {
              input: execInput.input,
              outputs,
            });
            if (chosen === null) {
              const reason = `Branch "${node.nodeId}" matched no outgoing edge and has no defaultEdgeTarget.`;
              yield* recordTrace(node.nodeId, node.kind, "failed", reason);
              return {
                status: "failed" as const,
                currentNodeId: node.nodeId,
                pendingDecisionId: null,
                budgetExceededEvent: null,
                failureReason: reason,
              };
            }
            outputs[node.nodeId] = { selectedTarget: chosen };
            markCompleted(node.nodeId);
            yield* recordTrace(node.nodeId, node.kind, "completed", `Branch routed to ${chosen}`);
            currentId = chosen;
            break;
          }

          case "fanout": {
            const { maxBranches, maxConcurrency, joinNodeId } = node.fanOutBounds;
            if (
              maxBranches < 1 ||
              maxBranches > MAX_FANOUT_BRANCHES ||
              maxConcurrency < 1 ||
              maxConcurrency > MAX_FANOUT_CONCURRENCY ||
              maxConcurrency > maxBranches
            ) {
              return yield* new FactoryAuthoringError({
                reason: "validation_failed",
                message: `FanOut "${node.nodeId}" bounds (${maxBranches}/${maxConcurrency}) violate runtime limits.`,
              });
            }

            const joinNode = nodesById.get(joinNodeId);
            if (
              joinNode === undefined ||
              joinNode.kind !== "join" ||
              joinNode.fanOutNodeId !== node.nodeId
            ) {
              return yield* new FactoryAuthoringError({
                reason: "validation_failed",
                message: `FanOut "${node.nodeId}" lacks matching join node "${joinNodeId}".`,
              });
            }

            const branchTargets = edgesFromCurrent.map((edge) => edge.toNodeId);
            if (branchTargets.length === 0 || branchTargets.length > maxBranches) {
              return yield* new FactoryAuthoringError({
                reason: "validation_failed",
                message: `FanOut "${node.nodeId}" branch count (${branchTargets.length}) exceeds maxBranches=${maxBranches}.`,
              });
            }

            if (new Set(branchTargets).size !== branchTargets.length) {
              return yield* new FactoryAuthoringError({
                reason: "validation_failed",
                message: `FanOut "${node.nodeId}" has duplicate branch targets. Give each branch a distinct entry node.`,
              });
            }
            const joinPolicy = joinNode.joinPolicy ?? "all";
            const startedAtMs = yield* Clock.currentTimeMillis;
            yield* persistFanOutJoin({
              runId,
              fanOutNodeId: node.nodeId,
              joinNodeId,
              maxBranches,
              maxConcurrency,
              joinPolicy,
              branchStates: Object.fromEntries(branchTargets.map((b) => [b, "running"])),
              status: "running",
              startedAtMs,
              completedAtMs: null,
            });

            let activeBranches = 0;
            let failFastTriggered = false;
            const existingBranchCursors = fanOutCursors[node.nodeId] ?? {};

            const branchResults = yield* Effect.forEach(
              branchTargets,
              (branchEntry) =>
                Effect.gen(function* () {
                  // Reconstruct the path from completed receipts and saved routes.
                  // A stale cursor alone cannot prove arrival at the barrier.
                  if (joinPolicy === "fail_fast" && failFastTriggered) {
                    return {
                      branchEntry,
                      stop: {
                        status: "cancelled" as const,
                        currentNodeId: existingBranchCursors[branchEntry] ?? branchEntry,
                        pendingDecisionId: null,
                        budgetExceededEvent: null,
                        failureReason: "Cancelled by joinPolicy=fail_fast",
                      },
                    };
                  }
                  activeBranches += 1;
                  if (activeBranches > peakFanOutConcurrency) {
                    peakFanOutConcurrency = activeBranches;
                  }
                  return yield* executeSegment(
                    branchEntry,
                    joinNodeId,
                    outerFanOut ?? node.nodeId,
                  ).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        activeBranches -= 1;
                      }),
                    ),
                    Effect.map((stop) => {
                      // S3-11: a pause is NEVER a failure — do NOT trigger failFastTriggered!
                      if (stop.status !== "completed" && !isPause(stop.status)) {
                        failFastTriggered = true;
                      }
                      return { branchEntry, stop };
                    }),
                  );
                }),
              { concurrency: maxConcurrency },
            );

            const completedAtMs = yield* Clock.currentTimeMillis;
            const branchStateSummary: Record<string, string> = {};
            const nextBranchCursors: Record<string, WorkflowNodeId | null> = {};
            let nonCompleted: SegmentStop | null = null;
            for (const entry of branchResults) {
              branchStateSummary[entry.branchEntry] = entry.stop.status;
              if (entry.stop.status === "completed") {
                nextBranchCursors[entry.branchEntry] = null;
              } else {
                nextBranchCursors[entry.branchEntry] =
                  entry.stop.resumeFanOut ??
                  entry.stop.currentNodeId ??
                  existingBranchCursors[entry.branchEntry] ??
                  entry.branchEntry;
                if (
                  nonCompleted === null ||
                  stopRank(entry.stop.status) > stopRank(nonCompleted.status)
                ) {
                  nonCompleted = entry.stop;
                }
              }
            }

            if (nonCompleted !== null) {
              // S3-11: Persist per-branch cursors and activeFanOutNodeId so resume re-enters this fanout to finish all sibling branches & gates!
              fanOutCursors[node.nodeId] = nextBranchCursors;
              yield* persistFanOutJoin({
                runId,
                fanOutNodeId: node.nodeId,
                joinNodeId,
                maxBranches,
                maxConcurrency,
                joinPolicy,
                branchStates: branchStateSummary,
                status: isPause(nonCompleted.status) ? "running" : "failed",
                startedAtMs,
                completedAtMs: isPause(nonCompleted.status) ? null : completedAtMs,
              });
              return { ...nonCompleted, resumeFanOut: node.nodeId };
            }

            delete fanOutCursors[node.nodeId];

            yield* persistFanOutJoin({
              runId,
              fanOutNodeId: node.nodeId,
              joinNodeId,
              maxBranches,
              maxConcurrency,
              joinPolicy,
              branchStates: branchStateSummary,
              status: "completed",
              startedAtMs,
              completedAtMs,
            });

            // A concurrent sibling may snapshot at the next yield. Publish the
            // fanout, join and outputs to that snapshot as one synchronous change.
            markCompleted(node.nodeId);
            // Complete matching join node and continue after join
            outputs[joinNodeId] = {
              fanOutNodeId: node.nodeId,
              joinPolicy,
              branches: Object.fromEntries(branchTargets.map((b) => [b, outputs[b] ?? null])),
            };
            markCompleted(joinNodeId);
            yield* recordTrace(
              node.nodeId,
              node.kind,
              "completed",
              `FanOut executed ${branchTargets.length} branches (maxConcurrency=${maxConcurrency})`,
            );

            yield* recordTrace(
              joinNodeId,
              "join",
              "completed",
              `Joined ${branchTargets.length} branches from ${node.nodeId}`,
            );

            const joinOutgoing = outgoingEdges.get(joinNodeId) ?? [];
            currentId = joinOutgoing[0]?.toNodeId ?? null;
            break;
          }

          case "join": {
            // Only the owning fanout can publish a completed join.
            return yield* new FactoryAuthoringError({
              reason: "validation_failed",
              message: `Join "${node.nodeId}" was reached outside fanout "${node.fanOutNodeId}". Resume from the fanout checkpoint.`,
            });
          }

          case "approval_gate": {
            // Managed children stop before release. Only their combined build opens the gate.
            if (
              execInput.requestId?.startsWith("freq:") &&
              node.nodeId === "review" &&
              node.approvalGate.gateId === "release" &&
              Option.isSome(sqlOpt)
            ) {
              const sql = sqlOpt.value;
              const [child] =
                yield* sql`SELECT 1 FROM factory_feature_children t JOIN factory_feature_runs f ON f.feature_id=t.feature_id
                JOIN factory_execution_correlations c ON c.request_id=t.request_id AND c.project_id=f.project_id
                WHERE c.interpreted_run_id=${runId} AND t.request_id=${execInput.requestId} AND f.project_id=${definition.projectId}`.pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Could not confirm feature ownership", { cause }),
                  ),
                  Effect.mapError(
                    () =>
                      new FactoryAuthoringError({
                        reason: "store",
                        message: "Could not confirm feature ownership.",
                      }),
                  ),
                );
              if (child)
                return {
                  status: "completed" as const,
                  currentNodeId: null,
                  pendingDecisionId: null,
                  budgetExceededEvent: null,
                  failureReason: null,
                };
            }
            const opened = yield* governance.openApprovalGate({
              runId,
              runInput: execInput.input,
              projectId: definition.projectId,
              node,
              ...(execInput.requestId !== undefined ? { requestId: execInput.requestId } : {}),
              ...(execInput.approvalOwner !== undefined ? { owner: execInput.approvalOwner } : {}),
              ...(execInput.approvalBinding !== undefined
                ? { binding: execInput.approvalBinding }
                : {}),
            });

            const decisionStatus = yield* governance.checkApprovalGate({
              decisionId: opened.decisionId,
              node,
            });

            if (decisionStatus.status === "waiting_approval") {
              yield* recordTrace(
                node.nodeId,
                node.kind,
                "waiting_approval",
                `Waiting for ${node.approvalGate.requiredRole} decision (${opened.decisionId})`,
              );
              return {
                status: "waiting_approval" as const,
                currentNodeId: node.nodeId,
                pendingDecisionId: opened.decisionId,
                budgetExceededEvent: null,
                failureReason: null,
              };
            }

            if (decisionStatus.status === "rejected") {
              const reason = `Approval gate "${node.approvalGate.gateId}" rejected by ${decisionStatus.actor}: ${decisionStatus.rationale}`;
              yield* recordTrace(node.nodeId, node.kind, "failed", reason);
              return {
                status: "failed" as const,
                currentNodeId: node.nodeId,
                pendingDecisionId: opened.decisionId,
                budgetExceededEvent: null,
                failureReason: reason,
              };
            }

            if (decisionStatus.status === "stale_approval") {
              yield* recordTrace(node.nodeId, node.kind, "failed", decisionStatus.reason);
              return {
                status: "failed" as const,
                currentNodeId: node.nodeId,
                pendingDecisionId: opened.decisionId,
                budgetExceededEvent: null,
                failureReason: decisionStatus.reason,
              };
            }

            outputs[node.nodeId] = {
              decisionId: decisionStatus.decisionId,
              approvedBy: decisionStatus.actor,
              rationale: decisionStatus.rationale,
            };
            markCompleted(node.nodeId);
            yield* recordTrace(
              node.nodeId,
              node.kind,
              "completed",
              `Approved by ${decisionStatus.actor} (${decisionStatus.decisionId})`,
            );
            currentId = edgesFromCurrent[0]?.toNodeId ?? null;
            break;
          }

          case "trusted_action": {
            if (Option.isNone(trustedRegistryOpt)) {
              return yield* new FactoryAuthoringError({
                reason: "trusted_action_mismatch",
                message: `TrustedActionRegistryPort is required to verify trusted_action "${node.nodeId}" before execution.`,
              });
            }

            const trustedRegistry = trustedRegistryOpt.value;
            const ran = yield* Effect.gen(function* () {
              if (execInput.beforeTrustedAction)
                yield* execInput.beforeTrustedAction({
                  runId,
                  projectId: definition.projectId,
                  nodeId: node.nodeId,
                });
              // Re-verify contentSha256 against TrustedActionRegistryPort immediately before execution (N13 / D-4)
              const descriptor = yield* trustedRegistry.resolveVerified(
                node.trustedAction.actionId,
                node.trustedAction.contentSha256,
              );
              if (descriptor.version !== node.trustedAction.version) {
                return yield* new FactoryAuthoringError({
                  reason: "trusted_action_mismatch",
                  message: `Trusted action "${node.trustedAction.actionId}" version mismatch (node=${node.trustedAction.version}, registry=${descriptor.version}).`,
                });
              }
              const result = yield* trustedActionHandler({
                runId,
                ...(execInput.requestId !== undefined ? { requestId: execInput.requestId } : {}),
                definition,
                node,
                descriptor,
                input: execInput.input,
                outputs,
              });
              return { descriptor, result };
            }).pipe(
              Effect.catchIf(
                (error): error is StepFailed | StepPaused =>
                  isStepFailed(error) || isStepPaused(error),
                Effect.succeed,
              ),
            );
            if (isStepPaused(ran)) {
              yield* recordTrace(node.nodeId, node.kind, "paused", ran.message);
              return {
                status: "running" as const,
                currentNodeId: node.nodeId,
                pendingDecisionId: null,
                budgetExceededEvent: null,
                failureReason: null,
              };
            }
            if (isStepFailed(ran)) {
              yield* recordTrace(node.nodeId, node.kind, "failed", ran.message);
              return {
                status: "failed" as const,
                currentNodeId: node.nodeId,
                pendingDecisionId: null,
                budgetExceededEvent: null,
                failureReason: ran.message,
              };
            }
            const { descriptor, result: actionResult } = ran;

            if (node.budget !== undefined) {
              const budgetCheck = yield* governance.recordAndCheckBudget({
                runId,
                nodeId: node.nodeId,
                budget: node.budget,
                nodeCompletion: execInput.onNodeCheckpoint !== undefined,
                turnsDelta: actionResult.turnsUsed ?? 1,
                durationMsDelta: actionResult.durationMs ?? 1,
                costUsdDelta: actionResult.costUsd ?? 0,
              });
              if (budgetCheck.status === "budget_exceeded") {
                yield* recordTrace(
                  node.nodeId,
                  node.kind,
                  "budget_exceeded",
                  budgetCheck.event.trace,
                );
                return {
                  status: "budget_exceeded" as const,
                  currentNodeId: node.nodeId,
                  pendingDecisionId: null,
                  budgetExceededEvent: budgetCheck.event,
                  failureReason: budgetCheck.event.trace,
                };
              }
            }

            outputs[node.nodeId] = actionResult.output;
            markCompleted(node.nodeId);
            yield* recordTrace(
              node.nodeId,
              node.kind,
              "completed",
              `Verified & executed trusted action ${descriptor.actionId}@v${descriptor.version}`,
            );
            currentId = edgesFromCurrent[0]?.toNodeId ?? null;
            break;
          }
        }

        // A branch-local next node would bypass its siblings on recovery.
        // Re-enter the outer fanout and skip persisted completions. Serialize
        // snapshot capture and storage so an older sibling cannot win a race.
        if (execInput.onNodeCheckpoint) {
          yield* checkpointLock.withPermits(1)(checkpointIfHooked(currentId, outerFanOut));
        }
      }

      // A graph may have a route to the join without taking it. Reaching the
      // end of that path is not proof that this branch satisfied the barrier.
      if (stopBeforeNodeId !== null && currentId !== stopBeforeNodeId) {
        return {
          status: "failed" as const,
          currentNodeId: startId,
          pendingDecisionId: null,
          budgetExceededEvent: null,
          failureReason: `Branch "${startId}" ended before its required join "${stopBeforeNodeId}".`,
        };
      }

      return {
        status: "completed" as const,
        currentNodeId: null,
        pendingDecisionId: null,
        budgetExceededEvent: null,
        failureReason: null,
      };
    });

    const stop = yield* executeSegment(execInput.startNodeId ?? definition.entryNodeId, null, null);

    const snapshotCursors: Record<string, Readonly<Record<string, WorkflowNodeId | null>>> = {};
    for (const [fanId, branchMap] of Object.entries(fanOutCursors)) {
      snapshotCursors[fanId] = { ...branchMap };
    }

    return {
      status: stop.status,
      currentNodeId: stop.currentNodeId,
      completedNodeIds: completedOrder,
      outputs,
      fanOutCursors: snapshotCursors,
      activeFanOutNodeId: stop.resumeFanOut ?? null,
      traces,
      pendingDecisionId: stop.pendingDecisionId,
      budgetExceededEvent: stop.budgetExceededEvent,
      peakFanOutConcurrency,
      failureReason: stop.failureReason,
    };
  });

  return ControlFlowExecutor.of({ executeGraph });
});

/** Live `ControlFlowExecutor` layer for Wave 2 `DRuntime.ts` wiring. */
export const layer = Layer.effect(ControlFlowExecutor, makeControlFlowExecutor);

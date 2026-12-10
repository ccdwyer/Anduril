import {
  FactoryAuthoringError,
  type FactoryRequestId,
  type FactoryRunId,
  FactoryStepId,
  type SlotId,
  type SteeringAuthorId,
  type SteeringDecisionBinding,
  type SteeringDecisionId,
  TrimmedNonEmptyString,
  type TrustedActionDescriptor,
  type WorkflowDefinitionV1,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowNodeId,
  type WorkflowNodeKind,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  MAX_FANOUT_BRANCHES,
  MAX_FANOUT_CONCURRENCY,
} from "../authoring/validator/WorkflowValidator.ts";
import { WorkflowCompositionPort } from "../c2/ports/WorkflowCompositionPort.ts";
import { TrustedActionRegistryPort } from "../d/ports/TrustedActionRegistryPort.ts";
import type { InterpretedRunStatus } from "../d/ports/WorkflowInterpreterPort.ts";
import {
  StepGovernance,
  type StepBudgetExceededEvent,
  type WorkerCapabilityProfile,
} from "./StepGovernance.ts";

export interface StepHandlerResult {
  readonly output: Schema.Json;
  readonly turnsUsed?: number;
  readonly durationMs?: number;
  readonly costUsd?: number;
}

export type StepHandler = (context: {
  readonly runId: FactoryRunId;
  readonly definition: WorkflowDefinitionV1;
  readonly node: Extract<WorkflowGraphNode, { readonly kind: "step" }>;
  readonly pinnedTemplateVersion: number | null;
  readonly input: Schema.Json;
  readonly outputs: Readonly<Record<string, Schema.Json>>;
}) => Effect.Effect<StepHandlerResult, FactoryAuthoringError>;

export type TrustedActionHandler = (context: {
  readonly runId: FactoryRunId;
  readonly definition: WorkflowDefinitionV1;
  readonly node: Extract<WorkflowGraphNode, { readonly kind: "trusted_action" }>;
  readonly descriptor: TrustedActionDescriptor;
  readonly input: Schema.Json;
  readonly outputs: Readonly<Record<string, Schema.Json>>;
}) => Effect.Effect<StepHandlerResult, FactoryAuthoringError>;

export interface ExecutionNodeTrace {
  readonly nodeId: WorkflowNodeId;
  readonly nodeKind: WorkflowNodeKind;
  readonly status: "completed" | "waiting_approval" | "budget_exceeded" | "failed";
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

const resolvePathValue = (
  pathExpr: string,
  scope: { readonly input: Schema.Json; readonly outputs: Readonly<Record<string, Schema.Json>> },
): unknown => {
  const trimmed = pathExpr.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  const parts = trimmed.split(".");
  let current: unknown =
    parts[0] === "input"
      ? scope.input
      : parts[0] === "outputs" || parts[0] === "steps"
        ? scope.outputs
        : undefined;
  for (let i = 1; i < parts.length; i += 1) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[parts[i]!];
  }
  return current;
};

const evaluateComparison = (
  expr: string,
  scope: { readonly input: Schema.Json; readonly outputs: Readonly<Record<string, Schema.Json>> },
): unknown => {
  const trimmed = expr.trim();
  if (trimmed.startsWith("!")) {
    return !evaluateComparison(trimmed.slice(1), scope);
  }
  const operators = ["===", "!==", "==", "!=", ">=", "<=", ">", "<"] as const;
  for (const op of operators) {
    const idx = trimmed.indexOf(op);
    if (idx !== -1) {
      const left = resolvePathValue(trimmed.slice(0, idx), scope);
      const right = resolvePathValue(trimmed.slice(idx + op.length), scope);
      switch (op) {
        case "===":
        case "==":
          return left === right;
        case "!==":
        case "!=":
          return left !== right;
        case ">=":
          return typeof left === "number" && typeof right === "number" && left >= right;
        case "<=":
          return typeof left === "number" && typeof right === "number" && left <= right;
        case ">":
          return typeof left === "number" && typeof right === "number" && left > right;
        case "<":
          return typeof left === "number" && typeof right === "number" && left < right;
      }
    }
  }
  return resolvePathValue(trimmed, scope);
};

/** Pure declarative expression evaluator (no `eval` / `Function`). */
export const evaluateBranchExpression = (
  expr: string,
  scope: { readonly input: Schema.Json; readonly outputs: Readonly<Record<string, Schema.Json>> },
): unknown => {
  const orParts = expr.split("||");
  if (orParts.length > 1) {
    return orParts.some((part) => Boolean(evaluateBranchExpression(part, scope)));
  }
  const andParts = expr.split("&&");
  if (andParts.length > 1) {
    return andParts.every((part) => Boolean(evaluateBranchExpression(part, scope)));
  }
  return evaluateComparison(expr, scope);
};

const selectBranchTarget = (
  node: Extract<WorkflowGraphNode, { readonly kind: "branch" }>,
  edges: ReadonlyArray<WorkflowGraphEdge>,
  scope: { readonly input: Schema.Json; readonly outputs: Readonly<Record<string, Schema.Json>> },
): WorkflowNodeId | null => {
  const value = evaluateBranchExpression(node.conditionExpr, scope);
  const valueStr = String(value);

  for (const edge of edges) {
    if (edge.condition === undefined) continue;
    const cond = edge.condition.trim();
    if (cond === valueStr) {
      return edge.toNodeId;
    }
    if (
      cond.includes("==") ||
      cond.includes("!=") ||
      cond.includes(">") ||
      cond.includes("<") ||
      cond.includes("&&") ||
      cond.includes("||")
    ) {
      if (evaluateBranchExpression(cond, scope)) {
        return edge.toNodeId;
      }
    }
  }

  if (node.defaultEdgeTarget !== undefined) {
    return node.defaultEdgeTarget;
  }

  const unconditional = edges.find((edge) => edge.condition === undefined);
  return unconditional?.toNodeId ?? null;
};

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
    const completedOrder: Array<WorkflowNodeId> = [...(execInput.initialCompletedNodeIds ?? [])];
    const outputs: Record<string, Schema.Json> = { ...execInput.initialOutputs };
    const fanOutCursors: Record<string, Record<string, WorkflowNodeId | null>> = {};
    if (execInput.initialFanOutCursors !== undefined) {
      for (const [fanId, branchMap] of Object.entries(execInput.initialFanOutCursors)) {
        fanOutCursors[fanId] = { ...branchMap };
      }
    }
    let activeFanOutNodeId: WorkflowNodeId | null = null;
    const traces: Array<ExecutionNodeTrace> = [];
    const stepHandler = execInput.stepHandler ?? defaultStepHandler;
    const trustedActionHandler = execInput.trustedActionHandler ?? defaultTrustedActionHandler;

    let peakFanOutConcurrency = 0;

    const markCompleted = (nodeId: WorkflowNodeId) => {
      if (!completedSet.has(nodeId)) {
        completedSet.add(nodeId);
        completedOrder.push(nodeId);
      }
    };

    const checkpointIfHooked = Effect.fn("ControlFlowExecutor.checkpointIfHooked")(function* (
      nextNodeId: WorkflowNodeId | null,
    ) {
      if (execInput.onNodeCheckpoint === undefined) return;
      const clonedCursors: Record<string, Readonly<Record<string, WorkflowNodeId | null>>> = {};
      for (const [fanId, branchMap] of Object.entries(fanOutCursors)) {
        clonedCursors[fanId] = { ...branchMap };
      }
      yield* execInput.onNodeCheckpoint({
        currentNodeId: nextNodeId,
        completedNodeIds: [...completedOrder],
        outputs: { ...outputs },
        fanOutCursors: clonedCursors,
        activeFanOutNodeId,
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
      readonly status: InterpretedRunStatus;
      readonly currentNodeId: WorkflowNodeId | null;
      readonly pendingDecisionId: SteeringDecisionId | null;
      readonly budgetExceededEvent: StepBudgetExceededEvent | null;
      readonly failureReason: string | null;
    }

    const executeSegment: (
      startId: WorkflowNodeId,
      stopBeforeNodeId: WorkflowNodeId | null,
    ) => Effect.Effect<SegmentStop, FactoryAuthoringError> = Effect.fn(
      "ControlFlowExecutor.executeSegment",
    )(function* (startId, stopBeforeNodeId) {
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
            if (
              savedBranch !== null &&
              typeof savedBranch === "object" &&
              !Array.isArray(savedBranch) &&
              typeof (savedBranch as Record<string, unknown>).selectedTarget === "string"
            ) {
              currentId = (savedBranch as Record<string, unknown>).selectedTarget as WorkflowNodeId;
              continue;
            }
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
              definition,
              node,
              pinnedTemplateVersion,
              input: execInput.input,
              outputs,
            });

            if (node.budget !== undefined) {
              const budgetCheck = yield* governance.recordAndCheckBudget({
                runId,
                nodeId: node.nodeId,
                budget: node.budget,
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
                  // S3-11: Skip branches that already completed to joinNodeId in an earlier pass.
                  if (
                    Object.prototype.hasOwnProperty.call(existingBranchCursors, branchEntry) &&
                    existingBranchCursors[branchEntry] === null
                  ) {
                    return {
                      branchEntry,
                      stop: {
                        status: "completed" as const,
                        currentNodeId: null,
                        pendingDecisionId: null,
                        budgetExceededEvent: null,
                        failureReason: null,
                      },
                    };
                  }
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
                  const resumeCursor = existingBranchCursors[branchEntry] ?? branchEntry;
                  return yield* executeSegment(resumeCursor, joinNodeId).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        activeBranches -= 1;
                      }),
                    ),
                    Effect.map((stop) => {
                      // S3-11: waiting_approval is a pause, NEVER a failure — do NOT trigger failFastTriggered!
                      if (stop.status !== "completed" && stop.status !== "waiting_approval") {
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
                  entry.stop.currentNodeId ??
                  existingBranchCursors[entry.branchEntry] ??
                  entry.branchEntry;
                if (nonCompleted === null) {
                  nonCompleted = entry.stop;
                }
              }
            }

            if (nonCompleted !== null) {
              // S3-11: Persist per-branch cursors and activeFanOutNodeId so resume re-enters this fanout to finish all sibling branches & gates!
              fanOutCursors[node.nodeId] = nextBranchCursors;
              activeFanOutNodeId = node.nodeId;
              yield* persistFanOutJoin({
                runId,
                fanOutNodeId: node.nodeId,
                joinNodeId,
                maxBranches,
                maxConcurrency,
                joinPolicy,
                branchStates: branchStateSummary,
                status: nonCompleted.status === "waiting_approval" ? "running" : "failed",
                startedAtMs,
                completedAtMs: nonCompleted.status === "waiting_approval" ? null : completedAtMs,
              });
              return nonCompleted;
            }

            delete fanOutCursors[node.nodeId];
            if (activeFanOutNodeId === node.nodeId) {
              activeFanOutNodeId = null;
            }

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

            markCompleted(node.nodeId);
            yield* recordTrace(
              node.nodeId,
              node.kind,
              "completed",
              `FanOut executed ${branchTargets.length} branches (maxConcurrency=${maxConcurrency})`,
            );

            // Complete matching join node and continue after join
            outputs[joinNodeId] = {
              fanOutNodeId: node.nodeId,
              joinPolicy,
              branches: Object.fromEntries(branchTargets.map((b) => [b, outputs[b] ?? null])),
            };
            markCompleted(joinNodeId);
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
            // S3-11: Never bypass incomplete sibling fanout branches when encountering a join node!
            const pendingCursors = fanOutCursors[node.fanOutNodeId];
            if (
              pendingCursors !== undefined &&
              Object.values(pendingCursors).some((cursor) => cursor !== null)
            ) {
              currentId = node.fanOutNodeId;
              visitedInSegment.delete(node.fanOutNodeId);
              break;
            }
            markCompleted(node.nodeId);
            yield* recordTrace(node.nodeId, node.kind, "completed", `Join ${node.label}`);
            currentId = edgesFromCurrent[0]?.toNodeId ?? null;
            break;
          }

          case "approval_gate": {
            const opened = yield* governance.openApprovalGate({
              runId,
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
              ...(execInput.approvalBinding !== undefined
                ? {
                    headRevision: execInput.approvalBinding.headRevision,
                    build: execInput.approvalBinding.build,
                  }
                : {}),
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

            // Re-verify contentSha256 against TrustedActionRegistryPort immediately before execution (N13 / D-4)
            const descriptor = yield* trustedRegistryOpt.value.resolveVerified(
              node.trustedAction.actionId,
              node.trustedAction.contentSha256,
            );
            if (descriptor.version !== node.trustedAction.version) {
              return yield* new FactoryAuthoringError({
                reason: "trusted_action_mismatch",
                message: `Trusted action "${node.trustedAction.actionId}" version mismatch (node=${node.trustedAction.version}, registry=${descriptor.version}).`,
              });
            }

            const actionResult = yield* trustedActionHandler({
              runId,
              definition,
              node,
              descriptor,
              input: execInput.input,
              outputs,
            });

            if (node.budget !== undefined) {
              const budgetCheck = yield* governance.recordAndCheckBudget({
                runId,
                nodeId: node.nodeId,
                budget: node.budget,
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

        // S3-18: Checkpoint durable node completion progress after EVERY completed node (top-level or branch).
        if (stopBeforeNodeId === null) {
          yield* checkpointIfHooked(currentId);
        }
      }

      return {
        status: "completed" as const,
        currentNodeId: null,
        pendingDecisionId: null,
        budgetExceededEvent: null,
        failureReason: null,
      };
    });

    const stop = yield* executeSegment(execInput.startNodeId ?? definition.entryNodeId, null);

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
      activeFanOutNodeId,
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

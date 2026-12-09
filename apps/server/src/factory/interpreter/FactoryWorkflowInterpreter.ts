// @effect-diagnostics-next-line nodeBuiltinImport:off -- UUID generation for interpreted workflow run IDs.
import * as NodeCrypto from "node:crypto";

import {
  FactoryAuthoringError,
  FactoryRunId,
  type ManagedPromptTemplateId,
  type ProjectId,
  type Sha256Hex,
  type SteeringDecisionId,
  type WorkflowDefId,
  type WorkflowDefinitionV1,
  type WorkflowNodeId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PromptTemplateStorePort } from "../d/ports/PromptTemplateStorePort.ts";
import { WorkflowDefinitionStorePort } from "../d/ports/WorkflowDefinitionStorePort.ts";
import {
  WorkflowInterpreterPort,
  type InterpretedRunPin,
  type InterpretedRunRecord,
  type InterpretedRunStatus,
} from "../d/ports/WorkflowInterpreterPort.ts";
import { WorkflowValidatorPort } from "../d/ports/WorkflowValidatorPort.ts";
import * as ControlFlowExecutor from "./ControlFlowExecutor.ts";
import * as StepGovernance from "./StepGovernance.ts";

/** Upstream durable workflow entrypoint name for the factory-owned declarative interpreter (`D-1`). */
export const DECLARATIVE_INTERPRETER_WORKFLOW_NAME = "factory.declarative.interpreter" as const;

export interface DeclarativeInterpreterHooks {
  readonly stepHandler?: ControlFlowExecutor.StepHandler;
  readonly trustedActionHandler?: ControlFlowExecutor.TrustedActionHandler;
  readonly workerProfile?: StepGovernance.WorkerCapabilityProfile;
}

/** Optional runtime hooks service for customizing step/trusted-action execution in Wave 2 or tests. */
export class FactoryInterpreterHooks extends Context.Service<
  FactoryInterpreterHooks,
  DeclarativeInterpreterHooks
>()("t3/factory/interpreter/FactoryWorkflowInterpreter/FactoryInterpreterHooks") {}

interface InterpreterRunRow {
  readonly run_id: string;
  readonly project_id: string;
  readonly workflow_id: string;
  readonly version: number;
  readonly canonical_sha256: string;
  readonly template_pins_json: string;
  readonly node_ids_json: string;
  readonly definition_snapshot_json: string;
  readonly input_json: string;
  readonly idempotency_key: string;
  readonly status: InterpretedRunStatus;
  readonly current_node_id: string | null;
  readonly completed_node_ids_json: string;
  readonly execution_context_json: string;
  readonly pending_decision_id: string | null;
  readonly failure_reason: string | null;
  readonly pinned_at_ms: number;
  readonly started_at_ms: number;
  readonly updated_at_ms: number;
}

interface PersistedExecutionContext {
  readonly outputs: Record<string, Schema.Json>;
}

const MANAGED_TEMPLATE_IDS = new Set<string>([
  "refiner",
  "builder",
  "steering-classifier",
  "reviewer",
  "verifier",
  "planner",
]);

const storeError = (message: string, cause: unknown): FactoryAuthoringError =>
  new FactoryAuthoringError({
    reason: "store",
    message: `${message}: ${String(cause)}`,
  });

const jsonUnknownCodec = Schema.fromJsonString(Schema.Unknown);
const encodeJsonUnknown = Schema.encodeSync(jsonUnknownCodec);
const decodeJsonUnknown = Schema.decodeUnknownSync(jsonUnknownCodec);

const rowToPin = (row: InterpreterRunRow): InterpretedRunPin => ({
  runId: FactoryRunId.make(row.run_id),
  projectId: row.project_id as ProjectId,
  workflowId: row.workflow_id as WorkflowDefId,
  version: row.version,
  canonicalSha256: row.canonical_sha256 as Sha256Hex,
  pinnedTemplates: decodeJsonUnknown(row.template_pins_json) as Record<string, number>,
  nodeIds: decodeJsonUnknown(row.node_ids_json) as Array<WorkflowNodeId>,
  pinnedAtMs: row.pinned_at_ms,
});

const rowToRecord = (row: InterpreterRunRow): InterpretedRunRecord => ({
  runId: FactoryRunId.make(row.run_id),
  pin: rowToPin(row),
  status: row.status,
  currentNodeId: row.current_node_id as WorkflowNodeId | null,
  completedNodeIds: decodeJsonUnknown(row.completed_node_ids_json) as Array<WorkflowNodeId>,
  idempotencyKey: row.idempotency_key,
  startedAtMs: row.started_at_ms,
  updatedAtMs: row.updated_at_ms,
  failureReason: row.failure_reason,
});

const isTerminalStatus = (status: InterpretedRunStatus): boolean =>
  status === "completed" ||
  status === "failed" ||
  status === "budget_exceeded" ||
  status === "cancelled";

const makeFactoryWorkflowInterpreter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const definitionStore = yield* WorkflowDefinitionStorePort;
  const executor = yield* ControlFlowExecutor.ControlFlowExecutor;
  const validatorOpt = yield* Effect.serviceOption(WorkflowValidatorPort);
  const templateStoreOpt = yield* Effect.serviceOption(PromptTemplateStorePort);
  const hooksOpt = yield* Effect.serviceOption(FactoryInterpreterHooks);

  const readRunById = (runId: FactoryRunId) =>
    sql<InterpreterRunRow>`
      SELECT run_id, project_id, workflow_id, version, canonical_sha256,
             template_pins_json, node_ids_json, definition_snapshot_json, input_json,
             idempotency_key, status, current_node_id, completed_node_ids_json,
             execution_context_json, pending_decision_id, failure_reason,
             pinned_at_ms, started_at_ms, updated_at_ms
      FROM factory_interpreter_runs
      WHERE run_id = ${runId}
    `.pipe(Effect.mapError((cause) => storeError("Failed to read interpreted run", cause)));

  const readRunByIdempotencyKey = (idempotencyKey: string) =>
    sql<InterpreterRunRow>`
      SELECT run_id, project_id, workflow_id, version, canonical_sha256,
             template_pins_json, node_ids_json, definition_snapshot_json, input_json,
             idempotency_key, status, current_node_id, completed_node_ids_json,
             execution_context_json, pending_decision_id, failure_reason,
             pinned_at_ms, started_at_ms, updated_at_ms
      FROM factory_interpreter_runs
      WHERE idempotency_key = ${idempotencyKey}
    `.pipe(
      Effect.mapError((cause) =>
        storeError("Failed to read interpreted run by idempotency key", cause),
      ),
    );

  const persistProgress = Effect.fn("FactoryWorkflowInterpreter.persistProgress")(
    function* (input: {
      readonly runId: FactoryRunId;
      readonly status: InterpretedRunStatus;
      readonly currentNodeId: WorkflowNodeId | null;
      readonly completedNodeIds: ReadonlyArray<WorkflowNodeId>;
      readonly outputs: Readonly<Record<string, Schema.Json>>;
      readonly pendingDecisionId: SteeringDecisionId | null;
      readonly failureReason: string | null;
      readonly updatedAtMs: number;
    }) {
      const completedJson = encodeJsonUnknown(input.completedNodeIds);
      const contextJson = encodeJsonUnknown({
        outputs: input.outputs,
      } satisfies PersistedExecutionContext);
      yield* sql`
      UPDATE factory_interpreter_runs
      SET status = ${input.status},
          current_node_id = ${input.currentNodeId},
          completed_node_ids_json = ${completedJson},
          execution_context_json = ${contextJson},
          pending_decision_id = ${input.pendingDecisionId},
          failure_reason = ${input.failureReason},
          updated_at_ms = ${input.updatedAtMs}
      WHERE run_id = ${input.runId}
    `.pipe(Effect.mapError((cause) => storeError("Failed to update interpreted run state", cause)));
    },
  );

  const startInterpretedRun: WorkflowInterpreterPort["Service"]["startInterpretedRun"] = Effect.fn(
    "FactoryWorkflowInterpreter.startInterpretedRun",
  )(function* (input) {
    if (input.idempotencyKey.trim().length === 0) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "idempotencyKey must be non-empty.",
      });
    }

    // 1. Idempotency check: return existing pinned run unchanged
    const [existing] = yield* readRunByIdempotencyKey(input.idempotencyKey);
    if (existing !== undefined) {
      return rowToRecord(existing);
    }

    // 2. Resolve published version (explicit override or active published pointer)
    const publishedOpt =
      input.version !== undefined
        ? yield* definitionStore.getVersion(input.projectId, input.workflowId, input.version)
        : yield* definitionStore.getPublished(input.projectId, input.workflowId);
    if (Option.isNone(publishedOpt)) {
      return yield* new FactoryAuthoringError({
        reason: "not_found",
        message: `No published workflow found for ${input.workflowId}${input.version !== undefined ? `@${input.version}` : ""} in project ${input.projectId}.`,
      });
    }
    const published = publishedOpt.value;

    // 3. Static validation before launch (when WorkflowValidatorPort is wired)
    if (Option.isSome(validatorOpt)) {
      const validation = yield* validatorOpt.value.validate({
        definition: published.definition,
        actorPermissions: ["author_workflow", "publish_workflow"],
      });
      if (!validation.valid) {
        return yield* new FactoryAuthoringError({
          reason: "validation_failed",
          message: `Workflow ${published.definition.workflowId}@${published.definition.version} failed static validation before launch.`,
          validation,
        });
      }
    }

    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const runId = FactoryRunId.make(`interp-run-${NodeCrypto.randomUUID()}`);
    const nodeIds = published.definition.nodes.map((node) => node.nodeId);
    const templatePinsJson = encodeJsonUnknown(published.definition.pinnedTemplates);
    const nodeIdsJson = encodeJsonUnknown(nodeIds);
    const definitionSnapshotJson = encodeJsonUnknown(published.definition);
    const inputJson = encodeJsonUnknown(input.input);
    const initialContextJson = encodeJsonUnknown({
      outputs: {},
    } satisfies PersistedExecutionContext);

    // 4. Pin immutable (workflowId, version, canonicalSha256, templatePins, nodeIds, definition) in SQLite
    yield* sql`
      INSERT INTO factory_interpreter_runs (
        run_id, project_id, workflow_id, version, canonical_sha256,
        template_pins_json, node_ids_json, definition_snapshot_json, input_json,
        idempotency_key, status, current_node_id, completed_node_ids_json,
        execution_context_json, pending_decision_id, failure_reason,
        pinned_at_ms, started_at_ms, updated_at_ms
      ) VALUES (
        ${runId}, ${input.projectId}, ${published.definition.workflowId},
        ${published.definition.version}, ${published.canonicalSha256},
        ${templatePinsJson}, ${nodeIdsJson}, ${definitionSnapshotJson}, ${inputJson},
        ${input.idempotencyKey}, 'running', ${published.definition.entryNodeId}, '[]',
        ${initialContextJson}, NULL, NULL,
        ${nowMs}, ${nowMs}, ${nowMs}
      )
    `.pipe(Effect.mapError((cause) => storeError("Failed to pin interpreted run", cause)));

    // 5. Pin prompt templates in PromptTemplateStorePort for every version present in the store
    if (Option.isSome(templateStoreOpt)) {
      const templatesToPin: Array<{
        readonly templateId: ManagedPromptTemplateId;
        readonly version: number;
      }> = [];
      for (const [templateId, version] of Object.entries(published.definition.pinnedTemplates)) {
        if (!MANAGED_TEMPLATE_IDS.has(templateId)) continue;
        const stored = yield* templateStoreOpt.value
          .getVersion(input.projectId, templateId as ManagedPromptTemplateId, version)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(stored)) {
          templatesToPin.push({
            templateId: templateId as ManagedPromptTemplateId,
            version,
          });
        }
      }
      if (templatesToPin.length > 0) {
        yield* templateStoreOpt.value
          .pinForRun({
            runId,
            projectId: input.projectId,
            templateVersions: templatesToPin,
            nowMs,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryAuthoringError({
                  reason: "store",
                  message: `Failed to pin prompt templates for run ${runId}: ${err.message}`,
                }),
            ),
          );
      }
    }

    // 6. Execute declarative graph from entryNodeId
    const hooks = Option.getOrUndefined(hooksOpt);
    const execResult = yield* executor.executeGraph({
      runId,
      definition: published.definition,
      input: input.input,
      ...(hooks?.workerProfile !== undefined ? { workerProfile: hooks.workerProfile } : {}),
      ...(hooks?.stepHandler !== undefined ? { stepHandler: hooks.stepHandler } : {}),
      ...(hooks?.trustedActionHandler !== undefined
        ? { trustedActionHandler: hooks.trustedActionHandler }
        : {}),
    });

    const updatedAtMs = yield* Clock.currentTimeMillis;
    yield* persistProgress({
      runId,
      status: execResult.status,
      currentNodeId: execResult.currentNodeId,
      completedNodeIds: execResult.completedNodeIds,
      outputs: execResult.outputs,
      pendingDecisionId: execResult.pendingDecisionId,
      failureReason: execResult.failureReason,
      updatedAtMs,
    });

    const pin: InterpretedRunPin = {
      runId,
      projectId: input.projectId,
      workflowId: published.definition.workflowId,
      version: published.definition.version,
      canonicalSha256: published.canonicalSha256,
      pinnedTemplates: { ...published.definition.pinnedTemplates },
      nodeIds,
      pinnedAtMs: nowMs,
    };

    return {
      runId,
      pin,
      status: execResult.status,
      currentNodeId: execResult.currentNodeId,
      completedNodeIds: execResult.completedNodeIds,
      idempotencyKey: input.idempotencyKey,
      startedAtMs: nowMs,
      updatedAtMs,
      failureReason: execResult.failureReason,
    };
  });

  const resumeRun: WorkflowInterpreterPort["Service"]["resumeRun"] = Effect.fn(
    "FactoryWorkflowInterpreter.resumeRun",
  )(function* (runId) {
    const [row] = yield* readRunById(runId);
    if (row === undefined) {
      return yield* new FactoryAuthoringError({
        reason: "not_found",
        message: `Interpreted run ${runId} not found.`,
      });
    }

    const record = rowToRecord(row);
    if (isTerminalStatus(record.status) || record.currentNodeId === null) {
      return record;
    }

    // Strictly resolve the exact pinned version (NEVER float to active published pointer!)
    const pinnedVersionOpt = yield* definitionStore.getVersion(
      record.pin.projectId,
      record.pin.workflowId,
      record.pin.version,
    );
    if (Option.isNone(pinnedVersionOpt)) {
      return yield* new FactoryAuthoringError({
        reason: "immutable_version",
        message: `Pinned workflow ${record.pin.workflowId}@${record.pin.version} is missing from definition store.`,
      });
    }
    if (pinnedVersionOpt.value.canonicalSha256 !== record.pin.canonicalSha256) {
      return yield* new FactoryAuthoringError({
        reason: "immutable_version",
        message: `Pinned workflow ${record.pin.workflowId}@${record.pin.version} SHA-256 mismatch (expected ${record.pin.canonicalSha256}, found ${pinnedVersionOpt.value.canonicalSha256}).`,
      });
    }

    const pinnedDefinition = decodeJsonUnknown(
      row.definition_snapshot_json,
    ) as WorkflowDefinitionV1;
    const pinnedInput = decodeJsonUnknown(row.input_json) as Schema.Json;
    const savedContext = decodeJsonUnknown(row.execution_context_json) as PersistedExecutionContext;
    const hooks = Option.getOrUndefined(hooksOpt);

    const execResult = yield* executor.executeGraph({
      runId,
      definition: pinnedDefinition,
      input: pinnedInput,
      startNodeId: record.currentNodeId,
      initialCompletedNodeIds: record.completedNodeIds,
      initialOutputs: savedContext.outputs,
      ...(hooks?.workerProfile !== undefined ? { workerProfile: hooks.workerProfile } : {}),
      ...(hooks?.stepHandler !== undefined ? { stepHandler: hooks.stepHandler } : {}),
      ...(hooks?.trustedActionHandler !== undefined
        ? { trustedActionHandler: hooks.trustedActionHandler }
        : {}),
    });

    const updatedAtMs = yield* Clock.currentTimeMillis;
    yield* persistProgress({
      runId,
      status: execResult.status,
      currentNodeId: execResult.currentNodeId,
      completedNodeIds: execResult.completedNodeIds,
      outputs: execResult.outputs,
      pendingDecisionId: execResult.pendingDecisionId,
      failureReason: execResult.failureReason,
      updatedAtMs,
    });

    return {
      ...record,
      status: execResult.status,
      currentNodeId: execResult.currentNodeId,
      completedNodeIds: execResult.completedNodeIds,
      updatedAtMs,
      failureReason: execResult.failureReason,
    };
  });

  const getRunNodePin: WorkflowInterpreterPort["Service"]["getRunNodePin"] = Effect.fn(
    "FactoryWorkflowInterpreter.getRunNodePin",
  )(function* (runId) {
    const [row] = yield* readRunById(runId);
    return row === undefined ? Option.none() : Option.some(rowToPin(row));
  });

  return WorkflowInterpreterPort.of({
    startInterpretedRun,
    resumeRun,
    getRunNodePin,
  });
});

/** Thin `WorkflowInterpreterPort` layer requiring `ControlFlowExecutor`, `SqlClient`, and `WorkflowDefinitionStorePort`. */
const layerWorkflowInterpreter = Layer.effect(
  WorkflowInterpreterPort,
  makeFactoryWorkflowInterpreter,
);

/**
 * Full Builder 2 interpreter stack for Wave 2 `DRuntime.ts` wiring.
 * Provides `StepGovernance`, `ControlFlowExecutor`, and `WorkflowInterpreterPort`.
 */
export const layer = layerWorkflowInterpreter.pipe(
  Layer.provideMerge(ControlFlowExecutor.layer),
  Layer.provideMerge(StepGovernance.layer),
);

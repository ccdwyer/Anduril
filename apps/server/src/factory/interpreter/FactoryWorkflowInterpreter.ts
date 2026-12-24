// oxlint-disable-next-line effecttsgo/node-builtin-import -- UUID generation for interpreted workflow run IDs.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import {
  FactoryAuthoringError,
  type WorkflowDefId,
  type WorkflowDefinitionV1,
  type WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { ManagedPromptTemplateId } from "@t3tools/contracts/factoryPromptTemplates";
import type { SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  canonicalDefinitionSha256,
  canonicalizeJsonValue,
} from "../authoring/registry/CanonicalSerializer.ts";
import { PromptTemplateStorePort } from "../authoring/templates/PromptTemplateStorePort.ts";
import { WorkflowDefinitionStorePort } from "../authoring/registry/WorkflowDefinitionStorePort.ts";
import {
  InterpreterIdentityMismatch,
  WorkflowInterpreterPort,
  type InterpretedRunPin,
  type InterpretedRunRecord,
  type InterpretedRunStatus,
  type StartInterpretedRunInput,
} from "./WorkflowInterpreterPort.ts";
import { WorkflowValidatorPort } from "../authoring/validator/WorkflowValidatorPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { recordTerminalRunOutcome } from "../org/budgets/RunOutcomeRecorder.ts";
import * as ControlFlowExecutor from "./ControlFlowExecutor.ts";
import * as StepGovernance from "./StepGovernance.ts";

/** Upstream durable workflow entrypoint name for the factory-owned declarative interpreter (`D-1`). */
export const DECLARATIVE_INTERPRETER_WORKFLOW_NAME = "factory.declarative.interpreter" as const;

export interface DeclarativeInterpreterHooks {
  readonly stepHandler?: ControlFlowExecutor.StepHandler;
  readonly trustedActionHandler?: ControlFlowExecutor.TrustedActionHandler;
  readonly beforeTrustedAction?: ControlFlowExecutor.BeforeTrustedAction;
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
  readonly requestId?: FactoryRequestId;
  readonly outputs: Record<string, Schema.Json>;
  readonly fanOutCursors?: ControlFlowExecutor.FanOutBranchCursors;
  readonly activeFanOutNodeId?: WorkflowNodeId | null;
}

const SCOPED_IDEM_PREFIX = "proj-idem\u001f";

const encodeScopedIdempotencyKey = (projectId: ProjectId, key: string): string =>
  `${SCOPED_IDEM_PREFIX}${projectId}\u001f${key}`;

const decodeScopedIdempotencyKey = (projectId: string, stored: string): string => {
  const prefix = `${SCOPED_IDEM_PREFIX}${projectId}\u001f`;
  return stored.startsWith(prefix) ? stored.slice(prefix.length) : stored;
};

const isTemplateId = Schema.is(ManagedPromptTemplateId);

class InterpreterRunBusy extends FactoryAuthoringError.extend<InterpreterRunBusy>(
  "InterpreterRunBusy",
)({
  activeRunId: FactoryRunId,
}) {}

class InterpreterCheckpointFailed extends FactoryAuthoringError.extend<InterpreterCheckpointFailed>(
  "InterpreterCheckpointFailed",
)({
  checkpointRunId: FactoryRunId,
}) {}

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
  idempotencyKey: decodeScopedIdempotencyKey(row.project_id, row.idempotency_key),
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

  // S3-18: Scope idempotency key lookup strictly by (project_id, idempotency_key).
  const readRunByIdempotencyKey = (projectId: ProjectId, idempotencyKey: string) => {
    const scopedKey = encodeScopedIdempotencyKey(projectId, idempotencyKey);
    return sql<InterpreterRunRow>`
      SELECT run_id, project_id, workflow_id, version, canonical_sha256,
             template_pins_json, node_ids_json, definition_snapshot_json, input_json,
             idempotency_key, status, current_node_id, completed_node_ids_json,
             execution_context_json, pending_decision_id, failure_reason,
             pinned_at_ms, started_at_ms, updated_at_ms
      FROM factory_interpreter_runs
      WHERE project_id = ${projectId}
        AND (idempotency_key = ${scopedKey} OR idempotency_key = ${idempotencyKey})
      LIMIT 1
    `.pipe(
      Effect.mapError((cause) =>
        storeError("Failed to read interpreted run by idempotency key", cause),
      ),
    );
  };

  const progressFor = (
    runId: FactoryRunId,
    initial: Pick<
      InterpreterRunRow,
      | "status"
      | "current_node_id"
      | "completed_node_ids_json"
      | "execution_context_json"
      | "updated_at_ms"
    >,
    requestId: FactoryRequestId | undefined,
  ) => {
    let expected = initial;
    const persist = Effect.fn("FactoryWorkflowInterpreter.persistProgress")(function* (
      snapshot: ControlFlowExecutor.NodeCheckpointSnapshot,
      status: InterpretedRunStatus,
      pendingDecisionId: SteeringDecisionId | null,
      failureReason: string | null,
    ) {
      const updatedAtMs = yield* Clock.currentTimeMillis;
      const completedJson = encodeJsonUnknown(snapshot.completedNodeIds);
      const contextJson = encodeJsonUnknown({
        ...(requestId !== undefined ? { requestId } : {}),
        outputs: snapshot.outputs,
        fanOutCursors: snapshot.fanOutCursors,
        activeFanOutNodeId: snapshot.activeFanOutNodeId,
      } satisfies PersistedExecutionContext);
      // Concurrent workers can checkpoint in the same millisecond. Compare the
      // actual progress as well as the clock before advancing the cursor.
      const rows = yield* sql<{ run_id: string }>`
        UPDATE factory_interpreter_runs
        SET status = ${status}, current_node_id = ${snapshot.currentNodeId},
            completed_node_ids_json = ${completedJson}, execution_context_json = ${contextJson},
            pending_decision_id = ${pendingDecisionId}, failure_reason = ${failureReason},
            updated_at_ms = ${updatedAtMs}
        WHERE run_id = ${runId} AND status = ${expected.status}
          AND current_node_id IS ${expected.current_node_id}
          AND updated_at_ms = ${expected.updated_at_ms}
          AND completed_node_ids_json = ${expected.completed_node_ids_json}
          AND execution_context_json = ${expected.execution_context_json}
        RETURNING run_id
      `.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to update interpreted run state", { cause }),
        ),
        Effect.mapError(
          () =>
            new InterpreterCheckpointFailed({
              reason: "store",
              message: "Failed to update interpreted run state",
              checkpointRunId: runId,
            }),
        ),
      );
      if (!rows.length)
        return yield* new FactoryAuthoringError({
          reason: "store",
          message: `Run ${runId} changed during execution. Reload its latest checkpoint before continuing.`,
        });
      expected = {
        status,
        current_node_id: snapshot.currentNodeId,
        completed_node_ids_json: completedJson,
        execution_context_json: contextJson,
        updated_at_ms: updatedAtMs,
      };
      return updatedAtMs;
    });
    return {
      checkpoint: (snapshot: ControlFlowExecutor.NodeCheckpointSnapshot) =>
        persist(
          snapshot,
          snapshot.currentNodeId === null ? "completed" : "running",
          null,
          null,
        ).pipe(Effect.asVoid),
      finish: (result: ControlFlowExecutor.ExecuteGraphResult) =>
        expected.status === "completed"
          ? Effect.succeed(expected.updated_at_ms)
          : persist(result, result.status, result.pendingDecisionId, result.failureReason),
    };
  };

  // A gate can wake while its initial segment is still running.
  const activeRunIds = new Set<string>();
  const acquireRun = (runId: FactoryRunId) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        if (activeRunIds.has(runId))
          return yield* new InterpreterRunBusy({
            reason: "store",
            activeRunId: runId,
            message: `concurrent_resume_in_progress: Interpreted run ${runId} is already executing.`,
          });
        activeRunIds.add(runId);
      }),
      () =>
        Effect.sync(() => {
          activeRunIds.delete(runId);
        }),
    );

  const pinTemplates = Effect.fn("FactoryWorkflowInterpreter.pinTemplates")(function* (
    runId: FactoryRunId,
    definition: WorkflowDefinitionV1,
    nowMs: number,
  ) {
    if (Option.isNone(templateStoreOpt)) return;
    // Only pinForRun resolves both built-ins and custom versions and checks a prior digest.
    const templateVersions = Object.entries(definition.pinnedTemplates).flatMap(
      ([templateId, version]) => (isTemplateId(templateId) ? [{ templateId, version }] : []),
    );
    if (!templateVersions.length) return;
    yield* templateStoreOpt.value
      .pinForRun({ runId, projectId: definition.projectId, templateVersions, nowMs })
      .pipe(
        Effect.mapError((err) =>
          storeError("Failed to pin prompt templates for run " + runId, err.message),
        ),
      );
  });

  const startInterpretedRun: WorkflowInterpreterPort["Service"]["startInterpretedRun"] = Effect.fn(
    "FactoryWorkflowInterpreter.startInterpretedRun",
  )(function* (input) {
    if (input.idempotencyKey.trim().length === 0) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "idempotencyKey must be non-empty.",
      });
    }

    // C2 pins the run before provider admission. A running cursor alone is not a start receipt.
    const [existing] = yield* readRunByIdempotencyKey(input.projectId, input.idempotencyKey);
    if (
      input.resumeDigest !== undefined &&
      (!existing ||
        !input.runId ||
        !input.starterRunId ||
        input.runId !== `interp-run-${input.starterRunId}` ||
        input.version === undefined ||
        !input.requestId ||
        existing.canonical_sha256 !== input.resumeDigest ||
        existing.idempotency_key !==
          encodeScopedIdempotencyKey(input.projectId, input.idempotencyKey) ||
        encodeJsonUnknown(canonicalizeJsonValue(decodeJsonUnknown(existing.input_json))) !==
          encodeJsonUnknown(canonicalizeJsonValue(input.input)))
    ) {
      return yield* new InterpreterIdentityMismatch({
        reason: "invalid_input",
        message: "The original build could not be matched. Submit a new request.",
      });
    }
    if (existing !== undefined) {
      const saved = decodeJsonUnknown(existing.execution_context_json) as PersistedExecutionContext;
      if (
        (input.requestId !== undefined &&
          (input.resumeDigest !== undefined || saved.requestId !== undefined) &&
          input.requestId !== saved.requestId) ||
        (input.runId !== undefined && input.runId !== existing.run_id) ||
        input.workflowId !== existing.workflow_id ||
        (input.version !== undefined && input.version !== existing.version)
      ) {
        return yield* new InterpreterIdentityMismatch({
          reason: "invalid_input",
          message: "The selected workflow changed. Review and submit again.",
        });
      }
      if (input.runId !== undefined && existing.status === "running") {
        return yield* resumeRun(input.runId, input);
      }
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
    const runId = input.runId ?? FactoryRunId.make(`interp-run-${NodeCrypto.randomUUID()}`);
    const nodeIds = published.definition.nodes.map((node) => node.nodeId);
    const templatePinsJson = encodeJsonUnknown(published.definition.pinnedTemplates);
    const nodeIdsJson = encodeJsonUnknown(nodeIds);
    const definitionSnapshotJson = encodeJsonUnknown(published.definition);
    const inputJson = encodeJsonUnknown(input.input);
    const initialContextJson = encodeJsonUnknown({
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      outputs: {},
    } satisfies PersistedExecutionContext);

    const scopedIdempotencyKey = encodeScopedIdempotencyKey(input.projectId, input.idempotencyKey);

    yield* acquireRun(runId);
    // 4. Pin immutable (workflowId, version, canonicalSha256, templatePins, nodeIds, definition) in SQLite
    const activeStarter =
      input.starterRunId === undefined
        ? sql`1`
        : sql`EXISTS (
            SELECT 1 FROM factory_workflow_starter_runs
            WHERE run_id=${input.starterRunId} AND project_id=${input.projectId}
              AND workflow_name=${input.workflowId} AND idempotency_key=${input.idempotencyKey}
              AND status IN ('pending', 'running')
          )`;
    const [pinned] = yield* sql`
      INSERT INTO factory_interpreter_runs (
        run_id, project_id, workflow_id, version, canonical_sha256,
        template_pins_json, node_ids_json, definition_snapshot_json, input_json,
        idempotency_key, status, current_node_id, completed_node_ids_json,
        execution_context_json, pending_decision_id, failure_reason,
        pinned_at_ms, started_at_ms, updated_at_ms
      ) SELECT
        ${runId}, ${input.projectId}, ${published.definition.workflowId},
        ${published.definition.version}, ${published.canonicalSha256},
        ${templatePinsJson}, ${nodeIdsJson}, ${definitionSnapshotJson}, ${inputJson},
        ${scopedIdempotencyKey}, 'running', ${published.definition.entryNodeId}, '[]',
        ${initialContextJson}, NULL, NULL,
        ${nowMs}, ${nowMs}, ${nowMs}
      WHERE ${activeStarter}
      RETURNING run_id
    `.pipe(Effect.mapError((cause) => storeError("Failed to pin interpreted run", cause)));
    if (!pinned) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "Failed to acknowledge admitted run.",
      });
    }

    yield* pinTemplates(runId, published.definition, nowMs);

    // 6. Execute declarative graph from entryNodeId with per-node durable checkpointing (S3-18)
    const hooks = Option.getOrUndefined(hooksOpt);
    const ledgerOpt = yield* Effect.serviceOption(ExecutionLedgerStore);
    let resolvedRequestId: FactoryRequestId | undefined = input.requestId;
    if (resolvedRequestId === undefined && Option.isSome(ledgerOpt)) {
      const corrOpt = yield* ledgerOpt.value
        .getCorrelationByInterpretedRun(runId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(corrOpt)) {
        resolvedRequestId = FactoryRequestId.make(corrOpt.value.requestId);
      }
    }
    const progress = progressFor(
      runId,
      {
        status: "running",
        current_node_id: published.definition.entryNodeId,
        completed_node_ids_json: "[]",
        execution_context_json: initialContextJson,
        updated_at_ms: nowMs,
      },
      resolvedRequestId,
    );
    const execResult = yield* executor.executeGraph({
      runId,
      definition: published.definition,
      input: input.input,
      ...(resolvedRequestId !== undefined ? { requestId: resolvedRequestId } : {}),
      onNodeCheckpoint: progress.checkpoint,
      ...(hooks?.workerProfile !== undefined ? { workerProfile: hooks.workerProfile } : {}),
      ...(hooks?.stepHandler !== undefined ? { stepHandler: hooks.stepHandler } : {}),
      ...(hooks?.trustedActionHandler !== undefined
        ? { trustedActionHandler: hooks.trustedActionHandler }
        : {}),
      ...(hooks?.beforeTrustedAction !== undefined
        ? { beforeTrustedAction: hooks.beforeTrustedAction }
        : {}),
    });

    const updatedAtMs = yield* progress.finish(execResult);
    if (isTerminalStatus(execResult.status)) yield* recordTerminalRunOutcome(sql, runId);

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
  }, Effect.scoped);

  const resumeRun = Effect.fn("FactoryWorkflowInterpreter.resumeRun")(function* (
    runId: FactoryRunId,
    retry?: StartInterpretedRunInput,
  ) {
    yield* acquireRun(runId);
    const [row] = yield* readRunById(runId);
    if (row === undefined) {
      return yield* new FactoryAuthoringError({
        reason: "not_found",
        message: `Interpreted run ${runId} not found.`,
      });
    }

    const record = rowToRecord(row);
    if (isTerminalStatus(record.status) || (retry !== undefined && record.status !== "running")) {
      // A resume of an ended run retries a write that failed earlier; a recorded run is left alone.
      if (isTerminalStatus(record.status)) yield* recordTerminalRunOutcome(sql, runId);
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
    // S3-18: Verify definition_snapshot_json canonical SHA-256 matches the pinned immutable digest on resume!
    const snapshotSha = canonicalDefinitionSha256(pinnedDefinition);
    if (snapshotSha !== record.pin.canonicalSha256) {
      return yield* new FactoryAuthoringError({
        reason: "immutable_version",
        message: `Persisted definition_snapshot_json SHA-256 mismatch on resume for run ${runId} (expected ${record.pin.canonicalSha256}, computed ${snapshotSha}).`,
      });
    }

    if (record.currentNodeId === null) {
      return yield* new FactoryAuthoringError({
        reason: "store",
        message: `Run ${runId} has no recovery cursor. Inspect its last checkpoint before retrying.`,
      });
    }
    yield* pinTemplates(runId, pinnedDefinition, record.pin.pinnedAtMs);
    const pinnedInput = decodeJsonUnknown(row.input_json) as Schema.Json;
    const savedContext = decodeJsonUnknown(row.execution_context_json) as PersistedExecutionContext;
    const hooks = Option.getOrUndefined(hooksOpt);

    // S3-11: When paused inside a fanout, re-enter the fanout node with persisted per-branch cursors so all sibling branches & gates complete!
    const resumeStartNodeId = savedContext.activeFanOutNodeId ?? record.currentNodeId;
    const ledgerOpt = yield* Effect.serviceOption(ExecutionLedgerStore);
    let resolvedRequestId = savedContext.requestId ?? retry?.requestId;
    if (resolvedRequestId === undefined && Option.isSome(ledgerOpt)) {
      const corrOpt = yield* ledgerOpt.value
        .getCorrelationByInterpretedRun(runId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(corrOpt)) {
        resolvedRequestId = FactoryRequestId.make(corrOpt.value.requestId);
      }
    }

    const progress = progressFor(runId, row, resolvedRequestId);
    const execResult = yield* executor.executeGraph({
      runId,
      definition: pinnedDefinition,
      input: pinnedInput,
      startNodeId: resumeStartNodeId,
      ...(resolvedRequestId !== undefined ? { requestId: resolvedRequestId } : {}),
      initialCompletedNodeIds: record.completedNodeIds,
      initialOutputs: savedContext.outputs,
      ...(savedContext.fanOutCursors !== undefined
        ? { initialFanOutCursors: savedContext.fanOutCursors }
        : {}),
      onNodeCheckpoint: progress.checkpoint,
      ...(hooks?.workerProfile !== undefined ? { workerProfile: hooks.workerProfile } : {}),
      ...(hooks?.stepHandler !== undefined ? { stepHandler: hooks.stepHandler } : {}),
      ...(hooks?.trustedActionHandler !== undefined
        ? { trustedActionHandler: hooks.trustedActionHandler }
        : {}),
      ...(hooks?.beforeTrustedAction !== undefined
        ? { beforeTrustedAction: hooks.beforeTrustedAction }
        : {}),
    });

    const updatedAtMs = yield* progress.finish(execResult);
    if (isTerminalStatus(execResult.status)) yield* recordTerminalRunOutcome(sql, runId);

    return {
      ...record,
      status: execResult.status,
      currentNodeId: execResult.currentNodeId,
      completedNodeIds: execResult.completedNodeIds,
      updatedAtMs,
      failureReason: execResult.failureReason,
    };
  }, Effect.scoped);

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

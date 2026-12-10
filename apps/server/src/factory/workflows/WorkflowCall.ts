// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic SHA-256 IDs for replay-stable workflow Call edges across restarts.
import * as NodeCrypto from "node:crypto";

import {
  FactoryRunId,
  FactoryWorkflowCompError,
  WorkflowEdgeId,
  type FactoryStepId,
  type ProjectId,
  type SlotHandoffMode,
  type SlotId,
  type WorkflowCallSpec,
  type WorkflowCompositionNodeStatus,
  type WorkflowPin,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { WorkflowCallResult } from "../c2/ports/WorkflowCompositionPort.ts";
import { WorkflowStarterPort, type WorkflowStarterError } from "../c2/ports/WorkflowStarterPort.ts";
import { WorkflowResourceManager } from "./WorkflowResourceManager.ts";

export interface ChildWorkflowSchemaContract<I = unknown, O = unknown> {
  readonly pin: WorkflowPin;
  readonly inputSchema: Schema.Top & { readonly Type: I };
  readonly outputSchema: Schema.Top & { readonly Type: O };
}

export interface WorkflowCallRecord {
  readonly edgeId: WorkflowEdgeId;
  readonly parentRunId: FactoryRunId;
  readonly parentStepId: FactoryStepId;
  readonly projectId: ProjectId;
  readonly childRunId: FactoryRunId;
  readonly childWorkflowName: string;
  readonly childVersion: number;
  readonly idempotencyKey: string;
  readonly timeoutMs: number;
  readonly slotHandoff: SlotHandoffMode;
  readonly slotId: SlotId | null;
  readonly slotTransferred: boolean;
  readonly status: WorkflowCompositionNodeStatus;
  readonly errorMessage: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

const DEFAULT_MAX_COMPOSITION_DEPTH = 8;

export interface WorkflowCallInput extends WorkflowCallSpec {
  readonly depth?: number;
  readonly ancestors?: ReadonlyArray<WorkflowPin>;
}

export interface WorkflowCallOptions {
  readonly contracts?: ReadonlyArray<ChildWorkflowSchemaContract>;
  readonly maxDepth?: number;
  readonly requireRegisteredContract?: boolean;
}

/**
 * C2-9 version-pinned synchronous child `Call` primitive with typed schema validation,
 * pre-call slot handoff, immediate cancel/timeout propagation, depth/cycle limits, and SQLite edge persistence.
 */
export class WorkflowCall extends Context.Service<
  WorkflowCall,
  {
    readonly registerContract: (contract: ChildWorkflowSchemaContract) => Effect.Effect<void>;
    readonly callChild: (
      spec: WorkflowCallInput,
    ) => Effect.Effect<WorkflowCallResult, FactoryWorkflowCompError>;
    readonly callTyped: <I, O>(
      spec: WorkflowCallInput,
      schemas: {
        readonly inputSchema: Schema.Top & { readonly Type: I };
        readonly outputSchema: Schema.Top & { readonly Type: O };
      },
    ) => Effect.Effect<
      Omit<WorkflowCallResult, "output"> & { readonly output: O },
      FactoryWorkflowCompError
    >;
    readonly listCallsForParent: (
      parentRunId: FactoryRunId,
    ) => Effect.Effect<ReadonlyArray<WorkflowCallRecord>, FactoryWorkflowCompError>;
    readonly markCallCancelled: (
      childRunId: FactoryRunId,
      reason: string,
    ) => Effect.Effect<void, FactoryWorkflowCompError>;
  }
>()("t3/factory/workflows/WorkflowCall") {}

interface CallRow {
  readonly edge_id: string;
  readonly parent_run_id: string;
  readonly parent_step_id: string;
  readonly project_id: string;
  readonly child_run_id: string;
  readonly child_workflow_name: string;
  readonly child_version: number;
  readonly idempotency_key: string;
  readonly timeout_ms: number;
  readonly slot_handoff: SlotHandoffMode;
  readonly slot_id: string | null;
  readonly slot_transferred: number;
  readonly status: WorkflowCompositionNodeStatus;
  readonly error_message: string | null;
  readonly started_at_ms: number;
  readonly ended_at_ms: number | null;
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

const contractKey = (pin: WorkflowPin): string => `${pin.workflowName}@v${pin.version}`;

const sha256Prefix = (value: string, length = 24): string =>
  NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex").slice(0, length);

const canonicalJsonString = (value: unknown): string => {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJsonString).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(obj[k])}`).join(",")}}`;
};

const encodeUnknownJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));

const decodeWithSchema = <A>(
  schema: Schema.Top & { readonly Type: A },
  value: unknown,
  label: string,
): Effect.Effect<A, FactoryWorkflowCompError> =>
  Schema.decodeUnknownEffect(schema as unknown as Schema.Codec<A, unknown, never, never>)(
    value,
  ).pipe(
    Effect.mapError(
      (err) =>
        new FactoryWorkflowCompError({
          reason: "invalid_input",
          message: `Typed ${label} validation failed: ${String(err)}`,
        }),
    ),
  );

const makeWith = Effect.fn("WorkflowCall.makeWith")(function* (options: WorkflowCallOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const starter = yield* WorkflowStarterPort;
  const resources = yield* WorkflowResourceManager;

  const maxDepth = Math.max(1, Math.trunc(options.maxDepth ?? DEFAULT_MAX_COMPOSITION_DEPTH));
  const requireRegisteredContract = options.requireRegisteredContract ?? false;
  const contractsByKey = new Map<string, ChildWorkflowSchemaContract>();
  const registeredVersionsByName = new Map<string, Set<number>>();

  const addContract = (contract: ChildWorkflowSchemaContract) => {
    contractsByKey.set(contractKey(contract.pin), contract);
    const versions = registeredVersionsByName.get(contract.pin.workflowName) ?? new Set<number>();
    versions.add(contract.pin.version);
    registeredVersionsByName.set(contract.pin.workflowName, versions);
  };

  for (const contract of options.contracts ?? []) {
    addContract(contract);
  }

  const registerContract: WorkflowCall["Service"]["registerContract"] = Effect.fn(
    "WorkflowCall.registerContract",
  )((contract) => Effect.sync(() => addContract(contract)));

  const inspectAncestry = Effect.fn("WorkflowCall.inspectAncestry")(function* (
    spec: WorkflowCallInput,
  ) {
    const ancestorKeys = new Set<string>((spec.ancestors ?? []).map((pin) => contractKey(pin)));
    let computedDepth = spec.depth ?? 0;
    let cursorRunId: FactoryRunId | null = spec.parentRunId;
    const visitedRuns = new Set<string>();
    let walkedDepth = 0;

    while (cursorRunId !== null && !visitedRuns.has(cursorRunId) && walkedDepth <= maxDepth + 2) {
      visitedRuns.add(cursorRunId);

      // Check starter metadata for the current run (catches depth-1 self-calls from root runs).
      const statusOpt = yield* starter
        .getRunStatus(cursorRunId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(statusOpt)) {
        ancestorKeys.add(`${statusOpt.value.workflowName}@v${statusOpt.value.version}`);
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

      cursorRunId = null;
    }

    computedDepth = Math.max(computedDepth, walkedDepth);
    return {
      depth: computedDepth,
      ancestorKeys,
    };
  });

  const executeCall = Effect.fn("WorkflowCall.executeCall")(function* (
    spec: WorkflowCallInput,
    explicitSchemas?: {
      readonly inputSchema: Schema.Top;
      readonly outputSchema: Schema.Top;
    },
  ) {
    if (spec.timeoutMs <= 0) {
      return yield* new FactoryWorkflowCompError({
        reason: "invalid_input",
        message: `Workflow Call timeoutMs must be positive, got ${spec.timeoutMs}.`,
      });
    }

    // S2-22: Enforce depth limit and ancestor cycle detection before any side effects.
    const { depth, ancestorKeys } = yield* inspectAncestry(spec);
    const targetPinKey = contractKey(spec.child);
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

    // Enforce exact version pin against registered contracts so a Call never floats to latest.
    const knownVersions = registeredVersionsByName.get(spec.child.workflowName);
    if (knownVersions !== undefined && !knownVersions.has(spec.child.version)) {
      return yield* new FactoryWorkflowCompError({
        reason: "version_mismatch",
        message: `Child workflow "${spec.child.workflowName}" is pinned to v${spec.child.version}, which is not registered (available: ${[...knownVersions].sort((a, b) => a - b).join(", ")}).`,
      });
    }
    if (
      (requireRegisteredContract || registeredVersionsByName.size > 0) &&
      explicitSchemas === undefined &&
      !contractsByKey.has(targetPinKey)
    ) {
      return yield* new FactoryWorkflowCompError({
        reason: "not_found",
        message: `Child workflow contract "${targetPinKey}" is not registered.`,
      });
    }

    const registeredContract = contractsByKey.get(targetPinKey);
    const inputSchema = explicitSchemas?.inputSchema ?? registeredContract?.inputSchema;
    const outputSchema = explicitSchemas?.outputSchema ?? registeredContract?.outputSchema;

    if (inputSchema !== undefined) {
      yield* decodeWithSchema(
        inputSchema as Schema.Top & { readonly Type: unknown },
        spec.input,
        `input for ${targetPinKey}`,
      );
    }

    // S2-10 & R2-S2-16: Deterministic replay-stable logical key including a canonical SHA-256 digest
    // of `spec.input` so loop re-entry or retries with different inputs execute fresh while identical
    // replays remain idempotent.
    const inputDigest = sha256Prefix(canonicalJsonString(spec.input), 16);
    const idempotencyKey = `${encodeURIComponent(spec.parentRunId)}/${encodeURIComponent(spec.parentStepId)}/${encodeURIComponent(targetPinKey)}/${inputDigest}`;
    const existingRows = yield* sql<CallRow & { readonly output_json: string | null }>`
      SELECT edge_id, parent_run_id, parent_step_id, project_id, child_run_id,
             child_workflow_name, child_version, idempotency_key, output_json, timeout_ms,
             slot_handoff, slot_id, slot_transferred, status, error_message,
             started_at_ms, ended_at_ms
      FROM factory_workflow_calls
      WHERE idempotency_key = ${idempotencyKey}
      LIMIT 1
    `.pipe(
      Effect.mapError((cause) =>
        storeError("Failed looking up existing workflow call edge", cause),
      ),
    );

    const existingEdge = existingRows[0];
    if (existingEdge !== undefined && existingEdge.status === "completed") {
      const decodedOutput: Schema.Json =
        existingEdge.output_json === null
          ? null
          : yield* decodeUnknownJsonString(existingEdge.output_json).pipe(
              Effect.orElseSucceed(() => null as Schema.Json),
            );
      return {
        edgeId: WorkflowEdgeId.make(existingEdge.edge_id),
        childRunId: FactoryRunId.make(existingEdge.child_run_id),
        version: existingEdge.child_version,
        output: decodedOutput,
        slotTransferred: existingEdge.slot_transferred === 1,
        status: existingEdge.status,
      } satisfies WorkflowCallResult;
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    const digest = sha256Prefix(idempotencyKey);
    const edgeId =
      existingEdge !== undefined
        ? WorkflowEdgeId.make(existingEdge.edge_id)
        : WorkflowEdgeId.make(`call-edge:${digest}`);
    const preallocatedChildRunId =
      existingEdge !== undefined
        ? FactoryRunId.make(existingEdge.child_run_id)
        : FactoryRunId.make(`child-run:${digest}`);

    const encodedInputJson = yield* encodeUnknownJsonString(spec.input).pipe(
      Effect.mapError(
        (err) =>
          new FactoryWorkflowCompError({
            reason: "invalid_input",
            message: `Failed to serialize Call input JSON: ${String(err)}`,
          }),
      ),
    );

    // S2-10 & S2-11: Insert the Call edge with the real pre-allocated childRunId BEFORE slot handoff.
    if (existingEdge === undefined) {
      yield* sql`
        INSERT INTO factory_workflow_calls (
          edge_id, parent_run_id, parent_step_id, project_id, child_run_id,
          child_workflow_name, child_version, idempotency_key, input_json,
          output_json, timeout_ms, slot_handoff, slot_id, slot_transferred,
          status, error_message, started_at_ms, ended_at_ms
        ) VALUES (
          ${edgeId}, ${spec.parentRunId}, ${spec.parentStepId}, ${spec.projectId},
          ${preallocatedChildRunId}, ${spec.child.workflowName}, ${spec.child.version},
          ${idempotencyKey}, ${encodedInputJson}, NULL, ${spec.timeoutMs},
          ${spec.slotHandoff}, ${spec.slotId}, 0,
          'running', NULL, ${startedAtMs}, NULL
        )
      `.pipe(Effect.mapError((cause) => storeError("Failed to insert workflow call edge", cause)));
    } else {
      yield* sql`
        UPDATE factory_workflow_calls
        SET status = 'running', error_message = NULL, ended_at_ms = NULL
        WHERE edge_id = ${edgeId}
      `.pipe(
        Effect.mapError((cause) =>
          storeError("Failed resetting retried workflow call edge", cause),
        ),
      );
    }

    let resolvedChildRunId: FactoryRunId = preallocatedChildRunId;

    // S2-11: Guard terminal updates with `AND status IN ('pending', 'running')` so cancelled edges are never overwritten.
    const persistTerminal = Effect.fn("WorkflowCall.persistTerminal")(function* (
      status: WorkflowCompositionNodeStatus,
      outputJson: string | null,
      errorMessage: string | null,
    ) {
      const endedAtMs = yield* Clock.currentTimeMillis;
      yield* sql`
        UPDATE factory_workflow_calls
        SET child_run_id = ${resolvedChildRunId},
            output_json = ${outputJson},
            status = ${status},
            error_message = ${errorMessage},
            ended_at_ms = COALESCE(ended_at_ms, ${endedAtMs})
        WHERE edge_id = ${edgeId}
          AND status IN ('pending', 'running')
      `.pipe(Effect.ignore);
    });

    const cleanupChildResources = Effect.gen(function* () {
      yield* resources.releaseRunResources(resolvedChildRunId, "call_finished").pipe(Effect.ignore);
      if (resolvedChildRunId !== preallocatedChildRunId) {
        yield* resources
          .releaseRunResources(preallocatedChildRunId, "call_finished")
          .pipe(Effect.ignore);
      }
    });

    // S2-10: Perform slot handoff INSIDE the Effect.ensuring(cleanupChildResources) scope so no slot ever leaks.
    return yield* Effect.gen(function* () {
      const handoff = yield* resources.prepareSlotHandoff({
        edgeId,
        parentRunId: spec.parentRunId,
        childRunId: preallocatedChildRunId,
        childStepId: spec.parentStepId,
        projectId: spec.projectId,
        slotHandoff: spec.slotHandoff,
        slotId: spec.slotId,
      });
      const slotTransferred = handoff.slotTransferred;

      if (slotTransferred) {
        yield* sql`
          UPDATE factory_workflow_calls
          SET slot_transferred = 1
          WHERE edge_id = ${edgeId}
        `.pipe(
          Effect.mapError((cause) => storeError("Failed updating slot_transferred flag", cause)),
        );
      }

      const invokedOption = yield* starter
        .invokeChildWorkflow({
          childRunId: preallocatedChildRunId,
          parentRunId: spec.parentRunId,
          parentStepId: spec.parentStepId,
          projectId: spec.projectId,
          child: spec.child,
          input: spec.input,
          timeoutMs: spec.timeoutMs,
          idempotencyKey,
        })
        .pipe(
          Effect.mapError(mapStarterError),
          Effect.timeoutOption(Duration.millis(spec.timeoutMs)),
        );

      if (Option.isNone(invokedOption)) {
        yield* starter.cancelRun(resolvedChildRunId, "call_timeout").pipe(Effect.ignore);
        yield* persistTerminal(
          "timed_out",
          null,
          `Child workflow ${targetPinKey} timed out after ${spec.timeoutMs} ms.`,
        );
        return yield* new FactoryWorkflowCompError({
          reason: "timeout",
          message: `Child workflow ${targetPinKey} timed out after ${spec.timeoutMs} ms.`,
        });
      }

      const invoked = invokedOption.value;
      if (invoked.runId !== preallocatedChildRunId) {
        resolvedChildRunId = invoked.runId;
        yield* resources.bindChildRunAliases(preallocatedChildRunId, invoked.runId);
      }

      if (invoked.version !== spec.child.version) {
        yield* starter.cancelRun(invoked.runId, "version_mismatch").pipe(Effect.ignore);
        yield* persistTerminal(
          "failed",
          null,
          `Version pin violated: expected ${spec.child.workflowName}@v${spec.child.version}, got v${invoked.version}.`,
        );
        return yield* new FactoryWorkflowCompError({
          reason: "version_mismatch",
          message: `Version pin violated: expected ${spec.child.workflowName}@v${spec.child.version}, got v${invoked.version}.`,
        });
      }

      if (invoked.status !== "completed") {
        const rawStatus = invoked.status as string;
        const errorReason =
          invoked.status === "cancelled"
            ? ("cancelled" as const)
            : invoked.status === "timed_out"
              ? ("timeout" as const)
              : rawStatus === "budget_exceeded" || rawStatus === "budget_exhausted"
                ? ("budget_exceeded" as const)
                : ("store" as const);
        const terminalStatus: WorkflowCompositionNodeStatus =
          invoked.status === "cancelled"
            ? "cancelled"
            : invoked.status === "timed_out"
              ? "timed_out"
              : "failed";
        const message = `Child workflow ${targetPinKey} (${invoked.runId}) did not complete (status=${rawStatus}).`;
        yield* persistTerminal(terminalStatus, null, message);
        return yield* new FactoryWorkflowCompError({
          reason: errorReason,
          message,
        });
      }

      let validatedOutput: Schema.Json = invoked.output;
      if (outputSchema !== undefined) {
        validatedOutput = (yield* decodeWithSchema(
          outputSchema as Schema.Top & { readonly Type: Schema.Json },
          invoked.output,
          `output for ${targetPinKey}`,
        ).pipe(
          Effect.tapError((err) => persistTerminal("failed", null, err.message)),
        )) as Schema.Json;
      }

      const encodedOutputJson = yield* encodeUnknownJsonString(validatedOutput).pipe(
        Effect.mapError(
          (err) =>
            new FactoryWorkflowCompError({
              reason: "invalid_input",
              message: `Failed to serialize Call output JSON: ${String(err)}`,
            }),
        ),
      );
      yield* persistTerminal(invoked.status, encodedOutputJson, null);

      return {
        edgeId,
        childRunId: invoked.runId,
        version: invoked.version,
        output: validatedOutput,
        slotTransferred,
        status: invoked.status,
      } satisfies WorkflowCallResult;
    }).pipe(
      Effect.tapError((err) =>
        err.reason === "timeout"
          ? Effect.void
          : persistTerminal(err.reason === "cancelled" ? "cancelled" : "failed", null, err.message),
      ),
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          yield* starter.cancelRun(resolvedChildRunId, "parent_cancelled").pipe(Effect.ignore);
          yield* persistTerminal(
            "cancelled",
            null,
            `Child workflow ${targetPinKey} cancelled by parent interruption.`,
          );
        }),
      ),
      Effect.ensuring(cleanupChildResources),
    );
  });

  const callChild: WorkflowCall["Service"]["callChild"] = Effect.fn("WorkflowCall.callChild")(
    function* (spec) {
      return yield* executeCall(spec);
    },
  );

  const callTyped: WorkflowCall["Service"]["callTyped"] = <I, O>(
    spec: WorkflowCallInput,
    schemas: {
      readonly inputSchema: Schema.Top & { readonly Type: I };
      readonly outputSchema: Schema.Top & { readonly Type: O };
    },
  ) =>
    executeCall(spec, schemas).pipe(
      Effect.map(
        (result) =>
          ({
            ...result,
            output: result.output as unknown as O,
          }) as Omit<WorkflowCallResult, "output"> & { readonly output: O },
      ),
    );

  const listCallsForParent: WorkflowCall["Service"]["listCallsForParent"] = Effect.fn(
    "WorkflowCall.listCallsForParent",
  )(function* (parentRunId) {
    const rows = yield* sql<CallRow>`
      SELECT edge_id, parent_run_id, parent_step_id, project_id, child_run_id,
             child_workflow_name, child_version, idempotency_key, timeout_ms,
             slot_handoff, slot_id, slot_transferred, status, error_message,
             started_at_ms, ended_at_ms
      FROM factory_workflow_calls
      WHERE parent_run_id = ${parentRunId}
      ORDER BY started_at_ms ASC, edge_id ASC
    `.pipe(Effect.mapError((cause) => storeError("Failed to query workflow call edges", cause)));

    return rows.map((row) => ({
      edgeId: WorkflowEdgeId.make(row.edge_id),
      parentRunId: FactoryRunId.make(row.parent_run_id),
      parentStepId: row.parent_step_id as FactoryStepId,
      projectId: row.project_id as ProjectId,
      childRunId: FactoryRunId.make(row.child_run_id),
      childWorkflowName: row.child_workflow_name,
      childVersion: row.child_version,
      idempotencyKey: row.idempotency_key,
      timeoutMs: row.timeout_ms,
      slotHandoff: row.slot_handoff,
      slotId: row.slot_id as SlotId | null,
      slotTransferred: row.slot_transferred === 1,
      status: row.status,
      errorMessage: row.error_message,
      startedAtMs: row.started_at_ms,
      endedAtMs: row.ended_at_ms,
    }));
  });

  const markCallCancelled: WorkflowCall["Service"]["markCallCancelled"] = Effect.fn(
    "WorkflowCall.markCallCancelled",
  )(function* (childRunId, reason) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE factory_workflow_calls
      SET status = 'cancelled',
          error_message = COALESCE(error_message, ${reason}),
          ended_at_ms = COALESCE(ended_at_ms, ${nowMs})
      WHERE child_run_id = ${childRunId} AND status IN ('pending', 'running')
    `.pipe(Effect.mapError((cause) => storeError("Failed to mark workflow call cancelled", cause)));
  });

  return WorkflowCall.of({
    registerContract,
    callChild,
    callTyped,
    listCallsForParent,
    markCallCancelled,
  });
});

export const layer = Layer.effect(WorkflowCall, makeWith());
export const layerWith = (options: WorkflowCallOptions) =>
  Layer.effect(WorkflowCall, makeWith(options));

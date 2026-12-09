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

export interface WorkflowCallOptions {
  readonly contracts?: ReadonlyArray<ChildWorkflowSchemaContract>;
}

/**
 * C2-9 version-pinned synchronous child `Call` primitive with typed schema validation,
 * pre-call slot handoff, immediate cancel/timeout propagation, and SQLite edge persistence.
 */
export class WorkflowCall extends Context.Service<
  WorkflowCall,
  {
    readonly registerContract: (contract: ChildWorkflowSchemaContract) => Effect.Effect<void>;
    readonly callChild: (
      spec: WorkflowCallSpec,
    ) => Effect.Effect<WorkflowCallResult, FactoryWorkflowCompError>;
    readonly callTyped: <I, O>(
      spec: WorkflowCallSpec,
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

const encodeUnknownJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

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

  let edgeSeq = 0;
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
  )(function* (contract) {
    addContract(contract);
  });

  const executeCall = Effect.fn("WorkflowCall.executeCall")(function* (
    spec: WorkflowCallSpec,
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

    // Enforce exact version pin against registered contracts so a Call never floats to latest.
    const knownVersions = registeredVersionsByName.get(spec.child.workflowName);
    if (knownVersions !== undefined && !knownVersions.has(spec.child.version)) {
      return yield* new FactoryWorkflowCompError({
        reason: "version_mismatch",
        message: `Child workflow "${spec.child.workflowName}" is pinned to v${spec.child.version}, which is not registered (available: ${[...knownVersions].sort((a, b) => a - b).join(", ")}).`,
      });
    }

    const registeredContract = contractsByKey.get(contractKey(spec.child));
    const inputSchema = explicitSchemas?.inputSchema ?? registeredContract?.inputSchema;
    const outputSchema = explicitSchemas?.outputSchema ?? registeredContract?.outputSchema;

    if (inputSchema !== undefined) {
      yield* decodeWithSchema(
        inputSchema as Schema.Top & { readonly Type: unknown },
        spec.input,
        `input for ${contractKey(spec.child)}`,
      );
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    const edgeId = WorkflowEdgeId.make(`call-edge:${++edgeSeq}`);
    const pendingChildRunId = FactoryRunId.make(`call-pending:${edgeId}`);
    const idempotencyKey = `${spec.parentRunId}/${spec.parentStepId}/${spec.child.workflowName}@v${spec.child.version}/${edgeId}`;

    // Perform pre-call slot release or atomic transfer BEFORE invoking the child so single-slot parents never deadlock.
    const handoff = yield* resources.prepareSlotHandoff({
      edgeId,
      parentRunId: spec.parentRunId,
      childRunId: pendingChildRunId,
      childStepId: spec.parentStepId,
      projectId: spec.projectId,
      slotHandoff: spec.slotHandoff,
      slotId: spec.slotId,
    });

    const slotTransferred = handoff.slotTransferred;

    const encodedInputJson = yield* encodeUnknownJsonString(spec.input).pipe(
      Effect.mapError(
        (err) =>
          new FactoryWorkflowCompError({
            reason: "invalid_input",
            message: `Failed to serialize Call input JSON: ${String(err)}`,
          }),
      ),
    );

    yield* sql`
      INSERT INTO factory_workflow_calls (
        edge_id, parent_run_id, parent_step_id, project_id, child_run_id,
        child_workflow_name, child_version, idempotency_key, input_json,
        output_json, timeout_ms, slot_handoff, slot_id, slot_transferred,
        status, error_message, started_at_ms, ended_at_ms
      ) VALUES (
        ${edgeId}, ${spec.parentRunId}, ${spec.parentStepId}, ${spec.projectId},
        ${pendingChildRunId}, ${spec.child.workflowName}, ${spec.child.version},
        ${idempotencyKey}, ${encodedInputJson}, NULL, ${spec.timeoutMs},
        ${spec.slotHandoff}, ${spec.slotId}, ${slotTransferred ? 1 : 0},
        'running', NULL, ${startedAtMs}, NULL
      )
    `.pipe(Effect.mapError((cause) => storeError("Failed to insert workflow call edge", cause)));

    let resolvedChildRunId: FactoryRunId = pendingChildRunId;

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
      `.pipe(Effect.ignore);
    });

    const cleanupChildResources = Effect.gen(function* () {
      yield* resources.releaseRunResources(resolvedChildRunId, "call_finished").pipe(Effect.ignore);
      if (resolvedChildRunId !== pendingChildRunId) {
        yield* resources
          .releaseRunResources(pendingChildRunId, "call_finished")
          .pipe(Effect.ignore);
      }
    });

    return yield* Effect.gen(function* () {
      const invokedOption = yield* starter
        .invokeChildWorkflow({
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
          `Child workflow ${contractKey(spec.child)} timed out after ${spec.timeoutMs} ms.`,
        );
        return yield* new FactoryWorkflowCompError({
          reason: "timeout",
          message: `Child workflow ${contractKey(spec.child)} timed out after ${spec.timeoutMs} ms.`,
        });
      }

      const invoked = invokedOption.value;
      resolvedChildRunId = invoked.runId;
      yield* resources.bindChildRunAliases(pendingChildRunId, invoked.runId);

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

      let validatedOutput: Schema.Json = invoked.output;
      if (outputSchema !== undefined) {
        validatedOutput = (yield* decodeWithSchema(
          outputSchema as Schema.Top & { readonly Type: Schema.Json },
          invoked.output,
          `output for ${contractKey(spec.child)}`,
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
            `Child workflow ${contractKey(spec.child)} cancelled by parent interruption.`,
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
    spec: WorkflowCallSpec,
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

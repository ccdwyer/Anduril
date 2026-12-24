// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 IDs for replay-stable workflow Call edges across restarts.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId, type FactoryStepId } from "@t3tools/contracts/factory";
import type { SlotId } from "@t3tools/contracts/factoryFleet";
import {
  FactoryWorkflowCompError,
  WorkflowEdgeId,
  type SlotHandoffMode,
  type WorkflowCallSpec,
  type WorkflowCompositionNodeStatus,
  type WorkflowPin,
} from "@t3tools/contracts/factoryWorkflows";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { WorkflowCallResult } from "./WorkflowCompositionPort.ts";
import { WorkflowStarterPort } from "./WorkflowStarterPort.ts";
import { mapStarterError, stopWorkflowChild } from "./ChildWorkflowStarter.ts";
import { makeAncestryCheck } from "./WorkflowAncestry.ts";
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

const isJson = Schema.is(Schema.Json);
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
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

  const checkAncestry = makeAncestryCheck(sql, starter, options.maxDepth);

  const executeCall = Effect.fn("WorkflowCall.executeCall")(function* (
    spec: WorkflowCallInput,
    explicitSchemas?: {
      readonly inputSchema: Schema.Top;
      readonly outputSchema: Schema.Top;
    },
  ) {
    if (!Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs <= 0) {
      return yield* new FactoryWorkflowCompError({
        reason: "invalid_input",
        message: `Workflow Call timeoutMs must be positive, got ${spec.timeoutMs}.`,
      });
    }

    // Non-finite numbers hash as null, and cycles cannot be canonicalized.
    if (!isJson(spec.input)) {
      return yield* new FactoryWorkflowCompError({
        reason: "invalid_input",
        message: "Workflow Call input must be valid JSON.",
      });
    }

    const targetPinKey = contractKey(spec.child);
    if (
      ![spec.projectId, spec.parentRunId, spec.parentStepId, targetPinKey, spec.slotId].every(
        (part) => part == null || (part.isWellFormed() && !part.includes("\0")),
      )
    ) {
      return yield* new FactoryWorkflowCompError({
        reason: "invalid_input",
        message: "Workflow Call requires well-formed identifiers.",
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
    const existingRows = yield* sql<
      CallRow & {
        readonly output_json: string | null;
        readonly transfer_owner: string | null;
      }
    >`
      SELECT edge_id, parent_run_id, parent_step_id, project_id, child_run_id,
             child_workflow_name, child_version, idempotency_key, output_json, timeout_ms,
             slot_handoff, slot_id, slot_transferred, status, error_message,
             started_at_ms, ended_at_ms,
             (SELECT t.to_run_id FROM factory_workflow_slot_transfers t
               WHERE t.edge_id=c.edge_id AND t.project_id=c.project_id AND t.slot_id=c.slot_id
                 AND t.state='transferred') AS transfer_owner
      FROM factory_workflow_calls c
      WHERE idempotency_key = ${idempotencyKey}
      LIMIT 1
    `.pipe(
      Effect.mapError((cause) =>
        storeError("Failed looking up existing workflow call edge", cause),
      ),
    );

    const existingEdge = existingRows[0];
    yield* checkAncestry(spec, targetPinKey, existingEdge !== undefined);
    const digest = sha256Prefix(idempotencyKey);
    const edgeId = WorkflowEdgeId.make(existingEdge?.edge_id ?? `call-edge:${digest}`);
    const preallocatedChildRunId = FactoryRunId.make(`child-run:${digest}`);
    let resolvedChildRunId = FactoryRunId.make(
      existingEdge?.child_run_id ?? preallocatedChildRunId,
    );

    // S2-11: Guard terminal updates with `AND status IN ('pending', 'running')` so cancelled edges are never overwritten.
    const persistTerminal = Effect.fn("WorkflowCall.persistTerminal")(function* (
      status: WorkflowCompositionNodeStatus,
      outputJson: string | null,
      errorMessage: string | null,
    ) {
      const endedAtMs = yield* Clock.currentTimeMillis;
      const changed = yield* sql`
        UPDATE factory_workflow_calls
        SET child_run_id = ${resolvedChildRunId},
            output_json = ${outputJson},
            status = ${status},
            error_message = ${errorMessage},
            ended_at_ms = COALESCE(ended_at_ms, ${endedAtMs})
        WHERE edge_id = ${edgeId}
          AND status IN ('pending', 'running')
        RETURNING edge_id
      `.pipe(Effect.mapError((cause) => storeError("Failed to record child result", cause)));
      if (status === "completed" && changed.length === 0) {
        const [saved] = yield* sql`
          SELECT 1 FROM factory_workflow_calls
          WHERE edge_id = ${edgeId} AND child_run_id = ${resolvedChildRunId}
            AND status = 'completed' AND output_json = ${outputJson}
        `.pipe(Effect.mapError((cause) => storeError("Failed to read child result", cause)));
        if (saved) return;
        return yield* new FactoryWorkflowCompError({
          reason: "cancelled",
          message: "Child call was closed before its result arrived.",
        });
      }
    });

    const prepareReceipt = Effect.fn("WorkflowCall.prepareReceipt")(function* (
      output: Schema.Json,
      slotTransferred: boolean,
    ) {
      let validatedOutput: Schema.Json = output;
      if (outputSchema !== undefined) {
        validatedOutput = (yield* decodeWithSchema(
          outputSchema as Schema.Top & { readonly Type: Schema.Json },
          output,
          `output for ${targetPinKey}`,
        )) as Schema.Json;
      }

      const encodedOutputJson = yield* encodeJsonString(validatedOutput).pipe(
        Effect.mapError(
          (err) =>
            new FactoryWorkflowCompError({
              reason: "invalid_input",
              message: `Failed to serialize Call output JSON: ${String(err)}`,
            }),
        ),
      );
      return {
        encodedOutputJson,
        result: {
          edgeId,
          childRunId: resolvedChildRunId,
          version: spec.child.version,
          output: validatedOutput,
          slotTransferred,
          status: "completed",
        } satisfies WorkflowCallResult,
      };
    });
    // A lost receipt write must leave the edge recoverable, even though the child has finished.
    const saveReceipt = ({
      encodedOutputJson,
      result,
    }: {
      encodedOutputJson: string;
      result: WorkflowCallResult;
    }) => persistTerminal("completed", encodedOutputJson, null).pipe(Effect.as(result));

    if (existingEdge !== undefined) {
      if (existingEdge.project_id !== spec.projectId)
        return yield* new FactoryWorkflowCompError({
          reason: "not_permitted",
          message: "Call belongs to another project.",
        });
      if (existingEdge.status === "running") {
        const child = yield* starter
          .getRunStatus(resolvedChildRunId)
          .pipe(Effect.mapError(mapStarterError));
        if (
          Option.isSome(child) &&
          child.value.status === "completed" &&
          child.value.runId === resolvedChildRunId &&
          child.value.workflowName === spec.child.workflowName &&
          child.value.version === spec.child.version &&
          child.value.output !== undefined
        ) {
          const receipt = yield* prepareReceipt(
            child.value.output,
            existingEdge.slot_transferred === 1,
          );
          const result = yield* saveReceipt(receipt);
          yield* resources.releaseRunResources(resolvedChildRunId, "call_finished");
          return result;
        }
      }
      if (
        existingEdge.transfer_owner !== null &&
        existingEdge.status !== "pending" &&
        existingEdge.status !== "running"
      ) {
        yield* resources.releaseRunResources(
          FactoryRunId.make(existingEdge.transfer_owner),
          "call_finished",
        );
      }
      if (existingEdge.status !== "completed") {
        return yield* new FactoryWorkflowCompError({
          reason:
            existingEdge.status === "cancelled"
              ? "cancelled"
              : existingEdge.status === "timed_out"
                ? "timeout"
                : "store",
          message: `Child call is ${existingEdge.status}. Check the existing run before starting a new attempt.`,
        });
      }
      if (existingEdge.output_json === null)
        return yield* new FactoryWorkflowCompError({
          reason: "store",
          message: "Completed call has no output receipt.",
        });
      const decodedOutput = yield* decodeUnknownJsonString(existingEdge.output_json).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("factory.workflows.call-output-invalid", { cause }),
        ),
        Effect.mapError(
          () =>
            new FactoryWorkflowCompError({
              reason: "store",
              message: "Stored call output is invalid.",
            }),
        ),
      );
      if (outputSchema !== undefined)
        yield* decodeWithSchema(
          Schema.toType(outputSchema),
          decodedOutput,
          `stored output for ${targetPinKey}`,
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

    const encodedInputJson = yield* encodeJsonString(spec.input).pipe(
      Effect.mapError(
        (err) =>
          new FactoryWorkflowCompError({
            reason: "invalid_input",
            message: `Failed to serialize Call input JSON: ${String(err)}`,
          }),
      ),
    );

    // S2-10 & S2-11: Insert the Call edge with the real pre-allocated childRunId BEFORE slot handoff.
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
          'pending', NULL, ${startedAtMs}, NULL
        )
      `.pipe(Effect.mapError((cause) => storeError("Failed to insert workflow call edge", cause)));

    let childMayBeActive = false;
    const stopChild = Effect.fn("WorkflowCall.stopChild")(function* (reason: string) {
      // Leave the edge cancellable and its resources reserved until the starter confirms the stop.
      childMayBeActive = true;
      yield* stopWorkflowChild(starter, resolvedChildRunId, reason);
      childMayBeActive = false;
    });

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

      const claimed = yield* sql`
        UPDATE factory_workflow_calls
        SET status = 'running', slot_transferred = ${slotTransferred ? 1 : 0}
        WHERE edge_id = ${edgeId} AND status = 'pending'
        RETURNING edge_id
      `.pipe(Effect.mapError((cause) => storeError("Failed to start workflow call", cause)));
      if (claimed.length === 0) {
        return yield* new FactoryWorkflowCompError({
          reason: "cancelled",
          message: "Child call was closed before it could start.",
        });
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
        yield* stopChild("call_timeout");
        return yield* new FactoryWorkflowCompError({
          reason: "timeout",
          message: `Child workflow ${targetPinKey} timed out after ${spec.timeoutMs} ms.`,
        });
      }

      const invoked = invokedOption.value;
      childMayBeActive = invoked.status === "pending" || invoked.status === "running";
      if (invoked.runId !== preallocatedChildRunId) {
        resolvedChildRunId = invoked.runId;
        yield* resources.bindChildRunAliases(preallocatedChildRunId, invoked.runId);
        if (childMayBeActive) {
          yield* sql`UPDATE factory_workflow_calls SET child_run_id=${resolvedChildRunId}
            WHERE edge_id=${edgeId} AND status='running'`.pipe(
            Effect.mapError((cause) => storeError("Failed to record active child run", cause)),
          );
        }
      }

      if (invoked.version !== spec.child.version) {
        if (childMayBeActive) yield* stopChild("version_mismatch");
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
        const message = `Child workflow ${targetPinKey} (${invoked.runId}) did not complete (status=${rawStatus}).`;
        return yield* new FactoryWorkflowCompError({
          reason: errorReason,
          message,
        });
      }

      return yield* prepareReceipt(invoked.output, slotTransferred);
    }).pipe(
      Effect.tapError((err) =>
        childMayBeActive
          ? Effect.void
          : persistTerminal(
              err.reason === "timeout"
                ? "timed_out"
                : err.reason === "cancelled"
                  ? "cancelled"
                  : "failed",
              null,
              err.message,
            ),
      ),
      Effect.flatMap(saveReceipt),
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          yield* stopChild("parent_cancelled");
          yield* persistTerminal(
            "cancelled",
            null,
            `Child workflow ${targetPinKey} cancelled by parent interruption.`,
          );
        }).pipe(Effect.ignore),
      ),
      Effect.onExit(() =>
        childMayBeActive
          ? Effect.void
          : resources.releaseRunResources(resolvedChildRunId, "call_finished").pipe(Effect.asVoid),
      ),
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

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic in-memory HMAC/SHA-256 helpers for C2 test fakes.
import * as NodeCrypto from "node:crypto";

import { TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import type { SlotId } from "@t3tools/contracts/factoryFleet";
import {
  FactoryIntakeError,
  IntakeOutboxId,
  WorkItemId,
  formatIntakeIdempotencyKey,
  type FactoryWorkItem,
  type IntakeCursorState,
} from "@t3tools/contracts/factoryIntake";
import {
  DetachedTaskId,
  FactoryWorkflowCompError,
  WorkflowEdgeId,
  type PilotWorkflowSummary,
  type WorkflowCallSpec,
  type WorkflowCompositionNode,
  type WorkflowCompositionNodeStatus,
  type WorkflowSendTaskSpec,
} from "@t3tools/contracts/factoryWorkflows";
import {
  runIntakeConformanceChecks,
  type IntakeNormalizedEvent,
  type IntakePluginDefinition,
} from "@t3tools/factory-intake-sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import {
  C2RpcGateway,
  C2WebhookGateway,
  type C2WebhookHttpInput,
  type C2WebhookHttpResult,
} from "../IntakeGateways.ts";
import {
  IntakePluginRegistryError,
  IntakePluginRegistryPort,
  type IntakePluginAdapter,
} from "../core/IntakePluginRegistryPort.ts";
import {
  IntakeStoreError,
  IntakeStorePort,
  type IntakeOutboxRow,
  type WebhookReceiptRecord,
} from "../core/IntakeStorePort.ts";
import {
  WorkflowCompositionPort,
  type CancelRunCascadeResult,
  type WorkflowCallResult,
  type WorkflowSendTaskResult,
} from "../../workflows/WorkflowCompositionPort.ts";
import {
  WorkflowStarterError,
  WorkflowStarterPort,
  type InvokeChildWorkflowInput,
  type WorkflowRunStatusRecord,
} from "../../workflows/WorkflowStarterPort.ts";

export interface FakeC2Clock {
  readonly now: () => number;
}

const defaultClock: FakeC2Clock = {
  now: () => 1_700_000_000_000,
};

const digestJsonValue = (value: unknown): string => sha256String(JSON.stringify(value));

const sha256Bytes = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sha256String = (text: string): string =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

const constantTimeEqual = (left: string, right: string): boolean => {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) return false;
  return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
};

const lookupHeaderCaseInsensitive = (
  headers: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined => {
  const needle = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === needle) return value;
  }
  return undefined;
};

const compositeOccurrenceKey = (
  projectId: string,
  source: string,
  incidentKey: string,
  occurrenceKey: string,
): string => `${projectId}\0${source}\0${incidentKey}\0${occurrenceKey}`;

const cursorMapKey = (projectId: string, pluginName: string): string =>
  `${projectId}\0${pluginName}`;

export interface FakeIntakeStoreState {
  readonly workItemsById: Map<WorkItemId, FactoryWorkItem>;
  readonly workItemIdByComposite: Map<string, WorkItemId>;
  readonly workItemIdByIdempotencyKey: Map<string, WorkItemId>;
  readonly outboxById: Map<IntakeOutboxId, IntakeOutboxRow>;
  readonly outboxIdByIdempotencyKey: Map<string, IntakeOutboxId>;
  readonly cursors: Map<string, IntakeCursorState>;
  readonly webhookReceipts: Array<WebhookReceiptRecord>;
}

/** Deterministic in-memory `IntakeStorePort` enforcing atomic batch dedup and outbox uniqueness. */
export const makeFakeIntakeStore = (options?: {
  readonly clock?: FakeC2Clock;
  readonly defaultWorkflowName?: string;
  readonly defaultWorkflowVersion?: number;
}) => {
  const clock = options?.clock ?? defaultClock;
  const defaultWorkflowName = options?.defaultWorkflowName ?? "factory.intake.triage";
  const defaultWorkflowVersion = options?.defaultWorkflowVersion ?? 1;
  let seq = 0;

  const state: FakeIntakeStoreState = {
    workItemsById: new Map(),
    workItemIdByComposite: new Map(),
    workItemIdByIdempotencyKey: new Map(),
    outboxById: new Map(),
    outboxIdByIdempotencyKey: new Map(),
    cursors: new Map(),
    webhookReceipts: [],
  };

  const service: IntakeStorePort["Service"] = {
    ingestBatchAtomic: Effect.fn("FakeIntakeStore.ingestBatchAtomic")(function* (input) {
      const nowMs = input.nowMs ?? clock.now();
      const pluginName = input.pluginName.trim();
      if (pluginName.length === 0) {
        return yield* new IntakeStoreError({
          reason: "invalid_input",
          message: "pluginName must be non-empty.",
        });
      }

      const cKey = cursorMapKey(input.projectId, pluginName);
      const existingCursor = state.cursors.get(cKey);
      if (
        input.advanceCursor &&
        ((input.expectedCursor !== undefined &&
          !Equal.equals(existingCursor ?? null, input.expectedCursor)) ||
          (input.expectedCursorToken !== undefined &&
            (existingCursor?.cursorToken ?? null) !== input.expectedCursorToken))
      ) {
        return yield* new IntakeStoreError({
          reason: "conflict",
          message: "Intake cursor changed concurrently.",
        });
      }
      // Validate the full batch before mutating state so failures stay atomic.
      for (const item of input.items) {
        if (item.projectId !== input.projectId) {
          return yield* new IntakeStoreError({
            reason: "invalid_input",
            message: `Batch item projectId "${item.projectId}" does not match batch projectId "${input.projectId}".`,
          });
        }
        if (
          item.source.trim().length === 0 ||
          item.incidentKey.trim().length === 0 ||
          item.occurrenceKey.trim().length === 0 ||
          item.idempotencyKey.trim().length === 0
        ) {
          return yield* new IntakeStoreError({
            reason: "invalid_input",
            message:
              "Batch item source, incidentKey, occurrenceKey, and idempotencyKey must be non-empty.",
          });
        }
      }

      const workItems: Array<FactoryWorkItem> = [];
      const outboxIds: Array<IntakeOutboxId> = [];
      let createdCount = 0;
      let deduplicatedCount = 0;

      for (const item of input.items) {
        const compKey = compositeOccurrenceKey(
          item.projectId,
          item.source,
          item.incidentKey,
          item.occurrenceKey,
        );
        const existingId =
          state.workItemIdByComposite.get(compKey) ??
          state.workItemIdByIdempotencyKey.get(item.idempotencyKey);

        if (existingId !== undefined) {
          const existing = state.workItemsById.get(existingId)!;
          const updated: FactoryWorkItem = {
            ...existing,
            lastSeenAtMs: Math.max(existing.lastSeenAtMs, item.observedAtMs),
            occurrenceCount: existing.occurrenceCount + 1,
            updatedAtMs: nowMs,
          };
          state.workItemsById.set(existingId, updated);
          workItems.push(updated);
          deduplicatedCount += 1;
          continue;
        }

        const workItemId = item.workItemId ?? WorkItemId.make(`wi-${++seq}`);
        const firstSeenAtMs = item.firstSeenAtMs ?? item.observedAtMs;
        const created: FactoryWorkItem = {
          workItemId,
          projectId: item.projectId,
          source: TrimmedNonEmptyString.make(item.source),
          incidentKey: TrimmedNonEmptyString.make(item.incidentKey),
          occurrenceKey: TrimmedNonEmptyString.make(item.occurrenceKey),
          trigger: item.trigger,
          idempotencyKey: TrimmedNonEmptyString.make(item.idempotencyKey),
          redactedSummary: item.redactedSummary.slice(0, 2_048),
          sourceRecordUrl:
            item.sourceRecordUrl === null ? null : TrimmedNonEmptyString.make(item.sourceRecordUrl),
          externalPayloadRef: item.externalPayloadRef,
          severity: item.severity,
          firstSeenAtMs,
          lastSeenAtMs: Math.max(firstSeenAtMs, item.observedAtMs),
          occurrenceCount: 1,
          workflowRunId: null,
          requestId: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        };

        state.workItemsById.set(workItemId, created);
        state.workItemIdByComposite.set(compKey, workItemId);
        state.workItemIdByIdempotencyKey.set(item.idempotencyKey, workItemId);
        workItems.push(created);
        createdCount += 1;

        if (!state.outboxIdByIdempotencyKey.has(item.idempotencyKey)) {
          const outboxId = IntakeOutboxId.make(`outbox-${++seq}`);
          const row: IntakeOutboxRow = {
            outboxId,
            workItemId,
            projectId: item.projectId,
            idempotencyKey: item.idempotencyKey,
            workflowName: item.workflowName ?? defaultWorkflowName,
            workflowVersion: item.workflowVersion ?? defaultWorkflowVersion,
            payload: item.outboxPayload ?? {
              workItemId,
              projectId: item.projectId,
              source: item.source,
              incidentKey: item.incidentKey,
              occurrenceKey: item.occurrenceKey,
              trigger: item.trigger,
            },
            status: "pending",
            attempts: 0,
            claimedAtMs: null,
            dispatchedRunId: null,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          };
          state.outboxById.set(outboxId, row);
          state.outboxIdByIdempotencyKey.set(item.idempotencyKey, outboxId);
          outboxIds.push(outboxId);
        }
      }

      const expired =
        input.advanceCursor && (existingCursor?.rateLimitResetAtMs ?? Infinity) <= nowMs;
      const cursor: IntakeCursorState = {
        projectId: input.projectId,
        pluginName: TrimmedNonEmptyString.make(pluginName),
        cursorToken:
          input.advanceCursor === true
            ? (input.nextCursorToken ?? null)
            : (existingCursor?.cursorToken ?? null),
        lastPolledAtMs:
          input.advanceCursor === true ? nowMs : (existingCursor?.lastPolledAtMs ?? null),
        rateLimitResetAtMs:
          input.rateLimitResetAtMs ??
          (expired ? null : (existingCursor?.rateLimitResetAtMs ?? null)),
        backoffAttempt:
          (expired ? 0 : (existingCursor?.backoffAttempt ?? 0)) +
          (input.rateLimitResetAtMs === undefined ? 0 : 1),
        enabled: input.enabled ?? existingCursor?.enabled ?? true,
      };
      state.cursors.set(cKey, cursor);
      if (input.webhookReceipt) {
        yield* service.recordWebhookReceipt({
          ...input.webhookReceipt,
          projectId: input.projectId,
          pluginName,
          verified: true,
          workItemIds: workItems.map((item) => item.workItemId),
          receivedAtMs: nowMs,
        });
      }

      return {
        workItems,
        createdCount,
        deduplicatedCount,
        outboxIds,
        cursor,
      };
    }),

    claimPendingOutbox: Effect.fn("FakeIntakeStore.claimPendingOutbox")((claimOptions) =>
      Effect.sync(() => {
        const nowMs = claimOptions?.nowMs ?? clock.now();
        const limit = claimOptions?.limit ?? 50;
        const claimed: Array<IntakeOutboxRow> = [];
        for (const row of state.outboxById.values()) {
          if (claimed.length >= limit) break;
          if (row.status !== "pending" || claimOptions?.activeProjects?.has(row.projectId))
            continue;
          const next: IntakeOutboxRow = {
            ...row,
            status: "claimed",
            attempts: row.attempts + 1,
            claimedAtMs: nowMs,
            updatedAtMs: nowMs,
          };
          state.outboxById.set(row.outboxId, next);
          claimed.push(next);
        }
        return claimed;
      }),
    ),

    markOutboxDispatched: Effect.fn("FakeIntakeStore.markOutboxDispatched")(function* (input) {
      const nowMs = input.nowMs ?? clock.now();
      const existing = state.outboxById.get(input.outboxId);
      if (existing === undefined) {
        return yield* new IntakeStoreError({
          reason: "not_found",
          message: `Intake outbox row "${input.outboxId}" not found.`,
        });
      }
      const next: IntakeOutboxRow = {
        ...existing,
        status: "dispatched",
        dispatchedRunId: input.workflowRunId,
        updatedAtMs: nowMs,
      };
      state.outboxById.set(existing.outboxId, next);

      const workItem = state.workItemsById.get(existing.workItemId);
      if (workItem !== undefined) {
        state.workItemsById.set(workItem.workItemId, {
          ...workItem,
          workflowRunId: input.workflowRunId,
          requestId: input.requestId ?? workItem.requestId,
          updatedAtMs: nowMs,
        });
      }
      return next;
    }),

    getCursor: Effect.fn("FakeIntakeStore.getCursor")((projectId, pluginName) =>
      Effect.sync(() => {
        const found = state.cursors.get(cursorMapKey(projectId, pluginName));
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    listCursors: Effect.fn("FakeIntakeStore.listCursors")((filter) =>
      Effect.sync(() => {
        const result: Array<IntakeCursorState> = [];
        for (const cursor of state.cursors.values()) {
          if (filter?.allowedProjectIds && !filter.allowedProjectIds.includes(cursor.projectId))
            continue;
          if (filter?.projectId !== undefined && cursor.projectId !== filter.projectId) continue;
          if (filter?.pluginName !== undefined && cursor.pluginName !== filter.pluginName) continue;
          result.push(cursor);
        }
        return result;
      }),
    ),

    recordRateLimitBackoff: Effect.fn("FakeIntakeStore.recordRateLimitBackoff")((input) =>
      Effect.sync(() => {
        const pluginName = input.pluginName.trim();
        const cKey = cursorMapKey(input.projectId, pluginName);
        const existing = state.cursors.get(cKey);
        const next: IntakeCursorState = {
          projectId: input.projectId,
          pluginName: TrimmedNonEmptyString.make(pluginName),
          cursorToken: existing?.cursorToken ?? null,
          lastPolledAtMs: existing?.lastPolledAtMs ?? null,
          rateLimitResetAtMs: input.resetAtMs,
          backoffAttempt: (existing?.backoffAttempt ?? 0) + 1,
          enabled: existing?.enabled ?? true,
        };
        state.cursors.set(cKey, next);
        return next;
      }),
    ),

    listWorkItems: Effect.fn("FakeIntakeStore.listWorkItems")((filter) =>
      Effect.sync(() => {
        let items = [...state.workItemsById.values()];
        if (filter?.allowedProjectIds) {
          const allowed = new Set(filter.allowedProjectIds);
          items = items.filter((item) => allowed.has(item.projectId));
        }
        if (filter?.projectId !== undefined) {
          items = items.filter((item) => item.projectId === filter.projectId);
        }
        if (filter?.requestId !== undefined) {
          items = items.filter(
            (item) => (item.requestId ?? item.workflowRunId) === filter.requestId,
          );
        }
        if (filter?.source !== undefined) {
          items = items.filter((item) => item.source === filter.source);
        }
        if (filter?.severity !== undefined) {
          items = items.filter((item) => item.severity === filter.severity);
        }
        if (filter?.oldestFirst) {
          items.sort(
            (a, b) => a.createdAtMs - b.createdAtMs || a.workItemId.localeCompare(b.workItemId),
          );
        }
        if (filter?.limit !== undefined) {
          items = items.slice(0, filter.limit);
        }
        return items;
      }),
    ),

    getWorkItem: Effect.fn("FakeIntakeStore.getWorkItem")((workItemId) =>
      Effect.sync(() => {
        const found = state.workItemsById.get(workItemId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    recordWebhookReceipt: Effect.fn("FakeIntakeStore.recordWebhookReceipt")((input) =>
      Effect.sync(() => {
        const receipt: WebhookReceiptRecord = {
          receiptId: input.receiptId ?? `wh-${++seq}`,
          projectId: input.projectId,
          pluginName: input.pluginName,
          deliveryId: input.deliveryId,
          payloadSha256: input.payloadSha256,
          verified: input.verified,
          workItemIds: [...input.workItemIds],
          receivedAtMs: input.receivedAtMs ?? clock.now(),
        };
        state.webhookReceipts.push(receipt);
        return receipt;
      }),
    ),
  };

  return {
    state,
    service,
    layer: Layer.succeed(IntakeStorePort, IntakeStorePort.of(service)),
  };
};

/** Deterministic in-memory `IntakePluginRegistryPort` validating adapters via `@t3tools/factory-intake-sdk`. */
export const makeFakeIntakePluginRegistry = () => {
  const adapters = new Map<string, IntakePluginAdapter>();

  const service: IntakePluginRegistryPort["Service"] = {
    registerAdapter: Effect.fn("FakeIntakePluginRegistry.registerAdapter")(function* (adapter) {
      const conformance = runIntakeConformanceChecks(adapter);
      if (!conformance.passed) {
        return yield* new IntakePluginRegistryError({
          reason: "invalid_adapter",
          message: conformance.issues.map((issue) => `${issue.code}: ${issue.message}`).join("; "),
        });
      }
      const name = adapter.manifest.name.trim();
      if (adapters.has(name)) {
        return yield* new IntakePluginRegistryError({
          reason: "duplicate_adapter",
          message: `Intake adapter "${name}" is already registered.`,
        });
      }
      adapters.set(name, adapter);
      return adapter;
    }),

    getAdapter: Effect.fn("FakeIntakePluginRegistry.getAdapter")((pluginName) =>
      Effect.sync(() => {
        const found = adapters.get(pluginName);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    listAdapters: Effect.fn("FakeIntakePluginRegistry.listAdapters")(() =>
      Effect.sync(() => [...adapters.values()]),
    ),
  };

  return {
    adapters,
    service,
    layer: Layer.succeed(IntakePluginRegistryPort, IntakePluginRegistryPort.of(service)),
  };
};

export interface FakeChildWorkflowHandler {
  readonly version: number;
  readonly execute: (input: InvokeChildWorkflowInput) => Schema.Json;
}

/**
 * Deterministic in-memory `WorkflowStarterPort` modeling upstream `(workflowName, idempotencyKey)`
 * deduplication (A-3) and exact `(workflowName, version)` child pinning (C2-9).
 */
export const makeFakeWorkflowStarter = (options?: {
  readonly clock?: FakeC2Clock;
  readonly registeredChildren?: ReadonlyMap<string, ReadonlyMap<number, FakeChildWorkflowHandler>>;
}) => {
  const clock = options?.clock ?? defaultClock;
  let seq = 0;

  const runsById = new Map<FactoryRunId, WorkflowRunStatusRecord>();
  const runIdByWorkflowAndKey = new Map<string, FactoryRunId>();
  const childHandlers = new Map<string, Map<number, FakeChildWorkflowHandler>>();

  if (options?.registeredChildren !== undefined) {
    for (const [name, versions] of options.registeredChildren.entries()) {
      childHandlers.set(name, new Map(versions));
    }
  }

  const registerChildWorkflow = (
    workflowName: string,
    version: number,
    execute: (input: InvokeChildWorkflowInput) => Schema.Json,
  ) => {
    const versions = childHandlers.get(workflowName) ?? new Map<number, FakeChildWorkflowHandler>();
    versions.set(version, { version, execute });
    childHandlers.set(workflowName, versions);
  };

  const service: WorkflowStarterPort["Service"] = {
    startWorkflow: Effect.fn("FakeWorkflowStarter.startWorkflow")((input) =>
      Effect.sync(() => {
        const dedupKey = `${input.workflowName}\0${input.idempotencyKey}`;
        const existingId = runIdByWorkflowAndKey.get(dedupKey);
        if (existingId !== undefined) {
          const existing = runsById.get(existingId)!;
          return {
            runId: existing.runId,
            deduplicated: true,
            version: existing.version,
          };
        }

        const nowMs = clock.now();
        const version = input.version ?? 1;
        const runId = input.runId ?? FactoryRunId.make(`run-${++seq}`);
        runsById.set(runId, {
          runId,
          workflowName: input.workflowName,
          version,
          status: "running",
          startedAtMs: nowMs,
          endedAtMs: null,
        });
        runIdByWorkflowAndKey.set(dedupKey, runId);

        return {
          runId,
          deduplicated: false,
          version,
        };
      }),
    ),

    invokeChildWorkflow: Effect.fn("FakeWorkflowStarter.invokeChildWorkflow")(function* (input) {
      const versions = childHandlers.get(input.child.workflowName);
      if (versions !== undefined && !versions.has(input.child.version)) {
        return yield* new WorkflowStarterError({
          reason: "version_mismatch",
          message: `Workflow "${input.child.workflowName}" has no registered version ${input.child.version}.`,
        });
      }

      const handler = versions?.get(input.child.version);
      const startedAtMs = clock.now();
      const runId = input.childRunId ?? FactoryRunId.make(`run-child-${++seq}`);
      const output: Schema.Json =
        handler !== undefined ? handler.execute(input) : { echoedInput: input.input };
      const endedAtMs = clock.now();

      runsById.set(runId, {
        runId,
        workflowName: input.child.workflowName,
        version: input.child.version,
        status: "completed",
        startedAtMs,
        endedAtMs,
        output,
      });

      return {
        runId,
        version: input.child.version,
        output,
        status: "completed" as const,
      };
    }),

    cancelRun: Effect.fn("FakeWorkflowStarter.cancelRun")(function* (runId, reason) {
      const existing = runsById.get(runId);
      if (existing === undefined) {
        return yield* new WorkflowStarterError({
          reason: "not_found",
          message: `Workflow run "${runId}" not found.`,
        });
      }
      if (existing.status === "running" || existing.status === "pending") {
        runsById.set(runId, {
          ...existing,
          status: "cancelled",
          endedAtMs: clock.now(),
          errorMessage: reason,
        });
      }
    }),

    getRunStatus: Effect.fn("FakeWorkflowStarter.getRunStatus")((runId) =>
      Effect.sync(() => {
        const found = runsById.get(runId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),
  };

  return {
    runsById,
    registerChildWorkflow,
    service,
    layer: Layer.succeed(WorkflowStarterPort, WorkflowStarterPort.of(service)),
  };
};

interface CompositionEdgeRecord {
  readonly node: WorkflowCompositionNode;
  readonly slotId: SlotId | null;
  readonly taskId: DetachedTaskId | null;
}

/**
 * Deterministic in-memory `WorkflowCompositionPort` supporting version-pinned `callChild`,
 * deduplicated `sendTask`, cascade cancellation honoring `independent` vs `cancel_with_parent`,
 * and deterministic slot release tracking.
 */
export const makeFakeWorkflowComposition = (options: {
  readonly starter: WorkflowStarterPort["Service"];
  readonly clock?: FakeC2Clock;
  readonly pilotWorkflows?: ReadonlyArray<PilotWorkflowSummary>;
}) => {
  const clock = options.clock ?? defaultClock;
  let seq = 0;

  const edgesById = new Map<WorkflowEdgeId, CompositionEdgeRecord>();
  const edgeByRunId = new Map<FactoryRunId, CompositionEdgeRecord>();
  const edgeByDedupKey = new Map<string, CompositionEdgeRecord>();
  const releasedSlots = new Set<SlotId>();
  const pilotWorkflows: ReadonlyArray<PilotWorkflowSummary> = options.pilotWorkflows ?? [];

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

  const service: WorkflowCompositionPort["Service"] = {
    callChild: Effect.fn("FakeWorkflowComposition.callChild")(function* (spec: WorkflowCallSpec) {
      const startedAtMs = clock.now();
      const slotTransferred = spec.slotHandoff === "transfer_to_child" && spec.slotId !== null;
      if (spec.slotHandoff === "release_before_call" && spec.slotId !== null) {
        releasedSlots.add(spec.slotId);
      }

      const idempotencyKey = `${spec.parentRunId}/${spec.parentStepId}/${spec.child.workflowName}@v${spec.child.version}`;
      const invoked = yield* options.starter
        .invokeChildWorkflow({
          parentRunId: spec.parentRunId,
          parentStepId: spec.parentStepId,
          projectId: spec.projectId,
          child: spec.child,
          input: spec.input,
          timeoutMs: spec.timeoutMs,
          idempotencyKey,
        })
        .pipe(Effect.mapError(mapStarterError));

      const edgeId = WorkflowEdgeId.make(`edge-${++seq}`);
      const node: WorkflowCompositionNode = {
        edgeId,
        runId: invoked.runId,
        parentRunId: spec.parentRunId,
        edgeKind: "call",
        workflowName: spec.child.workflowName,
        version: invoked.version,
        status: invoked.status,
        correlationId: null,
        dedupKey: null,
        cancellationPolicy: null,
        budget: null,
        slotHandoff: spec.slotHandoff,
        slotTransferred,
        startedAtMs,
        endedAtMs:
          invoked.status === "running" || invoked.status === "pending" ? null : clock.now(),
      };
      const record: CompositionEdgeRecord = {
        node,
        slotId: spec.slotId,
        taskId: null,
      };
      edgesById.set(edgeId, record);
      edgeByRunId.set(invoked.runId, record);

      return {
        edgeId,
        childRunId: invoked.runId,
        version: invoked.version,
        output: invoked.output,
        slotTransferred,
        status: invoked.status,
      } satisfies WorkflowCallResult;
    }),

    sendTask: Effect.fn("FakeWorkflowComposition.sendTask")(function* (spec: WorkflowSendTaskSpec) {
      const existing = edgeByDedupKey.get(spec.dedupKey);
      if (existing !== undefined && existing.taskId !== null) {
        return {
          taskId: existing.taskId,
          edgeId: existing.node.edgeId,
          childRunId: existing.node.runId,
          deduplicated: true,
        } satisfies WorkflowSendTaskResult;
      }

      const startedAtMs = clock.now();
      const started = yield* options.starter
        .startWorkflow({
          workflowName: spec.target.workflowName,
          version: spec.target.version,
          idempotencyKey: spec.dedupKey,
          input: spec.input,
          parentRunId: spec.parentRunId,
          projectId: spec.projectId,
        })
        .pipe(Effect.mapError(mapStarterError));

      const taskId = DetachedTaskId.make(`task-${++seq}`);
      const edgeId = WorkflowEdgeId.make(`edge-${++seq}`);
      const node: WorkflowCompositionNode = {
        edgeId,
        runId: started.runId,
        parentRunId: spec.parentRunId,
        edgeKind: "send_task",
        workflowName: spec.target.workflowName,
        version: started.version,
        status: "running",
        correlationId: spec.correlationId,
        dedupKey: spec.dedupKey,
        cancellationPolicy: spec.cancellationPolicy,
        budget: spec.budget,
        slotHandoff: "none",
        slotTransferred: false,
        startedAtMs,
        endedAtMs: null,
      };
      const record: CompositionEdgeRecord = {
        node,
        slotId: null,
        taskId,
      };
      edgesById.set(edgeId, record);
      edgeByRunId.set(started.runId, record);
      edgeByDedupKey.set(spec.dedupKey, record);

      return {
        taskId,
        edgeId,
        childRunId: started.runId,
        deduplicated: started.deduplicated,
      } satisfies WorkflowSendTaskResult;
    }),

    cancelRunCascade: Effect.fn("FakeWorkflowComposition.cancelRunCascade")(
      function* (runId, reason) {
        const nowMs = clock.now();
        const cancelledRunIds: Array<FactoryRunId> = [];
        const releasedSlotIds: Array<SlotId> = [];
        const queue: Array<FactoryRunId> = [runId];
        const visited = new Set<FactoryRunId>();

        while (queue.length > 0) {
          const current = queue.shift()!;
          if (visited.has(current)) continue;
          visited.add(current);

          yield* options.starter.cancelRun(current, reason).pipe(Effect.ignore);
          cancelledRunIds.push(current);

          const ownRecord = edgeByRunId.get(current);
          if (ownRecord !== undefined) {
            const updated: CompositionEdgeRecord = {
              ...ownRecord,
              node: {
                ...ownRecord.node,
                status: "cancelled" as WorkflowCompositionNodeStatus,
                endedAtMs: ownRecord.node.endedAtMs ?? nowMs,
              },
            };
            edgesById.set(updated.node.edgeId, updated);
            edgeByRunId.set(current, updated);
            if (ownRecord.slotId !== null) {
              releasedSlots.add(ownRecord.slotId);
              releasedSlotIds.push(ownRecord.slotId);
            }
          }

          for (const candidate of edgesById.values()) {
            if (candidate.node.parentRunId !== current) continue;
            const shouldCascade =
              candidate.node.edgeKind === "call" ||
              candidate.node.cancellationPolicy === "cancel_with_parent";
            if (shouldCascade) {
              queue.push(candidate.node.runId);
            }
          }
        }

        return {
          cancelledRunIds,
          releasedSlotIds,
        } satisfies CancelRunCascadeResult;
      },
    ),

    getCompositionTree: Effect.fn("FakeWorkflowComposition.getCompositionTree")((rootRunId) =>
      Effect.sync(() => {
        const includedRuns = new Set<FactoryRunId>([rootRunId]);
        const result: Array<WorkflowCompositionNode> = [];
        let changed = true;
        while (changed) {
          changed = false;
          for (const record of edgesById.values()) {
            if (
              record.node.parentRunId !== null &&
              includedRuns.has(record.node.parentRunId) &&
              !includedRuns.has(record.node.runId)
            ) {
              includedRuns.add(record.node.runId);
              result.push(record.node);
              changed = true;
            }
          }
        }
        return result;
      }),
    ),

    listPilotWorkflows: Effect.fn("FakeWorkflowComposition.listPilotWorkflows")(() =>
      Effect.succeed(pilotWorkflows),
    ),
  };

  return {
    edgesById,
    releasedSlots,
    service,
    layer: Layer.succeed(WorkflowCompositionPort, WorkflowCompositionPort.of(service)),
  };
};

const verifyWebhookSignature = Effect.fn("FakeC2WebhookGateway.verifyWebhookSignature")(function* (
  adapter: IntakePluginDefinition,
  input: C2WebhookHttpInput,
  secrets: Readonly<Record<string, string>>,
  installationId: string,
): Effect.fn.Return<
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401 | 403; readonly reason: string }
> {
  const scheme = adapter.signatureScheme;
  if (scheme.kind === "none") {
    return {
      ok: false as const,
      status: 403 as const,
      reason: "unsigned_webhook_forbidden",
    };
  }
  if (scheme.kind === "custom_verifier") {
    if (adapter.verifyWebhook === undefined) {
      return {
        ok: false as const,
        status: 403 as const,
        reason: "missing_custom_verifier",
      };
    }
    const verified = yield* Effect.promise(() =>
      Promise.resolve(
        adapter.verifyWebhook!({
          projectId: input.projectId,
          installationId,
          headers: input.headers,
          rawBody: input.rawBody,
          receivedAtMs: input.receivedAtMs,
          config: {},
          secrets,
        }),
      ),
    );
    return verified.verified
      ? { ok: true as const }
      : { ok: false as const, status: verified.status, reason: verified.reason };
  }

  const secret = secrets[scheme.secretName];
  if (secret === undefined || secret.length === 0) {
    return {
      ok: false as const,
      status: 403 as const,
      reason: "missing_webhook_secret",
    };
  }
  const header = lookupHeaderCaseInsensitive(input.headers, scheme.headerName);
  if (header === undefined || header.trim().length === 0) {
    return {
      ok: false as const,
      status: 401 as const,
      reason: "missing_signature",
    };
  }
  const encoding = scheme.encoding ?? "hex";
  const expectedDigest = NodeCrypto.createHmac("sha256", secret)
    .update(input.rawBody)
    .digest(encoding);
  const expectedHeader = `${scheme.prefix ?? ""}${expectedDigest}`;
  if (!constantTimeEqual(header.trim(), expectedHeader)) {
    return {
      ok: false as const,
      status: 403 as const,
      reason: "invalid_signature",
    };
  }
  return { ok: true as const };
});

const normalizeEventToBatchItem = (
  event: IntakeNormalizedEvent,
  projectId: ProjectId,
  installationId: string,
) => {
  const idempotencyKey = formatIntakeIdempotencyKey({
    installationId: TrimmedNonEmptyString.make(installationId),
    projectId,
    source: TrimmedNonEmptyString.make(event.source),
    incidentKey: TrimmedNonEmptyString.make(event.incidentKey),
    occurrenceKey: TrimmedNonEmptyString.make(event.occurrenceKey),
    trigger: event.trigger,
  });
  const payloadDigest = sha256String(JSON.stringify(event.rawPayload));
  return {
    projectId,
    source: event.source,
    incidentKey: event.incidentKey,
    occurrenceKey: event.occurrenceKey,
    trigger: event.trigger,
    idempotencyKey,
    redactedSummary: event.summary.slice(0, 2_048),
    sourceRecordUrl: event.sourceRecordUrl,
    externalPayloadRef: {
      digestSha256: payloadDigest,
      redactedFieldCount: 0,
      vendorEventId:
        event.vendorEventId === null ? null : TrimmedNonEmptyString.make(event.vendorEventId),
    },
    severity: event.severity,
    observedAtMs: event.observedAtMs,
    ...(event.firstSeenAtMs === undefined ? {} : { firstSeenAtMs: event.firstSeenAtMs }),
  };
};

/**
 * Deterministic in-memory `C2WebhookGateway` verifying raw-byte signatures BEFORE any JSON parsing
 * or store writes, then ingesting verified events atomically through `IntakeStorePort`.
 */
export const makeFakeC2WebhookGateway = (options: {
  readonly registry: IntakePluginRegistryPort["Service"];
  readonly store: IntakeStorePort["Service"];
  readonly installationId?: string;
  readonly secretsByProject?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}) => {
  const installationId = options.installationId ?? "inst-local";
  const secretsByProject = options.secretsByProject ?? {};

  const service: C2WebhookGateway["Service"] = {
    handleWebhook: Effect.fn("FakeC2WebhookGateway.handleWebhook")(function* (
      input: C2WebhookHttpInput,
    ): Effect.fn.Return<C2WebhookHttpResult> {
      const adapterOpt = yield* options.registry
        .getAdapter(input.pluginName)
        .pipe(Effect.orElseSucceed(() => Option.none<IntakePluginAdapter>()));
      if (Option.isNone(adapterOpt)) {
        return {
          _tag: "Error" as const,
          status: 404,
          code: "plugin_not_found",
          message: `Intake plugin "${input.pluginName}" is not registered.`,
        };
      }

      const adapter = adapterOpt.value;
      const secrets = secretsByProject[input.projectId] ?? {};
      const verified = yield* verifyWebhookSignature(adapter, input, secrets, installationId);
      if (!verified.ok) {
        return {
          _tag: "Error" as const,
          status: verified.status,
          code: verified.reason,
          message: "Webhook signature verification failed.",
        };
      }

      if (adapter.parseWebhook === undefined) {
        return {
          _tag: "Error" as const,
          status: 400,
          code: "webhook_not_supported",
          message: `Intake plugin "${input.pluginName}" does not support webhooks.`,
        };
      }

      const eventsResult = yield* Effect.tryPromise({
        try: () =>
          Promise.resolve(
            adapter.parseWebhook!({
              projectId: input.projectId,
              installationId,
              headers: input.headers,
              rawBody: input.rawBody,
              receivedAtMs: input.receivedAtMs,
              config: {},
              secrets,
            }),
          ),
        catch: (error) => (error instanceof Error ? error.message : String(error)),
      }).pipe(
        Effect.map((events) => ({ ok: true as const, events })),
        Effect.catch((message) => Effect.succeed({ ok: false as const, message })),
      );
      if (!eventsResult.ok) {
        return {
          _tag: "Error" as const,
          status: 400,
          code: "invalid_webhook_payload",
          message: eventsResult.message,
        };
      }

      const batchItems = eventsResult.events.map((event) =>
        normalizeEventToBatchItem(event, input.projectId, installationId),
      );
      const ingested = yield* options.store
        .ingestBatchAtomic({
          projectId: input.projectId,
          pluginName: input.pluginName,
          items: batchItems,
          advanceCursor: false,
          nowMs: input.receivedAtMs,
        })
        .pipe(
          Effect.map((result) => ({ ok: true as const, result })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
        );
      if (!ingested.ok) {
        return {
          _tag: "Error" as const,
          status: 500,
          code: "store_error",
          message: ingested.message,
        };
      }

      const deliveryId =
        lookupHeaderCaseInsensitive(input.headers, "x-webhook-delivery-id") ??
        lookupHeaderCaseInsensitive(input.headers, "x-request-id") ??
        null;
      yield* options.store
        .recordWebhookReceipt({
          projectId: input.projectId,
          pluginName: input.pluginName,
          deliveryId,
          payloadSha256: sha256Bytes(input.rawBody),
          verified: true,
          workItemIds: ingested.result.workItems.map((item) => item.workItemId),
          receivedAtMs: input.receivedAtMs,
        })
        .pipe(Effect.ignore);

      return {
        _tag: "Json" as const,
        status: 202,
        body: {
          accepted: true,
          createdCount: ingested.result.createdCount,
          deduplicatedCount: ingested.result.deduplicatedCount,
          workItemIds: ingested.result.workItems.map((item) => item.workItemId),
        },
      };
    }),
  };

  return {
    service,
    layer: Layer.succeed(C2WebhookGateway, C2WebhookGateway.of(service)),
  };
};

/** Deterministic in-memory `C2RpcGateway` wiring intake store, plugin registry, and workflow composition. */
export const makeFakeC2RpcGateway = (options: {
  readonly store: IntakeStorePort["Service"];
  readonly registry: IntakePluginRegistryPort["Service"];
  readonly composition: WorkflowCompositionPort["Service"];
  readonly clock?: FakeC2Clock;
  readonly installationId?: string;
  readonly secretsByProject?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}) => {
  const clock = options.clock ?? defaultClock;
  const installationId = options.installationId ?? "inst-local";
  const secretsByProject = options.secretsByProject ?? {};

  const mapStoreError = (error: IntakeStoreError) =>
    new FactoryIntakeError({
      reason:
        error.reason === "not_found"
          ? "not_found"
          : error.reason === "invalid_input"
            ? "invalid_input"
            : "store",
      message: error.message,
    });

  const service: C2RpcGateway["Service"] = {
    listWorkItems: Effect.fn("FakeC2RpcGateway.listWorkItems")(function* (input) {
      const workItems = yield* options.store
        .listWorkItems({
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
          ...(input.source === undefined ? {} : { source: input.source }),
          ...(input.severity === undefined ? {} : { severity: input.severity }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(Effect.mapError(mapStoreError));
      return { workItems };
    }),

    getWorkItem: Effect.fn("FakeC2RpcGateway.getWorkItem")(function* (input) {
      const found = yield* options.store
        .getWorkItem(input.workItemId)
        .pipe(Effect.mapError(mapStoreError));
      if (Option.isNone(found)) {
        return yield* new FactoryIntakeError({
          reason: "not_found",
          message: `Work item "${input.workItemId}" not found.`,
        });
      }
      return { workItem: found.value };
    }),

    submitManualPush: Effect.fn("FakeC2RpcGateway.submitManualPush")(function* (input) {
      const nowMs = clock.now();
      const idempotencyKey = formatIntakeIdempotencyKey({
        installationId: TrimmedNonEmptyString.make(installationId),
        projectId: input.projectId,
        source: TrimmedNonEmptyString.make("manual"),
        incidentKey: input.clientSubmissionId,
        occurrenceKey: TrimmedNonEmptyString.make("v1"),
        trigger: "manual",
      });
      const summary = `${input.title}: ${input.summary}`.slice(0, 2_048);
      const ingested = yield* options.store
        .ingestBatchAtomic({
          projectId: input.projectId,
          pluginName: "factory.intake.manual",
          items: [
            {
              projectId: input.projectId,
              source: "manual",
              incidentKey: input.clientSubmissionId,
              occurrenceKey: "v1",
              trigger: "manual",
              idempotencyKey,
              redactedSummary: summary,
              sourceRecordUrl: null,
              externalPayloadRef: {
                digestSha256: digestJsonValue(input),
                redactedFieldCount: 0,
                vendorEventId: input.clientSubmissionId,
              },
              severity: input.severity,
              observedAtMs: nowMs,
            },
          ],
          advanceCursor: false,
          nowMs,
        })
        .pipe(Effect.mapError(mapStoreError));

      return {
        workItem: ingested.workItems[0]!,
        deduplicated: ingested.deduplicatedCount > 0,
      };
    }),

    listCursors: Effect.fn("FakeC2RpcGateway.listCursors")(function* (input) {
      const cursors = yield* options.store
        .listCursors({
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.pluginName === undefined ? {} : { pluginName: input.pluginName }),
        })
        .pipe(Effect.mapError(mapStoreError));
      return { cursors };
    }),

    restartWorkItem: () =>
      Effect.fail(
        new FactoryIntakeError({
          reason: "unimplemented",
          message: "The fake gateway does not restart work items.",
        }),
      ),

    setWorkItemKind: () =>
      Effect.fail(
        new FactoryIntakeError({
          reason: "unimplemented",
          message: "The fake gateway does not change work item kinds.",
        }),
      ),

    triggerPollNow: Effect.fn("FakeC2RpcGateway.triggerPollNow")(function* (input) {
      const adapterOpt = yield* options.registry
        .getAdapter(input.pluginName)
        .pipe(
          Effect.mapError(
            (error) => new FactoryIntakeError({ reason: "store", message: error.message }),
          ),
        );
      if (Option.isNone(adapterOpt) || adapterOpt.value.poll === undefined) {
        return yield* new FactoryIntakeError({
          reason: "plugin_not_found",
          message: `Poll-capable intake plugin "${input.pluginName}" is not registered.`,
        });
      }

      const nowMs = clock.now();
      const cursorOpt = yield* options.store
        .getCursor(input.projectId, input.pluginName)
        .pipe(Effect.mapError(mapStoreError));
      const existingCursor = Option.isSome(cursorOpt) ? cursorOpt.value : null;
      if (existingCursor !== null && !existingCursor.enabled) {
        return yield* new FactoryIntakeError({
          reason: "plugin_disabled",
          message: `Intake plugin "${input.pluginName}" is disabled for project "${input.projectId}".`,
        });
      }

      const page = yield* Effect.tryPromise({
        try: () =>
          Promise.resolve(
            adapterOpt.value.poll!({
              projectId: input.projectId,
              installationId,
              cursorToken: existingCursor?.cursorToken ?? null,
              maxItems: 100,
              config: {},
              secrets: secretsByProject[input.projectId] ?? {},
              nowMs,
            }),
          ),
        catch: (error) =>
          new FactoryIntakeError({
            reason: "store",
            message: error instanceof Error ? error.message : String(error),
          }),
      });

      if (page.rateLimit !== undefined) {
        yield* options.store
          .recordRateLimitBackoff({
            projectId: input.projectId,
            pluginName: input.pluginName,
            resetAtMs: nowMs + page.rateLimit.retryAfterMs,
            nowMs,
          })
          .pipe(Effect.mapError(mapStoreError));
      }

      const ingested = yield* options.store
        .ingestBatchAtomic({
          projectId: input.projectId,
          pluginName: input.pluginName,
          items: page.events.map((event) =>
            normalizeEventToBatchItem(event, input.projectId, installationId),
          ),
          nextCursorToken: page.nextCursorToken,
          advanceCursor: true,
          nowMs,
        })
        .pipe(Effect.mapError(mapStoreError));

      return {
        cursor: ingested.cursor,
        ingestedCount: ingested.createdCount,
        deduplicatedCount: ingested.deduplicatedCount,
      };
    }),

    getCompositionTree: Effect.fn("FakeC2RpcGateway.getCompositionTree")(function* (input) {
      const nodes = yield* options.composition.getCompositionTree(input.rootRunId);
      return { rootRunId: input.rootRunId, nodes };
    }),

    cancelNode: Effect.fn("FakeC2RpcGateway.cancelNode")(function* (input) {
      return yield* options.composition.cancelRunCascade(input.runId, input.reason);
    }),

    listPilotWorkflows: Effect.fn("FakeC2RpcGateway.listPilotWorkflows")(function* () {
      const workflows = yield* options.composition.listPilotWorkflows();
      return { workflows };
    }),
  };

  return {
    service,
    layer: Layer.succeed(C2RpcGateway, C2RpcGateway.of(service)),
  };
};

/** Builds a complete, wired fake Milestone C2 port & gateway layer for Wave 1 builder tests. */
export const makeFakeC2Layer = (options?: {
  readonly clock?: FakeC2Clock;
  readonly installationId?: string;
  readonly secretsByProject?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly pilotWorkflows?: ReadonlyArray<PilotWorkflowSummary>;
}) => {
  const clock = options?.clock ?? defaultClock;
  const store = makeFakeIntakeStore({ clock });
  const registry = makeFakeIntakePluginRegistry();
  const starter = makeFakeWorkflowStarter({ clock });
  const composition = makeFakeWorkflowComposition({
    starter: starter.service,
    clock,
    ...(options?.pilotWorkflows === undefined ? {} : { pilotWorkflows: options.pilotWorkflows }),
  });
  const webhookGateway = makeFakeC2WebhookGateway({
    registry: registry.service,
    store: store.service,
    ...(options?.installationId === undefined ? {} : { installationId: options.installationId }),
    ...(options?.secretsByProject === undefined
      ? {}
      : { secretsByProject: options.secretsByProject }),
  });
  const rpcGateway = makeFakeC2RpcGateway({
    store: store.service,
    registry: registry.service,
    composition: composition.service,
    clock,
    ...(options?.installationId === undefined ? {} : { installationId: options.installationId }),
    ...(options?.secretsByProject === undefined
      ? {}
      : { secretsByProject: options.secretsByProject }),
  });

  const layer = Layer.mergeAll(
    store.layer,
    registry.layer,
    starter.layer,
    composition.layer,
    webhookGateway.layer,
    rpcGateway.layer,
  );

  return {
    store,
    registry,
    starter,
    composition,
    webhookGateway,
    rpcGateway,
    layer,
  };
};

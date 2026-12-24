import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, type FactoryRunId } from "@t3tools/contracts/factory";
import type { IntakeOutboxId, WorkItemId } from "@t3tools/contracts/factoryIntake";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";

import { IntakeStorePort, type IntakeOutboxRow, type IntakeStoreError } from "./IntakeStorePort.ts";
import { WorkflowStarterPort } from "../../workflows/WorkflowStarterPort.ts";

export const MAX_PARALLEL_BUILDS = 3;

const isRequestId = Schema.is(FactoryRequestId);

export class IntakeOutboxWorkerError extends Schema.TaggedError<IntakeOutboxWorkerError>()(
  "IntakeOutboxWorkerError",
  {
    reason: Schema.Literals(["store", "starter"]),
    message: Schema.String,
  },
) {}

export interface IntakeOutboxWorkerOptions {
  readonly batchLimit?: number;
  readonly now?: () => number;
}

export interface DrainOutboxOnceOptions {
  readonly limit?: number;
  readonly nowMs?: number;
  /** Claims from before this process started, whose step receipt is already settled. */
  readonly orphanedBeforeMs?: number;
}

export interface OutboxDispatchFailure {
  readonly outboxId: IntakeOutboxId;
  readonly idempotencyKey: string;
  readonly stage: "start_workflow" | "mark_dispatched" | "mark_failed";
  readonly message: string;
}

export interface IntakeOutboxDrainResult {
  readonly claimedCount: number;
  readonly dispatchedCount: number;
  readonly deduplicatedCount: number;
  readonly failedCount: number;
  readonly dispatchedRunIds: ReadonlyArray<FactoryRunId>;
  readonly failures: ReadonlyArray<OutboxDispatchFailure>;
}

/**
 * C2-3 transactional outbox dispatcher.
 * Claims pending (or stale-claimed) rows from `IntakeStorePort`, invokes
 * `WorkflowStarterPort.startWorkflow` with the exact N11 `idempotencyKey`, and marks each row
 * dispatched atomically alongside its work item's `workflowRunId`.
 */
export class IntakeOutboxWorker extends Context.Service<
  IntakeOutboxWorker,
  {
    readonly startedAtMs: number;
    readonly activeProjects: ReadonlyMap<ProjectId, WorkItemId>;
    readonly drainOnce: (
      options?: DrainOutboxOnceOptions,
    ) => Effect.Effect<IntakeOutboxDrainResult, IntakeOutboxWorkerError>;
  }
>()("t3/factory/intake/core/IntakeOutboxWorker") {}

const mapStoreError = (error: IntakeStoreError): IntakeOutboxWorkerError =>
  new IntakeOutboxWorkerError({
    reason: "store",
    message: error.message,
  });

const make = Effect.fn("IntakeOutboxWorker.make")(function* (
  options: IntakeOutboxWorkerOptions = {},
) {
  const store = yield* IntakeStorePort;
  const starter = yield* WorkflowStarterPort;
  const activeProjects = new Map<ProjectId, WorkItemId>();
  const claims = Semaphore.makeUnsafe(1);
  const defaultBatchLimit = Math.max(1, Math.trunc(options.batchLimit ?? 50));

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(Math.trunc(override))
      : options.now !== undefined
        ? Effect.sync(() => Math.trunc(options.now!()))
        : Clock.currentTimeMillis;

  const startedAtMs = yield* currentTimeMs();
  const drainOnce: IntakeOutboxWorker["Service"]["drainOnce"] = Effect.fn(
    "IntakeOutboxWorker.drainOnce",
  )(function* (drainOptions) {
    const drainStartedAtMs = yield* currentTimeMs(drainOptions?.nowMs);
    const limit = Math.max(1, Math.trunc(drainOptions?.limit ?? defaultBatchLimit));
    let claimedCount = 0;
    let dispatchedCount = 0;
    let deduplicatedCount = 0;
    const dispatchedRunIds: Array<FactoryRunId> = [];
    const failures: Array<OutboxDispatchFailure> = [];

    // Protect selection through registration only. A live start owns its project through
    // acknowledgement, even after the durable crash-recovery lease expires.
    const claim = claims.withPermits(1)(
      Effect.gen(function* () {
        if (activeProjects.size >= MAX_PARALLEL_BUILDS) return;
        const nowMs = yield* currentTimeMs(drainOptions?.nowMs);
        const [row] = yield* store
          .claimPendingOutbox({
            limit: 1,
            nowMs,
            activeProjects: new Map(activeProjects),
            reclaimBeforeMs: drainStartedAtMs,
            orphanedBeforeMs: drainOptions?.orphanedBeforeMs ?? startedAtMs,
          })
          .pipe(Effect.mapError(mapStoreError));
        if (row) activeProjects.set(row.projectId, row.workItemId);
        return row;
      }),
    );
    const dispatch = Effect.fnUntraced(function* (row: IntakeOutboxRow | undefined) {
      if (!row) return false;
      claimedCount++;
      const startedResult = yield* starter
        .startWorkflow({
          fromIntake: true,
          workflowName: row.workflowName,
          version: row.workflowVersion,
          idempotencyKey: row.idempotencyKey,
          input: row.payload,
          projectId: row.projectId,
        })
        .pipe(
          Effect.map((started) => ({ ok: true as const, started })),
          Effect.catch((error) =>
            Effect.succeed({
              ok: false as const,
              message: error.message,
              terminal:
                error.reason === "invalid_input" ||
                error.reason === "version_mismatch" ||
                error.reason === "cancelled",
            }),
          ),
        );

      const ackNowMs = yield* currentTimeMs(drainOptions?.nowMs);
      if (!startedResult.ok) {
        if (store.markOutboxFailed !== undefined) {
          const recorded = yield* store
            .markOutboxFailed({
              terminal: startedResult.terminal,
              message: startedResult.message,
              outboxId: row.outboxId,
              expectedClaimedAtMs: row.claimedAtMs,
              nowMs: ackNowMs,
            })
            .pipe(
              // A terminal write closes the claim. A retryable hold can retain it and refund an attempt.
              Effect.retry({
                times: 1,
                while: (error) => startedResult.terminal && error.reason === "store",
              }),
              Effect.isSuccess,
            );
          if (!recorded) {
            failures.push({
              outboxId: row.outboxId,
              idempotencyKey: row.idempotencyKey,
              stage: "mark_failed",
              message:
                "Could not record the admission failure. Check the current claim before retrying.",
            });
            return true;
          }
        }
        failures.push({
          outboxId: row.outboxId,
          idempotencyKey: row.idempotencyKey,
          stage: "start_workflow",
          message: startedResult.message,
        });
        return true;
      }

      const payload = row.payload;
      const requestId =
        payload !== null &&
        typeof payload === "object" &&
        !Array.isArray(payload) &&
        "source" in payload &&
        payload.source === "manual" &&
        "requestId" in payload &&
        isRequestId(payload.requestId)
          ? payload.requestId
          : undefined;
      const ackResult = yield* store
        .markOutboxDispatched({
          outboxId: row.outboxId,
          workflowRunId: startedResult.started.runId,
          ...(requestId === undefined ? {} : { requestId }),
          expectedClaimedAtMs: row.claimedAtMs,
          nowMs: ackNowMs,
        })
        .pipe(
          // Retry only the claim-guarded write, never admission or a lost lease.
          Effect.retry({ times: 1, while: (error) => error.reason === "store" }),
          Effect.map((dispatched) => ({ ok: true as const, dispatched })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
        );

      if (!ackResult.ok) {
        failures.push({
          outboxId: row.outboxId,
          idempotencyKey: row.idempotencyKey,
          stage: "mark_dispatched",
          message: ackResult.message,
        });
        return true;
      }

      dispatchedCount += 1;
      if (startedResult.started.deduplicated) {
        deduplicatedCount += 1;
      }
      dispatchedRunIds.push(startedResult.started.runId);
      return true;
    });
    const next = Effect.acquireUseRelease(claim, dispatch, (row) =>
      Effect.sync(() => {
        if (row) activeProjects.delete(row.projectId);
      }),
    );
    while (claimedCount < limit) {
      if (!(yield* next)) break;
    }

    return {
      claimedCount,
      dispatchedCount,
      deduplicatedCount,
      failedCount: failures.length,
      dispatchedRunIds,
      failures,
    } satisfies IntakeOutboxDrainResult;
  });

  return IntakeOutboxWorker.of({
    startedAtMs,
    activeProjects,
    drainOnce,
  });
});

export const layerWith = (
  options?: IntakeOutboxWorkerOptions,
): Layer.Layer<IntakeOutboxWorker, never, IntakeStorePort | WorkflowStarterPort> =>
  Layer.effect(IntakeOutboxWorker, make(options));

export const layer: Layer.Layer<IntakeOutboxWorker, never, IntakeStorePort | WorkflowStarterPort> =
  layerWith();

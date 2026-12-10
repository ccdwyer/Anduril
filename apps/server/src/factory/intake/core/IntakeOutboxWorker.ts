import type { FactoryRunId, IntakeOutboxId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { IntakeStorePort, type IntakeStoreError } from "../../c2/ports/IntakeStorePort.ts";
import { WorkflowStarterPort } from "../../c2/ports/WorkflowStarterPort.ts";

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
}

export interface OutboxDispatchFailure {
  readonly outboxId: IntakeOutboxId;
  readonly idempotencyKey: string;
  readonly stage: "start_workflow" | "mark_dispatched";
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
  const defaultBatchLimit = Math.max(1, Math.trunc(options.batchLimit ?? 50));

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(Math.trunc(override))
      : options.now !== undefined
        ? Effect.sync(() => Math.trunc(options.now!()))
        : Clock.currentTimeMillis;

  const drainOnce: IntakeOutboxWorker["Service"]["drainOnce"] = Effect.fn(
    "IntakeOutboxWorker.drainOnce",
  )(function* (drainOptions) {
    const nowMs = yield* currentTimeMs(drainOptions?.nowMs);
    const limit = Math.max(1, Math.trunc(drainOptions?.limit ?? defaultBatchLimit));

    const claimed = yield* store
      .claimPendingOutbox({ limit, nowMs })
      .pipe(Effect.mapError(mapStoreError));

    let dispatchedCount = 0;
    let deduplicatedCount = 0;
    const dispatchedRunIds: Array<FactoryRunId> = [];
    const failures: Array<OutboxDispatchFailure> = [];

    for (const row of claimed) {
      const startedResult = yield* starter
        .startWorkflow({
          workflowName: row.workflowName,
          version: row.workflowVersion,
          idempotencyKey: row.idempotencyKey,
          input: row.payload,
          projectId: row.projectId,
        })
        .pipe(
          Effect.map((started) => ({ ok: true as const, started })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
        );

      if (!startedResult.ok) {
        if (store.markOutboxFailed !== undefined) {
          yield* store
            .markOutboxFailed({
              outboxId: row.outboxId,
              expectedClaimedAtMs: row.claimedAtMs,
              nowMs,
            })
            .pipe(Effect.ignore);
        }
        failures.push({
          outboxId: row.outboxId,
          idempotencyKey: row.idempotencyKey,
          stage: "start_workflow",
          message: startedResult.message,
        });
        continue;
      }

      const ackNowMs = yield* currentTimeMs(drainOptions?.nowMs);
      const ackResult = yield* store
        .markOutboxDispatched({
          outboxId: row.outboxId,
          workflowRunId: startedResult.started.runId,
          expectedClaimedAtMs: row.claimedAtMs,
          nowMs: ackNowMs,
        })
        .pipe(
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
        continue;
      }

      dispatchedCount += 1;
      if (startedResult.started.deduplicated) {
        deduplicatedCount += 1;
      }
      dispatchedRunIds.push(startedResult.started.runId);
    }

    return {
      claimedCount: claimed.length,
      dispatchedCount,
      deduplicatedCount,
      failedCount: failures.length,
      dispatchedRunIds,
      failures,
    } satisfies IntakeOutboxDrainResult;
  });

  return IntakeOutboxWorker.of({
    drainOnce,
  });
});

export const layerWith = (
  options?: IntakeOutboxWorkerOptions,
): Layer.Layer<IntakeOutboxWorker, never, IntakeStorePort | WorkflowStarterPort> =>
  Layer.effect(IntakeOutboxWorker, make(options));

export const layer: Layer.Layer<IntakeOutboxWorker, never, IntakeStorePort | WorkflowStarterPort> =
  layerWith();

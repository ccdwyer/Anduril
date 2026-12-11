// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for deterministic wakeup claimer identifiers.
import * as NodeCrypto from "node:crypto";

import { FactoryRunId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  WorkflowInterpreterPort,
  type InterpretedRunRecord,
  type InterpretedRunStatus,
} from "../d/ports/WorkflowInterpreterPort.ts";
import { ExecutionLedgerStore, type ApprovalWakeupRecord } from "./ExecutionLedgerStore.ts";

export class DurableApprovalResumeError extends Schema.TaggedError<DurableApprovalResumeError>()(
  "DurableApprovalResumeError",
  {
    reason: Schema.Literals(["ledger_error", "interpreter_error", "invalid_input"]),
    message: Schema.String,
  },
) {}

export interface NotifyDecisionApprovedInput {
  readonly decisionId: string;
  readonly correlationId: string;
  readonly interpretedRunId: string;
  readonly gateId: string;
  readonly intentRevision: number;
  readonly nowMs?: number;
}

export interface WakeupExecutionOutcome {
  readonly wakeupId: string;
  readonly decisionId: string;
  readonly correlationId: string;
  readonly interpretedRunId: string;
  readonly status: "completed" | "failed";
  readonly interpretedStatus: InterpretedRunStatus | null;
  readonly outerRunUpdated: boolean;
  readonly errorMessage: string | null;
}

export interface ProcessPendingWakeupsInput {
  readonly claimerId?: string;
  /** Optional project scope so project-authorized callers only claim wakeups for their project (`H-9`). */
  readonly projectId?: string;
  readonly limit?: number;
  readonly nowMs?: number;
  /** Stale claimed wakeup recovery TTL in ms (default: 60_000). */
  readonly staleClaimTtlMs?: number;
  /** Bounded retry attempts for transient wakeup failures (default: 3). */
  readonly maxAttempts?: number;
}

export interface OuterRunSyncPayload {
  readonly outerRunId: string;
  readonly interpretedRun: InterpretedRunRecord;
  readonly mappedOuterStatus: "running" | "completed" | "failed" | "cancelled";
}

export interface DurableApprovalResumeServiceOptions {
  readonly onOuterRunSynced?: (payload: OuterRunSyncPayload) => Effect.Effect<void>;
  readonly now?: () => number;
  /** Interval in ms between wakeup claim heartbeat refreshes during long `resumeRun` calls (default: 20_000). */
  readonly claimHeartbeatIntervalMs?: number;
}

export class DurableApprovalResumeService extends Context.Service<
  DurableApprovalResumeService,
  {
    readonly notifyDecisionApproved: (
      input: NotifyDecisionApprovedInput,
    ) => Effect.Effect<
      { readonly created: boolean; readonly wakeup: ApprovalWakeupRecord },
      DurableApprovalResumeError
    >;
    readonly processPendingWakeups: (
      input?: ProcessPendingWakeupsInput,
    ) => Effect.Effect<ReadonlyArray<WakeupExecutionOutcome>, DurableApprovalResumeError>;
  }
>()("t3/factory/execution/DurableApprovalResumeService") {}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const mapInterpretedToOuterStatus = (
  status: InterpretedRunStatus,
): "running" | "completed" | "failed" | "cancelled" => {
  switch (status) {
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "budget_exceeded":
      return "failed";
    case "running":
    case "waiting_approval":
      return "running";
  }
};

const make = Effect.fn("DurableApprovalResumeService.make")(function* (
  options: DurableApprovalResumeServiceOptions = {},
) {
  const ledger = yield* ExecutionLedgerStore;
  const interpreter = yield* WorkflowInterpreterPort;
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  // N-1: In-process concurrency guard so overlapping drains never concurrently resume the same run.
  const inFlightRunIds = new Set<string>();
  const heartbeatIntervalMs = Math.max(50, Math.floor(options.claimHeartbeatIntervalMs ?? 20_000));

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const syncOuterRunStatus = Effect.fn("DurableApprovalResumeService.syncOuterRunStatus")(
    function* (outerRunId: string, interpretedRun: InterpretedRunRecord) {
      const mappedOuterStatus = mapInterpretedToOuterStatus(interpretedRun.status);
      let updated = false;

      if (Option.isSome(sqlOpt)) {
        const sql = sqlOpt.value;
        const hasTable = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_workflow_starter_runs'
        `.pipe(Effect.orElseSucceed(() => []));

        if (hasTable.length > 0) {
          const endedAtMs = mappedOuterStatus === "running" ? null : interpretedRun.updatedAtMs;
          const outputJson = encodeUnknownJson({
            interpretedRunId: interpretedRun.runId,
            workflowId: interpretedRun.pin.workflowId,
            version: interpretedRun.pin.version,
            status: interpretedRun.status,
            completedNodeIds: [...interpretedRun.completedNodeIds],
          });
          yield* sql`
            UPDATE factory_workflow_starter_runs
            SET status = ${mappedOuterStatus},
                output_json = ${outputJson},
                error_message = ${interpretedRun.failureReason},
                ended_at_ms = ${endedAtMs}
            WHERE run_id = ${outerRunId}
          `.pipe(Effect.ignore);
          updated = true;
        }
      }

      if (options.onOuterRunSynced !== undefined) {
        yield* options
          .onOuterRunSynced({
            outerRunId,
            interpretedRun,
            mappedOuterStatus,
          })
          .pipe(Effect.ignore);
        updated = true;
      }

      return updated;
    },
  );

  const notifyDecisionApproved: DurableApprovalResumeService["Service"]["notifyDecisionApproved"] =
    Effect.fn("DurableApprovalResumeService.notifyDecisionApproved")(function* (input) {
      return yield* ledger.enqueueApprovalWakeup(input).pipe(
        Effect.mapError(
          (err) =>
            new DurableApprovalResumeError({
              reason: err.reason === "invalid_input" ? "invalid_input" : "ledger_error",
              message: `Failed enqueuing approval wakeup for decision ${input.decisionId}: ${err.message}`,
            }),
        ),
      );
    });

  const processPendingWakeups: DurableApprovalResumeService["Service"]["processPendingWakeups"] =
    Effect.fn("DurableApprovalResumeService.processPendingWakeups")(function* (input = {}) {
      const claimerId = input.claimerId?.trim() || `resumer:${NodeCrypto.randomUUID()}`;
      const claimed = yield* ledger
        .claimPendingWakeups({
          claimerId,
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(inFlightRunIds.size > 0 ? { excludeRunIds: [...inFlightRunIds] } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
          ...(input.staleClaimTtlMs !== undefined
            ? { staleClaimTtlMs: input.staleClaimTtlMs }
            : {}),
          ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new DurableApprovalResumeError({
                reason: "ledger_error",
                message: `Failed claiming pending approval wakeups: ${err.message}`,
              }),
          ),
        );

      const outcomes: Array<WakeupExecutionOutcome> = [];

      for (const wakeup of claimed) {
        // N-1: Double-check in-process guard before resuming in case two claims raced.
        if (inFlightRunIds.has(wakeup.interpretedRunId)) {
          continue;
        }
        inFlightRunIds.add(wakeup.interpretedRunId);

        const resumeExit = yield* Effect.scoped(
          Effect.gen(function* () {
            // N-1: Periodically refresh `claimed_at_ms` while `resumeRun` is executing so long
            // resumed segments (> 60s) are never falsely treated as stale claims.
            const refreshClaim = currentTimeMs().pipe(
              Effect.flatMap((heartbeatNowMs) =>
                ledger.touchWakeupClaim({
                  wakeupId: wakeup.wakeupId,
                  claimerId,
                  nowMs: heartbeatNowMs,
                }),
              ),
              Effect.asVoid,
              Effect.ignore,
            );
            yield* Effect.forkScoped(
              Effect.sleep(Duration.millis(heartbeatIntervalMs)).pipe(
                Effect.andThen(refreshClaim),
                Effect.forever,
              ),
            );
            return yield* Effect.exit(
              interpreter.resumeRun(FactoryRunId.make(wakeup.interpretedRunId)),
            );
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlightRunIds.delete(wakeup.interpretedRunId);
            }),
          ),
        );

        const nowMs = yield* currentTimeMs(input.nowMs);

        if (resumeExit._tag === "Failure") {
          const errMessage = String(resumeExit.cause);
          yield* ledger
            .failWakeup({
              wakeupId: wakeup.wakeupId,
              claimerId,
              errorMessage: errMessage,
              nowMs,
            })
            .pipe(Effect.ignore);

          outcomes.push({
            wakeupId: wakeup.wakeupId,
            decisionId: wakeup.decisionId,
            correlationId: wakeup.correlationId,
            interpretedRunId: wakeup.interpretedRunId,
            status: "failed",
            interpretedStatus: null,
            outerRunUpdated: false,
            errorMessage: errMessage,
          });
          continue;
        }

        const resumedRun = resumeExit.value;
        let outerRunUpdated = false;

        // Refresh correlation status & C2 outer run status
        const corrOpt = yield* ledger
          .getCorrelationById(wakeup.correlationId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(corrOpt)) {
          yield* ledger
            .updateCorrelation(wakeup.correlationId, {
              status: resumedRun.status,
              nowMs,
            })
            .pipe(Effect.ignore);

          if (corrOpt.value.outerRunId !== null) {
            outerRunUpdated = yield* syncOuterRunStatus(corrOpt.value.outerRunId, resumedRun);
          }
        }

        yield* ledger
          .completeWakeup({
            wakeupId: wakeup.wakeupId,
            claimerId,
            nowMs,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new DurableApprovalResumeError({
                  reason: "ledger_error",
                  message: `Failed completing wakeup ${wakeup.wakeupId}: ${err.message}`,
                }),
            ),
          );

        outcomes.push({
          wakeupId: wakeup.wakeupId,
          decisionId: wakeup.decisionId,
          correlationId: wakeup.correlationId,
          interpretedRunId: wakeup.interpretedRunId,
          status: "completed",
          interpretedStatus: resumedRun.status,
          outerRunUpdated,
          errorMessage: null,
        });
      }

      return outcomes;
    });

  return DurableApprovalResumeService.of({
    notifyDecisionApproved,
    processPendingWakeups,
  });
});

export const layerWith = (
  options: DurableApprovalResumeServiceOptions = {},
): Layer.Layer<
  DurableApprovalResumeService,
  never,
  ExecutionLedgerStore | WorkflowInterpreterPort
> => Layer.effect(DurableApprovalResumeService, make(options));

export const layer: Layer.Layer<
  DurableApprovalResumeService,
  never,
  ExecutionLedgerStore | WorkflowInterpreterPort
> = layerWith();

// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for deterministic wakeup claimer identifiers.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { FactoryIntakeError } from "@t3tools/contracts/factoryIntake";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import {
  WorkflowInterpreterPort,
  type InterpretedRunPin,
  type InterpretedRunRecord,
  type InterpretedRunStatus,
} from "../interpreter/WorkflowInterpreterPort.ts";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { FACTORY_FROZEN } from "../steering/FactoryDrainControl.ts";
import {
  ExecutionLedgerStore,
  isExecutionStopped,
  type ExecutionCorrelationRecord,
  type ApprovalWakeupRecord,
} from "./ExecutionLedgerStore.ts";

const isIntakeError = Schema.is(FactoryIntakeError);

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
  const coordinator = yield* Effect.serviceOption(FactoryCoordinator);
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
        `;

        if (hasTable.length > 0) {
          const endedAtMs = mappedOuterStatus === "running" ? null : interpretedRun.updatedAtMs;
          const outputJson = encodeUnknownJson({
            interpretedRunId: interpretedRun.runId,
            workflowId: interpretedRun.pin.workflowId,
            version: interpretedRun.pin.version,
            status: interpretedRun.status,
            completedNodeIds: [...interpretedRun.completedNodeIds],
          });
          const rows = yield* sql<{ run_id: string }>`
            UPDATE factory_workflow_starter_runs
            SET status = ${mappedOuterStatus},
                output_json = ${outputJson},
                error_message = ${interpretedRun.failureReason},
                ended_at_ms = ${endedAtMs}
            WHERE run_id = ${outerRunId} AND project_id = ${interpretedRun.pin.projectId}
              AND status IN ('pending','running')
            RETURNING run_id
          `;
          updated = rows.length > 0;
        }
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

  const staleWakeup = new DurableApprovalResumeError({
    reason: "invalid_input",
    message:
      "This approval no longer matches the workflow run or request revision. Review the current request before resuming.",
  });
  const matchesPin = (corr: ExecutionCorrelationRecord, pin: InterpretedRunPin) =>
    corr.interpretedRunId === pin.runId &&
    corr.projectId === pin.projectId &&
    (corr.workflowId === null || corr.workflowId === pin.workflowId) &&
    (corr.workflowVersion === null || corr.workflowVersion === pin.version) &&
    (corr.workflowDigest === null || corr.workflowDigest === pin.canonicalSha256);

  const readBinding = Effect.fn("DurableApprovalResumeService.readBinding")(function* (
    wakeup: ApprovalWakeupRecord,
    projectId?: string,
  ) {
    const corr = yield* ledger.getCorrelationById(wakeup.correlationId);
    if (
      Option.isNone(corr) ||
      corr.value.interpretedRunId !== wakeup.interpretedRunId ||
      corr.value.intentRevision !== wakeup.intentRevision ||
      (projectId !== undefined && corr.value.projectId !== projectId) ||
      isExecutionStopped(corr.value.status)
    )
      return yield* staleWakeup;
    return corr.value;
  });

  const processPendingWakeups: DurableApprovalResumeService["Service"]["processPendingWakeups"] =
    Effect.fn("DurableApprovalResumeService.processPendingWakeups")(function* (input = {}) {
      if (input.projectId !== undefined && !input.projectId.trim())
        return yield* new DurableApprovalResumeError({
          reason: "invalid_input",
          message: "Choose a project before resuming approvals.",
        });
      const claimerId = `${input.claimerId?.trim() || "resumer"}:${NodeCrypto.randomUUID()}`;
      const outcomes: Array<WakeupExecutionOutcome> = [];
      const resumedRunIds: Array<string> = [];
      const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 20)));
      // Only a running resume has a heartbeat. A queued claim could expire without ever running.
      for (let index = 0; index < limit; index++) {
        const [wakeup] = yield* ledger
          .claimPendingWakeups({
            claimerId,
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            excludeRunIds: [...inFlightRunIds, ...resumedRunIds],
            limit: 1,
            excludeWakeupIds: outcomes.map((outcome) => outcome.wakeupId),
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

        if (!wakeup) break;
        // N-1: Double-check in-process guard before resuming in case two claims raced.
        if (inFlightRunIds.has(wakeup.interpretedRunId)) {
          continue;
        }
        inFlightRunIds.add(wakeup.interpretedRunId);

        let settlingTerminal = false;
        const resumeExit = yield* Effect.exit(
          Effect.gen(function* () {
            const renew = (nowMs: number) =>
              ledger
                .touchWakeupClaim({ wakeupId: wakeup.wakeupId, claimerId, nowMs })
                .pipe(Effect.flatMap((owned) => (owned ? Effect.void : Effect.fail(staleWakeup))));
            const heartbeat = Effect.sleep(Duration.millis(heartbeatIntervalMs)).pipe(
              Effect.andThen(currentTimeMs()),
              Effect.flatMap(renew),
              Effect.forever,
            );
            const runId = FactoryRunId.make(wakeup.interpretedRunId);
            const before = yield* readBinding(wakeup, input.projectId);
            const pin = yield* interpreter.getRunNodePin(runId);
            if (
              Option.isSome(pin) ? !matchesPin(before, pin.value) : before.workflowDigest !== null
            )
              return yield* staleWakeup;
            yield* renew(yield* currentTimeMs(input.nowMs));
            // A new approval arriving during this resume belongs to the next pass.
            resumedRunIds.push(wakeup.interpretedRunId);
            const run = yield* Effect.raceFirst(heartbeat, interpreter.resumeRun(runId));
            if (run.runId !== runId || !matchesPin(before, run.pin)) return yield* staleWakeup;
            const nowMs = yield* currentTimeMs(input.nowMs);
            const settle = Effect.gen(function* () {
              yield* renew(nowMs);
              const current = yield* readBinding(wakeup, before.projectId);
              if (
                !matchesPin(current, run.pin) ||
                current.outerRunId !== before.outerRunId ||
                current.requestId !== before.requestId ||
                (current.status === "completed" && run.status !== "completed")
              )
                return yield* staleWakeup;
              const updated =
                current.outerRunId !== null && (yield* syncOuterRunStatus(current.outerRunId, run));
              // Board restarts read the starter receipt, so an open Board needs this commit.
              if (updated && Option.isSome(coordinator))
                yield* coordinator.value.notifyProjectChange(ProjectId.make(before.projectId));
              // A stopped workflow blocks later delivery, but cannot undo a dispatched or landed merge.
              if (
                current.pendingDelivery !== "merge" &&
                !current.mergeCommitSha &&
                current.status !== "merged" &&
                (isExecutionStopped(run.status) ||
                  (!current.status.startsWith("pr_") && current.status !== "remote_unknown_parked"))
              ) {
                yield* ledger.updateCorrelation(wakeup.correlationId, {
                  expectedDelivery: current,
                  status: run.status,
                  nowMs,
                });
              }
              yield* ledger.completeWakeup({ wakeupId: wakeup.wakeupId, claimerId, nowMs });
              return updated;
            });
            // A terminal receipt can be read back without executing another step.
            settlingTerminal = mapInterpretedToOuterStatus(run.status) !== "running";
            let updated = yield* Option.isSome(sqlOpt)
              ? sqlOpt.value.withTransaction(settle)
              : settle;
            settlingTerminal = false;
            if (before.outerRunId !== null && options.onOuterRunSynced !== undefined) {
              yield* options.onOuterRunSynced({
                outerRunId: before.outerRunId,
                interpretedRun: run,
                mappedOuterStatus: mapInterpretedToOuterStatus(run.status),
              });
              updated = true;
            }
            return { run, updated };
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
          const error = Option.getOrUndefined(Cause.findErrorOption(resumeExit.cause));
          const busy =
            error !== undefined &&
            "activeRunId" in error &&
            error.activeRunId === wakeup.interpretedRunId;
          const verifierHold =
            error !== undefined && "verifierHold" in error && isIntakeError(error.verifierHold);
          const dispatchHold =
            error !== undefined && "dispatchHold" in error ? error.dispatchHold : null;
          const errMessage =
            dispatchHold === "budget_cap_reached"
              ? "Ask the project owner to review the request spend and budget limit before resuming. [budget_cap_reached]."
              : dispatchHold === "frozen"
                ? FACTORY_FROZEN
                : error !== undefined &&
                    (verifierHold || dispatchHold === "reconciling" || error === staleWakeup)
                  ? error.message
                  : "Could not resume or save this workflow. Check its latest checkpoint and retry the approval wakeup.";
          yield* ledger
            .failWakeup({
              wakeupId: wakeup.wakeupId,
              claimerId,
              errorMessage: busy ? wakeup.lastError : errMessage,
              checkpointFailed:
                error !== undefined &&
                "checkpointRunId" in error &&
                error.checkpointRunId === wakeup.interpretedRunId,
              held:
                busy ||
                (settlingTerminal && (SqlError.isSqlError(error) || error?.reason === "store")) ||
                verifierHold ||
                dispatchHold === "budget_cap_reached" ||
                dispatchHold === "frozen" ||
                dispatchHold === "reconciling",
              nowMs,
            })
            .pipe(Effect.ignore);

          if (busy) continue;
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

        const { run: resumedRun, updated: outerRunUpdated } = resumeExit.value;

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

// @effect-diagnostics nodeBuiltinImport:off -- Live GitHub PR transport invokes git/gh via execFile (zero shell interpolation) and SHA-256 deterministic turn IDs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  FactoryExecutionError,
  type FactoryExecutionOpenPrInput,
  type FactoryExecutionCheckPrInput,
  type FactoryExecutionDeliverMergedPrInput,
  type FactoryExecutionDeliverMergedPrResult,
  type FactoryExecutionGetCandidateManifestInput,
  type FactoryExecutionGetCandidateManifestResult,
  type FactoryExecutionGetRunTraceInput,
  type FactoryExecutionGetRunTraceResult,
  type FactoryExecutionGetCorrelationInput,
  type FactoryExecutionGetCorrelationResult,
  type FactoryExecutionResumeApprovedRunsInput,
  type FactoryExecutionResumeApprovedRunsResult,
  type FactoryExecutionRevertRunInput,
  type FactoryExecutionRevertRunResult,
  type FactoryExecutionSettleUnresolvedDispatchInput,
  type FactoryExecutionSettleUnresolvedDispatchResult,
  type FactoryExecutionRerunCandidateVerificationInput,
  type FactoryExecutionRerunCandidateVerificationResult,
  FactoryRequestId,
  MessageId,
  ProjectId,
  type OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { QueueClient } from "../distributed/QueueClient.ts";
import { routeReviews } from "../distributed/ReviewRouting.ts";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorV2,
} from "../../orchestration-v2/Orchestrator.ts";
import {
  type ProjectionRecordField,
  type ProjectionRecordFilter,
  ProjectionStoreThreadNotFoundError,
} from "../../orchestration-v2/ProjectionStore.ts";
import {
  cancelledBeforeStart,
  continuationFailedBeforePrompt,
  neverStarted,
} from "../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { DecisionReadPort } from "../b2/ports/DecisionReadPort.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import { candidateReverify } from "../evidence/candidateReverify.ts";
import { LeasePort } from "../c1/ports/LeasePort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { TrustedActionRegistryPort } from "../d/ports/TrustedActionRegistryPort.ts";
import { WorkflowInterpreterPort } from "../d/ports/WorkflowInterpreterPort.ts";
import type { ReadOnlyRecoveryGuardPort } from "../e/ports/ReadOnlyRecoveryGuardPort.ts";
import { BudgetEnforcementPort } from "../e/ports/BudgetEnforcementPort.ts";
import * as ApplicationRevertService from "./ApplicationRevertService.ts";
import * as BoundedArtifactFinalizer from "./BoundedArtifactFinalizer.ts";
import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";
import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";
import * as CandidateRerun from "../b2/CandidateRerun.ts";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { isFactoryContinuationOf } from "../steering/SteeringMessageIds.ts";
import { dispatchHash } from "./DispatchIdentity.ts";
import { makePrReviewScan } from "./GitHubPrReviewWorker.ts";
import { makeRemoteResume } from "./RemoteResume.ts";
import { readRunTrace } from "./RunTrace.ts";
import * as ExecutionRpc from "./ExecutionRpc.ts";
import * as FactoryTrustedScriptExecutor from "./FactoryTrustedScriptExecutor.ts";
import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";
import {
  explainNoProvider,
  selectLocalProvider,
  memberProviderPins,
  resolveMemberProvider,
  matchesMemberThread,
  matchesMeteredModel,
  matchesRestartContinuation,
} from "./MemberProviders.ts";
import * as ProviderMeteredDispatcher from "./ProviderMeteredDispatcher.ts";
import * as WorkspaceCleanup from "./WorkspaceCleanup.ts";
import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";
import { BUILDER_THREAD_DELETED } from "./FactoryThreadGuards.ts";

export type ExecutionRpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/**
 * Single WS RPC gateway for Factory Execution Plane methods (`factory.execution.*`),
 * routed from `apps/server/src/ws.ts`.
 */
export class ExecutionRpcGateway extends Context.Service<
  ExecutionRpcGateway,
  {
    readonly getRunTrace: (
      input: FactoryExecutionGetRunTraceInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionGetRunTraceResult, FactoryExecutionError>;
    readonly getCorrelation: (
      input: FactoryExecutionGetCorrelationInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionGetCorrelationResult, FactoryExecutionError>;
    readonly getCandidateManifest: (
      input: FactoryExecutionGetCandidateManifestInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionGetCandidateManifestResult, FactoryExecutionError>;
    readonly openPr: (
      input: FactoryExecutionOpenPrInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionGetCorrelationResult, FactoryExecutionError>;
    readonly checkPr: (
      input: FactoryExecutionCheckPrInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionGetCorrelationResult, FactoryExecutionError>;
    readonly deliverMergedPr: (
      input: FactoryExecutionDeliverMergedPrInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionDeliverMergedPrResult, FactoryExecutionError>;
    readonly revertRun: (
      input: FactoryExecutionRevertRunInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionRevertRunResult, FactoryExecutionError>;
    readonly resumeApprovedRuns: (
      input: FactoryExecutionResumeApprovedRunsInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionResumeApprovedRunsResult, FactoryExecutionError>;
    readonly settleUnresolvedDispatch: (
      input: FactoryExecutionSettleUnresolvedDispatchInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionSettleUnresolvedDispatchResult, FactoryExecutionError>;
    readonly rerunCandidateVerification: (
      input: FactoryExecutionRerunCandidateVerificationInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionRerunCandidateVerificationResult, FactoryExecutionError>;
  }
>()("t3/factory/execution/ExecutionRuntime/ExecutionRpcGateway") {}

/**
 * Late-binding bridge so `DecisionRpc.decide` (in `B2Runtime`) can notify
 * `DurableApprovalResumeService` (in `ExecutionRuntime`) with zero circular layer dependencies.
 */
export class ApprovalWakeupBridge extends Context.Service<
  ApprovalWakeupBridge,
  {
    readonly setDelegate: (
      service: DurableApprovalResumeService.DurableApprovalResumeService["Service"],
    ) => void;
    readonly getDelegate: () =>
      | DurableApprovalResumeService.DurableApprovalResumeService["Service"]
      | null;
  }
>()("t3/factory/execution/ExecutionRuntime/ApprovalWakeupBridge") {}

export const makeApprovalWakeupBridgeLayer = (): Layer.Layer<ApprovalWakeupBridge> =>
  Layer.sync(ApprovalWakeupBridge, () => {
    let delegate: DurableApprovalResumeService.DurableApprovalResumeService["Service"] | null =
      null;
    return ApprovalWakeupBridge.of({
      setDelegate: (service) => {
        delegate = service;
      },
      getDelegate: () => delegate,
    });
  });

const readEnvFlag = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map((opt) => Option.getOrUndefined(opt) === "1"),
    Effect.orElseSucceed(() => false),
  );

const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const unimplementedExecutionRpc = (method: string) =>
  Effect.fail(
    new FactoryExecutionError({
      reason: "unimplemented",
      message: `${method} is not wired yet.`,
    }),
  );

export const layerRpcStub: Layer.Layer<ExecutionRpcGateway> = Layer.succeed(
  ExecutionRpcGateway,
  ExecutionRpcGateway.of({
    getRunTrace: Effect.fn("ExecutionRpcGateway.getRunTrace")(() =>
      unimplementedExecutionRpc("factory.execution.getRunTrace"),
    ),
    getCorrelation: Effect.fn("ExecutionRpcGateway.getCorrelation")(() =>
      unimplementedExecutionRpc("factory.execution.getCorrelation"),
    ),
    getCandidateManifest: Effect.fn("ExecutionRpcGateway.getCandidateManifest")(() =>
      unimplementedExecutionRpc("factory.execution.getCandidateManifest"),
    ),
    openPr: Effect.fn("ExecutionRpcGateway.openPr")(() =>
      unimplementedExecutionRpc("factory.execution.openPr"),
    ),
    checkPr: Effect.fn("ExecutionRpcGateway.checkPr")(() =>
      unimplementedExecutionRpc("factory.execution.checkPr"),
    ),
    deliverMergedPr: Effect.fn("ExecutionRpcGateway.deliverMergedPr")(() =>
      unimplementedExecutionRpc("factory.execution.deliverMergedPr"),
    ),
    revertRun: Effect.fn("ExecutionRpcGateway.revertRun")(() =>
      unimplementedExecutionRpc("factory.execution.revertRun"),
    ),
    resumeApprovedRuns: Effect.fn("ExecutionRpcGateway.resumeApprovedRuns")(() =>
      unimplementedExecutionRpc("factory.execution.resumeApprovedRuns"),
    ),
    settleUnresolvedDispatch: Effect.fn("ExecutionRpcGateway.settleUnresolvedDispatch")(() =>
      unimplementedExecutionRpc("factory.execution.settleUnresolvedDispatch"),
    ),
    rerunCandidateVerification: Effect.fn("ExecutionRpcGateway.rerunCandidateVerification")(() =>
      unimplementedExecutionRpc("factory.execution.rerunCandidateVerification"),
    ),
  }),
);

const mapExecutionRpcError = (err: ExecutionRpc.ExecutionRpcError): FactoryExecutionError =>
  new FactoryExecutionError({
    reason: err.reason,
    message: err.message,
    ...(err.revertCheck ? { revertCheck: err.revertCheck } : {}),
    ...(err.reviewRequirement ? { reviewRequirement: err.reviewRequirement } : {}),
  });

/**
 * Fail-closed `AgentTurnTransportPort` used when `T3CODE_FACTORY_EXECUTION_ENABLED !== "1"`.
 */
const makeFailClosedAgentTurnTransport = (
  detail?: string,
): ProviderMeteredDispatcher.AgentTurnTransportPort["Service"] => {
  const reject = Effect.fn("ExecutionRuntime.FailClosedAgentTurnTransport.reject")(
    (request: ProviderMeteredDispatcher.AgentTurnDispatchRequest) =>
      Effect.fail(
        new ProviderMeteredDispatcher.AgentTurnTransportError({
          reason: "provider_error",
          message:
            detail ??
            `Live agent turn execution is disabled (unimplemented) for provider "${request.providerFamily}" model "${request.model}". Set T3CODE_FACTORY_EXECUTION_ENABLED=1 to enable live execution.`,
        }),
      ),
  );
  return ProviderMeteredDispatcher.AgentTurnTransportPort.of({
    preflight: reject,
    dispatchTurn: reject,
  });
};

const isCommandRefusal = Schema.is(
  Schema.Union([
    OrchestratorCommandRejectedError,
    OrchestratorCommandPreviouslyRejectedError,
    OrchestratorRuntimeModeAboveCeilingError,
  ]),
);

/**
 * Production `AgentTurnTransportPort` across `claude | codex | grok | gemini`;
 * fails closed (`unimplemented`) unless `T3CODE_FACTORY_EXECUTION_ENABLED === "1"` or `forceEnabled`.
 */
const isOrchestratorProjectionError = Schema.is(OrchestratorProjectionError);
const isProjectionThreadNotFound = Schema.is(ProjectionStoreThreadNotFoundError);
// The thread service reports a thread that was never projected as a load failure, not as missing.
const threadNeverCreated = (
  err:
    | ThreadManagement.ThreadManagementThreadNotFoundError
    | ThreadManagement.ThreadManagementProjectionLoadError,
) =>
  err._tag === "ThreadManagementThreadNotFoundError" ||
  (isOrchestratorProjectionError(err.cause) && isProjectionThreadNotFound(err.cause.cause));

export const makeLiveAgentTurnTransportLayer = (options?: {
  readonly forceEnabled?: boolean;
}): Layer.Layer<ProviderMeteredDispatcher.AgentTurnTransportPort> =>
  Layer.effect(
    ProviderMeteredDispatcher.AgentTurnTransportPort,
    Effect.gen(function* () {
      const enabled =
        options?.forceEnabled ?? (yield* readEnvFlag("T3CODE_FACTORY_EXECUTION_ENABLED"));
      const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
      const queue = Option.getOrUndefined(yield* Effect.serviceOption(QueueClient)) ?? sql;
      // Disable new launches after routing so neither local nor remote work can
      // start, while both transports retain readback for outstanding receipts.
      const route = (transport: ProviderMeteredDispatcher.AgentTurnTransportPort["Service"]) =>
        routeReviews(transport, queue, sql).pipe(
          Effect.map((routed) =>
            enabled
              ? { ...routed, verifiesLaunch: true }
              : { ...routed, ...makeFailClosedAgentTurnTransport() },
          ),
        );
      const threadsOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
      const unavailable = makeFailClosedAgentTurnTransport(
        "Live agent turn transport requires ThreadLaunchService, ThreadManagementService, and ProviderRegistry (unimplemented in standalone runtime).",
      );
      if (Option.isNone(threadsOpt)) return yield* route(unavailable);

      const threads = threadsOpt.value;
      const launches = Option.getOrUndefined(
        yield* Effect.serviceOption(ThreadLaunch.ThreadLaunchService),
      );
      const providers = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
      );
      const orchestrator = yield* Effect.serviceOption(OrchestratorV2);
      // A deleted builder thread keeps its projection, so its turn still settles from what it recorded.
      const turnRecords = <K extends ProjectionRecordField>(
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        fields: ReadonlyArray<K>,
        filter?: ProjectionRecordFilter,
      ) =>
        threads.getProjectThreadRecords(target, fields, filter).pipe(
          Effect.catchTags({
            ThreadManagementThreadNotFoundError: (notFound) =>
              Option.isNone(orchestrator)
                ? Effect.fail(notFound)
                : orchestrator.value.getThreadRecords(target.threadId, fields, filter).pipe(
                    Effect.mapError(() => notFound),
                    Effect.filterOrFail(
                      (records) =>
                        records.thread.projectId === target.projectId &&
                        records.thread.deletedAt !== null,
                      () => notFound,
                    ),
                  ),
          }),
        );

      type ProviderPin = Pick<
        ExecutionLedgerStore.DispatchOutboxRecord,
        "model" | "providerInstanceId"
      >;
      const matchesProvider = (run: OrchestrationV2Run, threadId: ThreadId, pin: ProviderPin) =>
        run.threadId === threadId &&
        run.modelSelection.instanceId === run.providerInstanceId &&
        run.modelSelection.model === pin.model &&
        (pin.providerInstanceId === undefined || run.providerInstanceId === pin.providerInstanceId);
      const matchingTurn = (
        runs: readonly OrchestrationV2Run[],
        messageId: string,
        threadId: ThreadId,
        pin: ProviderPin,
      ) => {
        const matches = runs.filter((run) => run.userMessageId === messageId);
        const match = matches.length === 1 ? matches[0] : undefined;
        return match && matchesProvider(match, threadId, pin) ? match : undefined;
      };

      // F1: a correction a restart cut off goes on in the restart continuation, or else in
      // steering's carry-on run. The step's result is the turn that read it.
      const carriedTurn = Effect.fn("ExecutionRuntime.carriedTurn")(function* (
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        acceptedId: RunId,
        finalRun: OrchestrationV2Run,
        readError: (cause: unknown) => ProviderMeteredDispatcher.AgentTurnTransportError,
      ) {
        if (!sql) return undefined;
        const { runs } = yield* turnRecords(target, ["runs"]).pipe(Effect.mapError(readError));
        const chainIds: Array<string> = [acceptedId];
        for (const _ of runs) {
          const next = runs.find((run) => run.restartContinuationOfRunId === chainIds.at(-1));
          if (next === undefined) break;
          chainIds.push(next.id);
        }
        const attempts = (yield* sql<{ readonly attempt_id: string }>`
          SELECT attempt_id FROM factory_attempts WHERE run_id IN ${sql.in(chainIds)}
        `.pipe(Effect.orElseSucceed(() => []))).map((row) => row.attempt_id);
        if (attempts.length === 0) return undefined;
        const carried = runs.filter(
          (run) =>
            run.ordinal > finalRun.ordinal &&
            attempts.some((attemptId) => isFactoryContinuationOf(run.userMessageId, attemptId)),
        );
        if (carried.length > 1) return yield* readError("Conflicting provider receipts.");
        const [carry] = carried;
        if (carry) return carry;
        const owed = yield* sql`
          SELECT 1 FROM factory_steering_commands
          WHERE target_attempt_id IN ${sql.in(attempts)} AND delivered_at IS NULL
            AND delivery_state IN ('received', 'routed')
          LIMIT 1
        `.pipe(Effect.orElseSucceed(() => []));
        if (owed.length === 0) return undefined;
        // Bounded, so a Send that never resolves cannot hold the step: it stays resendable.
        const endedAtMs =
          finalRun.completedAt == null ? 0 : DateTime.toEpochMillis(finalRun.completedAt);
        return (yield* Clock.currentTimeMillis) - endedAtMs < CARRIED_SEND_WAIT_MS
          ? ("wait" as const)
          : undefined;
      });

      const optionalReason = (reason: string | undefined) =>
        reason === undefined ? {} : { errorMessage: reason };
      // Why a started turn ended, from the provider's error when it left one; the receipt adds what to do.
      const endedReason = Effect.fn("ExecutionRuntime.endedReason")(function* (
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        lastRun: OrchestrationV2Run,
        continued: boolean,
      ) {
        const failure = yield* turnRecords(target, ["turnItems"], {
          turnItemRunId: lastRun.id,
          turnItemTypes: ["error"],
        }).pipe(
          Effect.map(({ turnItems }) => {
            const item = turnItems.findLast(
              (candidate) => candidate.type === "error" && candidate.runId === lastRun.id,
            );
            return item?.type === "error" ? item.failure : undefined;
          }),
          // A reason that cannot be read must never hold the turn's settlement.
          Effect.catchCause(() => Effect.undefined),
        );
        const quoted = failure ? ` ("${failure.message.replace(/\.$/, "")}")` : "";
        if (lastRun.status !== "failed") {
          return continued
            ? "the server restarted during this turn, and its continuation was stopped"
            : undefined;
        }
        if (continued) {
          return `the server restarted during this turn, and the provider could not continue it${quoted}`;
        }
        if (failure?.class === "usage_limit")
          return `the provider's usage limit was reached${quoted}`;
        return failure?.message;
      });

      const readResult = Effect.fn("ExecutionRuntime.readResult")(function* (
        target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
        acceptedId: RunId,
        finalRun: OrchestrationV2Run,
        expected?: ProviderPin & { readonly messageId: string },
        carry?: OrchestrationV2Run,
      ) {
        const { threadId } = target;
        const readError = (cause: unknown) =>
          new ProviderMeteredDispatcher.AgentTurnTransportError({
            reason: "provider_error",
            message: `Failed reading agent turn reply for ${finalRun.id}: ${String(cause)}`,
            threadId,
            turnId: acceptedId,
          });
        if (expected && !matchesProvider(finalRun, threadId, expected))
          return yield* readError("Conflicting provider receipts.");
        // waitForThread follows restart continuations. Keep the accepted identity
        // and attribute usage only along the same thread, account and model.
        let chain: readonly OrchestrationV2Run[] = [finalRun];
        if (finalRun.id !== acceptedId) {
          const { runs } = yield* turnRecords(target, ["runs"], {
            runIds: [acceptedId],
            includeRestartContinuations: true,
          }).pipe(Effect.mapError(readError));
          if (
            runs[0]?.id !== acceptedId ||
            runs.at(-1)?.id !== finalRun.id ||
            runs.at(-1)?.status !== finalRun.status ||
            runs.at(-1)?.activeAttemptId !== finalRun.activeAttemptId ||
            runs.some(
              (run, index) =>
                !matchesProvider(run, threadId, {
                  providerInstanceId: finalRun.providerInstanceId,
                  model: finalRun.modelSelection.model,
                }) ||
                (index > 0 && !matchesRestartContinuation(runs[index - 1], run)),
            )
          )
            return yield* readError("Conflicting provider receipts.");
          chain = runs;
        }
        if (expected && chain[0]?.userMessageId !== expected.messageId)
          return yield* readError("Conflicting provider receipts.");
        if (carry) {
          if (
            !matchesProvider(carry, threadId, {
              providerInstanceId: finalRun.providerInstanceId,
              model: finalRun.modelSelection.model,
            })
          )
            return yield* readError("Conflicting provider receipts.");
          chain = [...chain, carry];
        }
        const lastRun = carry ?? finalRun;
        const records = yield* turnRecords(target, ["messages", "turnItems", "providerTurns"], {
          messageRoles: ["assistant"],
          messageRunIds: [lastRun.id],
          turnItemRunId: lastRun.id,
          turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
          providerTurnAttemptIds: chain.flatMap((run) => run.activeAttemptId ?? []),
        }).pipe(Effect.mapError(readError));

        // tokenUsage describes the thread's context window. Only turnTokenUsage
        // is attributable to individual segments of this attempt.
        let inputTokens = 0;
        let outputTokens = 0;
        let cachedInputTokens = 0;
        let unmeasuredTurns = 0;
        // Charged as one estimated turn each, on top of the main agent's measured work.
        let unreportedSubagentTurns = 0;
        let droppedTurns = 0;
        const partialTurns = [];
        for (const { model, promptDropped, turnTokenUsage: usage } of records.providerTurns) {
          // A native start can be acknowledged before the provider accepts its prompt.
          if (
            promptDropped &&
            !usage?.inputTokens &&
            !usage?.outputTokens &&
            !usage?.cachedInputTokens &&
            !usage?.cacheCreationTokens &&
            !usage?.reasoningTokens &&
            !usage?.otherUsage?.inputTokens &&
            !usage?.otherUsage?.outputTokens
          ) {
            droppedTurns++;
            continue;
          }
          if (usage?.localCommand) continue;
          if (usage?.hasSubagents && usage.otherUsage === undefined) unreportedSubagentTurns++;
          // A provider can reroute a segment without changing the run's selection.
          // A dated snapshot of the requested model still uses its reserved rate.
          for (const observed of [model, ...(usage?.models ?? [])]) {
            if (expected && observed && !matchesMeteredModel(expected.model, observed))
              return yield* readError("Conflicting provider receipts.");
          }
          if (
            !usage ||
            usage.usageStatus === "unavailable" ||
            (usage.inputTokens !== undefined && (usage.cachedInputTokens ?? 0) > usage.inputTokens)
          ) {
            unmeasuredTurns++;
            continue;
          }
          // Cache reads and writes are included in a reported input total. They
          // still establish a lower bound when a partial turn omits that total.
          const knownInput =
            usage.inputTokens ?? (usage.cachedInputTokens ?? 0) + (usage.cacheCreationTokens ?? 0);
          const segment = {
            inputTokens: knownInput + (usage.otherUsage?.inputTokens ?? 0),
            outputTokens: (usage.outputTokens ?? 0) + (usage.otherUsage?.outputTokens ?? 0),
            cachedInputTokens: usage.cachedInputTokens ?? 0,
          };
          if (usage.usageStatus === "partial") partialTurns.push(segment);
          inputTokens += segment.inputTokens;
          outputTokens += segment.outputTokens;
          cachedInputTokens += segment.cachedInputTokens;
        }
        let unclaimed =
          droppedTurns === records.providerTurns.length &&
          chain.every(
            (run) =>
              run.status === "cancelled" || run.status === "interrupted" || run.status === "failed",
          );
        // A restart can leave a started segment without a native turn row. Keep the
        // measured work on its siblings and estimate only the missing segments.
        if (chain.length > 1) {
          const observed = new Set(records.providerTurns.map((turn) => turn.runAttemptId));
          for (const run of chain) {
            if (
              observed.has(run.activeAttemptId) ||
              continuationFailedBeforePrompt(run, records.providerTurns) ||
              (cancelledBeforeStart(run) && run.workStartedAt === undefined)
            )
              continue;
            unclaimed = false;
            if (run.startedAt != null) unmeasuredTurns++;
          }
        } else if (records.providerTurns.length === 0) {
          // A launch can also fail, not only be cancelled, before the provider starts a turn.
          unclaimed =
            (cancelledBeforeStart(lastRun) ||
              (lastRun.status === "failed" && neverStarted(lastRun))) &&
            lastRun.workStartedAt === undefined;
        }
        const extractedUsage =
          unreportedSubagentTurns === 0 &&
          ((!unclaimed && records.providerTurns.length === 0 && unmeasuredTurns <= 1) ||
            (chain.length === 1 && records.providerTurns.length === 1 && unmeasuredTurns === 1))
            ? undefined
            : {
                inputTokens,
                outputTokens,
                cachedInputTokens,
                ...(unclaimed ? { cancelledBeforePickup: true as const } : {}),
                ...(partialTurns.length ? { partialTurns } : {}),
                ...(unmeasuredTurns + unreportedSubagentTurns
                  ? { unmeasuredTurns: unmeasuredTurns + unreportedSubagentTurns }
                  : {}),
                ...(unreportedSubagentTurns ? { unreportedSubagentTurns } : {}),
              };

        const receipt = {
          threadId,
          turnId: acceptedId,
          ...(lastRun.completedAt == null
            ? {}
            : { completedAtMs: DateTime.toEpochMillis(lastRun.completedAt) }),
          ...(extractedUsage !== undefined ? { usage: extractedUsage } : {}),
        };
        if (lastRun.status !== "completed") {
          const status =
            lastRun.status === "failed" ? ("failed" as const) : ("interrupted" as const);
          return {
            ...receipt,
            text: "",
            status,
            ...(!unclaimed
              ? optionalReason(yield* endedReason(target, lastRun, chain.length > 1))
              : {
                  errorMessage:
                    status === "failed"
                      ? "The provider failed before it started the turn. No turn was sent, so nothing was charged. Try starting again; if it keeps failing, check the provider in Settings."
                      : "The turn was stopped before the provider started it, for example by a server restart. No turn was sent, so nothing was charged. Try starting again.",
                }),
          };
        }

        const replyText = subagentResultForRun(records, lastRun).text;
        return {
          ...receipt,
          text: replyText,
          status: "completed" as const,
        };
      });

      const denied = (
        message = "Factory could not confirm that this step continues a turn of the same run, member and provider, so it sent nothing. Start the request again from the board.",
      ) =>
        new ProviderMeteredDispatcher.AgentTurnTransportError({
          reason: "invalid_input",
          rejectedBeforeLaunch: "provider_failed",
          message,
        });
      // Names what blocks the provider, so the owner knows what to fix and where.
      const noProvider = Effect.fn("ExecutionRuntime.noProvider")(function* (
        request: ProviderMeteredDispatcher.AgentTurnDispatchRequest,
        catalog: Parameters<typeof explainNoProvider>[3],
      ) {
        const pins = yield* memberProviderPins;
        const [owner] =
          pins === undefined || !sql
            ? []
            : yield* sql<{ pm_actor_id: string | null }>`
                SELECT pm_actor_id FROM factory_execution_correlations
                WHERE correlation_id=${request.correlationId} AND project_id=${request.projectId}
                  AND request_id=${request.requestId}
              `.pipe(Effect.orElseSucceed(() => []));
        return denied(explainNoProvider(pins, owner?.pm_actor_id, request, catalog) ?? undefined);
      });
      const local = ProviderMeteredDispatcher.AgentTurnTransportPort.of({
        preflight: Effect.fn("ExecutionRuntime.preflight")(function* (request) {
          if (!providers || !launches) return yield* unavailable.preflight!(request);
          if (!request.workspacePath?.trim()) {
            return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
              reason: "invalid_input",
              message: `workspace_not_leased: Refusing live agent launch for ${request.providerFamily}/${request.model} without an isolated worktree workspacePath.`,
            });
          }
          const catalog = yield* providers.getProviders;
          const instanceId = yield* selectLocalProvider(
            yield* memberProviderPins,
            sql,
            request,
            catalog,
          ).pipe(Effect.mapError(() => denied()));
          if (!instanceId) return yield* Effect.flip(noProvider(request, catalog));
          return { providerInstanceId: instanceId };
        }),
        findReservation: Effect.fn("ExecutionRuntime.findReservation")(function* (
          record: ExecutionLedgerStore.DispatchOutboxRecord,
        ) {
          if (!record.projectId) return null;
          const id = `factory:${dispatchHash(record)}`;
          const threadId = ThreadId.make(record.threadId ?? id);
          const { runs } = yield* threads
            .getProjectThreadRecords(
              {
                projectId: ProjectId.make(record.projectId),
                threadId,
              },
              ["runs"],
            )
            .pipe(
              // A launch sends its first message only after creating the new thread.
              Effect.catchIf(
                (err) => record.threadId === null && threadNeverCreated(err),
                () => Effect.succeed({ runs: [] }),
              ),
              Effect.mapError(
                (err) =>
                  new ProviderMeteredDispatcher.AgentTurnTransportError({
                    reason: "provider_error",
                    threadId,
                    message: `Could not reconcile ${record.dispatchId}: ${String(err)}`,
                  }),
              ),
            );
          const match = matchingTurn(runs, id, threadId, record);
          return match ? { threadId, turnId: match.id } : null;
        }),
        readAcceptedTurn: Effect.fn("ExecutionRuntime.readAcceptedTurn")(
          function* (project, thread, turn, expected) {
            const threadId = ThreadId.make(thread);
            const target = { projectId: ProjectId.make(project), threadId };
            let deleted = false;
            const waited = yield* threads
              .waitForThread({
                projectId: ProjectId.make(project),
                threadId,
                runId: RunId.make(turn),
                timeoutMs: 1,
              })
              .pipe(
                Effect.catchTags({
                  ThreadManagementThreadNotFoundError: (notFound) =>
                    turnRecords(target, ["runs"], {
                      runIds: [RunId.make(turn)],
                      includeRestartContinuations: true,
                    }).pipe(
                      Effect.map(({ runs }) => {
                        deleted = true;
                        const run = runs.at(-1) ?? null;
                        return {
                          timedOut: false,
                          run: run && !UNENDED_RUN_STATUSES.has(run.status) ? run : null,
                        };
                      }),
                      Effect.mapError(() => notFound),
                    ),
                }),
                Effect.mapError(
                  (err) =>
                    new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Readback failed for ${turn}: ${String(err)}`,
                      threadId,
                      turnId: turn,
                    }),
                ),
              );
            if (waited.timedOut || waited.run === null) return null;
            const carry = yield* carriedTurn(
              target,
              RunId.make(turn),
              waited.run,
              (cause) =>
                new ProviderMeteredDispatcher.AgentTurnTransportError({
                  reason: "provider_error",
                  message: `Readback failed for ${turn}: ${String(cause)}`,
                  threadId,
                  turnId: turn,
                }),
            );
            if (carry === "wait" || (carry && UNENDED_RUN_STATUSES.has(carry.status))) return null;
            const result = yield* readResult(
              target,
              RunId.make(turn),
              waited.run,
              expected && { ...expected, messageId: `factory:${dispatchHash(expected)}` },
              carry,
            );
            return deleted && result.status !== "completed"
              ? { ...result, errorMessage: BUILDER_THREAD_DELETED }
              : result;
          },
        ),
        dispatchTurn: Effect.fn("ExecutionRuntime.AgentTurnTransport.dispatchTurn")(
          function* (request) {
            if (!providers || !launches) return yield* unavailable.dispatchTurn(request);
            const hash = dispatchHash(request);
            const deterministicId = `factory:${hash}`;
            const commandId = CommandId.make(deterministicId);
            const messageId = MessageId.make(deterministicId);
            const projectId = ProjectId.make(request.projectId);

            const pins = yield* memberProviderPins;
            let catalog: Parameters<typeof explainNoProvider>[3] = [];
            const pinned =
              pins === undefined && request.threadId == null
                ? undefined
                : yield* resolveMemberProvider(
                    pins,
                    sql,
                    request,
                    (catalog = yield* providers.getProviders),
                  ).pipe(Effect.mapError(() => denied()));
            if (pinned === null) return yield* Effect.flip(noProvider(request, catalog));
            const instanceId =
              pinned?.instanceId ??
              (yield* selectLocalProvider(
                undefined,
                sql,
                request,
                (catalog = yield* providers.getProviders),
              ).pipe(Effect.mapError(() => denied())));
            if (!instanceId) return yield* Effect.flip(noProvider(request, catalog));
            const expected = request.providerInstanceId;
            if (expected !== undefined && expected !== instanceId)
              return yield* denied(
                "The provider for this step changed after Factory reserved the turn, so it sent nothing. Start again.",
              );
            const pin = { providerInstanceId: instanceId, model: request.model, messageId };
            const refusedBeforeLaunch = (message: string) =>
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "invalid_input",
                rejectedBeforeLaunch: "provider_failed",
                message,
                threadId,
              });
            const commandRefusal = (cause: unknown) => {
              if (!isCommandRefusal(cause) || cause.commandId !== commandId) return null;
              if (cause._tag === "OrchestratorRuntimeModeAboveCeilingError")
                return cause.threadId === threadId ? refusedBeforeLaunch(cause.message) : null;
              if (
                cause.commandType !== "message.dispatch" &&
                (request.threadId != null || cause.commandType !== "thread.create")
              )
                return null;
              return refusedBeforeLaunch(
                cause._tag === "OrchestratorCommandRejectedError"
                  ? cause.message
                  : "No new turn was sent.",
              );
            };
            const conflictingReceipt = () =>
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "provider_error",
                message: "Conflicting provider receipts.",
              });
            let threadId: ThreadId;
            let runId: RunId;

            if (request.threadId !== undefined && request.threadId !== null) {
              threadId = ThreadId.make(request.threadId);
              const workspace = request.workspacePath?.trim();
              if (!pinned || !workspace) return yield* denied();
              const verifyThread = Effect.gen(function* () {
                const projection = yield* threads
                  .getProjectThreadRecords({ projectId, threadId }, ["runs"])
                  .pipe(Effect.mapError(() => denied()));
                if (
                  projection.thread.worktreePath !== workspace ||
                  !matchesMemberThread(pinned, projection)
                )
                  return yield* denied();
              });
              yield* request.verifyContinuation
                ? request.verifyContinuation(verifyThread)
                : Effect.andThen(request.verifyLaunch ?? Effect.void, verifyThread);
              const sent = yield* threads
                .sendToThread({
                  projectId,
                  commandId,
                  threadId,
                  messageId,
                  text: request.prompt,
                  attachments: [],
                  modelSelection: { instanceId, model: request.model },
                  mode: "queue",
                  createdBy: "system",
                  creationSource: "server",
                })
                .pipe(
                  Effect.mapError((cause) => {
                    const refused = commandRefusal(cause);
                    if (refused) return refused;
                    // These checks precede message.dispatch. A projection error can follow it.
                    if (
                      cause._tag === "ThreadManagementThreadArchivedError" ||
                      cause._tag === "ThreadManagementProviderInstanceDisabledError"
                    )
                      return refusedBeforeLaunch(cause.message);
                    if (cause._tag === "ThreadManagementWorktreeRestoreError")
                      return new ProviderMeteredDispatcher.AgentTurnTransportError({
                        reason: "invalid_input",
                        rejectedBeforeLaunch: "workspace_not_leased",
                        message: "Missing or changed project workspace binding.",
                        threadId,
                      });
                    return new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Failed continuing agent thread ${threadId}: ${String(cause)}`,
                      threadId,
                    });
                  }),
                );
              const match = matchingTurn(sent.projection.runs, messageId, threadId, pin);
              if (!match || match.id !== sent.run.id) return yield* conflictingReceipt();
              runId = match.id;
            } else {
              threadId = ThreadId.make(deterministicId);
              // C-2: NEVER launch a live builder agent in the unleased project root (`{ type: "root" }`).
              if (
                request.workspacePath === undefined ||
                request.workspacePath === null ||
                request.workspacePath.trim().length === 0
              ) {
                return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                  reason: "invalid_input",
                  message: `workspace_not_leased: Refusing live agent launch for ${request.providerFamily}/${request.model} without an isolated worktree workspacePath.`,
                  threadId,
                });
              }
              const workspaceStrategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy = {
                type: "existing_worktree",
                worktreePath: request.workspacePath.trim(),
              };

              if (request.verifyLaunch) yield* request.verifyLaunch;
              const launched = yield* launches
                .launch({
                  commandId,
                  threadId,
                  projectId,
                  title: `Factory ${request.role ?? request.stepId}`,
                  titleRenamed: true,
                  modelSelection: {
                    instanceId,
                    model: request.model,
                  },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  workspaceStrategy,
                  initialMessage: {
                    messageId,
                    text: request.prompt,
                    attachments: [],
                  },
                  createdBy: "system",
                  creationSource: "server",
                })
                .pipe(
                  // Project resolution runs again after the claim, then with the claimed thread ID.
                  Effect.mapError((cause) => {
                    if (
                      cause._tag === "ThreadManagementProviderInstanceDisabledError" ||
                      (cause.operation === "resolve-project" && cause.threadId === undefined)
                    )
                      return refusedBeforeLaunch(cause.message);
                    if (
                      cause.operation === "create-thread" &&
                      cause.commandId === commandId &&
                      cause.threadId === threadId
                    ) {
                      const refused = commandRefusal(cause.cause);
                      if (refused) return refused;
                    }
                    return new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Failed launching agent thread for ${request.providerFamily}/${request.model}: ${String(cause)}`,
                      threadId,
                    });
                  }),
                );
              const match = matchingTurn(launched.projection.runs, messageId, threadId, pin);
              if (!match || launched.threadId !== threadId) return yield* conflictingReceipt();
              runId = match.id;
            }

            const interruptActiveTurn = (reason: string, activeRunId: RunId = runId) =>
              threads
                .interruptThread({
                  projectId,
                  commandId: CommandId.make(
                    `factory-int:${hash.slice(0, 24)}:${NodeCrypto.randomUUID().slice(0, 8)}`,
                  ),
                  threadId,
                  runId: activeRunId,
                  followRestart: true,
                  reason,
                })
                .pipe(
                  Effect.interruptible,
                  Effect.timeout(Duration.millis(Math.min(request.timeoutMs, 5_000))),
                  Effect.ignore,
                );

            if (request.onAccepted) {
              yield* request
                .onAccepted(threadId, runId)
                .pipe(
                  Effect.onError(() =>
                    interruptActiveTurn("Factory could not persist the provider receipt."),
                  ),
                );
            }

            const waited = yield* threads
              .waitForThread({
                projectId,
                threadId,
                runId,
                timeoutMs: request.timeoutMs,
              })
              .pipe(
                Effect.onError(() =>
                  interruptActiveTurn(
                    `Factory dispatch ${request.dispatchId} interrupted before completion.`,
                  ),
                ),
                Effect.mapError(
                  (cause) =>
                    new ProviderMeteredDispatcher.AgentTurnTransportError({
                      reason: "provider_error",
                      message: `Failed waiting for agent turn ${runId}: ${String(cause)}`,
                      threadId,
                      turnId: runId,
                    }),
                ),
              );

            if (waited.timedOut || waited.run === null) {
              // H-2: Actively stop the timed-out provider turn so it cannot keep running and spending!
              yield* interruptActiveTurn(
                `Agent turn ${runId} timed out after ${request.timeoutMs}ms.`,
              );
              return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "interrupted",
                message: `Agent turn ${runId} timed out after ${request.timeoutMs}ms.`,
                threadId,
                turnId: runId,
              });
            }

            const carryError = (cause: unknown) =>
              new ProviderMeteredDispatcher.AgentTurnTransportError({
                reason: "provider_error",
                message: `Failed reading agent turn reply for ${runId}: ${String(cause)}`,
                threadId,
                turnId: runId,
              });
            // A correction steering carried to its own turn belongs to this step, as on readback.
            let carry = yield* carriedTurn({ projectId, threadId }, runId, waited.run, carryError);
            while (
              carry === "wait" ||
              (carry !== undefined && UNENDED_RUN_STATUSES.has(carry.status))
            ) {
              if (carry === "wait") {
                // Steering starts that turn after this one ends, and no event marks it.
                yield* Effect.sleep(CARRIED_SEND_POLL);
              } else {
                const carriedRunId = carry.id;
                const next = yield* threads
                  .waitForThread({
                    projectId,
                    threadId,
                    runId: carriedRunId,
                    timeoutMs: request.timeoutMs,
                  })
                  .pipe(
                    Effect.onError(() =>
                      interruptActiveTurn(
                        `Factory dispatch ${request.dispatchId} interrupted before completion.`,
                        carriedRunId,
                      ),
                    ),
                    Effect.mapError(carryError),
                  );
                if (next.timedOut || next.run === null) {
                  const message = `Agent turn ${carriedRunId} timed out after ${request.timeoutMs}ms.`;
                  yield* interruptActiveTurn(message, carriedRunId);
                  return yield* new ProviderMeteredDispatcher.AgentTurnTransportError({
                    reason: "interrupted",
                    message,
                    threadId,
                    turnId: runId,
                  });
                }
              }
              carry = yield* carriedTurn({ projectId, threadId }, runId, waited.run, carryError);
            }
            return yield* readResult({ projectId, threadId }, runId, waited.run, pin, carry);
          },
        ),
      });
      return yield* route(local);
    }),
  );

const CARRIED_SEND_WAIT_MS = 10 * 60_000;
const CARRIED_SEND_POLL = Duration.seconds(1);
const UNENDED_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const EXEC_TIMEOUT_MS = 60_000;
const EXEC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const runExecFile = (
  binary: string,
  args: ReadonlyArray<string>,
  cwd?: string,
): Effect.Effect<
  { readonly stdout: string; readonly stderr: string },
  { readonly message: string; readonly stderr: string }
> =>
  Effect.callback((resume) => {
    const child = NodeChildProcess.execFile(
      binary,
      [...args],
      {
        ...(cwd !== undefined ? { cwd } : {}),
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: EXEC_MAX_BUFFER_BYTES,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resume(Effect.succeed({ stdout: stdout ?? "", stderr: stderr ?? "" }));
          return;
        }
        resume(
          Effect.fail({
            message: error.message,
            stderr: stderr ?? "",
          }),
        );
      },
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

/**
 * Fail-closed `GitHubPrTransportPort` used when `T3CODE_FACTORY_GITHUB_PR_ENABLED !== "1"`.
 * Never falls back to `--no-verify` local force-merge.
 */
const makeFailClosedGitHubPrTransport = (
  detail?: string,
): GitHubPrDeliveryService.GitHubPrTransportPort["Service"] => {
  const msg =
    detail ??
    "GitHub PR transport is disabled (unimplemented). Set T3CODE_FACTORY_GITHUB_PR_ENABLED=1 to enable live git/gh PR delivery.";
  return GitHubPrDeliveryService.GitHubPrTransportPort.of({
    pushBranch: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.pushBranch")(() =>
      Effect.fail(
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "push_failed",
          message: msg,
        }),
      ),
    ),
    findPullRequests: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.findPullRequests")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "readback_failed",
            message: msg,
          }),
        ),
    ),
    createPullRequest: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.createPullRequest")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "create_failed",
            message: msg,
          }),
        ),
    ),
    mergePullRequest: Effect.fn("ExecutionRuntime.FailClosedGitHubPrTransport.mergePullRequest")(
      () =>
        Effect.fail(
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "merge_failed",
            message: msg,
          }),
        ),
    ),
  });
};

const ghObjectId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
const isGitHubBranchRef = Schema.is(
  Schema.Struct({
    ref: Schema.String,
    object: Schema.Struct({ type: Schema.Literal("commit"), sha: ghObjectId }),
  }),
);
const GhPrJsonRow = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  baseRefName: Schema.String,
  baseRefOid: Schema.optional(ghObjectId),
  headRefName: Schema.String,
  isCrossRepository: Schema.Literal(false),
  headRefOid: ghObjectId,
  body: Schema.String,
  mergeCommit: Schema.optional(Schema.NullOr(Schema.Struct({ oid: ghObjectId }))),
});
const isGhPr = Schema.is(GhPrJsonRow);

const reviewThreadQuery = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url headRefOid baseRefName baseRefOid
      latestReviews(first: 100) {
        totalCount
        nodes { state isMinimized author { login } commit { oid } }
      }
      reviewThreads(first: 100, after: $endCursor) {
        totalCount
        nodes { id isResolved }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
const mergeActivityQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url state headRefOid headRefName baseRefName body
      mergeCommit { oid }
      mergeQueueEntry { state }
      autoMergeRequest { enabledAt }
    }
  }
}`;
const isMergeActivityReadback = Schema.is(
  Schema.Struct({
    errors: Schema.optional(Schema.Array(Schema.Never)),
    data: Schema.Struct({
      repository: Schema.Struct({
        pullRequest: Schema.Struct({
          url: Schema.String,
          state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
          headRefOid: ghObjectId,
          headRefName: Schema.String,
          baseRefName: Schema.String,
          body: Schema.String,
          mergeCommit: Schema.NullOr(Schema.Struct({ oid: ghObjectId })),
          mergeQueueEntry: Schema.NullOr(Schema.Struct({ state: Schema.String })),
          autoMergeRequest: Schema.NullOr(
            Schema.Struct({ enabledAt: Schema.NullOr(Schema.String) }),
          ),
        }),
      }),
    }),
  }),
);
const isThreadReadback = Schema.is(
  Schema.NonEmptyArray(
    Schema.Struct({
      errors: Schema.optional(Schema.Array(Schema.Never)),
      data: Schema.Struct({
        repository: Schema.Struct({
          pullRequest: Schema.Struct({
            url: Schema.String,
            headRefOid: ghObjectId,
            baseRefName: Schema.String,
            baseRefOid: ghObjectId,
            latestReviews: Schema.Struct({
              totalCount: Schema.Number,
              nodes: Schema.Array(
                Schema.Struct({
                  state: Schema.String,
                  isMinimized: Schema.Boolean,
                  author: Schema.NullOr(Schema.Struct({ login: Schema.NonEmptyString })),
                  commit: Schema.NullOr(Schema.Struct({ oid: ghObjectId })),
                }),
              ),
            }),
            reviewThreads: Schema.Struct({
              totalCount: Schema.Number,
              nodes: Schema.Array(
                Schema.Struct({ id: Schema.NonEmptyString, isResolved: Schema.Boolean }),
              ),
              pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
            }),
          }),
        }),
      }),
    }),
  ),
);

const landedPrQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number url body state baseRefName headRefName isCrossRepository headRefOid
      mergeCommit { oid tree { oid } parents(first: 3) { nodes { oid } } }
    }
  }
}`;
const ghOid = Schema.Struct({ oid: ghObjectId });
const isLandedReadback = Schema.is(
  Schema.Struct({
    errors: Schema.optional(Schema.Array(Schema.Never)),
    data: Schema.Struct({
      repository: Schema.Struct({
        pullRequest: Schema.Struct({
          ...GhPrJsonRow.fields,
          mergeCommit: Schema.Struct({
            oid: ghObjectId,
            tree: ghOid,
            parents: Schema.Struct({ nodes: Schema.Array(ghOid) }),
          }),
        }),
      }),
    }),
  }),
);

const ghPrFields =
  "number,url,state,baseRefName,headRefName,isCrossRepository,headRefOid,body,mergeCommit";

const resolveGhTarget = Effect.fn("ExecutionRuntime.resolveGhTarget")((repo: string) =>
  GitHubPrDeliveryService.resolvePrTarget(repo).pipe(
    Effect.mapError(
      () =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "ambiguous_readback",
          message: "Cannot resolve the configured GitHub host.",
        }),
    ),
  ),
);

const readGhPr = (
  value: unknown,
  input: { readonly headBranch: string; readonly baseBranch: string },
): GitHubPrDeliveryService.RemotePullRequestView | null => {
  if (
    !isGhPr(value) ||
    value.baseRefName !== input.baseBranch ||
    value.headRefName !== input.headBranch ||
    (value.state === "MERGED") !== !!value.mergeCommit
  )
    return null;
  return {
    prNumber: value.number,
    prUrl: value.url,
    state: value.state === "OPEN" ? "open" : value.state === "MERGED" ? "merged" : "closed",
    baseBranch: value.baseRefName,
    headBranch: value.headRefName,
    headSha: value.headRefOid,
    body: value.body,
    mergeCommitSha: value.mergeCommit?.oid ?? null,
    mergeMethod: null,
  };
};

const queryGhPr = (
  execute: typeof runExecFile,
  pr: typeof GhPrJsonRow.Type,
  query: string,
  ...options: string[]
) => {
  const [, , host, owner, name] = pr.url.split("/");
  return execute("gh", [
    "api",
    "graphql",
    "--hostname",
    host!,
    ...options,
    "-f",
    `query=${query}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `number=${pr.number}`,
  ]);
};

const readLandedGhPr = Effect.fn("ExecutionRuntime.readLandedGhPr")(function* (
  execute: typeof runExecFile,
  pr: typeof GhPrJsonRow.Type,
  requestMarker: string,
  baseSha: string,
  mergeMethod: ExecutionLedgerStore.ExecutionMergeMethod,
) {
  const viewRes = yield* queryGhPr(execute, pr, landedPrQuery).pipe(
    Effect.mapError(
      (err) =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "readback_failed",
          message: `GitHub readback failed after merge #${pr.number}: ${err.stderr || err.message}`,
        }),
    ),
  );

  const parsed = yield* decodeJsonUnknown(viewRes.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "ambiguous_readback",
          message: `Failed parsing GitHub readback after merge: ${String(cause)}`,
        }),
    ),
  );
  const row = isLandedReadback(parsed) ? parsed.data.repository.pullRequest : null;
  const parents = row?.mergeCommit.parents.nodes;
  if (
    row?.state !== "MERGED" ||
    row.number !== pr.number ||
    row.url.toLowerCase() !== pr.url.toLowerCase() ||
    !row.body.includes(requestMarker) ||
    (pr.state === "MERGED" && row.mergeCommit.oid !== pr.mergeCommit?.oid) ||
    !parents ||
    parents[0]?.oid !== baseSha ||
    (mergeMethod === "merge"
      ? parents.length !== 2 || parents[1]?.oid !== pr.headRefOid
      : parents.length !== 1) ||
    row.headRefOid !== pr.headRefOid ||
    row.baseRefName !== pr.baseRefName ||
    row.headRefName !== pr.headRefName
  ) {
    return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
      reason: "ambiguous_readback",
      message: `PR #${pr.number} merge state could not be confirmed from GitHub readback.`,
    });
  }

  return {
    merged: true,
    mergeCommitSha: row.mergeCommit.oid,
    landedBaseSha: baseSha,
    landedTreeSha: row.mergeCommit.tree.oid,
    mergeMethod,
  };
});

/**
 * One parent cannot tell a squash from the last commit of a rebase, so a squash receipt also
 * needs the tree: adding the PR to the parent must give the landed tree, and removing the PR
 * from the landed tree must give the parent's tree.
 */
const readSquashGhPr = Effect.fn("ExecutionRuntime.readSquashGhPr")(function* (
  execute: typeof runExecFile,
  pr: typeof GhPrJsonRow.Type,
  input: {
    readonly requestMarker: string;
    readonly pendingBaseSha: string;
    readonly workspacePath: string | undefined;
  },
) {
  const unconfirmed = () =>
    new GitHubPrDeliveryService.GitHubPrTransportError({
      reason: "ambiguous_readback",
      message: `PR #${pr.number} squash landing could not be confirmed from GitHub and the resulting tree.`,
    });
  const viewRes = yield* queryGhPr(execute, pr, landedPrQuery).pipe(
    Effect.mapError(
      (err) =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "readback_failed",
          message: `GitHub readback failed after merge #${pr.number}: ${err.stderr || err.message}`,
        }),
    ),
  );
  const parsed = yield* decodeJsonUnknown(viewRes.stdout).pipe(Effect.mapError(unconfirmed));
  const row = isLandedReadback(parsed) ? parsed.data.repository.pullRequest : null;
  const landedSha = pr.mergeCommit?.oid;
  const [parent, ...extraParents] = row?.mergeCommit.parents.nodes ?? [];
  const workspacePath = input.workspacePath;
  if (
    !workspacePath ||
    !landedSha ||
    !parent ||
    extraParents.length > 0 ||
    row?.state !== "MERGED" ||
    row.number !== pr.number ||
    row.url.toLowerCase() !== pr.url.toLowerCase() ||
    !row.body.includes(input.requestMarker) ||
    row.mergeCommit.oid !== landedSha ||
    row.headRefOid !== pr.headRefOid ||
    row.baseRefName !== pr.baseRefName ||
    row.headRefName !== pr.headRefName
  ) {
    return yield* unconfirmed();
  }
  const tree = row.mergeCommit.tree.oid;
  const git = (...args: string[]) =>
    execute("git", ["--no-replace-objects", ...args], workspacePath).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.mapError(unconfirmed),
    );
  const baseRef = `refs/heads/${pr.baseRefName}`;
  const [baseTip, advertised] = (yield* git("ls-remote", "--exit-code", "origin", baseRef)).split(
    "\t",
  );
  if (!baseTip || advertised !== baseRef) return yield* unconfirmed();
  yield* git("fetch", "--no-tags", "--no-write-fetch-head", "origin", baseRef);
  yield* git("merge-base", "--is-ancestor", landedSha, baseTip);
  yield* git("merge-base", "--is-ancestor", input.pendingBaseSha, parent.oid);
  // Measure the PR from the base, not the parent. The parent may already contain PR commits.
  const forkPoint = yield* git("merge-base", input.pendingBaseSha, pr.headRefOid);
  const withPr = yield* git(
    "merge-tree",
    "--write-tree",
    "--no-messages",
    parent.oid,
    pr.headRefOid,
  );
  const withoutPr = yield* git(
    "merge-tree",
    "--write-tree",
    "--no-messages",
    `--merge-base=${pr.headRefOid}`,
    landedSha,
    forkPoint,
  );
  if (
    (yield* git("show", "-s", "--format=%T %P", landedSha)) !== `${tree} ${parent.oid}` ||
    withPr !== tree ||
    withoutPr !== (yield* git("rev-parse", "--verify", `${parent.oid}^{tree}`))
  ) {
    return yield* unconfirmed();
  }
  return {
    landedBaseSha: parent.oid,
    landedTreeSha: tree,
    landedAfterBaseSha: input.pendingBaseSha,
  };
});

const readReadyGitHubPr = Effect.fn("ExecutionRuntime.GitHubPrTransport.readReadyGitHubPr")(
  function* (
    execute: typeof runExecFile,
    input: GitHubPrDeliveryService.PrReviewTarget & { readonly verifiedBaseSha?: string },
  ) {
    const changed = (reason: "merge_blocked" | "readback_failed" | "ambiguous_readback") =>
      new GitHubPrDeliveryService.GitHubPrTransportError({
        reason,
        message:
          "The pull request changed. Confirm the remote branch and merge state before retrying delivery.",
      });
    const readReadiness = Effect.fn("ExecutionRuntime.GitHubPrTransport.readReadiness")(function* (
      allowPending: boolean,
      previous?: { readonly url: string; readonly baseRefOid: string },
      withdrawals?: Parameters<typeof GitHubPrDeliveryService.gitHubMergeHold>[2],
    ) {
      const check = yield* execute("gh", [
        "pr",
        "view",
        String(input.prNumber),
        "--repo",
        input.repo,
        "--json",
        `${ghPrFields},baseRefOid,isDraft,reviewDecision,reviews,mergeStateStatus,statusCheckRollup`,
      ]).pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "readback_failed",
              message: `Unable to verify review and checks for PR #${input.prNumber}: ${err.stderr || err.message}`,
            }),
        ),
      );
      const readiness = yield* decodeJsonUnknown(check.stdout).pipe(
        Effect.mapError(
          () =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "ambiguous_readback",
              message: "GitHub returned unreadable merge readiness.",
            }),
        ),
      );
      const matchesTarget = yield* resolveGhTarget(input.repo);
      const matchesPr = (row: unknown): row is typeof GhPrJsonRow.Type =>
        isGhPr(row) &&
        row.number === input.prNumber &&
        row.headRefOid === input.expectedHeadSha &&
        row.headRefName === input.expectedHeadBranch &&
        row.baseRefName === input.expectedBaseBranch &&
        matchesTarget({ prNumber: row.number, prUrl: row.url }) &&
        row.body.includes(input.requestMarker);
      const samePr = matchesPr(readiness);
      if (
        !samePr ||
        !readiness.baseRefOid ||
        readiness.state === "MERGED" ||
        readiness.mergeCommit != null ||
        (previous && readiness.url.toLowerCase() !== previous.url.toLowerCase())
      ) {
        // A matching merge still needs the next scan to verify its parents and tree.
        return yield* changed(
          samePr && readiness.state === "MERGED" && readiness.mergeCommit
            ? "readback_failed"
            : "ambiguous_readback",
        );
      }
      if (readiness.state === "CLOSED") {
        return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "pr_closed",
          message: `Reopen PR #${input.prNumber} on GitHub before retrying delivery.`,
        });
      }
      if (previous && readiness.baseRefOid !== previous.baseRefOid)
        return yield* changed("merge_blocked");
      const hold = GitHubPrDeliveryService.gitHubMergeHold(readiness, input, withdrawals);
      if (
        hold !== null &&
        !(
          allowPending &&
          (hold.reason === "pr_pending_review" || hold.reason === "pr_pending_checks")
        )
      ) {
        // A rewritten base is what the owner must fix first, so it outranks any hold.
        yield* confirmVerifiedBase(execute, input, readiness.baseRefOid);
        return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: hold.reason ?? (hold.feedback ? "merge_failed" : "merge_blocked"),
          ...(hold.feedback ? { feedback: hold.feedback } : {}),
          message: `PR #${input.prNumber} held: ${hold.message}. Retry delivery after resolution.`,
        });
      }
      return { ...readiness, baseRefOid: readiness.baseRefOid };
    });
    // Unresolved conversations need action even when checks or reviews are pending.
    const readiness = yield* readReadiness(true);
    const review = Effect.gen(function* () {
      const pages = yield* queryGhPr(
        execute,
        readiness,
        reviewThreadQuery,
        "--paginate",
        "--slurp",
      ).pipe(
        Effect.flatMap(({ stdout }) => decodeJsonUnknown(stdout)),
        Effect.mapError(
          () =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "readback_failed",
              message: `Unable to read review conversations on PR #${input.prNumber}. Retry delivery after checking GitHub access.`,
            }),
        ),
      );
      const incomplete = () =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "ambiguous_readback",
          message:
            "Review conversations are incomplete or the PR changed. Refresh the PR and retry delivery.",
        });
      if (!isThreadReadback(pages)) return yield* incomplete();
      const threads = pages.flatMap(({ data }) => data.repository.pullRequest.reviewThreads.nodes);
      const { latestReviews, reviewThreads } = pages[pages.length - 1]!.data.repository.pullRequest;
      if (
        latestReviews.nodes.length !== latestReviews.totalCount ||
        new Set(threads.map((thread) => thread.id)).size !== threads.length ||
        pages.some(({ data }, index) => {
          const pr = data.repository.pullRequest;
          return (
            pr.url.toLowerCase() !== readiness.url.toLowerCase() ||
            pr.headRefOid !== input.expectedHeadSha ||
            pr.baseRefName !== input.expectedBaseBranch ||
            pr.reviewThreads.pageInfo.hasNextPage !== index < pages.length - 1
          );
        })
      ) {
        return yield* incomplete();
      }
      // Activity on the same PR invalidates this scan but keeps it eligible for a fresh one.
      if (
        pages.some(({ data }) => {
          const pr = data.repository.pullRequest;
          return (
            pr.baseRefOid !== readiness.baseRefOid ||
            pr.reviewThreads.totalCount !== reviewThreads.totalCount
          );
        })
      )
        return yield* changed("merge_blocked");
      if (reviewThreads.totalCount !== threads.length) return yield* incomplete();
      const unresolved = threads.some((thread) => !thread.isResolved);
      const withdrawals = latestReviews.nodes
        .filter(
          (review) =>
            (review.state === "DISMISSED" ||
              (!review.isMinimized && review.state === "CHANGES_REQUESTED")) &&
            (review.commit === null || review.commit.oid === input.expectedHeadSha),
        )
        .map(({ author, state, commit }) => ({
          login: author?.login.toLowerCase() ?? null,
          // Only feedback tied to this commit can authorize a correction.
          requestsChanges: commit !== null && state === "CHANGES_REQUESTED",
        }));
      const current = yield* readReadiness(unresolved, readiness, withdrawals);
      if (unresolved) {
        yield* confirmVerifiedBase(execute, input, current.baseRefOid);
        return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "merge_failed",
          feedback: "changes_requested",
          message: `PR #${input.prNumber} held. Resolve outstanding review conversations before retrying delivery.`,
        });
      }
      return current;
    });
    return { ...(yield* review), confirmReady: Effect.asVoid(review) };
  },
);

/** Refuses while the base branch no longer contains the commit the build was verified on. */
const confirmVerifiedBase = Effect.fn("ExecutionRuntime.GitHubPrTransport.confirmVerifiedBase")(
  function* (
    execute: typeof runExecFile,
    input: GitHubPrDeliveryService.PrReviewTarget & { readonly verifiedBaseSha?: string },
    baseRefOid: string,
  ) {
    const verified = input.verifiedBaseSha;
    if (verified !== undefined && verified !== baseRefOid) {
      const defaultHost =
        (yield* Config.String("GH_HOST").pipe(
          Config.withDefault("github.com"),
          Effect.orElseSucceed(() => "github.com"),
        )) || "github.com";
      const [name, owner, host = defaultHost] = input.repo.split("/").reverse();
      const unreadable = (detail: string) =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "readback_failed",
          message: `Could not confirm ${input.expectedBaseBranch} still contains the verified base ${verified.slice(0, 7)}: ${detail}. Check GitHub access, then retry delivery.`,
        });
      if (!Schema.is(ghObjectId)(verified)) return yield* unreadable("not a commit id");
      // "ahead" or "identical" means the current base still contains the verified one.
      const status = yield* execute("gh", [
        "api",
        `repos/${owner}/${name}/compare/${verified}...${baseRefOid}`,
        "--hostname",
        host,
        "--jq",
        ".status",
      ]).pipe(
        Effect.mapError((err) => unreadable(err.stderr || err.message)),
        Effect.map(({ stdout }) => stdout.trim()),
      );
      if (status !== "ahead" && status !== "identical") {
        return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
          reason:
            status === "behind" || status === "diverged" ? "merge_blocked" : "readback_failed",
          message:
            status === "behind" || status === "diverged"
              ? `${input.expectedBaseBranch} was rewritten since this build was verified on ${verified.slice(0, 7)}, so it no longer contains the commit this build was made from. Restore ${input.expectedBaseBranch} on GitHub and retry delivery, or start a new request to build this change on the current ${input.expectedBaseBranch}.`
              : `GitHub returned an unknown comparison for ${input.expectedBaseBranch}. Retry delivery.`,
        });
      }
    }
  },
);

/**
 * Production `GitHubPrTransportPort` bridging to `execFile("git", ...)` + `execFile("gh", ...)`.
 * Strictly enforces remote PR creation + `--match-head-commit` provider merge; NEVER local `--no-verify` merge.
 */
export const makeLiveGitHubPrTransport = (
  execute = runExecFile,
): GitHubPrDeliveryService.GitHubPrTransportPort["Service"] =>
  GitHubPrDeliveryService.GitHubPrTransportPort.of({
    pushBranch: Effect.fn("ExecutionRuntime.GitHubPrTransport.pushBranch")(function* (input) {
      const targetError = () =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "push_failed",
          message:
            "The workspace must have exactly one origin push URL matching the bound GitHub repository.",
        });
      const readPushUrls = execute(
        "git",
        ["remote", "get-url", "--push", "--all", "origin"],
        input.workspacePath,
      ).pipe(Effect.mapError(targetError));
      const urls = yield* readPushUrls;
      const defaultHost =
        (yield* Config.String("GH_HOST").pipe(
          Config.withDefault("github.com"),
          Effect.mapError(targetError),
        )) || "github.com";
      if (!GitHubPrDeliveryService.matchesFactoryPushTarget(input.repo, urls.stdout, defaultHost))
        return yield* targetError();
      const changedHead = () =>
        new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "eligibility_changed",
          message: "The checkout changed. Verify and approve the current commit before publishing.",
        });
      const checkHead = execute(
        "git",
        ["--no-replace-objects", "rev-parse", "--verify", "HEAD^{commit}"],
        input.workspacePath,
      ).pipe(
        Effect.mapError(changedHead),
        Effect.flatMap(({ stdout }) =>
          stdout.trim() === input.headSha ? Effect.void : Effect.fail(changedHead()),
        ),
      );
      yield* checkHead;
      const previous = input.expectedPreviousHeadSha;
      if (previous !== undefined) {
        const invalidRepair = () =>
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "eligibility_changed",
            message: "The correction must build on the recorded pull request commit.",
          });
        if (!Schema.is(ghObjectId)(previous) || !Schema.is(ghObjectId)(input.headSha)) {
          return yield* invalidRepair();
        }
        yield* execute(
          "git",
          ["--no-replace-objects", "merge-base", "--is-ancestor", previous, input.headSha],
          input.workspacePath,
        ).pipe(Effect.mapError(invalidRepair));
      }
      yield* input.beforePush();
      if ((yield* readPushUrls).stdout !== urls.stdout) return yield* targetError();
      yield* checkHead;
      yield* execute(
        "git",
        [
          "push",
          "--set-upstream",
          // An empty lease requires a new ref. Only a reviewed repair may advance an existing one.
          `--force-with-lease=refs/heads/${input.branchName}:${previous ?? ""}`,
          "origin",
          `${input.headSha}:refs/heads/${input.branchName}`,
        ],
        input.workspacePath,
      ).pipe(
        Effect.mapError(
          (err) =>
            new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "push_failed",
              message: `git push failed for ${input.branchName}: ${err.stderr || err.message}`,
            }),
        ),
      );
      // PR creation accepts a branch name, so confirm its tip before recording create intent.
      // Corrections already read back the original PR and its head after the push.
      if (previous === undefined) {
        const [name, owner, host = defaultHost] = input.repo.split("/").reverse();
        const branch = input.branchName.split("/").map(encodeURIComponent).join("/");
        const unconfirmed = () =>
          new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message:
              "The published branch does not confirm the verified head. Check the branch before retrying.",
          });
        const confirmHead = execute("gh", [
          "api",
          `repos/${owner}/${name}/git/ref/heads/${branch}`,
          "--hostname",
          host,
        ]).pipe(
          Effect.flatMap(({ stdout }) => decodeJsonUnknown(stdout)),
          Effect.mapError(unconfirmed),
          Effect.flatMap((result) =>
            isGitHubBranchRef(result) &&
            result.ref === `refs/heads/${input.branchName}` &&
            result.object.sha === input.headSha
              ? Effect.void
              : Effect.fail(unconfirmed()),
          ),
        );
        yield* confirmHead;
        return { pushed: true as const, confirmHead };
      }
      return { pushed: true as const };
    }),

    findPullRequests: Effect.fn("ExecutionRuntime.GitHubPrTransport.findPullRequests")(
      function* (input) {
        const res = yield* execute("gh", [
          "pr",
          "list",
          "--repo",
          input.repo,
          "--state",
          "all",
          // Filtering by base would hide a retargeted PR and allow a duplicate.
          "--head",
          input.headBranch,
          "--limit",
          "20",
          "--json",
          ghPrFields,
        ]).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "readback_failed",
                message: `gh pr list failed for ${input.repo} (${input.headBranch}): ${err.stderr || err.message}`,
              }),
          ),
        );

        const json = yield* decodeJsonUnknown(res.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: `Failed parsing gh pr list JSON output: ${String(cause)}`,
              }),
          ),
        );
        if (!Array.isArray(json)) {
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: "GitHub PR lookup did not return a list.",
          });
        }
        const results: Array<GitHubPrDeliveryService.RemotePullRequestView> = [];
        for (const item of json) {
          const pr = readGhPr(item, input);
          if (!pr || !pr.body.includes(input.requestMarker)) {
            return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: "ambiguous_readback",
              message: "GitHub returned an incomplete or unrelated PR for the Factory branch.",
            });
          }
          if (json.length === 1 && input.expectedMergeBaseSha && pr.state === "merged") {
            const matchesTarget = yield* resolveGhTarget(input.repo);
            if (!matchesTarget(pr) || !isGhPr(item)) {
              return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: "The merged PR does not match the configured repository.",
              });
            }
            if (input.expectedMergeMethod === "squash") {
              const squash = yield* readSquashGhPr(execute, item, {
                requestMarker: input.requestMarker,
                pendingBaseSha: input.expectedMergeBaseSha,
                workspacePath: input.workspacePath,
              });
              results.push({ ...pr, mergeMethod: "squash", ...squash });
              continue;
            }
            const history = yield* readLandedGhPr(
              execute,
              item,
              input.requestMarker,
              input.expectedMergeBaseSha,
              "merge",
            );
            results.push({
              ...pr,
              mergeMethod: history.mergeMethod,
              landedBaseSha: history.landedBaseSha,
              landedTreeSha: history.landedTreeSha,
            });
          } else {
            results.push(pr);
          }
        }
        return results;
      },
    ),

    createPullRequest: Effect.fn("ExecutionRuntime.GitHubPrTransport.createPullRequest")(
      function* (input) {
        const created = yield* execute("gh", [
          "pr",
          "create",
          "--repo",
          input.repo,
          "--base",
          input.baseBranch,
          "--head",
          input.headBranch,
          "--title",
          input.title,
          "--body",
          input.body,
        ]).pipe(
          Effect.mapError((err) => {
            const detail = err.stderr || err.message;
            // GitHub refused the request; a timeout or server error may still have created the PR.
            const refused =
              /\(HTTP 4\d\d\)|HTTP 4\d\d:|GraphQL: /.test(detail) &&
              !/HTTP 408|Something went wrong|timed? ?out/i.test(detail);
            return new GitHubPrDeliveryService.GitHubPrTransportError({
              reason: refused ? "create_failed" : "ambiguous_readback",
              message: `gh pr create failed for ${input.repo}: ${detail}`,
            });
          }),
        );

        const prUrl = created.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
        const matchesTarget = yield* resolveGhTarget(input.repo);
        const prNumber = Number(prUrl.match(/\/pull\/([1-9]\d*)$/)?.[1]);
        if (!matchesTarget({ prNumber, prUrl })) {
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: "gh pr view returned incomplete PR metadata.",
          });
        }
        const viewRes = yield* execute("gh", [
          "pr",
          "view",
          String(prNumber),
          "--repo",
          input.repo,
          "--json",
          ghPrFields,
        ]).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "readback_failed",
                message: `gh pr view failed after create: ${err.stderr || err.message}`,
              }),
          ),
        );

        const parsed = yield* decodeJsonUnknown(viewRes.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "ambiguous_readback",
                message: `Failed parsing gh pr view JSON output: ${String(cause)}`,
              }),
          ),
        );
        const pr = readGhPr(parsed, input);
        if (!pr || pr.prNumber !== prNumber || !matchesTarget(pr)) {
          return yield* new GitHubPrDeliveryService.GitHubPrTransportError({
            reason: "ambiguous_readback",
            message: "gh pr view returned incomplete PR metadata.",
          });
        }
        return pr;
      },
    ),

    checkPullRequest: Effect.fn("ExecutionRuntime.GitHubPrTransport.checkPullRequest")(
      function* (input) {
        const readiness = yield* readReadyGitHubPr(execute, input);
        // A hold on a rewritten base stays until the base contains the verified commit again.
        yield* confirmVerifiedBase(execute, input, readiness.baseRefOid);
      },
    ),

    readMergeActivity: Effect.fn("ExecutionRuntime.GitHubPrTransport.readMergeActivity")(
      function* (input) {
        const defaultHost =
          (yield* Config.String("GH_HOST").pipe(
            Config.withDefault("github.com"),
            Effect.orElseSucceed(() => "github.com"),
          )) || "github.com";
        const [name, owner, host = defaultHost] = input.repo.split("/").reverse();
        const unreadable = new GitHubPrDeliveryService.GitHubPrTransportError({
          reason: "readback_failed",
          message: `Could not read whether GitHub is still merging PR #${input.prNumber}.`,
        });
        const reply = yield* execute("gh", [
          "api",
          "graphql",
          "--hostname",
          host,
          "-f",
          `query=${mergeActivityQuery}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `number=${input.prNumber}`,
        ]).pipe(
          Effect.flatMap(({ stdout }) => decodeJsonUnknown(stdout)),
          Effect.mapError(() => unreadable),
        );
        if (!isMergeActivityReadback(reply)) return yield* unreadable;
        const pr = reply.data.repository.pullRequest;
        const matchesTarget = yield* resolveGhTarget(input.repo);
        const active = (detail: string) => ({ status: "active" as const, detail });
        if (
          !matchesTarget({ prNumber: input.prNumber, prUrl: pr.url }) ||
          pr.headRefOid !== input.expectedHeadSha ||
          pr.headRefName !== input.expectedHeadBranch ||
          pr.baseRefName !== input.expectedBaseBranch ||
          !pr.body.includes(input.requestMarker)
        )
          return active(`PR #${input.prNumber} no longer matches the recorded branch and head.`);
        if (pr.state !== "OPEN" || pr.mergeCommit)
          return active(
            `PR #${input.prNumber} is ${pr.state === "OPEN" ? "merged" : pr.state.toLowerCase()}.`,
          );
        if (pr.mergeQueueEntry) return active(`PR #${input.prNumber} is in the merge queue.`);
        if (pr.autoMergeRequest)
          return active(`PR #${input.prNumber} is set to merge automatically.`);
        return { status: "idle" as const };
      },
    ),

    readReviewRequirement: Effect.fn("ExecutionRuntime.GitHubPrTransport.readReviewRequirement")(
      function* (input) {
        const defaultHost =
          (yield* Config.String("GH_HOST").pipe(
            Config.withDefault("github.com"),
            Effect.orElseSucceed(() => "github.com"),
          )) || "github.com";
        const [name, owner, host = defaultHost] = input.repo.split("/").reverse();
        const branch = encodeURIComponent(input.baseBranch);
        // GitHub hides protection from callers without admin access behind a bare 404,
        // so only its named "not protected" answers mean the rule is absent.
        const read = (path: string) =>
          execute("gh", ["api", `repos/${owner}/${name}/${path}`, "--hostname", host]).pipe(
            Effect.flatMap(({ stdout }) => decodeJsonUnknown(stdout)),
            Effect.map((body) => ({ body })),
            Effect.catch((error) =>
              Effect.succeed(
                "stderr" in error &&
                  /\b(Branch not protected|Required pull request reviews not enabled) \(HTTP 404\)/.test(
                    error.stderr,
                  )
                  ? ("missing" as const)
                  : ("unreadable" as const),
              ),
            ),
          );
        const classic = yield* read(`branches/${branch}/protection/required_pull_request_reviews`);
        const rules = yield* read(`rules/branches/${branch}`);
        const unreadable = { status: "unreadable" } as const;
        if (classic === "unreadable" || rules === "unreadable") return unreadable;
        const count = (value: unknown) =>
          value && typeof value === "object" && "required_approving_review_count" in value
            ? value.required_approving_review_count
            : undefined;
        const counts: unknown[] = [];
        if (classic !== "missing") counts.push(count(classic.body));
        if (rules !== "missing") {
          if (!Array.isArray(rules.body)) return unreadable;
          for (const rule of rules.body) {
            if (rule && typeof rule === "object" && "type" in rule && rule.type === "pull_request")
              counts.push(count("parameters" in rule ? rule.parameters : undefined));
          }
        }
        const approvals = counts.filter(
          (value): value is number => Number.isSafeInteger(value) && (value as number) >= 0,
        );
        if (approvals.length !== counts.length) return unreadable;
        return approvals.length
          ? ({ status: "known", approvals: Math.max(...approvals) } as const)
          : ({ status: "unprotected" } as const);
      },
    ),

    mergePullRequest: Effect.fn("ExecutionRuntime.GitHubPrTransport.mergePullRequest")(
      function* (input) {
        const readiness = yield* readReadyGitHubPr(execute, input);
        yield* confirmVerifiedBase(execute, input, readiness.baseRefOid);
        const methodFlag =
          input.mergeMethod === "squash"
            ? "--squash"
            : input.mergeMethod === "rebase"
              ? "--rebase"
              : "--merge";
        const args = [
          "pr",
          "merge",
          String(input.prNumber),
          "--repo",
          input.repo,
          methodFlag,
          "--match-head-commit",
          input.expectedHeadSha,
        ];
        if (input.commitTitle !== undefined && input.commitTitle.trim().length > 0) {
          args.push("--subject", input.commitTitle);
        }
        if (input.commitMessage !== undefined && input.commitMessage.trim().length > 0) {
          args.push("--body", input.commitMessage);
        }

        if (input.beforeMerge)
          yield* input.beforeMerge(readiness.baseRefOid, readiness.confirmReady);
        yield* execute("gh", args).pipe(
          Effect.mapError(
            (err) =>
              new GitHubPrDeliveryService.GitHubPrTransportError({
                reason: "merge_failed",
                message: `gh pr merge #${input.prNumber} failed: ${err.stderr || err.message}`,
              }),
          ),
        );

        return yield* readLandedGhPr(
          execute,
          readiness,
          input.requestMarker,
          readiness.baseRefOid,
          input.mergeMethod,
        );
      },
    ),
  });

export interface ExecutionRuntimeOptions {
  readonly ledger?: ExecutionLedgerStore.ExecutionLedgerStoreOptions;
  readonly trustedScriptExecutor?: FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutorOptions;
  readonly approvalResume?: DurableApprovalResumeService.DurableApprovalResumeServiceOptions;
  readonly meteredDispatcher?: ProviderMeteredDispatcher.ProviderMeteredDispatcherOptions;
  readonly agentTurnTransport?: ProviderMeteredDispatcher.AgentTurnTransportPort["Service"];
  readonly githubPrTransport?: GitHubPrDeliveryService.GitHubPrTransportPort["Service"];
  /** Whether to run a non-blocking startup wakeup scan when `T3CODE_FACTORY=1` (default: true). */
  readonly startupResume?: boolean;
  /** Interval in ms for periodic live approval wakeup draining (default: 5000 when `startupResume !== false`; 0 disables). */
  readonly wakeupDrainIntervalMs?: number;
  /** Optional server-side project workspace resolver for `ExecutionRpc` (never client-supplied). */
  readonly executionRpc?: ExecutionRpc.ExecutionRpcOptions;
}

const forwardAmbientLedger = (options: ExecutionRuntimeOptions) =>
  options.ledger !== undefined
    ? ExecutionLedgerStore.layerWith(options.ledger)
    : Layer.unwrap(
        Effect.serviceOption(ExecutionLedgerStore.ExecutionLedgerStore).pipe(
          Effect.map((opt) =>
            Option.isSome(opt)
              ? Layer.succeed(ExecutionLedgerStore.ExecutionLedgerStore, opt.value)
              : ExecutionLedgerStore.layer,
          ),
        ),
      );

const forwardAmbientApprovalBridge = Layer.unwrap(
  Effect.serviceOption(ApprovalWakeupBridge).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ApprovalWakeupBridge, opt.value) : Layer.empty,
    ),
  ),
);

/**
 * Composes the full Factory Execution Plane runtime:
 * `ExecutionLedgerStore`, `WorktreeSessionCoordinator`, `FactoryTrustedScriptExecutor`,
 * `BoundedArtifactFinalizer`, `DurableApprovalResumeService`, `GitHubPrDeliveryService`,
 * `ApplicationRevertService`, `ProviderMeteredDispatcher`, `ExecutionRpc`, and `ExecutionRpcGateway`.
 */
export const layerWith = (
  options: ExecutionRuntimeOptions = {},
): Layer.Layer<
  | ExecutionLedgerStore.ExecutionLedgerStore
  | WorktreeSessionCoordinator.WorktreeSessionCoordinator
  | FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor
  | BoundedArtifactFinalizer.BoundedArtifactFinalizer
  | DurableApprovalResumeService.DurableApprovalResumeService
  | GitHubPrDeliveryService.GitHubPrDeliveryService
  | ApplicationRevertService.ApplicationRevertService
  | ProviderMeteredDispatcher.ProviderMeteredDispatcher
  | ExecutionRpc.ExecutionRpc
  | ExecutionRpcGateway,
  never,
  | SqlClient.SqlClient
  | FactoryCoordinator
  | ProjectRolePort
  | LeasePort
  | ArtifactStorePort
  | DecisionReadPort
  | VerdictPort
  | TrustedActionRegistryPort
  | WorkflowInterpreterPort
  | BudgetEnforcementPort
  | ReadOnlyRecoveryGuardPort
> => {
  const layerLedger = forwardAmbientLedger(options);

  const layerAgentTransport: Layer.Layer<ProviderMeteredDispatcher.AgentTurnTransportPort> =
    options.agentTurnTransport !== undefined
      ? Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, options.agentTurnTransport)
      : makeLiveAgentTurnTransportLayer();

  const layerGitHubTransport: Layer.Layer<GitHubPrDeliveryService.GitHubPrTransportPort> =
    options.githubPrTransport !== undefined
      ? Layer.succeed(GitHubPrDeliveryService.GitHubPrTransportPort, options.githubPrTransport)
      : Layer.effect(
          GitHubPrDeliveryService.GitHubPrTransportPort,
          readEnvFlag("T3CODE_FACTORY_GITHUB_PR_ENABLED").pipe(
            Effect.map((enabled) =>
              enabled ? makeLiveGitHubPrTransport() : makeFailClosedGitHubPrTransport(),
            ),
          ),
        );

  const layerWorktree = Layer.unwrap(
    Effect.serviceOption(WorktreeSessionCoordinator.WorktreeSessionCoordinator).pipe(
      Effect.map((opt) =>
        Option.isSome(opt)
          ? Layer.succeed(WorktreeSessionCoordinator.WorktreeSessionCoordinator, opt.value)
          : WorktreeSessionCoordinator.layer.pipe(Layer.provide(layerLedger)),
      ),
    ),
  );

  const layerTrustedScript =
    options.trustedScriptExecutor !== undefined
      ? FactoryTrustedScriptExecutor.layerWith(options.trustedScriptExecutor)
      : Layer.unwrap(
          Effect.serviceOption(FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor).pipe(
            Effect.map((opt) =>
              Option.isSome(opt)
                ? Layer.succeed(
                    FactoryTrustedScriptExecutor.FactoryTrustedScriptExecutor,
                    opt.value,
                  )
                : FactoryTrustedScriptExecutor.layer,
            ),
          ),
        );

  const layerArtifactFinalizer = BoundedArtifactFinalizer.layer;

  const layerApprovalResume = DurableApprovalResumeService.layerWith(options.approvalResume).pipe(
    Layer.provide(layerLedger),
  );

  const layerPrDelivery = GitHubPrDeliveryService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerLedger, layerGitHubTransport)),
  );

  const layerRevert = ApplicationRevertService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerLedger, layerGitHubTransport)),
  );

  const layerMeteredDispatcher =
    options.meteredDispatcher !== undefined || options.agentTurnTransport !== undefined
      ? ProviderMeteredDispatcher.layerWith(options.meteredDispatcher).pipe(
          Layer.provide(Layer.mergeAll(layerLedger, layerAgentTransport)),
        )
      : Layer.unwrap(
          Effect.serviceOption(ProviderMeteredDispatcher.ProviderMeteredDispatcher).pipe(
            Effect.map((opt) =>
              Option.isSome(opt)
                ? Layer.succeed(ProviderMeteredDispatcher.ProviderMeteredDispatcher, opt.value)
                : ProviderMeteredDispatcher.layer.pipe(
                    Layer.provide(Layer.mergeAll(layerLedger, layerAgentTransport)),
                  ),
            ),
          ),
        );

  const layerRpc = Layer.unwrap(
    Effect.gen(function* () {
      const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
      const verdictPort = yield* VerdictPort;
      const artifactPort = yield* ArtifactStorePort;
      const rpcOptions: ExecutionRpc.ExecutionRpcOptions = {
        // The rerun repeats these checks as the person asking; a failed read only hides the offer.
        candidateReverify: (manifest, viewer) =>
          candidateReverify(manifest, viewer, Option.getOrUndefined(sqlOpt), {
            verdicts: verdictPort,
            artifacts: artifactPort,
          }),
        resolveProjectWorkspace: (projectId) =>
          resolveServerProjectWorkspaceBinding(projectId, sqlOpt),
        runRevertCheck: (input) =>
          Option.isSome(sqlOpt)
            ? ApplicationRevertService.runRevertBuildCheck(input).pipe(
                Effect.provideService(SqlClient.SqlClient, sqlOpt.value),
              )
            : Effect.succeed({
                ok: false,
                blocked: true,
                detail: "The project's build settings could not be read. Try again.",
              }),
        ...options.executionRpc,
      };
      return ExecutionRpc.layerWith(rpcOptions);
    }),
  ).pipe(
    Layer.provide(Layer.mergeAll(layerLedger, layerPrDelivery, layerRevert, layerApprovalResume)),
  );

  const layerGateway = Layer.effect(
    ExecutionRpcGateway,
    Effect.gen(function* () {
      const rpc = yield* ExecutionRpc.ExecutionRpc;
      const sql = yield* SqlClient.SqlClient;
      const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
      const ledgerStore = yield* ExecutionLedgerStore.ExecutionLedgerStore;
      const coordinator = yield* FactoryCoordinator;
      const verdictStore = yield* VerdictPort;
      const artifactStore = yield* ArtifactStorePort;
      const prHost = yield* Config.String("GH_HOST").pipe(Effect.orElseSucceed(() => "github.com"));
      const withPrHost = (result: FactoryExecutionGetCorrelationResult) =>
        !result.correlation.prHost &&
        prHost &&
        prHost !== "github.com" &&
        result.correlation.repo?.split("/").length === 2
          ? { ...result, correlation: { ...result.correlation, prHost } }
          : result;
      const deliveryInput = (input: FactoryExecutionDeliverMergedPrInput) => ({
        correlationId: input.correlationId,
        ...(input.expectedPrHost !== undefined ? { expectedPrHost: input.expectedPrHost } : {}),
        ...(input.expectedPrNumber !== undefined
          ? { expectedPrNumber: input.expectedPrNumber }
          : {}),
        ...(input.repo !== undefined ? { repo: input.repo } : {}),
        ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
        title: input.title,
        summary: input.summary,
        decisionId: input.decisionId,
        expectedHeadSha: input.expectedHeadSha,
        expectedBuildId: input.expectedBuildId,
        expectedIntentRevision: input.expectedIntentRevision,
        ...(input.mergeMethod !== undefined ? { mergeMethod: input.mergeMethod } : {}),
        ...(input.disallowExceptions !== undefined
          ? { disallowExceptions: input.disallowExceptions }
          : {}),
      });
      return ExecutionRpcGateway.of({
        getRunTrace: Effect.fn("ExecutionRpcGateway.getRunTrace")(function* (input, session) {
          const { correlation } = yield* rpc
            .getCorrelation({ requestId: input.requestId }, session)
            .pipe(Effect.mapError(mapExecutionRpcError));
          return yield* readRunTrace(
            sql,
            input,
            correlation,
            dispatcher.isDispatchActive,
            dispatcher.estimateUnresolvedDispatch,
          );
        }),
        getCorrelation: Effect.fn("ExecutionRpcGateway.getCorrelation")((input, session) =>
          rpc
            .getCorrelation(
              {
                ...(input.correlationId !== undefined
                  ? { correlationId: input.correlationId }
                  : {}),
                ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
              },
              session,
            )
            .pipe(Effect.map(withPrHost), Effect.mapError(mapExecutionRpcError)),
        ),
        getCandidateManifest: Effect.fn("ExecutionRpcGateway.getCandidateManifest")(
          (input, session) =>
            rpc
              .getCandidateManifest(
                {
                  ...(input.candidateId !== undefined ? { candidateId: input.candidateId } : {}),
                  ...(input.correlationId !== undefined
                    ? { correlationId: input.correlationId }
                    : {}),
                },
                session,
              )
              .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
        openPr: Effect.fn("ExecutionRpcGateway.openPr")((input, session) =>
          rpc
            .openPr(deliveryInput(input), session)
            .pipe(Effect.map(withPrHost), Effect.mapError(mapExecutionRpcError)),
        ),
        checkPr: Effect.fn("ExecutionRpcGateway.checkPr")(
          ({ expectedPrNumber, ...input }, session) =>
            rpc
              .checkPr({ ...deliveryInput(input), expectedPrNumber }, session)
              .pipe(Effect.map(withPrHost), Effect.mapError(mapExecutionRpcError)),
        ),
        deliverMergedPr: Effect.fn("ExecutionRpcGateway.deliverMergedPr")((input, session) =>
          rpc
            .deliverMergedPr(deliveryInput(input), session)
            .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
        revertRun: Effect.fn("ExecutionRpcGateway.revertRun")((input, session) =>
          rpc
            .revertRun(
              {
                sourceCorrelationId: input.sourceCorrelationId,
                ...(input.expectedPrUrl !== undefined
                  ? { expectedPrUrl: input.expectedPrUrl }
                  : {}),
                ...(input.expectedMergeCommitSha !== undefined
                  ? { expectedMergeCommitSha: input.expectedMergeCommitSha }
                  : {}),
                ...(input.repo !== undefined ? { repo: input.repo } : {}),
                ...(input.repoPath !== undefined ? { repoPath: input.repoPath } : {}),
                ...(input.worktreeRoot !== undefined ? { worktreeRoot: input.worktreeRoot } : {}),
                ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
                reason: input.reason,
                ...(input.sourceLandedShas !== undefined
                  ? { sourceLandedShas: input.sourceLandedShas }
                  : {}),
                ...(input.revertMergeMethod !== undefined
                  ? { revertMergeMethod: input.revertMergeMethod }
                  : {}),
                ...(input.skipBlockedCheck ? { skipBlockedCheck: input.skipBlockedCheck } : {}),
              },
              session,
            )
            .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
        resumeApprovedRuns: Effect.fn("ExecutionRpcGateway.resumeApprovedRuns")((input, session) =>
          rpc
            .resumeApprovedRuns(
              {
                projectId: input.projectId,
                ...(input.claimerId !== undefined ? { claimerId: input.claimerId } : {}),
                ...(input.limit !== undefined ? { limit: input.limit } : {}),
              },
              session,
            )
            .pipe(Effect.mapError(mapExecutionRpcError)),
        ),
        settleUnresolvedDispatch: Effect.fn("ExecutionRpcGateway.settleUnresolvedDispatch")(
          function* (input, session) {
            const { actorId } = yield* rpc
              .authorizeDispatchSettlement(input, session)
              .pipe(Effect.mapError(mapExecutionRpcError));
            const resolution = yield* dispatcher
              .settleUnresolvedDispatch({
                dispatchId: input.dispatchId,
                actorId,
                reason: input.reason,
              })
              .pipe(
                Effect.mapError((err) =>
                  err._tag === "DispatchSettleRefused"
                    ? new FactoryExecutionError({
                        reason: "eligibility_failed",
                        message: err.message,
                        settleRefusal: err.refusal,
                        ...(err.detail ? { settleDetail: err.detail } : {}),
                      })
                    : new FactoryExecutionError({
                        reason: "execution_failed",
                        message: err.message,
                      }),
                ),
              );
            return {
              resolution: {
                ...resolution,
                projectId: ProjectId.make(resolution.projectId),
                requestId: FactoryRequestId.make(resolution.requestId),
                pricingSource: "tariff_estimate" as const,
              },
            };
          },
        ),
        rerunCandidateVerification: Effect.fn("ExecutionRpcGateway.rerunCandidateVerification")(
          function* (input, session) {
            const { actorId } = yield* rpc
              .authorizeCandidateRerun(input, session)
              .pipe(Effect.mapError(mapExecutionRpcError));
            return yield* CandidateRerun.rerunCandidateVerification({ ...input, actorId }).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.provideService(ExecutionLedgerStore.ExecutionLedgerStore, ledgerStore),
              Effect.provideService(FactoryCoordinator, coordinator),
              Effect.provideService(VerdictPort, verdictStore),
              Effect.provideService(ArtifactStorePort, artifactStore),
              Effect.mapError(
                (err) =>
                  new FactoryExecutionError({
                    reason:
                      err.reason === "not_found"
                        ? "not_found"
                        : err.reason === "command_conflict"
                          ? "invalid_input"
                          : err.reason === "store"
                            ? "execution_failed"
                            : "eligibility_failed",
                    message: err.message,
                  }),
              ),
            );
          },
        ),
      });
    }),
  ).pipe(Layer.provide(Layer.mergeAll(layerRpc, layerMeteredDispatcher, layerLedger)));

  // Register live DurableApprovalResumeService on ApprovalWakeupBridge & run non-blocking startup scan.
  const layerStartupAndBridge = Layer.effectDiscard(
    Effect.gen(function* () {
      const resumeService = yield* DurableApprovalResumeService.DurableApprovalResumeService;
      const bridgeOpt = yield* Effect.serviceOption(ApprovalWakeupBridge);
      if (Option.isSome(bridgeOpt)) {
        bridgeOpt.value.setDelegate(resumeService);
      }

      const factoryEnabled = yield* readEnvFlag("T3CODE_FACTORY");
      const shouldScan = options.startupResume !== false && factoryEnabled;
      if (shouldScan) {
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const bootTime = yield* Clock.currentTimeMillis;
        const resumeRemote = (yield* readEnvFlag("T3CODE_FACTORY_EXECUTION_ENABLED"))
          ? yield* makeRemoteResume(bootTime)
          : Effect.void;
        const reconcile = dispatcher.reconcileDispatches().pipe(
          Effect.andThen(resumeRemote),
          Effect.catchCause(() =>
            Effect.logWarning("factory.execution.reconcile-failed", {
              action: "Check the provider receipts and pending budget debits before retrying.",
            }),
          ),
        );
        const report = ExecutionLedgerStore.readUnresolvedDispatches(bootTime).pipe(
          Effect.flatMap((sample) =>
            sample.length
              ? Effect.logWarning("factory.execution.unresolved-dispatches", {
                  sample,
                  action:
                    "Check the original provider turns and budget ledger before resubmitting. Legacy turns need manual reconciliation.",
                })
              : Effect.void,
          ),
          Effect.catchCause(() => Effect.logWarning("factory.execution.dispatch-report-failed")),
        );
        const intervalMs = options.wakeupDrainIntervalMs ?? 5_000;
        if (options.githubPrTransport || (yield* readEnvFlag("T3CODE_FACTORY_GITHUB_PR_ENABLED"))) {
          const review = yield* makePrReviewScan(options.executionRpc?.resolveProjectWorkspace);
          yield* Effect.forkScoped(
            intervalMs > 0 ? Effect.repeat(review, Schedule.spaced(Duration.minutes(1))) : review,
          );
        }
        yield* Effect.forkScoped(
          reconcile.pipe(
            Effect.andThen(report),
            Effect.andThen(
              intervalMs > 0
                ? Effect.forever(
                    Effect.sleep(Duration.millis(intervalMs)).pipe(Effect.andThen(reconcile)),
                  )
                : Effect.void,
            ),
          ),
        );
        const drain = resumeService.processPendingWakeups({ claimerId: "approval-drainer" }).pipe(
          Effect.flatMap((outcomes) =>
            Effect.forEach(
              outcomes,
              (outcome) =>
                outcome.status === "failed"
                  ? Effect.logWarning("factory.execution.approval-resume-failed", {
                      wakeupId: outcome.wakeupId,
                      interpretedRunId: outcome.interpretedRunId,
                      action: outcome.errorMessage,
                    })
                  : Effect.void,
              { discard: true },
            ),
          ),
          Effect.catchCause(() =>
            Effect.logWarning("factory.execution.approval-drain-failed", {
              action:
                "Check execution ledger availability and pending approvals before resuming work.",
            }),
          ),
        );
        yield* Effect.forkScoped(
          intervalMs > 0
            ? Effect.repeat(drain, Schedule.spaced(Duration.millis(intervalMs)))
            : drain,
        );
      }
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerApprovalResume,
        layerMeteredDispatcher,
        forwardAmbientApprovalBridge,
        layerLedger,
        layerPrDelivery,
      ),
    ),
  );

  return Layer.mergeAll(
    layerLedger,
    layerWorktree,
    layerTrustedScript,
    layerArtifactFinalizer,
    layerApprovalResume,
    layerPrDelivery,
    layerRevert,
    layerMeteredDispatcher,
    layerRpc,
    layerGateway,
    layerStartupAndBridge,
    WorkspaceCleanup.layer.pipe(Layer.provide(Layer.mergeAll(layerLedger, layerWorktree))),
  );
};

export const layer = layerWith();

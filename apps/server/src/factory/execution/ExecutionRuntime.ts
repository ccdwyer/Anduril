import { candidateReviews } from "./ReviewOutcome.ts";
import { rerunCheck, sweepPausedChecks } from "../distributed/CheckRerun.ts";
import { readPausedCheck } from "../distributed/PausedChecks.ts";
import { QueueClient } from "../distributed/QueueClient.ts";
import { recoverLocalDeliveries } from "./LocalDelivery.ts";
import { FeatureApprovalGateLive } from "../features/FeatureChildProof.ts";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  FactoryExecutionError,
  type FactoryExecutionDeliverMergedPrInput,
  type FactoryExecutionGetCorrelationResult,
} from "@t3tools/contracts/factoryExecution";

import * as Clock from "effect/Clock";

import * as Config from "effect/Config";

import * as Duration from "effect/Duration";

import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";

import * as Option from "effect/Option";

import * as Schedule from "effect/Schedule";

import * as SqlClient from "effect/sql/SqlClient";

import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";

import { DecisionReadPort } from "../evidence/decisions/DecisionReadPort.ts";

import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";

import { candidateReverify } from "../evidence/candidateReverify.ts";

import { LeasePort } from "../fleet/leases/LeasePort.ts";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";

import { TrustedActionRegistryPort } from "../authoring/registry/TrustedActionRegistryPort.ts";

import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";

import type { ReadOnlyRecoveryGuardPort } from "../ops/backup/ReadOnlyRecoveryGuardPort.ts";

import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";

import * as ApplicationRevertService from "./ApplicationRevertService.ts";

import * as BoundedArtifactFinalizer from "./BoundedArtifactFinalizer.ts";

import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";

import * as ExecutionLedgerStore from "./ExecutionLedgerStore.ts";

import * as CandidateRerun from "../verification/CandidateRerun.ts";
import * as VerifyHead from "../verification/VerifyHead.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { ServerConfig } from "../../config.ts";
import { SourceControlProviderRegistry } from "../../sourceControl/SourceControlProviderRegistry.ts";

import { FactoryCoordinator } from "../FactoryCoordinator.ts";

import { makePrReviewScan } from "./GitHubPrReviewWorker.ts";

import { makeRemoteResume } from "./RemoteResume.ts";

import { readRunTrace } from "./RunTrace.ts";

import { readProjectJudgment } from "./ProjectJudgment.ts";
import { readChecks, retryCheck } from "../verification/ProjectChecks.ts";
import * as ExecutionRpc from "./ExecutionRpc.ts";

import * as FactoryTrustedScriptExecutor from "./FactoryTrustedScriptExecutor.ts";

import * as GitHubPrDeliveryService from "./GitHubPrDeliveryService.ts";

import { localUndoView, movedLocalBase } from "./LocalDelivery.ts";
import { resolveServerProjectWorkspaceBinding } from "./ProjectWorkspaceBinding.ts";

import * as ProviderMeteredDispatcher from "./ProviderMeteredDispatcher.ts";
import { readBuildsPin } from "./BuildsSwitch.ts";

import * as WorkspaceCleanup from "./WorkspaceCleanup.ts";

import * as WorktreeSessionCoordinator from "./WorktreeSessionCoordinator.ts";

const readEnvFlag = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map((opt) => Option.getOrUndefined(opt) === "1"),
    Effect.orElseSucceed(() => false),
  );

export type { ExecutionRpcSession } from "./ExecutionRpcGateway.ts";
export {
  ApprovalWakeupBridge,
  ExecutionRpcGateway,
  layerRpcStub,
  makeApprovalWakeupBridgeLayer,
} from "./ExecutionRpcGateway.ts";
import {
  ApprovalWakeupBridge,
  ExecutionRpcGateway,
  mapExecutionRpcError,
} from "./ExecutionRpcGateway.ts";
export { makeLiveAgentTurnTransportLayer } from "./AgentTurnTransport.ts";
import { makeLiveAgentTurnTransportLayer } from "./AgentTurnTransport.ts";
export { makeLiveGitHubPrTransport } from "./LiveGitHubPrTransport.ts";
import {
  makeFailClosedGitHubPrTransport,
  makeLiveGitHubPrTransport,
} from "./LiveGitHubPrTransport.ts";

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
    Layer.provide(
      Layer.mergeAll(
        FeatureApprovalGateLive.pipe(Layer.provide(layerLedger)),
        layerLedger,
        layerGitHubTransport,
      ),
    ),
  );

  const layerRevert = ApplicationRevertService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerLedger, layerGitHubTransport)),
  );

  const layerMeteredDispatcher =
    options.meteredDispatcher !== undefined || options.agentTurnTransport !== undefined
      ? ProviderMeteredDispatcher.layerWithState(options.meteredDispatcher).pipe(
          Layer.provide(Layer.mergeAll(layerLedger, layerAgentTransport)),
        )
      : Layer.unwrap(
          Effect.serviceOption(ProviderMeteredDispatcher.ProviderMeteredDispatcher).pipe(
            Effect.map((opt) =>
              Option.isSome(opt)
                ? Layer.succeed(ProviderMeteredDispatcher.ProviderMeteredDispatcher, opt.value)
                : ProviderMeteredDispatcher.layerWithState().pipe(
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
      const resumeService = yield* DurableApprovalResumeService.DurableApprovalResumeService;
      const constructedQueue = yield* Effect.serviceOption(QueueClient);
      const verdictStore = yield* VerdictPort;
      const artifactStore = yield* ArtifactStorePort;
      const projectRolesOpt = yield* Effect.serviceOption(ProjectRolePort);
      const workerRegistryOpt = yield* Effect.serviceOption(WorkerRegistryPort);
      const sourceControlOpt = yield* Effect.serviceOption(SourceControlProviderRegistry);
      const serverConfigOpt = yield* Effect.serviceOption(ServerConfig);
      const verifyHeadUnavailable = new FactoryExecutionError({
        reason: "execution_failed",
        message: "Verifying a head needs Factory's project roles and workers on this server.",
      });
      // Every verification of a head shares one path, whoever asked for it.
      const runVerifyHead = Effect.fn("ExecutionRpcGateway.runVerifyHead")(function* <A>(
        effect: Effect.Effect<
          A,
          VerifyHead.VerifyHeadError | FactoryExecutionError,
          | SqlClient.SqlClient
          | ExecutionLedgerStore.ExecutionLedgerStore
          | FactoryCoordinator
          | VerdictPort
          | ProjectRolePort
          | WorkerRegistryPort
        >,
      ) {
        if (Option.isNone(projectRolesOpt) || Option.isNone(workerRegistryOpt))
          return yield* verifyHeadUnavailable;
        // The service reads these two optionally; give it the server's when it has them.
        const withSourceControl = Option.match(sourceControlOpt, {
          onNone: () => effect,
          onSome: (registry) =>
            Effect.provideService(effect, SourceControlProviderRegistry, registry),
        });
        const withConfig = Option.match(serverConfigOpt, {
          onNone: () => withSourceControl,
          onSome: (config) => Effect.provideService(withSourceControl, ServerConfig, config),
        });
        return yield* withConfig.pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provideService(ExecutionLedgerStore.ExecutionLedgerStore, ledgerStore),
          Effect.provideService(FactoryCoordinator, coordinator),
          Effect.provideService(VerdictPort, verdictStore),
          Effect.provideService(ProjectRolePort, projectRolesOpt.value),
          Effect.provideService(WorkerRegistryPort, workerRegistryOpt.value),
          Effect.mapError((err) =>
            err._tag === "FactoryExecutionError"
              ? err
              : new FactoryExecutionError({
                  reason:
                    err.reason === "not_found"
                      ? "not_found"
                      : err.reason === "invalid_input" || err.reason === "conflict"
                        ? "invalid_input"
                        : err.reason === "unavailable"
                          ? "eligibility_failed"
                          : "execution_failed",
                  message: err.message,
                }),
          ),
        );
      });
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
            .pipe(
              Effect.flatMap((result) =>
                Effect.gen(function* () {
                  const view = withPrHost(result);
                  if (!result.correlation.localDelivery) return view;
                  const localUndo = yield* localUndoView(sql, result.correlation);
                  return { ...view, localUndo };
                }),
              ),
              Effect.mapError(mapExecutionRpcError),
            ),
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
              .pipe(
                Effect.mapError(mapExecutionRpcError),
                Effect.flatMap((result) =>
                  Effect.all([
                    readChecks(sql, result.manifest.candidateId),
                    readProjectJudgment(sql, result.manifest),
                    candidateReviews(sql, result.manifest),
                    result.checkoutFolder === undefined && result.verification?.status !== "stale"
                      ? Effect.undefined
                      : movedLocalBase(
                          sql,
                          result.manifest.projectId,
                          result.manifest.candidateId,
                        ).pipe(Effect.orElseSucceed(() => undefined)),
                  ]).pipe(
                    Effect.map(([projectChecks, projectJudgment, reviews, movedBase]) => {
                      if (
                        result.verification?.status === "project_checks_passed" &&
                        !projectJudgment?.passed
                      )
                        return {
                          manifest: result.manifest,
                          projectChecks,
                          ...reviews,
                          verification: {
                            status: "stale" as const,
                            detail: "The project check results no longer match this build.",
                          },
                        };
                      return {
                        ...result,
                        ...(movedBase ? { movedBase } : {}),
                        projectChecks,
                        ...reviews,
                        // Before its page check has passed, a website has nothing for a person to judge.
                        ...(projectJudgment && (projectJudgment.passed || !projectJudgment.look)
                          ? { projectJudgment }
                          : {}),
                      };
                    }),
                  ),
                ),
              ),
        ),
        retryProjectCheck: Effect.fn("ExecutionRpcGateway.retryProjectCheck")(
          function* (input, session) {
            yield* rpc
              .authorizeCandidateRerun({ ...input, ownerOnly: true }, session)
              .pipe(Effect.mapError(mapExecutionRpcError));
            return yield* retryCheck(sql, input.candidateId, input.script).pipe(
              Effect.map((rows) => rows.length === 1),
              Effect.orElseSucceed(() => false),
            );
          },
        ),
        rerunWorkerCheck: Effect.fn("ExecutionRpcGateway.rerunWorkerCheck")(
          function* (input, session) {
            const failed = new FactoryExecutionError({
              reason: "execution_failed",
              message: "Could not run the check again. Try again in a moment.",
            });
            const check = yield* readPausedCheck(sql, input.runId, input.nodeId).pipe(
              Effect.mapError(() => failed),
            );
            if (!check)
              return yield* new FactoryExecutionError({
                reason: "not_found",
                message: "This check is not waiting to run again.",
              });
            const { project_id: projectId, request_id: requestId } = check;
            yield* rpc
              .authorizeCheckRerun({ projectId, requestId }, session)
              .pipe(Effect.mapError(mapExecutionRpcError));
            const queue = Option.getOrElse(
              Option.orElse(yield* Effect.serviceOption(QueueClient), () => constructedQueue),
              () => sql,
            );
            const result = yield* rerunCheck(
              { sql, queue, ledger: ledgerStore },
              check,
              input.presses,
            ).pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning("factory.execution.check-rerun-failed", { cause }),
              ),
              Effect.mapError(() => failed),
            );
            if (result.refused === undefined) {
              yield* coordinator.notifyProjectChange(ProjectId.make(projectId));
              yield* Effect.forkDetach(
                resumeService
                  .processPendingWakeups({ projectId, claimerId: "check-rerun", limit: 10 })
                  .pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("factory.execution.check-rerun-drain-failed", { cause }),
                    ),
                  ),
              );
            }
            return result;
          },
        ),
        addLocal: Effect.fn("ExecutionRpcGateway.addLocal")((input, session) =>
          rpc
            .addLocal(
              {
                ...deliveryInput(input),
                ...(input.undoPaths ? { undoPaths: input.undoPaths } : {}),
              },
              session,
            )
            .pipe(
              Effect.tap(({ correlation }) =>
                coordinator.notifyStatusChange(FactoryRequestId.make(correlation.requestId)),
              ),
              Effect.map(withPrHost),
              Effect.mapError(mapExecutionRpcError),
            ),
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
        verifyHead: Effect.fn("ExecutionRpcGateway.verifyHead")(function* (input, session) {
          const { actorId } = yield* rpc
            .authorizeVerifyHead(input, session)
            .pipe(Effect.mapError(mapExecutionRpcError));
          return yield* runVerifyHead(
            VerifyHead.startVerifyHead({ ...input, requestedBy: actorId, requestedVia: "rpc" }),
          );
        }),
        getVerifyHead: Effect.fn("ExecutionRpcGateway.getVerifyHead")(function* (input, session) {
          yield* rpc
            .authorizeVerifyHeadRead(input, session)
            .pipe(Effect.mapError(mapExecutionRpcError));
          return yield* runVerifyHead(VerifyHead.readVerifyHead(input.verificationId));
        }),
        verifyHeadForOwner: Effect.fn("ExecutionRpcGateway.verifyHeadForOwner")((input) =>
          runVerifyHead(VerifyHead.startVerifyHead({ ...input, requestedVia: "mcp" })),
        ),
        getVerifyHeadForOwner: Effect.fn("ExecutionRpcGateway.getVerifyHeadForOwner")((input) =>
          runVerifyHead(VerifyHead.readVerifyHead(input.verificationId)),
        ),
      });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerRpc, layerMeteredDispatcher, layerLedger, layerApprovalResume),
    ),
  );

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
        yield* recoverLocalDeliveries().pipe(
          Effect.catchCause(() => Effect.logWarning("factory.local-delivery.scan-failed")),
        );
        const dispatcher = yield* ProviderMeteredDispatcher.ProviderMeteredDispatcher;
        const bootTime = yield* Clock.currentTimeMillis;
        // Remote work already launched resumes unless the server switched builds off.
        const pin = yield* readBuildsPin;
        const resumeRemote =
          pin === "on" || pin === "unset" ? yield* makeRemoteResume(bootTime) : Effect.void;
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
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const coordinator = yield* FactoryCoordinator;
        const sweepChecks = sweepPausedChecks({ sql, ledger }).pipe(
          Effect.flatMap(({ changed, wake }) =>
            Effect.gen(function* () {
              for (const projectId of changed)
                yield* coordinator.notifyProjectChange(ProjectId.make(projectId));
              for (const projectId of wake)
                yield* resumeService.processPendingWakeups({
                  projectId,
                  claimerId: "paused-checks",
                });
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("factory.execution.paused-check-sweep-failed", { cause }),
          ),
        );
        yield* Effect.forkScoped(
          intervalMs > 0
            ? Effect.repeat(sweepChecks, Schedule.spaced(Duration.millis(intervalMs)))
            : sweepChecks,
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

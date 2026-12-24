import {
  FactoryExecutionError,
  type FactoryExecutionLocalInput,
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
  type RetryProjectCheck,
  type FactoryCheckRerunInput,
  type FactoryCheckRerunResult,
  type FactoryExecutionRerunCandidateVerificationInput,
  type FactoryExecutionRerunCandidateVerificationResult,
  type FactoryExecutionVerifyHeadInput,
  type FactoryExecutionGetVerifyHeadInput,
  type FactoryVerifyHeadRun,
} from "@t3tools/contracts/factoryExecution";

import * as Context from "effect/Context";

import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";

import * as DurableApprovalResumeService from "./DurableApprovalResumeService.ts";

import * as ExecutionRpc from "./ExecutionRpc.ts";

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
    readonly addLocal: (
      input: FactoryExecutionLocalInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionGetCorrelationResult, FactoryExecutionError>;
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
    readonly retryProjectCheck: (
      input: RetryProjectCheck,
      session: ExecutionRpcSession,
    ) => Effect.Effect<boolean, FactoryExecutionError>;
    readonly rerunWorkerCheck: (
      input: FactoryCheckRerunInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryCheckRerunResult, FactoryExecutionError>;
    readonly rerunCandidateVerification: (
      input: FactoryExecutionRerunCandidateVerificationInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryExecutionRerunCandidateVerificationResult, FactoryExecutionError>;
    readonly verifyHead: (
      input: FactoryExecutionVerifyHeadInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryVerifyHeadRun, FactoryExecutionError>;
    readonly getVerifyHead: (
      input: FactoryExecutionGetVerifyHeadInput,
      session: ExecutionRpcSession,
    ) => Effect.Effect<FactoryVerifyHeadRun, FactoryExecutionError>;
    /**
     * For an MCP caller with this environment's broadest access, which no project principal
     * stands for: the MCP tool checks that access and names the caller as `requestedBy`.
     */
    readonly verifyHeadForOwner: (
      input: FactoryExecutionVerifyHeadInput & { readonly requestedBy: string },
    ) => Effect.Effect<FactoryVerifyHeadRun, FactoryExecutionError>;
    readonly getVerifyHeadForOwner: (
      input: FactoryExecutionGetVerifyHeadInput,
    ) => Effect.Effect<FactoryVerifyHeadRun, FactoryExecutionError>;
  }
>()("t3/factory/execution/ExecutionRpcGateway") {}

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
>()("t3/factory/execution/ExecutionRpcGateway/ApprovalWakeupBridge") {}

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
    addLocal: Effect.fn("ExecutionRpcGateway.addLocal")(() =>
      unimplementedExecutionRpc("factory.execution.addLocal"),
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
    retryProjectCheck: Effect.fn("ExecutionRpcGateway.retryProjectCheck")(() =>
      unimplementedExecutionRpc("factory.execution.retryProjectCheck"),
    ),
    rerunWorkerCheck: Effect.fn("ExecutionRpcGateway.rerunWorkerCheck")(() =>
      unimplementedExecutionRpc("factory.execution.rerunWorkerCheck"),
    ),
    rerunCandidateVerification: Effect.fn("ExecutionRpcGateway.rerunCandidateVerification")(() =>
      unimplementedExecutionRpc("factory.execution.rerunCandidateVerification"),
    ),
    verifyHead: Effect.fn("ExecutionRpcGateway.verifyHead")(() =>
      unimplementedExecutionRpc("factory.execution.verifyHead"),
    ),
    getVerifyHead: Effect.fn("ExecutionRpcGateway.getVerifyHead")(() =>
      unimplementedExecutionRpc("factory.execution.getVerifyHead"),
    ),
    verifyHeadForOwner: Effect.fn("ExecutionRpcGateway.verifyHeadForOwner")(() =>
      unimplementedExecutionRpc("factory.execution.verifyHead"),
    ),
    getVerifyHeadForOwner: Effect.fn("ExecutionRpcGateway.getVerifyHeadForOwner")(() =>
      unimplementedExecutionRpc("factory.execution.getVerifyHead"),
    ),
  }),
);

export const mapExecutionRpcError = (err: ExecutionRpc.ExecutionRpcError): FactoryExecutionError =>
  new FactoryExecutionError({
    reason: err.reason,
    message: err.message,
    ...(err.revertCheck ? { revertCheck: err.revertCheck } : {}),
    ...(err.githubIssue ? { githubIssue: err.githubIssue } : {}),
    ...(err.reviewRequirement ? { reviewRequirement: err.reviewRequirement } : {}),
  });

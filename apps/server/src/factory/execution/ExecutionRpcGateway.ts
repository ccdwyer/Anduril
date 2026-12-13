import {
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
} from "@t3tools/contracts";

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

export const mapExecutionRpcError = (err: ExecutionRpc.ExecutionRpcError): FactoryExecutionError =>
  new FactoryExecutionError({
    reason: err.reason,
    message: err.message,
    ...(err.revertCheck ? { revertCheck: err.revertCheck } : {}),
    ...(err.reviewRequirement ? { reviewRequirement: err.reviewRequirement } : {}),
  });

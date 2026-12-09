// @effect-diagnostics-next-line nodeBuiltinImport:off -- Deterministic SHA-256 fallback digest when candidateContentSha256 is omitted on startCanary.
import * as NodeCrypto from "node:crypto";

import {
  FactoryImprovementError,
  type ProjectId,
  type Sha256Hex,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { CanaryVersionOverridePort } from "../../f/ports/CanaryVersionOverridePort.ts";
import { DataSplitPort } from "../../f/ports/DataSplitPort.ts";
import type { FRpcGateway, FRpcSession } from "../../f/ports/FGateways.ts";
import { FailureMiningPort } from "../../f/ports/FailureMiningPort.ts";
import { OfflineEvalPort } from "../../f/ports/OfflineEvalPort.ts";
import { OutcomeReportPort } from "../../f/ports/OutcomeReportPort.ts";
import { ProposalStorePort } from "../../f/ports/ProposalStorePort.ts";

export type ImprovementRpcShape = Pick<
  FRpcGateway["Service"],
  | "listFailureClusters"
  | "getClusterRuns"
  | "createDataSplit"
  | "createProposal"
  | "runOfflineEval"
  | "recordOwnerDecision"
  | "startCanary"
  | "rollbackCanary"
  | "getOutcomeReport"
>;

const serializeJsonDeterministic = (value: Schema.Json): string => {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeJsonDeterministic(item)).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${k}:${serializeJsonDeterministic(v)}`).join(",")}}`;
};

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const resolveActorId = Effect.fn("ImprovementRpc.resolveActorId")(function* (
  session: FRpcSession,
  projectId: ProjectId,
) {
  if (session.subject === MCP_CLIENT_SUBJECT) {
    return yield* new FactoryImprovementError({
      reason: "not_permitted",
      projectId,
      message: "MCP client tokens cannot access factory improvement governance endpoints.",
    });
  }
  const trimmed = session.subject.trim();
  if (trimmed.length === 0) {
    return yield* new FactoryImprovementError({
      reason: "not_permitted",
      projectId,
      message: "Authenticated session subject must be non-empty.",
    });
  }
  return SteeringAuthorId.make(trimmed);
});

/**
 * Milestone F Builder 3 WS RPC handler service for all 9 `factory.improvement.*` methods of
 * `FRpcGateway`, depending strictly on the 6 Wave 0 improvement ports for clean Wave 2 composition.
 */
export class ImprovementRpc extends Context.Service<ImprovementRpc, ImprovementRpcShape>()(
  "t3/factory/improvement/outcomes/ImprovementRpc",
) {}

export const makeImprovementRpcHandlers = Effect.gen(function* () {
  const failureMining = yield* FailureMiningPort;
  const dataSplit = yield* DataSplitPort;
  const proposalStore = yield* ProposalStorePort;
  const offlineEval = yield* OfflineEvalPort;
  const canaryOverride = yield* CanaryVersionOverridePort;
  const outcomeReport = yield* OutcomeReportPort;

  const listFailureClusters: ImprovementRpcShape["listFailureClusters"] = Effect.fn(
    "ImprovementRpc.listFailureClusters",
  )(function* (input, session) {
    yield* resolveActorId(session, input.projectId);
    const clusters = yield* failureMining.listClusters({
      projectId: input.projectId,
      ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    return { clusters: [...clusters] };
  });

  const getClusterRuns: ImprovementRpcShape["getClusterRuns"] = Effect.fn(
    "ImprovementRpc.getClusterRuns",
  )(function* (input, session) {
    yield* resolveActorId(session, input.projectId);
    const result = yield* failureMining.getClusterRuns(input.projectId, input.clusterId);
    return {
      cluster: result.cluster,
      runs: [...result.runs],
    };
  });

  const createDataSplit: ImprovementRpcShape["createDataSplit"] = Effect.fn(
    "ImprovementRpc.createDataSplit",
  )(function* (input, session) {
    yield* resolveActorId(session, input.projectId);
    const manifest = yield* dataSplit.createDisjointSplit({
      projectId: input.projectId,
      proposalFormationRunIds: input.proposalFormationRunIds,
      ...(input.proposalFormationFixtureIds !== undefined
        ? { proposalFormationFixtureIds: input.proposalFormationFixtureIds }
        : {}),
      heldOutEvalRunIds: input.heldOutEvalRunIds,
      ...(input.heldOutEvalFixtureIds !== undefined
        ? { heldOutEvalFixtureIds: input.heldOutEvalFixtureIds }
        : {}),
      canaryProjectIds: input.canaryProjectIds,
    });
    return { manifest };
  });

  const createProposal: ImprovementRpcShape["createProposal"] = Effect.fn(
    "ImprovementRpc.createProposal",
  )(function* (input, session) {
    const actorId = yield* resolveActorId(session, input.projectId);
    const proposal = yield* proposalStore.createProposal({
      projectId: input.projectId,
      clusterId: input.clusterId,
      splitManifestId: input.splitManifestId,
      targetKind: input.targetKind,
      targetRef: input.targetRef,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      candidatePatchJson: input.candidatePatchJson,
      sourceRunIds: input.sourceRunIds,
      requestedScope: input.requestedScope,
      createdBy: actorId,
    });
    return { proposal };
  });

  const runOfflineEval: ImprovementRpcShape["runOfflineEval"] = Effect.fn(
    "ImprovementRpc.runOfflineEval",
  )(function* (input, session) {
    yield* resolveActorId(session, input.projectId);
    const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
    if (Option.isNone(proposalOpt) || proposalOpt.value.projectId !== input.projectId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
      });
    }
    const report = yield* offlineEval.evaluateProposal({
      proposalId: input.proposalId,
      ...(input.minRequiredCases !== undefined ? { minRequiredCases: input.minRequiredCases } : {}),
    });
    return { report };
  });

  const recordOwnerDecision: ImprovementRpcShape["recordOwnerDecision"] = Effect.fn(
    "ImprovementRpc.recordOwnerDecision",
  )(function* (input, session) {
    const ownerId = yield* resolveActorId(session, input.projectId);
    const ownerDecision = yield* canaryOverride.recordOwnerDecision({
      projectId: input.projectId,
      proposalId: input.proposalId,
      evalId: input.evalId,
      ownerId,
      decision: input.decision,
      allowedScope: input.allowedScope,
      rationale: input.rationale,
    });
    return { ownerDecision };
  });

  const startCanary: ImprovementRpcShape["startCanary"] = Effect.fn("ImprovementRpc.startCanary")(
    function* (input, session) {
      const actorId = yield* resolveActorId(session, input.projectId);
      const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
      if (Option.isNone(proposalOpt) || proposalOpt.value.projectId !== input.projectId) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
        });
      }
      const proposal = proposalOpt.value;
      const candidateVersion = input.candidateVersion ?? input.rollbackPointer.previousVersion + 1;
      const candidateContentSha256 =
        input.candidateContentSha256 ??
        proposal.sanitizationDigestSha256 ??
        sha256Hex(serializeJsonDeterministic(proposal.candidatePatchJson));

      const rollout = yield* canaryOverride.startCanary({
        projectId: input.projectId,
        proposalId: input.proposalId,
        canaryProjectId: input.canaryProjectId,
        rollbackPointer: input.rollbackPointer,
        candidateVersion,
        candidateContentSha256,
        actorId,
      });
      return { rollout };
    },
  );

  const rollbackCanary: ImprovementRpcShape["rollbackCanary"] = Effect.fn(
    "ImprovementRpc.rollbackCanary",
  )(function* (input, session) {
    const actorId = yield* resolveActorId(session, input.projectId);
    const rollout = yield* canaryOverride.rollback(input.rolloutId, input.reason, actorId);
    return { rollout };
  });

  const getOutcomeReport: ImprovementRpcShape["getOutcomeReport"] = Effect.fn(
    "ImprovementRpc.getOutcomeReport",
  )(function* (input, session) {
    yield* resolveActorId(session, input.projectId);
    const proposalOpt = yield* proposalStore.getProposal(input.proposalId);
    if (Option.isNone(proposalOpt) || proposalOpt.value.projectId !== input.projectId) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId: input.projectId,
        message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
      });
    }
    const existingOpt = yield* outcomeReport.getReportByRollout(input.proposalId, input.rolloutId);
    if (Option.isSome(existingOpt)) {
      return { report: existingOpt.value };
    }
    const report = yield* outcomeReport.generateReport({
      proposalId: input.proposalId,
      rolloutId: input.rolloutId,
    });
    return { report };
  });

  return ImprovementRpc.of({
    listFailureClusters,
    getClusterRuns,
    createDataSplit,
    createProposal,
    runOfflineEval,
    recordOwnerDecision,
    startCanary,
    rollbackCanary,
    getOutcomeReport,
  });
});

export const layer: Layer.Layer<
  ImprovementRpc,
  never,
  | FailureMiningPort
  | DataSplitPort
  | ProposalStorePort
  | OfflineEvalPort
  | CanaryVersionOverridePort
  | OutcomeReportPort
> = Layer.effect(ImprovementRpc, makeImprovementRpcHandlers);

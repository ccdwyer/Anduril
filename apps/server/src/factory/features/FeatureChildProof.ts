import * as SqlClient from "effect/sql/SqlClient";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { checkCandidateProof } from "../evidence/checkCandidateProof.ts";
import { candidateVerifierSettings } from "../plugins/host/CandidateVerifierPresets.ts";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { isCurrentCandidate } from "../verification/CandidateRerun.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import {
  ExecutionLedgerStore,
  isExecutionStopped,
  type ExecutionCorrelationRecord,
} from "../execution/ExecutionLedgerStore.ts";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import {
  approvalGateLayer,
  FeatureChildProofPort,
  FeatureSchedulerError,
  type ParentProof,
} from "./FeatureScheduler.ts";

/**
 * The scheduler keeps the run the starter returned; C2 records that as the correlation's outer run
 * and records the child's builds under the interpreted run it creates. undefined: the request now
 * belongs to another run. null: this run has no interpreted run yet.
 */
const buildRunOfCorrelation = (corr: ExecutionCorrelationRecord, runId: string) => {
  const startedHere =
    corr.outerRunId === runId || (corr.outerRunId === null && corr.interpretedRunId === runId);
  return startedHere ? corr.interpretedRunId : undefined;
};

/** The run a child's builds are recorded under, for the run the scheduler started; null if none. */
const buildRunOfChild = Effect.fn("FeatureChildProof.buildRunOf")(
  function* (
    ledger: ExecutionLedgerStore["Service"],
    child: { readonly projectId: string; readonly requestId: string; readonly runId: string },
  ) {
    const corr = Option.getOrUndefined(yield* ledger.getCorrelationByRequest(child.requestId));
    if (!corr || corr.projectId !== child.projectId) return null;
    return buildRunOfCorrelation(corr, child.runId) ?? null;
  },
  Effect.mapError(
    (error) => new FeatureSchedulerError({ reason: "store", message: error.message }),
  ),
);

interface ProofSources {
  readonly sql?: SqlClient.SqlClient;
  readonly artifacts?: ArtifactStorePort["Service"];
  readonly ledger: ExecutionLedgerStore["Service"];
  readonly coordinator: FactoryCoordinator["Service"];
  readonly verdicts: VerdictPort["Service"];
}

/**
 * What a scheduled child's run has proved, read from the same records the approval gate reads.
 * Only the current candidate of that exact run, verified for the current request version with no
 * waived criteria, is "verified". A waiver a person granted on a child does not carry to its dependents.
 */
export const proofOfChild = Effect.fn("FeatureChildProof.proofOf")(
  function* (
    sources: ProofSources,
    child: { readonly projectId: string; readonly requestId: string; readonly runId: string },
  ) {
    const { ledger, coordinator, verdicts } = sources;
    const proof = (
      state: Exclude<ParentProof["state"], "verified">,
      detail: string,
    ): ParentProof => ({
      state,
      detail,
    });
    const corr = Option.getOrUndefined(yield* ledger.getCorrelationByRequest(child.requestId));
    if (!corr) return proof("pending", "This child has not recorded a build yet.");
    if (corr.projectId !== child.projectId)
      return proof("unverified", "This child's build belongs to another project.");
    const buildRun = buildRunOfCorrelation(corr, child.runId);
    if (buildRun === undefined) return proof("superseded", "A different run now owns this child.");
    if (isExecutionStopped(corr.status))
      return proof("stopped", `This child's run is ${corr.status}.`);
    if (corr.status === "merged")
      return {
        state: "unverified",
        detail: "This child was merged on GitHub on its own, outside the feature.",
        mergedEarly: true,
      } satisfies ParentProof;
    if (buildRun === null)
      return proof("pending", "This child's run has not started building yet.");

    const candidate = Option.getOrUndefined(
      yield* ledger.getLatestCandidateManifest(corr.correlationId),
    );
    if (!candidate) return proof("pending", "This child has not recorded a build yet.");
    if (candidate.runId !== buildRun)
      return proof("superseded", "The child's latest build came from a different run.");
    if (candidate.status !== "committed")
      return proof("pending", "The child's latest build is still being recorded.");
    const revision = yield* coordinator.currentIntentRevision(
      FactoryRequestId.make(child.requestId),
    );
    if (!(yield* isCurrentCandidate(ledger, coordinator, candidate, revision)))
      return proof("superseded", "The child's build is no longer its current build.");

    const job = yield* ledger.getCandidateVerification(candidate.candidateId);
    switch (job?.status) {
      case "verified":
        break;
      case "failed":
      case "blocked":
        break;
      case "superseded":
        return proof("superseded", "The child's build was replaced before it was verified.");
      default:
        return proof("pending", "The child's build has not been verified yet.");
    }
    if (job.intentRevision !== revision)
      return proof(
        "unverified",
        "The child's build was verified for an earlier version of its ticket.",
      );

    const evaluation = yield* verdicts.evaluateRun({
      requestId: FactoryRequestId.make(child.requestId),
      runId: FactoryRunId.make(buildRun),
      expectedIntentRevision: revision,
      expectedHeadRevision: candidate.headSha,
      expectedBuildId: candidate.buildId,
      disallowExceptions: true,
    });
    const current = evaluation.verdicts.filter(
      (v) =>
        v.valid &&
        v.invalidatedAtMs === null &&
        v.attemptId === candidate.attemptId &&
        v.buildId === candidate.buildId &&
        v.headRevision === candidate.headSha &&
        v.intentRevision === revision,
    );
    if (job.status !== "verified")
      return {
        state: "unverified",
        verificationFailed: true,
        candidateId: candidate.candidateId,
        verdicts: current,
        detail: job.detail ?? `Verification ${job.status}.`,
      } as const;
    if (!evaluation.acceptance.accepted)
      return evaluation.accounting.excepted > 0
        ? proof("waived", "The child passed only because some criteria were waived.")
        : proof("unverified", "The child's verdicts no longer accept its build.");
    if (child.requestId.startsWith("freq:")) {
      if (!sources.sql) return yield* unavailable;
      const [managed] = yield* sources.sql`SELECT 1 FROM factory_feature_runs f
        JOIN factory_feature_children t ON t.feature_id=f.feature_id
        WHERE t.request_id=${child.requestId} AND f.project_id=${child.projectId}`;
      if (managed) {
        if (!sources.artifacts || !corr.pmActorId) return yield* unavailable;
        const checked = yield* checkCandidateProof(
          candidate,
          {
            viewerActorId: SteeringAuthorId.make(corr.pmActorId),
            expectedIntentRevision: revision,
            disallowExceptions: true,
          },
          verdicts,
          sources.artifacts,
        );
        const settings = yield* candidateVerifierSettings(
          sources.sql,
          child.projectId,
          candidate.candidateId,
          checked.platforms,
        );
        if (checked.blockingReasons.length || settings.changed || settings.off.length)
          return proof("unverified", "Verify this ticket again. Its evidence or settings changed.");
      }
    }
    return {
      state: "verified",
      ...(current.length ? { verdicts: current } : {}),
      runId: child.runId,
      candidateId: candidate.candidateId,
      headSha: candidate.headSha,
    } satisfies ParentProof as ParentProof;
  },
  Effect.mapError(
    (error) => new FeatureSchedulerError({ reason: "store", message: error.message }),
  ),
);

const unavailable = new FeatureSchedulerError({
  reason: "store",
  message: "Build records are unavailable here, so no feature child counts as verified.",
});

/**
 * The production proof port requires the database and artifact reader. Approval-only contexts may lack other sources;
 * a missing one is an error, which keeps every dependent waiting and every feature build refused.
 */
export const FeatureChildProofLive = Layer.effect(
  FeatureChildProofPort,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const artifacts = yield* ArtifactStorePort;
    const ledger = yield* Effect.serviceOption(ExecutionLedgerStore);
    const coordinator = yield* Effect.serviceOption(FactoryCoordinator);
    const verdicts = yield* Effect.serviceOption(VerdictPort);
    return {
      proofOf: Effect.fn("FeatureChildProofPort.proofOf")(function* (child) {
        if (Option.isNone(ledger) || Option.isNone(coordinator) || Option.isNone(verdicts))
          return yield* unavailable;
        return yield* proofOfChild(
          {
            sql,
            artifacts,
            ledger: ledger.value,
            coordinator: coordinator.value,
            verdicts: verdicts.value,
          },
          child,
        );
      }),
      buildRunOf: Effect.fn("FeatureChildProofPort.buildRunOf")(function* (child) {
        if (Option.isNone(ledger)) return yield* unavailable;
        return yield* buildRunOfChild(ledger.value, child);
      }),
    };
  }),
);

/** What the approval gate mounts: feature approval over the live proof port. */
export const FeatureApprovalGateLive = approvalGateLayer.pipe(Layer.provide(FeatureChildProofLive));

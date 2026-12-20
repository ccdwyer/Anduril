import { deliverLocal, undoLocal } from "./LocalDelivery.ts";
import { GitHubPrDeliveryError } from "./GitHubPrDeliveryModel.ts";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";

import * as SqlClient from "effect/sql/SqlClient";

import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";

import { DecisionReadPort } from "../evidence/decisions/DecisionReadPort.ts";

import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";

import { FeatureApprovalGate } from "../features/FeatureScheduler.ts";

import { ReadOnlyRecoveryGuardPort } from "../ops/backup/ReadOnlyRecoveryGuardPort.ts";

import { ExecutionLedgerStore } from "./ExecutionLedgerStore.ts";

export {
  type DeliverMergedPrInput,
  type DeliverMergedPrResult,
  type EligibilityCheckResult,
  type MergeActivity,
  type PrReviewTarget,
  type RemoteMergeResult,
  type RemotePullRequestView,
  GitHubPrDeliveryError,
  GitHubPrDeliveryService,
  GitHubPrTransportError,
  GitHubPrTransportPort,
  SETTLED_DELIVERY,
  candidateMatchesExecution,
  gitHubMergeHold,
  matchesFactoryPushTarget,
  resolvePrTarget,
  resolveRepository,
  sanitizeUntrustedPrText,
  watchedPrStatuses,
} from "./GitHubPrDeliveryModel.ts";
export type { ReviewRequirement } from "./GitHubPrDeliveryModel.ts";

import { GitHubPrDeliveryService, GitHubPrTransportPort } from "./GitHubPrDeliveryModel.ts";
import { makeEligibility } from "./GitHubPrEligibility.ts";
import { makeGitHubObservations } from "./GitHubObservations.ts";
import { makePreparePr } from "./GitHubPrPrepare.ts";

const make = Effect.gen(function* () {
  const ledger = yield* ExecutionLedgerStore;
  // Absent in hosts without the collaboration store, where nothing can be settled.
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const recovery = yield* ReadOnlyRecoveryGuardPort;
  const decisions = yield* DecisionReadPort;
  const verdicts = yield* VerdictPort;
  const artifacts = yield* ArtifactStorePort;
  const transport = yield* GitHubPrTransportPort;
  const constructedFeatureGate = yield* Effect.serviceOption(FeatureApprovalGate);
  const { verifyDeliveryEligibility, assertEligible } = makeEligibility({
    ledger,
    sqlOpt,
    recovery,
    decisions,
    verdicts,
    artifacts,
    constructedFeatureGate,
  });
  const observations = makeGitHubObservations();
  const preparePr = makePreparePr({ ledger, transport, sqlOpt, observations }, assertEligible);
  return GitHubPrDeliveryService.of({
    addLocal: Effect.fn("GitHubPrDeliveryService.addLocal")((input) => {
      const unavailable = new GitHubPrDeliveryError({
        reason: "ledger_error",
        message: "Delivery is unavailable. Refresh the project and try again.",
      });
      return Option.isSome(sqlOpt)
        ? (input.undoPaths
            ? undoLocal(sqlOpt.value, ledger, recovery, input, input.undoPaths)
            : deliverLocal(sqlOpt.value, input, assertEligible("pre_merge", input))
          ).pipe(
            Effect.mapError((error) =>
              error._tag === "GitHubPrDeliveryError" ? error : unavailable,
            ),
            Effect.uninterruptible,
          )
        : Effect.fail(unavailable);
    }),
    observationFor: observations.read,
    verifyDeliveryEligibility,
    checkPr: Effect.fn("GitHubPrDeliveryService.checkPr")((input) =>
      preparePr(input, input).pipe(Effect.map((pr) => pr.correlation)),
    ),
    openPr: Effect.fn("GitHubPrDeliveryService.openPr")((input) =>
      preparePr(input).pipe(Effect.map((pr) => pr.correlation)),
    ),
    deliverMergedPr: Effect.fn("GitHubPrDeliveryService.deliverMergedPr")((input) =>
      preparePr(input).pipe(Effect.flatMap((pr) => pr.merge)),
    ),
  });
});

export const layer: Layer.Layer<
  GitHubPrDeliveryService,
  never,
  | ExecutionLedgerStore
  | DecisionReadPort
  | VerdictPort
  | ArtifactStorePort
  | GitHubPrTransportPort
  | ReadOnlyRecoveryGuardPort
> = Layer.effect(GitHubPrDeliveryService, make);

import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  FactoryRunId,
  FactoryStepId,
  type FactoryRequestId,
} from "@t3tools/contracts/factory";
import { SlotId, WorkerId } from "@t3tools/contracts/factoryFleet";
import { FactoryPreviewError } from "@t3tools/contracts/factoryPreview";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import type { PreviewPublisherService } from "./PreviewPublisherService.ts";

const isPreviewError = Schema.is(FactoryPreviewError);

const stale = () =>
  new FactoryPreviewError({
    reason: "not_accepted",
    message: "A current, independently verified candidate is required for a web preview.",
  });

export const currentVerifiedPreview = Effect.fn("CandidatePreviewTurn.currentVerifiedPreview")(
  function* (
    ledger: ExecutionLedgerStore["Service"],
    requestId: FactoryRequestId,
    runId?: string,
    // A build a person still has to look at opens as a website, and never leaves as an app.
    purpose: "preview" | "report" | "web" = "preview",
  ) {
    const corr = Option.getOrUndefined(yield* ledger.getCorrelationByRequest(requestId));
    // Legacy worker requests can have no execution record. A tracked but ineligible run must block.
    if (!corr) {
      if (runId && Option.isSome(yield* ledger.getCorrelationByInterpretedRun(runId))) return;
      return null;
    }
    if (
      corr.intentRevision === null ||
      ["cancelled", "failed", "budget_exceeded", "timed_out", "superseded"].includes(corr.status)
    )
      return;
    const manifest = Option.getOrUndefined(
      yield* ledger.getLatestCandidateManifest(corr.correlationId),
    );
    if (
      !manifest ||
      manifest.status !== "committed" ||
      manifest.projectId !== corr.projectId ||
      manifest.requestId !== requestId ||
      (corr.interpretedRunId !== null && manifest.runId !== corr.interpretedRunId)
    )
      return;
    const job = yield* ledger.getCandidateVerification(manifest.candidateId);
    if (
      (job?.status !== "verified" && !(job?.look && purpose !== "preview")) ||
      job.intentRevision !== corr.intentRevision
    )
      return;
    // A delivered build can still be reviewed. Starting or serving previews keeps the delivery fence.
    const current =
      purpose === "report" && corr.localDelivery
        ? ledger.isLocalReceiptCurrent(corr, manifest)
        : ledger.isDeliveryCurrent(corr, manifest.candidateId);
    if (!(yield* current)) return;
    return { manifest, revision: corr.intentRevision };
  },
);

/**
 * Verification releases its C1 lease. Publishing is a separate, authorized operation.
 * Acquire both fences together, and use the normal dispatcher for holds and freeze checks.
 */
export const makeVerifiedPreviewPublisher = Effect.fn("CandidatePreviewTurn.make")(function* (
  publisher: PreviewPublisherService["Service"],
) {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const ledger = Option.getOrUndefined(yield* Effect.serviceOption(ExecutionLedgerStore));
  const leases = Option.getOrUndefined(yield* Effect.serviceOption(LeasePort));
  const coordinator = Option.getOrUndefined(yield* Effect.serviceOption(FactoryCoordinator));

  return Effect.fn("CandidatePreviewTurn.publish")(function* (
    {
      requestId,
      verifiedCandidateId,
    }: { requestId: FactoryRequestId; verifiedCandidateId: string },
    roles: ProjectRolePort["Service"],
    viewerActorId: SteeringAuthorId,
    authorize: Effect.Effect<void, FactoryPreviewError>,
  ) {
    if (!sql || !ledger || !leases || !coordinator) {
      return yield* new FactoryPreviewError({
        reason: "unimplemented",
        message: "Candidate preview services unavailable.",
      });
    }

    const acquire = sql.withTransaction(
      Effect.gen(function* () {
        const projectId = Option.getOrUndefined(yield* roles.getProjectForRequest(requestId));
        const current = yield* currentVerifiedPreview(ledger, requestId, undefined, "web");
        if (
          !projectId ||
          !current ||
          current.manifest.candidateId !== verifiedCandidateId ||
          current.manifest.projectId !== projectId
        )
          return yield* stale();
        const { manifest } = current;
        const revision = yield* coordinator.currentIntentRevision(requestId);
        if (current.revision !== revision) return yield* stale();

        const stepId = FactoryStepId.make(`preview:${manifest.candidateId}`);
        const attemptId = FactoryAttemptId.make(`preview:${SecureRandom.uuidV4Unsafe()}`);
        const runId = FactoryRunId.make(manifest.runId);
        const emitterId = FactoryEmitterId.make(attemptId);
        const emitterEpoch = FactoryEmitterEpoch.make(1);
        const lease = yield* leases.acquire({
          projectId,
          requestId,
          runId,
          stepId,
          attemptId,
          workerId: WorkerId.make(manifest.workerId),
          slotId: SlotId.make(stepId),
          poolKind: "headless",
          emitterId,
          emitterEpoch,
          ttlMs: 120_000,
        });
        const leaseFence = yield* coordinator.registerAttempt({
          requestId,
          runId,
          stepId,
          attemptId,
          parentStepId: FactoryStepId.make(manifest.stepId),
          label: "Publish verified web preview",
        });
        if (lease.fenceToken !== leaseFence) return yield* stale();
        yield* coordinator.bindEmitter({ attemptId, emitterId });
        const observedAt = yield* coordinator.now;
        const { event } = yield* coordinator.openEmitterEpoch(emitterId, (epoch) => ({
          eventId: FactoryEventId.make(`preview:${SecureRandom.uuidV4Unsafe()}`),
          requestId,
          runId,
          stepId,
          attemptId,
          leaseFence,
          turnEpoch: null,
          emitterId,
          emitterEpoch: epoch,
          sourceSeq: NonNegativeInt.make(0),
          observedAt,
          replayed: false,
          kind: "liveness",
          label: "Preview worker connected",
          payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
        }));
        if (event.late || event.emitterEpoch !== emitterEpoch) return yield* stale();
        const turnEpoch = yield* coordinator.beginTurn(attemptId);
        return {
          lease,
          manifest,
          revision,
          runId,
          stepId,
          attemptId,
          fence: { leaseFence, emitterId, emitterEpoch, turnEpoch },
        };
      }),
    );

    return yield* Effect.acquireUseRelease(
      acquire,
      ({ manifest, revision, runId, stepId, attemptId, fence }) =>
        publisher.publish(
          {
            requestId,
            runId,
            stepId,
            attemptId,
            fence,
            targetKind: "web_preview",
            testedHead: TrimmedNonEmptyString.make(manifest.headSha),
            buildId: TrimmedNonEmptyString.make(manifest.buildId),
            binaryProvenance: {
              environment: "web",
              runtimeVersion: null,
              nativeFingerprint: null,
              verifiedOnBinaryId: TrimmedNonEmptyString.make(manifest.buildId),
            },
          },
          {
            authorize,
            candidateProof: {
              producerAttemptId: manifest.attemptId,
              intentRevision: revision,
              viewerActorId,
            },
          },
        ),
      ({ lease, attemptId }) =>
        Effect.all(
          [
            coordinator.endAttempt(attemptId).pipe(Effect.ignore),
            leases.release(lease).pipe(Effect.ignore),
          ],
          { discard: true },
        ),
    ).pipe(
      Effect.mapError((error) =>
        isPreviewError(error)
          ? error
          : new FactoryPreviewError({ reason: "store", message: error.message }),
      ),
    );
  });
});

import { wasRestored, detachedReason } from "../execution/RestoredCandidate.ts";
import { FactoryIntentRevision, FactoryRequestId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import {
  ExecutionLedgerStore,
  isExecutionStopped,
  type CandidateManifestRecord,
} from "../execution/ExecutionLedgerStore.ts";
import { checkCandidateProof, hasLostProof } from "../evidence/checkCandidateProof.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "../evidence/verdicts/VerdictPort.ts";
import {
  candidateVerifierSettings,
  pinCandidatePresets,
  pinnedCandidatePresets,
  verifierOffDetail,
} from "../plugins/host/CandidateVerifierPresets.ts";

// Kept apart from B2Runtime, which imports the execution runtime that serves reruns.
export const isCurrentCandidate = Effect.fn("CandidateRerun.isCurrentCandidate")(function* (
  ledger: ExecutionLedgerStore["Service"],
  coordinator: FactoryCoordinator["Service"],
  candidate: CandidateManifestRecord,
  intentRevision: FactoryIntentRevision,
) {
  const corr = Option.getOrUndefined(yield* ledger.getCorrelationByRequest(candidate.requestId));
  const latest = Option.getOrUndefined(
    yield* ledger.getLatestCandidateManifest(candidate.correlationId),
  );
  return (
    corr?.correlationId === candidate.correlationId &&
    corr.projectId === candidate.projectId &&
    !isExecutionStopped(corr.status) &&
    corr.status !== "merged" &&
    corr.intentRevision === intentRevision &&
    (!corr.interpretedRunId || corr.interpretedRunId === candidate.runId) &&
    latest?.candidateId === candidate.candidateId &&
    (yield* coordinator.currentIntentRevision(FactoryRequestId.make(candidate.requestId))) ===
      intentRevision
  );
});

export class CandidateRerunError extends Schema.TaggedError<CandidateRerunError>()(
  "CandidateRerunError",
  {
    reason: Schema.Literals(["not_found", "not_blocked", "stale", "command_conflict", "store"]),
    message: Schema.String,
  },
) {}

/**
 * Queues a blocked candidate again; a failure is a real result and needs a corrected candidate.
 * A verified job qualifies only while its proof is lost for this actor or its verifier settings
 * changed, since restoring either makes it approvable without a rerun. The job is archived before
 * the live row is reset, in one transaction, and the next run needs fresh verdicts.
 */
export const rerunCandidateVerification = Effect.fn("CandidateRerun.rerunCandidateVerification")(
  function* (input: { candidateId: string; commandId: string; actorId: string }) {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* ExecutionLedgerStore;
    const coordinator = yield* FactoryCoordinator;
    const verdicts = yield* VerdictPort;
    const artifacts = yield* ArtifactStorePort;
    const now = yield* Clock.currentTimeMillis;
    const fail = (reason: CandidateRerunError["reason"], message: string) =>
      Effect.fail(new CandidateRerunError({ reason, message }));
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if ((yield* sql`SELECT 1 WHERE ${wasRestored(sql, input.candidateId)}`).length)
            return yield* fail("stale", detachedReason);
          const [replay] = yield* sql<{ candidate_id: string; rerun_by: string }>`
          SELECT candidate_id, rerun_by FROM factory_candidate_job_history
          WHERE rerun_command_id=${input.commandId}
        `;
          if (replay) {
            if (replay.candidate_id !== input.candidateId || replay.rerun_by !== input.actorId)
              return yield* fail(
                "command_conflict",
                "This command was already used for another rerun.",
              );
            const job = yield* ledger.getCandidateVerification(input.candidateId);
            return { status: job?.status ?? "pending", replayed: true };
          }
          const [job] = yield* sql<{
            status: string;
            intent_revision: number | null;
            claimed_at_ms: number | null;
            detail: string | null;
          }>`
          SELECT status, intent_revision, claimed_at_ms, detail FROM factory_candidate_jobs
          WHERE candidate_id=${input.candidateId}
        `;
          const candidate = Option.getOrUndefined(
            yield* ledger.getCandidateManifestById(input.candidateId),
          );
          if (!job || !candidate) return yield* fail("not_found", "Candidate not found.");
          // A build that waits for a person's look has the same page proof as a verified one.
          const proven =
            job.status === "verified" ||
            (yield* ledger.getCandidateVerification(input.candidateId))?.look === true;
          if (job.status !== "blocked" && !proven)
            return yield* fail("not_blocked", "Only a blocked verification can be rerun.");
          const corr = yield* ledger.getCorrelationById(candidate.correlationId);
          if (Option.getOrUndefined(corr)?.status === "merged")
            return yield* fail(
              "stale",
              "This build is already merged, so it cannot be verified again.",
            );
          if (
            job.intent_revision === null ||
            !(yield* isCurrentCandidate(
              ledger,
              coordinator,
              candidate,
              FactoryIntentRevision.make(job.intent_revision),
            ))
          )
            return yield* fail(
              "stale",
              "This candidate is no longer current. Verify the latest one.",
            );
          let detail = job.detail;
          if (proven) {
            const proof = yield* checkCandidateProof(
              candidate,
              {
                viewerActorId: SteeringAuthorId.make(input.actorId),
                expectedIntentRevision: FactoryIntentRevision.make(job.intent_revision),
              },
              verdicts,
              artifacts,
            );
            if (hasLostProof(proof.blockingReasons)) {
              detail = `proof lost: ${proof.blockingReasons.join("; ")}`;
            } else {
              const settings = yield* candidateVerifierSettings(
                sql,
                candidate.projectId,
                input.candidateId,
                proof.platforms,
              );
              if (settings.off.length > 0)
                return yield* fail("not_blocked", verifierOffDetail(settings.off));
              if (!settings.changed)
                return yield* fail(
                  "not_blocked",
                  `${job.status === "verified" ? "This build is verified" : "This build's page opened without errors"}, its proof is intact and its verifier settings are unchanged, so it cannot be rerun.`,
                );
              detail = "verifier settings changed";
            }
          }
          // A rerun accepts the verifier settings in force now; history keeps what they replaced.
          const before = yield* pinnedCandidatePresets(sql, input.candidateId);
          yield* pinCandidatePresets(sql, candidate.projectId, input.candidateId);
          const after = yield* pinnedCandidatePresets(sql, input.candidateId);
          yield* sql`
          INSERT INTO factory_candidate_job_history (
            candidate_id, intent_revision, status, claimed_at_ms, detail,
            rerun_command_id, rerun_by, rerun_at_ms, presets_json
          ) VALUES (
            ${input.candidateId}, ${job.intent_revision}, ${job.status}, ${job.claimed_at_ms},
            ${detail}, ${input.commandId}, ${input.actorId}, ${now},
            CASE WHEN ${before} IS NULL OR ${after} IS NULL THEN NULL
              ELSE json_object('before', json(${before}), 'after', json(${after})) END
          )
        `;
          const [queued] = yield* sql<{ status: string }>`
          UPDATE factory_candidate_jobs SET status='pending', claimed_at_ms=NULL, detail=NULL
          WHERE candidate_id=${input.candidateId} AND status=${job.status}
          RETURNING status
        `;
          if (!queued)
            return yield* fail("not_blocked", "Only a blocked verification can be rerun.");
          return { status: queued.status, replayed: false };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "CandidateRerunError"
            ? error
            : new CandidateRerunError({ reason: "store", message: error.message }),
        ),
      );
  },
);

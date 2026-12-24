import { FactoryIntentRevision } from "@t3tools/contracts/factory";
import type { FactoryCandidateReverifyReason } from "@t3tools/contracts/factoryExecution";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ArtifactStorePort } from "./artifacts/ArtifactStorePort.ts";
import type { VerdictPort } from "./verdicts/VerdictPort.ts";
import type { CandidateManifestRecord } from "../execution/ExecutionLedgerStore.ts";
import { candidateVerifierSettings } from "../plugins/host/CandidateVerifierPresets.ts";
import { checkCandidateProof, hasLostProof } from "./checkCandidateProof.ts";

type Candidate = Pick<CandidateManifestRecord, "projectId" | "candidateId" | "requestId">;

const settingsReason = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  manifest: Candidate,
  platforms: ReadonlyArray<string>,
) {
  const settings = yield* candidateVerifierSettings(
    sql,
    manifest.projectId,
    manifest.candidateId,
    platforms,
  );
  if (settings.off.length > 0) return "verifier_off" as const;
  return settings.changed ? ("settings_changed" as const) : undefined;
});

// A failed read only hides the offer; approval and delivery still check everything.
const hideOnFailure = Effect.orElseSucceed(
  (): FactoryCandidateReverifyReason | undefined => undefined,
);

/** Why this verified build must be verified again for the viewer, reading its proof as them. */
export const candidateReverify = Effect.fn("candidateReverify")(function* (
  manifest: Candidate &
    Pick<CandidateManifestRecord, "runId" | "attemptId" | "headSha" | "buildId">,
  viewer: { readonly actorId: string; readonly intentRevision: number },
  sql: SqlClient.SqlClient | undefined,
  proof: { verdicts: VerdictPort["Service"]; artifacts: ArtifactStorePort["Service"] },
) {
  const checked = yield* checkCandidateProof(
    manifest,
    {
      viewerActorId: SteeringAuthorId.make(viewer.actorId),
      expectedIntentRevision: FactoryIntentRevision.make(viewer.intentRevision),
    },
    proof.verdicts,
    proof.artifacts,
  );
  if (hasLostProof(checked.blockingReasons)) return "proof_lost" as const;
  return sql ? yield* settingsReason(sql, manifest, checked.platforms) : undefined;
}, hideOnFailure);

/**
 * The verifier-settings half only, for list views that poll: a few indexed reads and no proof
 * bytes. Settings are the same for every viewer; lost proof shows when the review is opened.
 */
export const candidateSettingsReverify = Effect.fn("candidateSettingsReverify")(function* (
  sql: SqlClient.SqlClient,
  manifest: Candidate,
) {
  // The criteria evaluateRun reads: the request's latest revision.
  const platforms = yield* sql<{ platform: string }>`SELECT DISTINCT platform
      FROM factory_evidence_criteria WHERE request_id = ${manifest.requestId}
        AND intent_revision = (SELECT MAX(intent_revision) FROM factory_evidence_criteria
          WHERE request_id = ${manifest.requestId})`;
  return yield* settingsReason(
    sql,
    manifest,
    platforms.map((row) => row.platform),
  );
}, hideOnFailure);

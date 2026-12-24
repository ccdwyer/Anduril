import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { recordLessonObservation, REVIEW_CORRECTION_SIGNATURE } from "./LessonService.ts";

/**
 * Anduril learns that reviewers asked for changes, not what they asked for, so the lesson can only
 * say to review like them. An owner still decides whether it reaches builders.
 */
export const REVIEW_CORRECTION_TEXT =
  "Before handing back, review your diff the way this project's reviewers do and fix what they would ask you to change.";

export interface AcceptedHead {
  readonly correlationId: string;
  readonly projectId: ProjectId;
  readonly requestId: string;
  readonly intentRevision: number;
  readonly headSha: string;
  readonly runId: string;
}

/**
 * Once a PR head is accepted, each earlier head of the same request revision that reviewers asked
 * to change is a corrected failure: that head, this head, and this head's run as the passing rerun.
 * CI failures are not review corrections. Repeat scans record nothing new.
 */
export const recordAcceptedReviewCorrections = Effect.fn("Lessons.recordAcceptedReviewCorrections")(
  function* (accepted: AcceptedHead) {
    const sql = yield* SqlClient.SqlClient;
    const corrected = yield* sql<{ readonly head_sha: string; readonly run_id: string | null }>`
      SELECT f.head_sha,
        (SELECT m.run_id FROM factory_candidate_manifests m
          WHERE m.correlation_id = f.correlation_id AND m.head_sha = f.head_sha
          ORDER BY m.created_at_ms DESC, m.candidate_id DESC LIMIT 1) AS run_id
      FROM factory_repair_findings f
      WHERE f.correlation_id = ${accepted.correlationId}
        AND f.intent_revision = ${accepted.intentRevision}
        AND f.source = 'changes_requested'
        AND f.head_sha <> ${accepted.headSha}
      ORDER BY f.recorded_at_ms ASC, f.head_sha ASC
    `;
    for (const row of corrected) {
      if (row.run_id === null || row.run_id === accepted.runId) continue;
      yield* recordLessonObservation({
        projectId: accepted.projectId,
        sourceKind: "review_correction",
        signature: REVIEW_CORRECTION_SIGNATURE,
        text: REVIEW_CORRECTION_TEXT,
        requestId: accepted.requestId,
        failingRunId: FactoryRunId.make(row.run_id),
        failingHeadSha: row.head_sha,
        correctiveHeadSha: accepted.headSha,
        passingRunId: FactoryRunId.make(accepted.runId),
      });
    }
  },
);

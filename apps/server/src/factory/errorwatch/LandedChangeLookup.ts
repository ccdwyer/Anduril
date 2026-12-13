import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** A Factory change whose merge Delivery (M4) confirmed. Read-only view of its record. */
export interface LandedChange {
  readonly correlationId: string;
  readonly mergeCommitSha: string;
  readonly landedBaseSha: string | null;
  readonly ownerActorId: string | null;
  readonly prNumber: number | null;
  readonly repoPath: string | null;
}

export const describeLandedChange = (change: LandedChange): string =>
  change.prNumber === null
    ? change.correlationId
    : `${change.correlationId} (PR #${change.prNumber})`;

/**
 * Delivery owns factory_execution_correlations; error watch only reads it. A change counts as
 * landed once Delivery has recorded `merged` together with the merge commit.
 */
export const listLandedChanges = Effect.fn("LandedChangeLookup.listLandedChanges")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const rows = yield* sql<{
    correlation_id: string;
    merge_commit_sha: string;
    landed_base_sha: string | null;
    pm_actor_id: string | null;
    pr_number: number | null;
    repo_path: string | null;
  }>`
    SELECT correlation_id, merge_commit_sha, landed_base_sha, pm_actor_id, pr_number, repo_path
    FROM factory_execution_correlations
    WHERE project_id = ${projectId} AND status = 'merged' AND merge_commit_sha IS NOT NULL
    ORDER BY updated_at_ms, correlation_id
  `;
  return rows.map((row): LandedChange => ({
    correlationId: row.correlation_id,
    mergeCommitSha: row.merge_commit_sha,
    landedBaseSha: row.landed_base_sha,
    ownerActorId: row.pm_actor_id,
    prNumber: row.pr_number,
    repoPath: row.repo_path,
  }));
});

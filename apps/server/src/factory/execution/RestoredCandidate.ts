import type * as SqlClient from "effect/sql/SqlClient";

export { restoredBuildReason as detachedReason } from "@t3tools/shared/factoryBoardStatus";

export const wasRestored = (sql: SqlClient.SqlClient, candidateId: string) =>
  sql`EXISTS (SELECT 1 FROM factory_candidate_job_history WHERE candidate_id=${candidateId} AND rerun_command_id='restore:'||${candidateId} AND rerun_by='system:restore')`;

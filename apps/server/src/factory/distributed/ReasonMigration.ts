import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Why a worker gave a leased job back without a verdict. Lease expiry leaves it empty.
export const distributedReasonMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_distributed_jobs ADD COLUMN indeterminate_reason TEXT
    CHECK(indeterminate_reason IS NULL OR (state = 'indeterminate'
      AND indeterminate_reason IN ('snapshot_integrity','snapshot_too_large','snapshot_missing')))`;
});

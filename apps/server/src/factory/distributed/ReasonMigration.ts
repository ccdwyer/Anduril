import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Why a worker gave a leased job back without a verdict. Lease expiry leaves it empty.
export const distributedReasonMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_distributed_jobs ADD COLUMN indeterminate_reason TEXT
    CHECK(indeterminate_reason IS NULL OR (state = 'indeterminate'
      AND indeterminate_reason IN ('snapshot_integrity','snapshot_too_large','snapshot_missing')))`;
});

// Protocol.ts owns the list of reasons. The older column's list is fixed by its constraint.
export const checkNotRunMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_distributed_jobs ADD COLUMN check_not_run_reason TEXT
    CHECK(check_not_run_reason IS NULL OR state = 'indeterminate')`;
  yield* sql`ALTER TABLE factory_distributed_jobs ADD COLUMN check_not_run_program TEXT
    CHECK(check_not_run_program IS NULL OR check_not_run_reason IS NOT NULL)`;
});

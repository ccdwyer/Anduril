import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/** Its own ledger, so the bug-fix proof migrates independently of the other verification tables. */
const MIGRATIONS_TABLE = "factory_bugfix_proof_sql_migrations";

const migrations = {
  "1_FactoryBugfixProofs": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE factory_bugfix_proofs (
        candidate_id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('proven', 'disproven', 'unproven')),
        reason TEXT CHECK ((outcome = 'unproven') = (reason IS NOT NULL)),
        detail TEXT NOT NULL,
        failed_on_base_json TEXT NOT NULL CHECK (json_valid(failed_on_base_json)),
        not_passing_on_head_json TEXT NOT NULL CHECK (json_valid(not_passing_on_head_json)),
        evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
        recorded_at_ms INTEGER NOT NULL
      ) WITHOUT ROWID
    `;
    yield* sql`CREATE INDEX factory_bugfix_proofs_by_request
      ON factory_bugfix_proofs (request_id, recorded_at_ms)`;
  }),
};

const LATEST_MIGRATION_ID = 1;
const run = Migrator.make({});

export const hasPendingBugfixProofMigrations = Effect.fn("hasPendingBugfixProofMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}`;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
      SELECT MAX(migration_id) AS id FROM factory_bugfix_proof_sql_migrations`;
    return (latest?.id ?? 0) < LATEST_MIGRATION_ID;
  },
);

export const runBugfixProofMigrations = Effect.fn("runBugfixProofMigrations")(function* () {
  if (!(yield* hasPendingBugfixProofMigrations())) return [];
  return yield* run({ loader: Migrator.fromRecord(migrations), table: MIGRATIONS_TABLE });
});

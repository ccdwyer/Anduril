import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

const table = "anduril_sql_migrations";
const run = Migrator.make({});
const loader = Migrator.fromRecord({
  "1_AuthSessionRevocationReason": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const column = yield* sql`
      SELECT 1 FROM pragma_table_info('auth_sessions') WHERE name = 'revocation_reason'
    `;
    if (column.length === 0) {
      yield* sql`ALTER TABLE auth_sessions ADD COLUMN revocation_reason TEXT`;
    }
  }),
});

export const hasPendingAndurilMigrations = Effect.fn("hasPendingAndurilMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ${table}`;
  if (ledger.length === 0) return true;
  const recorded = yield* sql`SELECT 1 FROM anduril_sql_migrations WHERE migration_id = 1`;
  return recorded.length === 0;
});

export const runAndurilMigrations = Effect.fn("runAndurilMigrations")(function* () {
  if (yield* hasPendingAndurilMigrations()) yield* run({ loader, table });
});

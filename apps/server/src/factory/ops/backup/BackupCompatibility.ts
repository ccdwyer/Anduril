import * as NodeSqlite from "node:sqlite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../../../persistence/Migrations.ts";

export function hasTable(db: NodeSqlite.DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// Derive all ledger heads from this build so a new migration needs no second version list.
export const supportedLedgers = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{
    name: string;
  }>`SELECT name FROM sqlite_master WHERE type='table' AND name GLOB '*_sql_migrations'`;
  const heads = new Map<string, number>();
  for (const { name } of tables) {
    const [head] = yield* sql<{ id: number }>`SELECT MAX(migration_id) AS id FROM ${sql(name)}`;
    if (head) heads.set(name, head.id);
  }
  return heads;
}).pipe(
  Effect.provide(
    Layer.merge(
      NodeSqliteClient.layer({ filename: ":memory:" }),
      Logger.layer([], { mergeWithExisting: false }),
    ),
  ),
);

export function newerLedger(db: NodeSqlite.DatabaseSync, heads: ReadonlyMap<string, number>) {
  for (const row of db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB '*_sql_migrations'")
    .iterate()) {
    const name = String(row.name);
    const limit = heads.get(name);
    if (
      limit === undefined ||
      Number(db.prepare(`SELECT MAX(migration_id) AS id FROM "${name}"`).get()?.id) > limit
    )
      return true;
  }
  return false;
}

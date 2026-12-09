import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/**
 * Wave 0 entry point for Milestone B2 independent migration ledgers
 * (`factory_evidence_sql_migrations`, `factory_snapshot_sql_migrations`,
 * `factory_plugin_sql_migrations`, `factory_preview_sql_migrations`).
 *
 * Wave 0 starts as a read-only/no-op seam; Wave 2 wires the live ledgers from Builders 1 and 3.
 */
export const hasPendingB2Migrations = (): Effect.Effect<
  boolean,
  SqlError.SqlError,
  SqlClient.SqlClient
> => Effect.succeed(false);

export const runB2Migrations = (): Effect.Effect<
  ReadonlyArray<readonly [id: number, name: string]>,
  SqlError.SqlError,
  SqlClient.SqlClient
> => Effect.succeed([]);

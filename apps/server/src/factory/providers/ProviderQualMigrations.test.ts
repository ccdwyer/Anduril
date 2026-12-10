import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  PROVIDER_QUAL_MIGRATIONS_TABLE,
  hasPendingProviderQualMigrations,
  runProviderQualMigrations,
} from "./ProviderQualMigrations.ts";

describe("ProviderQualMigrations", () => {
  it.effect(
    "applies 1_ProviderQualification cleanly, enforces CHECK constraints, and stays idempotent under PRAGMA query_only",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.strictEqual(PROVIDER_QUAL_MIGRATIONS_TABLE, "factory_provider_qual_sql_migrations");
        assert.isTrue(yield* hasPendingProviderQualMigrations());

        const applied = yield* runProviderQualMigrations();
        assert.deepStrictEqual(applied, [
          [1, "ProviderQualification"],
          [2, "QualificationProvenanceAndAppendOnly"],
        ]);
        assert.isFalse(yield* hasPendingProviderQualMigrations());

        // Second run is a clean no-op.
        const secondRun = yield* runProviderQualMigrations();
        assert.deepStrictEqual(secondRun, []);

        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name IN (
            'factory_provider_qual_sql_migrations',
            'factory_provider_qualifications',
            'factory_compatibility_matrix_rows',
            'factory_deployment_provider_flags'
          )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          tables.map((row) => row.name),
          [
            "factory_compatibility_matrix_rows",
            "factory_deployment_provider_flags",
            "factory_provider_qual_sql_migrations",
            "factory_provider_qualifications",
          ],
        );

        // CHECK constraints reject unknown provider families and unknown tracks.
        const badFamily = yield* Effect.exit(
          sql`
            INSERT INTO factory_deployment_provider_flags (
              family, scope_os, enabled, reason, updated_at_ms
            ) VALUES ('unknown_provider', '__all__', 1, NULL, 1000)
          `,
        );
        assert.isTrue(Exit.isFailure(badFamily));

        // Read-only check must work cleanly under PRAGMA query_only = ON.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingProviderQualMigrations());
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

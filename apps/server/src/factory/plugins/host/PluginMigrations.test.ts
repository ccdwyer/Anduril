import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  hasPendingFactoryPluginMigrations,
  runFactoryPluginMigrations,
} from "./PluginMigrations.ts";

it.effect(
  "runs plugin migrations cleanly, enforces kind check, and stays idempotent under query_only",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(yield* hasPendingFactoryPluginMigrations());

      const applied = yield* runFactoryPluginMigrations();
      assert.deepStrictEqual(applied, [
        [1, "FactoryPlugins"],
        [2, "PluginBindingReview"],
        [3, "CandidateVerifierPresets"],
      ]);
      assert.isFalse(yield* hasPendingFactoryPluginMigrations());

      const badKind = yield* Effect.exit(sql`
      INSERT INTO factory_plugins (
        name, version, kind, capabilities_json, secret_names_json, config_schema_json,
        registered_at_ms
      ) VALUES (
        'bad.plugin', '1.0.0', 'unknown_kind', '[]', '[]', '{}', 1000
      )
    `);
      assert.isTrue(Exit.isFailure(badKind));

      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse(yield* hasPendingFactoryPluginMigrations());
      assert.deepStrictEqual(yield* runFactoryPluginMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

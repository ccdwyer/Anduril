import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  AUTHORING_MIGRATIONS_TABLE,
  hasPendingAuthoringMigrations,
  runAuthoringMigrations,
} from "./AuthoringMigrations.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("AuthoringMigrations", () => {
  it.effect("applies the authoring migrations cleanly and stays idempotent under query_only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(yield* hasPendingAuthoringMigrations());

      const applied = yield* runAuthoringMigrations();
      assert.deepStrictEqual(applied, [
        [1, "WorkflowDefinitions"],
        [2, "WorkflowDrafts"],
        [3, "PromptTemplateVersions"],
        [4, "TrustedActionRegistry"],
        [5, "PublicationReview"],
        [6, "TrustedActionRoot"],
      ]);
      assert.isFalse(yield* hasPendingAuthoringMigrations());

      // Ledger table exists and stays strictly read-only under PRAGMA query_only = ON
      const ledgerRows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${AUTHORING_MIGRATIONS_TABLE}
      `;
      assert.strictEqual(ledgerRows.length, 1);

      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse(yield* hasPendingAuthoringMigrations());
      assert.deepStrictEqual(yield* runAuthoringMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces immutability triggers, unique constraints, and CHECK constraints on authoring tables",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runAuthoringMigrations();

        // Insert immutable published workflow v1
        yield* sql`
          INSERT INTO factory_workflow_definitions (
            project_id, workflow_id, version, name, canonical_json, canonical_sha256,
            node_ids_json, published_by, published_at_ms
          ) VALUES (
            'proj-a', 'wf-1', 1, 'Release', '{}', ${SHA_A}, '["n1"]', 'admin-1', 1000
          )
        `;

        // Duplicate (project_id, workflow_id, version) rejected
        const dupDef = yield* Effect.exit(sql`
          INSERT INTO factory_workflow_definitions (
            project_id, workflow_id, version, name, canonical_json, canonical_sha256,
            node_ids_json, published_by, published_at_ms
          ) VALUES (
            'proj-a', 'wf-1', 1, 'Release2', '{}', ${SHA_B}, '["n1"]', 'admin-1', 2000
          )
        `);
        assert.isTrue(Exit.isFailure(dupDef));

        // UPDATE and DELETE on published workflow definitions forbidden by SQLite triggers
        const updateDef = yield* Effect.exit(sql`
          UPDATE factory_workflow_definitions
          SET name = 'Mutated'
          WHERE project_id = 'proj-a' AND workflow_id = 'wf-1' AND version = 1
        `);
        assert.isTrue(Exit.isFailure(updateDef));

        const deleteDef = yield* Effect.exit(sql`
          DELETE FROM factory_workflow_definitions
          WHERE project_id = 'proj-a' AND workflow_id = 'wf-1' AND version = 1
        `);
        assert.isTrue(Exit.isFailure(deleteDef));

        // Prompt template immutability & template_id enum CHECK
        const badTemplate = yield* Effect.exit(sql`
          INSERT INTO factory_prompt_template_versions (
            project_id, template_id, version, body, content_sha256, author_id, note, created_at_ms
          ) VALUES ('proj-a', 'unknown-role', 1, 'hello', ${SHA_A}, 'admin-1', NULL, 1000)
        `);
        assert.isTrue(Exit.isFailure(badTemplate));

        yield* sql`
          INSERT INTO factory_prompt_template_versions (
            project_id, template_id, version, body, content_sha256, author_id, note, created_at_ms
          ) VALUES ('proj-a', 'refiner', 1, 'hello', ${SHA_A}, 'admin-1', NULL, 1000)
        `;
        const updateTpl = yield* Effect.exit(sql`
          UPDATE factory_prompt_template_versions
          SET body = 'tampered'
          WHERE project_id = 'proj-a' AND template_id = 'refiner' AND version = 1
        `);
        assert.isTrue(Exit.isFailure(updateTpl));

        const deleteTpl = yield* Effect.exit(sql`
          DELETE FROM factory_prompt_template_versions
          WHERE project_id = 'proj-a' AND template_id = 'refiner' AND version = 1
        `);
        assert.isTrue(Exit.isFailure(deleteTpl));

        // Prompt run pin immutability
        yield* sql`
          INSERT INTO factory_prompt_run_pins (
            run_id, project_id, template_id, version, content_sha256, pinned_at_ms
          ) VALUES ('run-1', 'proj-a', 'refiner', 1, ${SHA_A}, 1000)
        `;
        const updatePin = yield* Effect.exit(sql`
          UPDATE factory_prompt_run_pins SET version = 2 WHERE run_id = 'run-1'
        `);
        assert.isTrue(Exit.isFailure(updatePin));

        // Trusted action primary key (action_id, content_sha256) and UNIQUE(action_id, version)
        yield* sql`
          INSERT INTO factory_trusted_actions (
            action_id, content_sha256, version, script_rel_path, display_label, description, registered_at_ms
          ) VALUES ('act-1', ${SHA_A}, 1, 'scripts/sign.ts', 'Sign', '', 1000)
        `;
        const dupVersion = yield* Effect.exit(sql`
          INSERT INTO factory_trusted_actions (
            action_id, content_sha256, version, script_rel_path, display_label, description, registered_at_ms
          ) VALUES ('act-1', ${SHA_B}, 1, 'scripts/sign.ts', 'Sign', '', 2000)
        `);
        assert.isTrue(Exit.isFailure(dupVersion));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

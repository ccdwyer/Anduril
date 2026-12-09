import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  FAILURE_MINING_MIGRATIONS_TABLE,
  hasPendingFailureMiningMigrations,
  runFailureMiningMigrations,
} from "./FailureMiningMigrations.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("FailureMiningMigrations", () => {
  it.effect(
    "applies all 3 migrations idempotently and stays strictly read-only under PRAGMA query_only = ON",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(yield* hasPendingFailureMiningMigrations());

        const applied = yield* runFailureMiningMigrations();
        assert.deepStrictEqual(applied, [
          [1, "FailureClusters"],
          [2, "DataSplits"],
          [3, "ImprovementProposals"],
        ]);
        assert.isFalse(yield* hasPendingFailureMiningMigrations());

        // Idempotent second run applies nothing.
        assert.deepStrictEqual(yield* runFailureMiningMigrations(), []);

        // Independent ledger table exists.
        const ledgerRows = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FAILURE_MINING_MIGRATIONS_TABLE}
        `;
        assert.strictEqual(ledgerRows.length, 1);

        // Expected tables exist.
        const tableRows = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table'
            AND name IN (
              'factory_failure_clusters',
              'factory_failure_cluster_runs',
              'factory_eval_split_manifests',
              'factory_eval_split_members',
              'factory_improvement_proposals'
            )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          tableRows.map((row) => row.name),
          [
            "factory_eval_split_manifests",
            "factory_eval_split_members",
            "factory_failure_cluster_runs",
            "factory_failure_clusters",
            "factory_improvement_proposals",
          ],
        );

        // Strictly read-only under PRAGMA query_only = ON.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingFailureMiningMigrations());
        assert.deepStrictEqual(yield* runFailureMiningMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces split manifest/member immutability triggers and UNIQUE(manifest_id, entity_kind, entity_id)",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runFailureMiningMigrations();

        yield* sql`
          INSERT INTO factory_eval_split_manifests (
            manifest_id, project_id, manifest_sha256, created_at_ms
          ) VALUES ('split-1', 'proj-synth', ${SHA_A}, 1000)
        `;

        // Immutability triggers block UPDATE and DELETE on manifests.
        const updateManifest = yield* Effect.exit(sql`
          UPDATE factory_eval_split_manifests
          SET manifest_sha256 = ${SHA_B}
          WHERE manifest_id = 'split-1'
        `);
        assert.isTrue(Exit.isFailure(updateManifest));

        const deleteManifest = yield* Effect.exit(sql`
          DELETE FROM factory_eval_split_manifests WHERE manifest_id = 'split-1'
        `);
        assert.isTrue(Exit.isFailure(deleteManifest));

        // Insert a run into proposal_formation.
        yield* sql`
          INSERT INTO factory_eval_split_members (
            manifest_id, entity_kind, entity_id, role
          ) VALUES ('split-1', 'run', 'run-1', 'proposal_formation')
        `;

        // UNIQUE(manifest_id, entity_kind, entity_id) rejects placing the same run into held_out_eval.
        const overlappingMember = yield* Effect.exit(sql`
          INSERT INTO factory_eval_split_members (
            manifest_id, entity_kind, entity_id, role
          ) VALUES ('split-1', 'run', 'run-1', 'held_out_eval')
        `);
        assert.isTrue(Exit.isFailure(overlappingMember));

        // CHECK constraints reject unknown entity_kind or role.
        const badKind = yield* Effect.exit(sql`
          INSERT INTO factory_eval_split_members (
            manifest_id, entity_kind, entity_id, role
          ) VALUES ('split-1', 'dataset', 'ds-1', 'held_out_eval')
        `);
        assert.isTrue(Exit.isFailure(badKind));

        const badRole = yield* Effect.exit(sql`
          INSERT INTO factory_eval_split_members (
            manifest_id, entity_kind, entity_id, role
          ) VALUES ('split-1', 'run', 'run-2', 'training')
        `);
        assert.isTrue(Exit.isFailure(badRole));

        // Immutability triggers block UPDATE and DELETE on split members.
        const updateMember = yield* Effect.exit(sql`
          UPDATE factory_eval_split_members
          SET role = 'held_out_eval'
          WHERE manifest_id = 'split-1' AND entity_id = 'run-1'
        `);
        assert.isTrue(Exit.isFailure(updateMember));

        const deleteMember = yield* Effect.exit(sql`
          DELETE FROM factory_eval_split_members
          WHERE manifest_id = 'split-1' AND entity_id = 'run-1'
        `);
        assert.isTrue(Exit.isFailure(deleteMember));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces cluster uniqueness and proposal sanitization/scope/immutability constraints",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runFailureMiningMigrations();

        yield* sql`
          INSERT INTO factory_failure_clusters (
            cluster_id, project_id, signature_key, category, summary,
            recurrence_count, first_seen_at_ms, last_seen_at_ms, updated_at_ms
          ) VALUES (
            'cluster-1', 'proj-synth', 'verifier.a11y.snackbar_missing_label', 'verifier.a11y',
            'Snackbar missing accessible label', 3, 1000, 3000, 3000
          )
        `;

        // Duplicate (project_id, signature_key) is rejected.
        const dupCluster = yield* Effect.exit(sql`
          INSERT INTO factory_failure_clusters (
            cluster_id, project_id, signature_key, category, summary,
            recurrence_count, first_seen_at_ms, last_seen_at_ms, updated_at_ms
          ) VALUES (
            'cluster-2', 'proj-synth', 'verifier.a11y.snackbar_missing_label', 'verifier.a11y',
            'Duplicate cluster', 1, 1000, 1000, 1000
          )
        `);
        assert.isTrue(Exit.isFailure(dupCluster));

        // Proposal with sanitization_verified = 0 is rejected by CHECK constraint.
        const unsanitizedProposal = yield* Effect.exit(sql`
          INSERT INTO factory_improvement_proposals (
            proposal_id, project_id, cluster_id, split_manifest_id, target_kind, target_ref,
            title, rationale, candidate_patch_json, source_run_ids_json, requested_scope,
            sanitization_verified, sanitization_digest_sha256, created_by, created_at_ms
          ) VALUES (
            'prop-bad', 'proj-synth', 'cluster-1', 'split-1', 'prompt_template', 'prompts/a11y.v2',
            'Fix', 'Rationale', '{"delta":"ok"}', '["run-1"]', 'single_project',
            0, ${SHA_A}, 'owner-1', 4000
          )
        `);
        assert.isTrue(Exit.isFailure(unsanitizedProposal));

        // Valid sanitized proposal persists and is immutable.
        yield* sql`
          INSERT INTO factory_improvement_proposals (
            proposal_id, project_id, cluster_id, split_manifest_id, target_kind, target_ref,
            title, rationale, candidate_patch_json, source_run_ids_json, requested_scope,
            sanitization_verified, sanitization_digest_sha256, created_by, created_at_ms
          ) VALUES (
            'prop-1', 'proj-synth', 'cluster-1', 'split-1', 'prompt_template', 'prompts/a11y.v2',
            'Add snackbar aria-label', 'Fixes recurring a11y miss', '{"delta":"ok"}', '["run-1"]',
            'single_project', 1, ${SHA_A}, 'owner-1', 4000
          )
        `;

        const updateProposal = yield* Effect.exit(sql`
          UPDATE factory_improvement_proposals
          SET title = 'Tampered'
          WHERE proposal_id = 'prop-1'
        `);
        assert.isTrue(Exit.isFailure(updateProposal));

        const deleteProposal = yield* Effect.exit(sql`
          DELETE FROM factory_improvement_proposals WHERE proposal_id = 'prop-1'
        `);
        assert.isTrue(Exit.isFailure(deleteProposal));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

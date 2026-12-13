import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ORG_POLICY_MIGRATIONS_TABLE,
  hasPendingOrgPolicyMigrations,
  runOrgPolicyMigrations,
} from "./OrgPolicyMigrations.ts";

const SHA_A = "a".repeat(64);

describe("OrgPolicyMigrations", () => {
  it.effect(
    "applies all org policy/credential/budget migrations cleanly and stays read-only under query_only",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.isTrue(yield* hasPendingOrgPolicyMigrations());

        const applied = yield* runOrgPolicyMigrations();
        assert.deepStrictEqual(applied, [
          [1, "OrgRolePolicies"],
          [2, "OrgCredentials"],
          [3, "OrgBudgetsAndOutcomes"],
          [4, "OpenPr"],
        ]);
        assert.isFalse(yield* hasPendingOrgPolicyMigrations());

        // Ledger table exists and stays read-only under PRAGMA query_only = ON.
        const ledgerRows = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${ORG_POLICY_MIGRATIONS_TABLE}
        `;
        assert.strictEqual(ledgerRows.length, 1);

        // Frozen 6-role default policy table is seeded directly by migration 1.
        const seededRoles = yield* sql<{ readonly role: string; readonly project_scoped: number }>`
          SELECT role, project_scoped FROM factory_org_role_policies ORDER BY role ASC
        `;
        assert.deepStrictEqual(
          seededRoles.map((row) => row.role),
          ["developer", "gate_approver", "operator", "owner", "pm", "workflow_admin"],
        );
        assert.isTrue(seededRoles.every((row) => row.project_scoped === 1));

        yield* sql`DELETE FROM factory_org_policy_sql_migrations WHERE migration_id=4`;
        yield* sql`UPDATE factory_org_role_policies SET allowed_actions_json='["read_request"]' WHERE role='developer'`;
        yield* sql`INSERT INTO factory_org_project_policy_overrides VALUES ('existing','developer','["read_request"]','owner',1)`;
        assert.deepStrictEqual(yield* runOrgPolicyMigrations(), [[4, "OpenPr"]]);
        const [updated] =
          yield* sql`SELECT allowed_actions_json FROM factory_org_role_policies WHERE role='developer'`;
        const [custom] =
          yield* sql`SELECT allowed_actions_json FROM factory_org_project_policy_overrides WHERE project_id='existing'`;
        assert.strictEqual(updated?.allowed_actions_json, '["read_request","open_pr"]');
        assert.strictEqual(custom?.allowed_actions_json, '["read_request"]');

        // Credential table contains metadata/hashes only — never a plaintext secret column.
        const credCols = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(factory_org_credential_versions)
        `;
        const colNames = credCols.map((col) => col.name);
        assert.isTrue(colNames.includes("fingerprint_sha256"));
        assert.isFalse(colNames.includes("secret_value"));
        assert.isFalse(colNames.includes("plaintext"));
        assert.isFalse(colNames.includes("secret"));

        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse(yield* hasPendingOrgPolicyMigrations());
        assert.deepStrictEqual(yield* runOrgPolicyMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "enforces CHECK constraints, unique version keys, and run outcome immutability triggers",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runOrgPolicyMigrations();

        // Reject invalid role in project overrides.
        const badRole = yield* Effect.exit(sql`
          INSERT INTO factory_org_project_policy_overrides (
            project_id, role, allowed_actions_json, updated_by, updated_at_ms
          ) VALUES ('proj-a', 'superuser', '["read_request"]', 'owner-1', 1000)
        `);
        assert.isTrue(Exit.isFailure(badRole));

        // Enforce credential version uniqueness and 64-char SHA-256 fingerprint constraint.
        const badFingerprint = yield* Effect.exit(sql`
          INSERT INTO factory_org_credential_versions (
            credential_id, project_id, secret_name, version, status, fingerprint_sha256,
            backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
            rotated_at_ms, revoked_at_ms
          ) VALUES (
            'cred-1', 'proj-a', 'GH_TOKEN', 1, 'active', 'not-a-sha',
            'in_memory', 'k1', NULL, 'op-1', 1000, NULL, NULL
          )
        `);
        assert.isTrue(Exit.isFailure(badFingerprint));

        yield* sql`
          INSERT INTO factory_org_credential_versions (
            credential_id, project_id, secret_name, version, status, fingerprint_sha256,
            backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
            rotated_at_ms, revoked_at_ms
          ) VALUES (
            'cred-1', 'proj-a', 'GH_TOKEN', 1, 'active', ${SHA_A},
            'in_memory', 'k1', NULL, 'op-1', 1000, NULL, NULL
          )
        `;
        const dupVersion = yield* Effect.exit(sql`
          INSERT INTO factory_org_credential_versions (
            credential_id, project_id, secret_name, version, status, fingerprint_sha256,
            backend_kind, backend_key, grace_until_ms, created_by, created_at_ms,
            rotated_at_ms, revoked_at_ms
          ) VALUES (
            'cred-2', 'proj-a', 'GH_TOKEN', 1, 'active', ${SHA_A},
            'in_memory', 'k2', NULL, 'op-1', 1001, NULL, NULL
          )
        `);
        assert.isTrue(Exit.isFailure(dupVersion));

        // Enforce immutability triggers on factory_run_outcomes.
        yield* sql`
          INSERT INTO factory_run_outcomes (
            outcome_id, run_id, project_id, request_id, workflow_id, workflow_version,
            harness_family, model_id, effort_level, verdict_pass, verdict_fail,
            verdict_blocked, verdict_exception, total_cost_usd, total_duration_ms,
            failure_signatures_json, completed_at_ms
          ) VALUES (
            'out-1', 'run-1', 'proj-a', 'req-1', 'wf-1', 1,
            'anthropic_claude_code', 'claude-sonnet-4-5', 'high', 3, 0,
            0, 0, 1.25, 12000, '[]', 2000
          )
        `;

        const updateOutcome = yield* Effect.exit(sql`
          UPDATE factory_run_outcomes SET total_cost_usd = 0 WHERE outcome_id = 'out-1'
        `);
        assert.isTrue(Exit.isFailure(updateOutcome));

        const deleteOutcome = yield* Effect.exit(sql`
          DELETE FROM factory_run_outcomes WHERE outcome_id = 'out-1'
        `);
        assert.isTrue(Exit.isFailure(deleteOutcome));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

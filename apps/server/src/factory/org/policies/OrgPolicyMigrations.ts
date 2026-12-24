import { ProjectAccessAction } from "@t3tools/contracts/factoryRoles";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFAULT_ORG_ROLE_POLICIES } from "./OrgRolePolicyPort.ts";

/**
 * Independent SQLite migration ledger (`factory_org_policy_sql_migrations`) for Milestone E Builder 1.
 * `hasPendingOrgPolicyMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
export const ORG_POLICY_MIGRATIONS_TABLE = "factory_org_policy_sql_migrations";

const encodeAllowedActionsJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(ProjectAccessAction)),
);

const migration0001OrgRolePolicies = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_org_role_policies (
      role TEXT PRIMARY KEY CHECK (
        role IN ('pm', 'developer', 'operator', 'owner', 'workflow_admin', 'gate_approver')
      ),
      allowed_actions_json TEXT NOT NULL CHECK (length(allowed_actions_json) >= 2),
      project_scoped INTEGER NOT NULL DEFAULT 1 CHECK (project_scoped = 1),
      seeded_at_ms INTEGER NOT NULL CHECK (seeded_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  for (const rule of DEFAULT_ORG_ROLE_POLICIES) {
    const actionsJson = yield* encodeAllowedActionsJson(rule.allowedActions);
    yield* sql`
      INSERT INTO factory_org_role_policies (
        role, allowed_actions_json, project_scoped, seeded_at_ms
      ) VALUES (
        ${rule.role}, ${actionsJson}, 1, 0
      )
    `;
  }

  yield* sql`
    CREATE TABLE factory_org_project_policy_overrides (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      role TEXT NOT NULL CHECK (
        role IN ('pm', 'developer', 'operator', 'owner', 'workflow_admin', 'gate_approver')
      ),
      allowed_actions_json TEXT NOT NULL CHECK (length(allowed_actions_json) >= 2),
      updated_by TEXT NOT NULL CHECK (length(trim(updated_by)) > 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (project_id, role)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_org_project_policy_overrides_by_project
    ON factory_org_project_policy_overrides (project_id, updated_at_ms)
  `;
});

const migration0002OrgCredentials = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  /**
   * Metadata and SHA-256 fingerprints ONLY — plaintext secret bytes are strictly forbidden in SQLite.
   */
  yield* sql`
    CREATE TABLE factory_org_credential_versions (
      credential_id TEXT PRIMARY KEY CHECK (length(trim(credential_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      secret_name TEXT NOT NULL CHECK (length(trim(secret_name)) > 0),
      version INTEGER NOT NULL CHECK (version >= 1),
      status TEXT NOT NULL CHECK (status IN ('active', 'rotated_grace', 'revoked')),
      fingerprint_sha256 TEXT NOT NULL CHECK (length(fingerprint_sha256) = 64),
      backend_kind TEXT NOT NULL CHECK (length(trim(backend_kind)) > 0),
      backend_key TEXT NOT NULL CHECK (length(trim(backend_key)) > 0),
      grace_until_ms INTEGER CHECK (grace_until_ms IS NULL OR grace_until_ms >= 0),
      created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
      created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
      rotated_at_ms INTEGER CHECK (rotated_at_ms IS NULL OR rotated_at_ms >= 0),
      revoked_at_ms INTEGER CHECK (revoked_at_ms IS NULL OR revoked_at_ms >= 0),
      UNIQUE (project_id, secret_name, version)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_org_credential_versions_by_project_secret
    ON factory_org_credential_versions (project_id, secret_name, version)
  `;

  yield* sql`
    CREATE INDEX factory_org_credential_versions_by_project_status
    ON factory_org_credential_versions (project_id, status)
  `;

  yield* sql`
    CREATE TABLE factory_org_credential_revocations (
      revocation_id INTEGER PRIMARY KEY AUTOINCREMENT,
      credential_id TEXT NOT NULL CHECK (length(trim(credential_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      secret_name TEXT NOT NULL CHECK (length(trim(secret_name)) > 0),
      reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
      revoked_by TEXT NOT NULL CHECK (length(trim(revoked_by)) > 0),
      revoked_at_ms INTEGER NOT NULL CHECK (revoked_at_ms >= 0),
      terminated_sessions_count INTEGER NOT NULL DEFAULT 0 CHECK (terminated_sessions_count >= 0),
      reconciliation_triggered_count INTEGER NOT NULL DEFAULT 0 CHECK (reconciliation_triggered_count >= 0),
      FOREIGN KEY (credential_id) REFERENCES factory_org_credential_versions (credential_id)
    )
  `;

  yield* sql`
    CREATE INDEX factory_org_credential_revocations_by_project
    ON factory_org_credential_revocations (project_id, secret_name, revoked_at_ms)
  `;

  yield* sql`
    CREATE TABLE factory_org_active_cred_sessions (
      session_id TEXT PRIMARY KEY CHECK (length(trim(session_id)) > 0),
      credential_id TEXT NOT NULL CHECK (length(trim(credential_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      secret_name TEXT NOT NULL CHECK (length(trim(secret_name)) > 0),
      registered_at_ms INTEGER NOT NULL CHECK (registered_at_ms >= 0),
      terminated_at_ms INTEGER CHECK (terminated_at_ms IS NULL OR terminated_at_ms >= 0),
      FOREIGN KEY (credential_id) REFERENCES factory_org_credential_versions (credential_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_org_active_cred_sessions_by_cred
    ON factory_org_active_cred_sessions (credential_id, terminated_at_ms)
  `;
});

const migration0003OrgBudgetsAndOutcomes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE factory_org_project_budgets (
      project_id TEXT PRIMARY KEY CHECK (length(trim(project_id)) > 0),
      budget_id TEXT NOT NULL UNIQUE CHECK (length(trim(budget_id)) > 0),
      scope_id TEXT NOT NULL CHECK (length(trim(scope_id)) > 0),
      max_turns INTEGER CHECK (max_turns IS NULL OR max_turns >= 1),
      max_duration_ms INTEGER CHECK (max_duration_ms IS NULL OR max_duration_ms >= 1),
      max_cost_usd REAL NOT NULL CHECK (max_cost_usd >= 0),
      spent_turns INTEGER NOT NULL DEFAULT 0 CHECK (spent_turns >= 0),
      spent_duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (spent_duration_ms >= 0),
      spent_cost_usd REAL NOT NULL DEFAULT 0 CHECK (spent_cost_usd >= 0),
      exceeded INTEGER NOT NULL DEFAULT 0 CHECK (exceeded IN (0, 1)),
      exceeded_reason TEXT CHECK (
        exceeded_reason IS NULL OR exceeded_reason IN ('max_turns', 'max_duration_ms', 'max_cost_usd')
      ),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE factory_org_request_budgets (
      request_id TEXT PRIMARY KEY CHECK (length(trim(request_id)) > 0),
      budget_id TEXT NOT NULL UNIQUE CHECK (length(trim(budget_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      scope_id TEXT NOT NULL CHECK (length(trim(scope_id)) > 0),
      max_turns INTEGER CHECK (max_turns IS NULL OR max_turns >= 1),
      max_duration_ms INTEGER CHECK (max_duration_ms IS NULL OR max_duration_ms >= 1),
      max_cost_usd REAL NOT NULL CHECK (max_cost_usd >= 0),
      spent_turns INTEGER NOT NULL DEFAULT 0 CHECK (spent_turns >= 0),
      spent_duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (spent_duration_ms >= 0),
      spent_cost_usd REAL NOT NULL DEFAULT 0 CHECK (spent_cost_usd >= 0),
      exceeded INTEGER NOT NULL DEFAULT 0 CHECK (exceeded IN (0, 1)),
      exceeded_reason TEXT CHECK (
        exceeded_reason IS NULL OR exceeded_reason IN ('max_turns', 'max_duration_ms', 'max_cost_usd')
      ),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_org_request_budgets_by_project
    ON factory_org_request_budgets (project_id, updated_at_ms)
  `;

  yield* sql`
    CREATE TABLE factory_org_budget_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      budget_id TEXT NOT NULL CHECK (length(trim(budget_id)) > 0),
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('request', 'project')),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT,
      event_kind TEXT NOT NULL CHECK (
        event_kind IN ('cap_set', 'usage_recorded', 'budget_cap_reached')
      ),
      turns_delta INTEGER NOT NULL DEFAULT 0 CHECK (turns_delta >= 0),
      duration_ms_delta INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms_delta >= 0),
      cost_usd_delta REAL NOT NULL DEFAULT 0 CHECK (cost_usd_delta >= 0),
      breach_reason TEXT CHECK (
        breach_reason IS NULL OR breach_reason IN ('max_turns', 'max_duration_ms', 'max_cost_usd')
      ),
      recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0)
    )
  `;

  yield* sql`
    CREATE INDEX factory_org_budget_events_by_project
    ON factory_org_budget_events (project_id, recorded_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_org_budget_events_by_request
    ON factory_org_budget_events (request_id, recorded_at_ms)
  `;

  /**
   * E-7 -> Milestone F immutable attributable run outcomes ledger.
   */
  yield* sql`
    CREATE TABLE factory_run_outcomes (
      outcome_id TEXT PRIMARY KEY CHECK (length(trim(outcome_id)) > 0),
      run_id TEXT NOT NULL UNIQUE CHECK (length(trim(run_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
      workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
      workflow_version INTEGER NOT NULL CHECK (workflow_version >= 1),
      harness_family TEXT NOT NULL CHECK (
        harness_family IN (
          'anthropic_claude_code',
          'openai_codex',
          'xai_grok_build',
          'meta_muse_code',
          'google_gemini'
        )
      ),
      model_id TEXT NOT NULL CHECK (length(trim(model_id)) > 0),
      effort_level TEXT,
      verdict_pass INTEGER NOT NULL CHECK (verdict_pass >= 0),
      verdict_fail INTEGER NOT NULL CHECK (verdict_fail >= 0),
      verdict_blocked INTEGER NOT NULL CHECK (verdict_blocked >= 0),
      verdict_exception INTEGER NOT NULL CHECK (verdict_exception >= 0),
      total_cost_usd REAL NOT NULL CHECK (total_cost_usd >= 0),
      total_duration_ms INTEGER NOT NULL CHECK (total_duration_ms >= 0),
      failure_signatures_json TEXT NOT NULL CHECK (length(failure_signatures_json) >= 2),
      completed_at_ms INTEGER NOT NULL CHECK (completed_at_ms >= 0)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX factory_run_outcomes_by_project
    ON factory_run_outcomes (project_id, completed_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_run_outcomes_by_workflow
    ON factory_run_outcomes (workflow_id, completed_at_ms)
  `;

  yield* sql`
    CREATE INDEX factory_run_outcomes_by_harness
    ON factory_run_outcomes (harness_family, completed_at_ms)
  `;

  yield* sql`
    CREATE TRIGGER factory_run_outcomes_no_update
    BEFORE UPDATE ON factory_run_outcomes
    BEGIN
      SELECT RAISE(ABORT, 'Attributable run outcomes are immutable');
    END
  `;

  yield* sql`
    CREATE TRIGGER factory_run_outcomes_no_delete
    BEFORE DELETE ON factory_run_outcomes
    BEGIN
      SELECT RAISE(ABORT, 'Attributable run outcomes cannot be deleted');
    END
  `;
});

const migration0004OpenPr = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE factory_org_role_policies
    SET allowed_actions_json = json_insert(allowed_actions_json, '$[#]', 'open_pr')
    WHERE role IN ('pm', 'developer', 'owner')
      AND NOT EXISTS (SELECT 1 FROM json_each(allowed_actions_json) WHERE value = 'open_pr')
  `;
});

const ORG_POLICY_MIGRATIONS = {
  "1_OrgRolePolicies": migration0001OrgRolePolicies,
  "2_OrgCredentials": migration0002OrgCredentials,
  "3_OrgBudgetsAndOutcomes": migration0003OrgBudgetsAndOutcomes,
  "4_OpenPr": migration0004OpenPr,
};

const loader = Migrator.fromRecord(ORG_POLICY_MIGRATIONS);

const LATEST_ORG_POLICY_MIGRATION_ID = Math.max(
  ...Object.keys(ORG_POLICY_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingOrgPolicyMigrations = Effect.fn(
  "OrgPolicyMigrations.hasPendingOrgPolicyMigrations",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${ORG_POLICY_MIGRATIONS_TABLE}
  `;
  if (ledger.length === 0) return true;
  const [latest] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM factory_org_policy_sql_migrations
  `;
  return (latest?.id ?? 0) < LATEST_ORG_POLICY_MIGRATION_ID;
});

export const runOrgPolicyMigrations = Effect.fn("OrgPolicyMigrations.runOrgPolicyMigrations")(
  function* () {
    if (!(yield* hasPendingOrgPolicyMigrations())) return [];
    return yield* run({ loader, table: ORG_POLICY_MIGRATIONS_TABLE });
  },
);

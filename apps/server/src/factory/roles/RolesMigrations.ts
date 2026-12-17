import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Independent SQLite migration ledger for C1-6 multi-PM project roles & request-to-project ACL.
 * `hasPendingRolesMigrations` stays strictly read-only so `PRAGMA query_only = ON` never locks.
 */
const MIGRATIONS_TABLE = "factory_roles_sql_migrations";

const migration0001 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_project_principals (
      actor_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(actor_id)) > 0),
      subject TEXT NOT NULL UNIQUE CHECK (length(trim(subject)) > 0),
      display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
      global_operator INTEGER NOT NULL DEFAULT 0 CHECK (global_operator IN (0, 1)),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_project_principals_by_subject
    ON factory_project_principals (subject)
  `;

  yield* sql`
    CREATE TABLE factory_project_memberships (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      role TEXT NOT NULL CHECK (role IN ('pm', 'developer', 'operator', 'owner')),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (project_id, actor_id, role)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_project_memberships_by_actor
    ON factory_project_memberships (actor_id, project_id)
  `;

  yield* sql`
    CREATE TABLE factory_request_project_map (
      request_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(request_id)) > 0),
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      bound_at_ms INTEGER NOT NULL CHECK (bound_at_ms >= 0)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX factory_request_project_map_by_project
    ON factory_request_project_map (project_id)
  `;
});

const migration0002 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE factory_project_memberships_v2 (
      project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
      actor_id TEXT NOT NULL CHECK (length(trim(actor_id)) > 0),
      role TEXT NOT NULL CHECK (
        role IN ('pm', 'developer', 'operator', 'owner', 'workflow_admin', 'gate_approver')
      ),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      PRIMARY KEY (project_id, actor_id, role)
    ) WITHOUT ROWID
  `;
  yield* sql`
    INSERT INTO factory_project_memberships_v2 (project_id, actor_id, role, updated_at_ms)
    SELECT project_id, actor_id, role, updated_at_ms FROM factory_project_memberships
  `;
  yield* sql`DROP TABLE factory_project_memberships`;
  yield* sql`ALTER TABLE factory_project_memberships_v2 RENAME TO factory_project_memberships`;
  yield* sql`
    CREATE INDEX factory_project_memberships_by_actor
    ON factory_project_memberships (actor_id, project_id)
  `;
});

const migration0003 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_project_memberships ADD COLUMN expires_at_ms INTEGER CHECK (expires_at_ms IS NULL OR (expires_at_ms > 0 AND role IN ('developer','pm')))`;
  yield* sql`CREATE TABLE factory_project_invitations (
    invite_id TEXT PRIMARY KEY NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    issuer_id TEXT NOT NULL,
    recipient_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('pm','developer')),
    guest_duration_ms INTEGER CHECK (guest_duration_ms IS NULL OR guest_duration_ms > 0),
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER,
    revoked_by TEXT,
    accepted_at_ms INTEGER,
    accepted_by TEXT,
    CHECK (accepted_at_ms IS NULL OR revoked_at_ms IS NULL)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX factory_project_invitations_by_project ON factory_project_invitations(project_id, expires_at_ms)`;
});

const migration0004 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_project_memberships
    ADD COLUMN submit_work INTEGER NOT NULL DEFAULT 0
    CHECK (submit_work = 0 OR (role = 'pm' AND submit_work = 1))`;
});

const migration0005 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE factory_project_invitations
    ADD COLUMN submit_work INTEGER NOT NULL DEFAULT 0
    CHECK (submit_work = 0 OR (role = 'pm' AND submit_work = 1))`;
});

const ROLES_MIGRATIONS = {
  "5_InvitationSubmission": migration0005,
  "4_PmSubmission": migration0004,
  "3_ProjectInvitations": migration0003,
  "1_ProjectRoles": migration0001,
  "2_AuthoringRoles": migration0002,
};

const loader = Migrator.fromRecord(ROLES_MIGRATIONS);

const LATEST_ROLES_MIGRATION_ID = Math.max(
  ...Object.keys(ROLES_MIGRATIONS).map((key) => Number.parseInt(key, 10)),
);

const run = Migrator.make({});

export const hasPendingRolesMigrations = Effect.fn("RolesMigrations.hasPendingRolesMigrations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
    `;
    if (ledger.length === 0) return true;
    const [latest] = yield* sql<{ readonly id: number | null }>`
      SELECT MAX(migration_id) AS id FROM factory_roles_sql_migrations
    `;
    return (latest?.id ?? 0) < LATEST_ROLES_MIGRATION_ID;
  },
);

export const runRolesMigrations = Effect.fn("RolesMigrations.runRolesMigrations")(function* () {
  if (!(yield* hasPendingRolesMigrations())) return [];
  return yield* run({ loader, table: MIGRATIONS_TABLE });
});

/** Read-only: true until the first owner is claimed, including before the roles tables exist. */
export const factoryNeedsInitialOwner = Effect.fn("RolesMigrations.factoryNeedsInitialOwner")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const table = yield* sql`
      SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_project_principals'
    `;
    if (table.length === 0) return true;
    const rows = yield* sql`SELECT 1 FROM factory_project_principals LIMIT 1`;
    return rows.length === 0;
  },
);

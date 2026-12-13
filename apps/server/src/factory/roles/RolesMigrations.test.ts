import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingRolesMigrations, runRolesMigrations } from "./RolesMigrations.ts";

it.effect("runs roles migrations cleanly and stays idempotent under query_only", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.isTrue(yield* hasPendingRolesMigrations());

    const applied = yield* runRolesMigrations();
    assert.deepStrictEqual(applied, [
      [1, "ProjectRoles"],
      [2, "AuthoringRoles"],
      [3, "ProjectInvitations"],
      [4, "PmSubmission"],
      [5, "InvitationSubmission"],
    ]);
    assert.isFalse(yield* hasPendingRolesMigrations());

    yield* sql`PRAGMA query_only = ON`;
    assert.isFalse(yield* hasPendingRolesMigrations());
    assert.deepStrictEqual(yield* runRolesMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("enforces role enum CHECK and unique subject constraints on roles tables", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runRolesMigrations();

    yield* sql`
      INSERT INTO factory_project_principals (
        actor_id, subject, display_name, global_operator, updated_at_ms
      ) VALUES ('pm-alice', 'subj-alice', 'PM Alice', 0, 1000)
    `;

    // Duplicate subject rejected.
    const dupSubjExit = yield* Effect.exit(sql`
      INSERT INTO factory_project_principals (
        actor_id, subject, display_name, global_operator, updated_at_ms
      ) VALUES ('pm-other', 'subj-alice', 'Other', 0, 1000)
    `);
    assert.isTrue(Exit.isFailure(dupSubjExit));

    // Invalid role rejected by CHECK constraint.
    const badRoleExit = yield* Effect.exit(sql`
      INSERT INTO factory_project_memberships (
        project_id, actor_id, role, updated_at_ms
      ) VALUES ('project-alpha', 'pm-alice', 'superadmin', 1000)
    `);
    assert.isTrue(Exit.isFailure(badRoleExit));

    // Valid memberships (including Milestone D workflow_admin & gate_approver) and request map succeed.
    yield* sql`
      INSERT INTO factory_project_memberships (
        project_id, actor_id, role, updated_at_ms
      ) VALUES ('project-alpha', 'pm-alice', 'pm', 1000)
    `;
    yield* sql`
      INSERT INTO factory_project_memberships (
        project_id, actor_id, role, updated_at_ms
      ) VALUES ('project-alpha', 'pm-alice', 'workflow_admin', 1000)
    `;
    yield* sql`
      INSERT INTO factory_project_memberships (
        project_id, actor_id, role, updated_at_ms
      ) VALUES ('project-alpha', 'pm-alice', 'gate_approver', 1000)
    `;
    yield* sql`
      INSERT INTO factory_request_project_map (
        request_id, project_id, bound_at_ms
      ) VALUES ('req:alpha-1', 'project-alpha', 1000)
    `;

    const rows = yield* sql<{ readonly project_id: string }>`
      SELECT project_id FROM factory_request_project_map WHERE request_id = 'req:alpha-1'
    `;
    assert.strictEqual(rows[0]!.project_id, "project-alpha");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

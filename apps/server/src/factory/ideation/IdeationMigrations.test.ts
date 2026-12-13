import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  FACTORY_IDEATION_MIGRATIONS_TABLE,
  hasPendingFactoryIdeationMigrations,
  runFactoryIdeationMigrations,
} from "./IdeationMigrations.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

it.effect(
  "runs ideation migrations cleanly and stays read-only safe under PRAGMA query_only = ON",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.strictEqual(FACTORY_IDEATION_MIGRATIONS_TABLE, "factory_ideation_sql_migrations");
      assert.isTrue(yield* hasPendingFactoryIdeationMigrations());

      const applied = yield* runFactoryIdeationMigrations();
      assert.deepStrictEqual(applied, [
        [1, "FactoryIdeationSchema"],
        [2, "FactoryIdeationRounds"],
        [3, "FactoryIdeationRoundPrompt"],
      ]);
      assert.isFalse(yield* hasPendingFactoryIdeationMigrations());

      yield* sql`PRAGMA query_only = ON`;
      assert.isFalse(yield* hasPendingFactoryIdeationMigrations());
      assert.deepStrictEqual(yield* runFactoryIdeationMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("enforces CHECK constraints and unique keys across all 5 ideation tables", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryIdeationMigrations();

    // Insert valid session
    yield* sql`
      INSERT INTO factory_ideation_sessions (
        session_id, project_id, request_id, owner_actor_id, stage, current_version,
        short_path_offered_version, short_path_reason, short_path_selected,
        yolo_enabled, yeet_enabled, yolo_built, yeet_built, yolo_sensitive_json,
        owner_wait_started_at_ms, update_wait_started_at_ms, created_at_ms, updated_at_ms
      ) VALUES (
        'sess:1', 'proj:1', 'req:1', 'pm-alice', 'discuss', 1,
        NULL, NULL, 0,
        0, 0, 0, 0, '[]',
        NULL, NULL, 1000, 1000
      )
    `;

    // Duplicate request_id rejected
    const dupReqExit = yield* Effect.exit(sql`
      INSERT INTO factory_ideation_sessions (
        session_id, project_id, request_id, stage, created_at_ms, updated_at_ms
      ) VALUES ('sess:2', 'proj:1', 'req:1', 'discuss', 1000, 1000)
    `);
    assert.isTrue(Exit.isFailure(dupReqExit));

    // Invalid stage rejected
    const badStageExit = yield* Effect.exit(sql`
      INSERT INTO factory_ideation_sessions (
        session_id, project_id, request_id, stage, created_at_ms, updated_at_ms
      ) VALUES ('sess:3', 'proj:1', 'req:3', 'unknown_stage', 1000, 1000)
    `);
    assert.isTrue(Exit.isFailure(badStageExit));

    // Valid question and invalid mode/audience checks
    yield* sql`
      INSERT INTO factory_ideation_questions (
        question_id, session_id, stage, text, audience, owner_decides, is_setup,
        recommended, status, answer_text, answered_by, answered_role, answered_by_mode,
        answer_seq, created_at_ms, updated_at_ms
      ) VALUES (
        'i1', 'sess:1', 'discuss', 'Should empty state show CTA?', 'product', 1, 0,
        'Yes', 'open', NULL, NULL, NULL, NULL, 0, 1000, 1000
      )
    `;

    const badAudienceExit = yield* Effect.exit(sql`
      INSERT INTO factory_ideation_questions (
        question_id, session_id, stage, text, audience, created_at_ms, updated_at_ms
      ) VALUES ('i2', 'sess:1', 'discuss', 'Q?', 'designer', 1000, 1000)
    `);
    assert.isTrue(Exit.isFailure(badAudienceExit));

    const badModeExit = yield* Effect.exit(sql`
      INSERT INTO factory_ideation_questions (
        question_id, session_id, stage, text, audience, answered_by_mode, created_at_ms, updated_at_ms
      ) VALUES ('i3', 'sess:1', 'discuss', 'Q?', 'engineer', 'invalid_mode', 1000, 1000)
    `);
    assert.isTrue(Exit.isFailure(badModeExit));

    // Valid version and sha256 length check
    yield* sql`
      INSERT INTO factory_ideation_versions (
        version_id, session_id, stage, version_number, content_json, content_sha256,
        accepted_by, accepted_at_ms, revision_reason, created_at_ms
      ) VALUES (
        'ver:1', 'sess:1', 'discuss', 1, '{"summary":"ok"}', ${SHA_A},
        NULL, NULL, NULL, 1000
      )
    `;

    const badShaExit = yield* Effect.exit(sql`
      INSERT INTO factory_ideation_versions (
        version_id, session_id, stage, version_number, content_json, content_sha256, created_at_ms
      ) VALUES ('ver:bad', 'sess:1', 'discuss', 2, '{"summary":"ok"}', 'short', 1000)
    `);
    assert.isTrue(Exit.isFailure(badShaExit));

    // Valid engineer note
    yield* sql`
      INSERT INTO factory_ideation_engineer_notes (
        note_id, session_id, text, status, accepted_by, accepted_by_mode, created_at_ms, accepted_at_ms
      ) VALUES (
        'note:1', 'sess:1', 'Deploy endpoint first', 'open', NULL, NULL, 1000, NULL
      )
    `;

    // Valid screenshot annotation and unique submission_id check
    yield* sql`
      INSERT INTO factory_screenshot_annotations (
        annotation_id, project_id, request_id, artifact_id, artifact_sha256,
        head_sha, build_id, criterion_id, intent_revision, author_id, submission_id,
        marks_json, dispositions_json, created_at_ms
      ) VALUES (
        'ann:1', 'proj:1', 'req:1', 'art:1', ${SHA_B},
        'deadbeef01', 'build:1', 'crit:1', 1, 'pm-alice', 'sub:1',
        '[{"n":1,"kind":"pin","x":0.5,"y":0.5,"comment":"Fix alignment"}]', '[]', 1000
      )
    `;

    const dupSubExit = yield* Effect.exit(sql`
      INSERT INTO factory_screenshot_annotations (
        annotation_id, project_id, request_id, artifact_id, artifact_sha256,
        head_sha, build_id, criterion_id, intent_revision, author_id, submission_id,
        marks_json, dispositions_json, created_at_ms
      ) VALUES (
        'ann:2', 'proj:1', 'req:1', 'art:1', ${SHA_B},
        'deadbeef01', 'build:1', 'crit:1', 1, 'pm-alice', 'sub:1',
        '[]', '[]', 1001
      )
    `);
    assert.isTrue(Exit.isFailure(dupSubExit));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("allows one running round per session and one row per round key", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryIdeationMigrations();
    const insert = (roundKey: string, status: string) => sql`
      INSERT INTO factory_ideation_rounds (
        session_id, round_key, stage, node_id, status, created_at_ms, updated_at_ms
      ) VALUES ('sess:1', ${roundKey}, 'discuss', 'discuss', ${status}, 1000, 1000)
    `;
    yield* insert("r1", "running");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(insert("r2", "running"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(insert("r1", "recorded"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(insert("r3", "accepted"))));
    yield* insert("r2", "malformed");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

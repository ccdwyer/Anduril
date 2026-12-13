import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import {
  hasPendingFactoryEvidenceMigrations,
  runFactoryEvidenceMigrations,
} from "./EvidenceMigrations.ts";

const validArtifactParams = {
  artifactId: "art:1",
  requestId: "req:1",
  runId: "run:1",
  stepId: "step:1",
  attemptId: "att:1",
  criterionId: "crit:1",
  buildId: "build:1",
  headRevision: "abcdef123456",
  toolCallId: "tool:1",
  contentSha256: "a".repeat(64),
  intentRevision: 1,
  viewersJson: '["environment-owner"]',
  kind: "screenshot",
  mimeType: "image/png",
  bytes: 128,
  relPath: "a".repeat(64),
  recordedAtMs: 1_700_000_000_000,
};

const insertArtifact = (
  sql: SqlClient.SqlClient,
  overrides: Partial<Record<keyof typeof validArtifactParams, unknown>> = {},
) => {
  const p = { ...validArtifactParams, ...overrides };
  return sql`
    INSERT INTO factory_evidence_artifacts (
      artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
      head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
      kind, mime_type, bytes, rel_path, recorded_at_ms
    ) VALUES (
      ${p.artifactId}, ${p.requestId}, ${p.runId}, ${p.stepId}, ${p.attemptId},
      ${p.criterionId}, ${p.buildId}, ${p.headRevision}, ${p.toolCallId},
      ${p.contentSha256}, ${p.intentRevision}, ${p.viewersJson}, ${p.kind},
      ${p.mimeType}, ${p.bytes}, ${p.relPath}, ${p.recordedAtMs}
    )
  `;
};

it.effect("runs evidence migrations cleanly and stays idempotent under query_only", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.isTrue(yield* hasPendingFactoryEvidenceMigrations());

    const applied = yield* runFactoryEvidenceMigrations();
    assert.deepStrictEqual(applied, [
      [1, "FactoryEvidenceArtifacts"],
      [2, "FactoryEvidenceVerdicts"],
      [3, "AndroidCriteriaPlatform"],
      [4, "VerdictBuildHeadBinding"],
      [5, "ArtifactRestrictedViewers"],
    ]);
    assert.isFalse(yield* hasPendingFactoryEvidenceMigrations());

    // Second run is a no-op even under read-only pragma.
    yield* sql`PRAGMA query_only = ON`;
    assert.isFalse(yield* hasPendingFactoryEvidenceMigrations());
    assert.deepStrictEqual(yield* runFactoryEvidenceMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "enforces SQLite NOT NULL and CHECK constraints on all 8 artifact bindings and verdict enum",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runFactoryEvidenceMigrations();

      // Valid row succeeds.
      yield* insertArtifact(sql);

      // All 8 § 3.7 bindings rejected when null or empty/invalid directly in SQLite.
      const invalidCases: ReadonlyArray<{
        readonly label: string;
        readonly overrides: Partial<Record<keyof typeof validArtifactParams, unknown>>;
      }> = [
        { label: "null build_id", overrides: { artifactId: "art:bad1", buildId: null } },
        { label: "empty build_id", overrides: { artifactId: "art:bad2", buildId: "   " } },
        { label: "empty head_revision", overrides: { artifactId: "art:bad3", headRevision: "" } },
        { label: "empty attempt_id", overrides: { artifactId: "art:bad4", attemptId: "" } },
        { label: "empty criterion_id", overrides: { artifactId: "art:bad5", criterionId: "" } },
        { label: "empty tool_call_id", overrides: { artifactId: "art:bad6", toolCallId: "" } },
        {
          label: "short content_sha256",
          overrides: { artifactId: "art:bad7", contentSha256: "abc" },
        },
        {
          label: "negative intent_revision",
          overrides: { artifactId: "art:bad8", intentRevision: -1 },
        },
        {
          label: "empty viewers_json array",
          overrides: { artifactId: "art:bad9", viewersJson: "[]" },
        },
      ];

      for (const tc of invalidCases) {
        const exit = yield* Effect.exit(insertArtifact(sql, tc.overrides));
        assert.isTrue(Exit.isFailure(exit), `Expected SQLite constraint failure for ${tc.label}`);
      }

      // Verdict enum CHECK rejects anything outside ('pass','fail','blocked','exception').
      const badVerdictExit = yield* Effect.exit(sql`
      INSERT INTO factory_evidence_verdicts (
        verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
        plugin_name, plugin_version, verdict, executed, expected_summary, observed_summary,
        artifact_ids_json, recorded_at_ms
      ) VALUES (
        'v:bad', 'crit:1', 'req:1', 'run:1', 'att:1', 1, 'web', '1.0.0', 'maybe', 1,
        'exp', 'obs', '[]', 1000
      )
    `);
      assert.isTrue(Exit.isFailure(badVerdictExit));

      // Widened platform CHECK accepts web, ios, and android while rejecting unknown platforms.
      for (const [idx, platform] of (["web", "ios", "android"] as const).entries()) {
        yield* sql`
          INSERT INTO factory_evidence_criteria (
            criterion_id, request_id, intent_revision, platform, title,
            expectation_text, text_sha256, scope_step_ids_json, created_at_ms
          ) VALUES (
            ${`crit:plat-${idx}`}, 'req:1', 1, ${platform}, ${`Title ${platform}`},
            'Expectation', ${"b".repeat(64)}, '["step:1"]', 1000
          )
        `;
      }
      const badPlatformExit = yield* Effect.exit(sql`
        INSERT INTO factory_evidence_criteria (
          criterion_id, request_id, intent_revision, platform, title,
          expectation_text, text_sha256, scope_step_ids_json, created_at_ms
        ) VALUES (
          'crit:bad-plat', 'req:1', 1, 'desktop', 'Invalid',
          'Expectation', ${"c".repeat(64)}, '["step:1"]', 1000
        )
      `);
      assert.isTrue(Exit.isFailure(badPlatformExit));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("3_AndroidCriteriaPlatform preserves existing web/ios rows when upgrading from v2", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Simulate a pre-E database already at migration v2 with an existing web criterion row.
    yield* sql`
      CREATE TABLE factory_evidence_sql_migrations (
        migration_id integer primary key not null,
        created_at datetime not null default current_timestamp,
        name VARCHAR(255) NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE factory_evidence_criteria (
        criterion_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(criterion_id)) > 0),
        request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
        intent_revision INTEGER NOT NULL CHECK (intent_revision >= 0),
        platform TEXT NOT NULL CHECK (platform IN ('web', 'ios')),
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        expectation_text TEXT NOT NULL CHECK (length(trim(expectation_text)) > 0),
        text_sha256 TEXT NOT NULL CHECK (length(text_sha256) = 64),
        scope_step_ids_json TEXT NOT NULL CHECK (
          length(trim(scope_step_ids_json)) > 0
          AND json_valid(scope_step_ids_json)
          AND json_type(scope_step_ids_json) = 'array'
          AND json_array_length(scope_step_ids_json) > 0
        ),
        created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
      ) WITHOUT ROWID
    `;
    yield* sql`
      INSERT INTO factory_evidence_sql_migrations (migration_id, name)
      VALUES (1, 'FactoryEvidenceArtifacts'), (2, 'FactoryEvidenceVerdicts')
    `;
    yield* sql`
      INSERT INTO factory_evidence_criteria (
        criterion_id, request_id, intent_revision, platform, title,
        expectation_text, text_sha256, scope_step_ids_json, created_at_ms
      ) VALUES (
        'crit:legacy-web', 'req:legacy', 1, 'web', 'Legacy web criterion',
        'Renders cleanly', ${"d".repeat(64)}, '["step:1"]', 1000
      )
    `;

    assert.isTrue(yield* hasPendingFactoryEvidenceMigrations());
    const applied = yield* runFactoryEvidenceMigrations();
    assert.deepStrictEqual(applied, [
      [3, "AndroidCriteriaPlatform"],
      [4, "VerdictBuildHeadBinding"],
      [5, "ArtifactRestrictedViewers"],
    ]);
    assert.isFalse(yield* hasPendingFactoryEvidenceMigrations());

    yield* sql`
      INSERT INTO factory_evidence_criteria (
        criterion_id, request_id, intent_revision, platform, title,
        expectation_text, text_sha256, scope_step_ids_json, created_at_ms
      ) VALUES (
        'crit:new-android', 'req:legacy', 1, 'android', 'Android criterion',
        'Launches APK', ${"e".repeat(64)}, '["step:2"]', 2000
      )
    `;

    const rows = yield* sql<{ readonly criterion_id: string; readonly platform: string }>`
      SELECT criterion_id, platform FROM factory_evidence_criteria ORDER BY criterion_id ASC
    `;
    assert.deepStrictEqual(
      rows.map((r) => [r.criterion_id, r.platform]),
      [
        ["crit:legacy-web", "web"],
        ["crit:new-android", "android"],
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("keeps recorded viewers as a restriction unless a verifier plugin recorded the row", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryEvidenceMigrations();
    yield* sql`ALTER TABLE factory_evidence_artifacts DROP COLUMN restricted_viewers_json`;
    yield* sql`DELETE FROM factory_evidence_sql_migrations WHERE migration_id >= 5`;
    const hex = "0123456789abcdef";
    const rows = {
      web: `web-verifier:${hex}`,
      ios: `ios-verifier:${hex}`,
      android: `android-verifier:${hex}`,
      pilot: "tool:fixture:crit:1",
      longer: `web-verifier:${hex}0`,
      nonHex: `web-verifier:${hex.slice(0, 15)}g`,
      upper: `web-verifier:${hex.toUpperCase()}`,
      suffixed: `web-verifier:${hex}/x`,
      bare: "web-verifier:",
    };
    for (const [id, toolCallId] of Object.entries(rows)) {
      yield* insertArtifact(sql, { artifactId: `art:${id}`, toolCallId });
    }
    yield* runFactoryEvidenceMigrations();
    const restricted = yield* sql<{ artifact_id: string; restricted_viewers_json: string | null }>`
      SELECT artifact_id, restricted_viewers_json FROM factory_evidence_artifacts
      ORDER BY artifact_id
    `;
    assert.deepStrictEqual(
      Object.fromEntries(restricted.map((row) => [row.artifact_id, row.restricted_viewers_json])),
      {
        "art:android": null,
        "art:bare": validArtifactParams.viewersJson,
        "art:ios": null,
        "art:longer": validArtifactParams.viewersJson,
        "art:nonHex": validArtifactParams.viewersJson,
        "art:pilot": validArtifactParams.viewersJson,
        "art:suffixed": validArtifactParams.viewersJson,
        "art:upper": validArtifactParams.viewersJson,
        "art:web": null,
      },
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

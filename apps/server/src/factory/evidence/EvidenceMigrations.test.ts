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
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

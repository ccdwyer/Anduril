// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 test digests & disk file removal verification.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../audit/AuditLogPort.ts";
import {
  makeFakeBlobStorageBackendPort,
  makeFakeDeletionHooksPort,
} from "../fakes/FakeOpsPorts.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import { runFactorySnapshotMigrations } from "../../evidence/snapshots/SnapshotMigrations.ts";
import { layer as auditLogLayer } from "../audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../audit/ComplianceMigrations.ts";
import {
  layer as retentionSweeperLayer,
  layerWith as retentionSweeperLayerWith,
  RetentionSweeper,
} from "./RetentionSweeper.ts";

const sha = (input: string) => NodeCrypto.createHash("sha256").update(input).digest("hex");
const MS_PER_DAY = 86_400_000;

describe("RetentionSweeper", () => {
  it.effect(
    "expires ambient snapshots and artifacts per RetentionPolicy while skipping active legal holds",
    () => {
      const blobController = makeFakeBlobStorageBackendPort();
      const hooksController = makeFakeDeletionHooksPort({ derivedCountPerArtifact: 2 });
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const sweeper = retentionSweeperLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, blobController.layer, hooksController.layer, audit)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        blobController.layer,
        hooksController.layer,
        audit,
        sweeper,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* runFactorySnapshotMigrations();
        yield* runFactoryEvidenceMigrations();

        const sql = yield* SqlClient.SqlClient;
        const service = yield* RetentionSweeper;
        const auditLog = yield* AuditLogPort;

        const proj = ProjectId.make("proj-retention");
        const nowMs = 100 * MS_PER_DAY;

        // Policy: snapshots expire after 3 days, artifacts after 10 days
        yield* sql`
          INSERT INTO factory_retention_policies (
            project_id, ambient_snapshot_retention_days, artifact_retention_days,
            audit_retention_days, updated_at_ms
          ) VALUES (${proj}, 3, 10, 365, ${nowMs})
        `;

        // Seed 3 ambient snapshots:
        // - snap-expired (5 days old, no hold) -> should sweep
        // - snap-held (6 days old, request under active legal hold) -> MUST skip
        // - snap-fresh (1 day old, not expired) -> stays
        const shaExp = sha("snap-expired");
        const shaHeld = sha("snap-held");
        const shaFresh = sha("snap-fresh");
        yield* blobController.service.putBlob(shaExp, new Uint8Array([1, 2, 3]));
        yield* blobController.service.putBlob(shaHeld, new Uint8Array([4, 5, 6]));
        yield* blobController.service.putBlob(shaFresh, new Uint8Array([7, 8, 9]));

        yield* sql`
          INSERT INTO factory_snapshots (
            snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
            source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
          ) VALUES
            ('snap-expired', 'req-1', 'run-1', ${proj}, ${nowMs - 5 * MS_PER_DAY}, 'sampler_30s', 'web', ${shaExp}, 3, 'image/png', 'snap-expired.png', ${nowMs + MS_PER_DAY}),
            ('snap-held', 'req-held', 'run-2', ${proj}, ${nowMs - 6 * MS_PER_DAY}, 'sampler_30s', 'web', ${shaHeld}, 3, 'image/png', 'snap-held.png', ${nowMs - MS_PER_DAY}),
            ('snap-fresh', 'req-3', 'run-3', ${proj}, ${nowMs - 1 * MS_PER_DAY}, 'interaction', 'web', ${shaFresh}, 3, 'image/png', 'snap-fresh.png', ${nowMs + 5 * MS_PER_DAY})
        `;

        // Active legal hold on req-held
        yield* sql`
          INSERT INTO factory_legal_holds (
            hold_id, project_id, target_kind, target_id, owner_id, reason, created_at_ms
          ) VALUES (
            'hold-req', ${proj}, 'request', 'req-held', 'counsel-1', 'Active preservation notice', ${nowMs - 2 * MS_PER_DAY}
          )
        `;

        yield* sql`INSERT INTO factory_restore_recovery_state(singleton_id,mode,restored_from_backup_id,missing_blob_count,entered_at_ms,updated_at_ms) VALUES(1,'read_only_recovery','backup',0,1,1)`;
        assert.strictEqual(
          (yield* Effect.flip(service.sweepExpiredSnapshots(nowMs, proj))).reason,
          "not_permitted",
        );
        assert.isTrue(yield* blobController.service.hasBlob(shaExp));
        yield* sql`UPDATE factory_restore_recovery_state SET mode='normal'`;
        const snapResult = yield* service.sweepExpiredSnapshots(nowMs, proj);
        assert.deepStrictEqual(snapResult.sweptSnapshotIds, ["snap-expired"]);
        assert.deepStrictEqual(snapResult.skippedUnderHoldIds, ["snap-held"]);
        assert.isFalse(yield* blobController.service.hasBlob(shaExp));
        assert.isTrue(yield* blobController.service.hasBlob(shaHeld));
        assert.isTrue(yield* blobController.service.hasBlob(shaFresh));

        // Seed 2 artifacts: one expired & unheld, one expired & directly held
        const artExpSha = shaHeld;
        const artHeldSha = sha("art-held");
        yield* blobController.service.putBlob(artExpSha, new Uint8Array([10, 11]));
        yield* blobController.service.putBlob(artHeldSha, new Uint8Array([12, 13]));

        yield* sql`
          INSERT INTO factory_evidence_artifacts (
            artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
            head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
            kind, mime_type, bytes, rel_path, recorded_at_ms
          ) VALUES
            ('art-expired', 'req-1', 'run-1', 'step-1', 'att-1', 'crit-1', 'b-1', 'rev-1', 'tc-1', ${artExpSha}, 1, '["pm-1"]', 'screenshot', 'image/png', 2, ${artExpSha}, ${nowMs - 20 * MS_PER_DAY}),
            ('art-held', 'req-2', 'run-2', 'step-1', 'att-2', 'crit-1', 'b-1', 'rev-1', 'tc-2', ${artHeldSha}, 1, '["pm-1"]', 'screenshot', 'image/png', 2, ${artHeldSha}, ${nowMs - 20 * MS_PER_DAY})
        `;

        yield* sql`
          INSERT INTO factory_legal_holds (
            hold_id, project_id, target_kind, target_id, owner_id, reason, created_at_ms
          ) VALUES (
            'hold-art', ${proj}, 'artifact', 'art-held', ${SteeringAuthorId.make("counsel-1")}, 'Hold artifact', ${nowMs - MS_PER_DAY}
          )
        `;

        const unsafe = yield* Effect.flip(
          service.sweepExpiredArtifacts({ projectId: proj, nowMs }),
        );
        assert.strictEqual(unsafe.reason, "invalid_input");
        assert.isTrue(yield* blobController.service.hasBlob(artExpSha));
        assert.strictEqual(hooksController.deletedArtifacts.length, 0);
        yield* sql`CREATE TABLE factory_request_project_map (request_id TEXT PRIMARY KEY, project_id TEXT)`;
        yield* sql`INSERT INTO factory_request_project_map VALUES ('req-1', ${proj}), ('req-2', ${proj})`;
        const artResult = yield* service.sweepExpiredArtifacts({ projectId: proj, nowMs });
        assert.deepStrictEqual(artResult.sweptArtifactIds, [ArtifactId.make("art-expired")]);
        assert.deepStrictEqual(artResult.skippedUnderHoldIds, [ArtifactId.make("art-held")]);
        assert.strictEqual(artResult.purgedDerivedCount, 2);
        assert.isTrue(yield* blobController.service.hasBlob(artExpSha));
        assert.isTrue(yield* blobController.service.hasBlob(artHeldSha));
        assert.strictEqual(hooksController.deletedArtifacts.length, 1);

        // Verify tombstones and audit events recorded
        const tombstones = yield* sql<{ readonly target_id: string; readonly target_kind: string }>`
          SELECT target_id, target_kind FROM factory_deletion_tombstones ORDER BY target_kind, target_id
        `;
        assert.deepStrictEqual(tombstones, [
          { target_id: "art-expired", target_kind: "artifact" },
          { target_id: "snap-expired", target_kind: "snapshot" },
        ]);

        const auditEvents = yield* auditLog.query({ category: "retention" });
        assert.strictEqual(auditEvents.length, 2);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "S3-05: project-A sweep never deletes project-B artifacts or artifacts held by project B",
    () => {
      const blobController = makeFakeBlobStorageBackendPort();
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const sweeper = retentionSweeperLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, blobController.layer, audit)),
      );
      const testLayer = Layer.mergeAll(sqlite, blobController.layer, audit, sweeper);

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* runFactoryEvidenceMigrations();

        const sql = yield* SqlClient.SqlClient;
        const service = yield* RetentionSweeper;
        const projA = ProjectId.make("proj-sweep-a");
        const projB = ProjectId.make("proj-sweep-b");
        const nowMs = 300 * MS_PER_DAY;

        yield* sql`
          CREATE TABLE factory_request_project_map (
            request_id TEXT PRIMARY KEY NOT NULL,
            project_id TEXT NOT NULL,
            bound_at_ms INTEGER NOT NULL
          ) WITHOUT ROWID
        `;
        yield* sql`
          INSERT INTO factory_request_project_map VALUES
            ('req-a-old', ${projA}, 1000),
            ('req-b-old', ${projB}, 1000)
        `;

        const shaA = sha("art-a-old");
        const shaB = sha("art-b-old");
        yield* blobController.service.putBlob(shaA, new Uint8Array([1]));
        yield* blobController.service.putBlob(shaB, new Uint8Array([2]));

        yield* sql`
          INSERT INTO factory_evidence_artifacts (
            artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
            head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
            kind, mime_type, bytes, rel_path, recorded_at_ms
          ) VALUES
            ('art-a-old', 'req-a-old', 'run-a', 'step-1', 'att-1', 'crit-1', 'b-1', 'rev-1', 'tc-1', ${shaA}, 1, '["pm-a"]', 'screenshot', 'image/png', 1, ${shaA}, ${nowMs - 200 * MS_PER_DAY}),
            ('art-b-old', 'req-b-old', 'run-b', 'step-1', 'att-1', 'crit-1', 'b-1', 'rev-1', 'tc-1', ${shaB}, 1, '["pm-b"]', 'screenshot', 'image/png', 1, ${shaB}, ${nowMs - 200 * MS_PER_DAY})
        `;

        // Project B places a cross-project hold on art-a-old as well
        yield* sql`
          INSERT INTO factory_legal_holds (
            hold_id, project_id, target_kind, target_id, owner_id, reason, created_at_ms
          ) VALUES (
            'hold-b-on-a', ${projB}, 'artifact', 'art-a-old', ${SteeringAuthorId.make("counsel-b")}, 'Cross-project hold', ${nowMs - MS_PER_DAY}
          )
        `;

        const res = yield* service.sweepExpiredArtifacts({ projectId: projA, nowMs });
        assert.deepStrictEqual(res.sweptArtifactIds, []);
        assert.deepStrictEqual(res.skippedUnderHoldIds, [ArtifactId.make("art-a-old")]);
        assert.isTrue(yield* blobController.service.hasBlob(shaA));
        assert.isTrue(yield* blobController.service.hasBlob(shaB));
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "R2-S3-03 & R2-S3-08: layerWith({ snapshotsDir, evidenceDir }) removes expired snapshot and artifact files on disk",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-sweep-disk-"));
      const snapshotsDir = NodePath.join(tmpDir, "snapshots");
      const evidenceDir = NodePath.join(tmpDir, "evidence");
      NodeFS.mkdirSync(NodePath.join(snapshotsDir, "run-disk-1"), { recursive: true });
      NodeFS.mkdirSync(evidenceDir, { recursive: true });

      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const sweeper = retentionSweeperLayerWith({ snapshotsDir, evidenceDir }).pipe(
        Layer.provide(sqlite),
      );
      const testLayer = Layer.mergeAll(sqlite, sweeper);

      return Effect.ensuring(
        Effect.gen(function* () {
          yield* runComplianceMigrations();
          yield* runFactorySnapshotMigrations();
          yield* runFactoryEvidenceMigrations();

          const sql = yield* SqlClient.SqlClient;
          const service = yield* RetentionSweeper;
          const proj = ProjectId.make("proj-disk-sweep");
          const nowMs = 100 * MS_PER_DAY;

          const snapSha = sha("disk-snap-bytes");
          const snapRelPath = NodePath.join("run-disk-1", `${snapSha}.png`);
          const snapFullPath = NodePath.join(snapshotsDir, snapRelPath);
          NodeFS.writeFileSync(snapFullPath, new Uint8Array([1, 2, 3]));

          const artSha = sha("disk-art-bytes");
          const artFullPath = NodePath.join(evidenceDir, artSha);
          NodeFS.writeFileSync(artFullPath, new Uint8Array([4, 5, 6]));

          yield* sql`
            INSERT INTO factory_snapshots (
              snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
              source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
            ) VALUES (
              'snap-disk-1', 'req-1', 'run-disk-1', ${proj}, ${nowMs - 20 * MS_PER_DAY}, 'sampler_30s',
              'web', ${snapSha}, 3, 'image/png', ${snapRelPath}, ${nowMs - MS_PER_DAY}
            )
          `;
          yield* sql`
            INSERT INTO factory_evidence_artifacts (
              artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
              head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
              kind, mime_type, bytes, rel_path, recorded_at_ms
            ) VALUES (
              'art-disk-1', 'req-1', 'run-disk-1', 'step-1', 'att-1', 'crit-1', 'b-1',
              'rev-1', 'tc-1', ${artSha}, 1, '["pm-1"]', 'screenshot', 'image/png',
              3, ${artSha}, ${nowMs - 100 * MS_PER_DAY}
            )
          `;

          const snapRes = yield* service.sweepExpiredSnapshots(nowMs, proj);
          assert.deepStrictEqual(snapRes.sweptSnapshotIds, ["snap-disk-1"]);
          assert.isFalse(NodeFS.existsSync(snapFullPath));

          yield* sql`CREATE TABLE factory_request_project_map (request_id TEXT PRIMARY KEY, project_id TEXT)`;
          yield* sql`INSERT INTO factory_request_project_map VALUES ('req-1', ${proj})`;
          const artRes = yield* service.sweepExpiredArtifacts({ projectId: proj, nowMs });
          assert.deepStrictEqual(artRes.sweptArtifactIds, [ArtifactId.make("art-disk-1")]);
          assert.isFalse(NodeFS.existsSync(artFullPath));
        }).pipe(Effect.provide(testLayer)),
        Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      );
    },
  );
});

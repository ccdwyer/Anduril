// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 test digests & temp local evidenceDir cleanup tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { ArtifactId, CriterionId } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../../config.ts";
import { ArtifactStorePort } from "../../evidence/artifacts/ArtifactStorePort.ts";
import { makeFakeProjectRoleStore } from "../../fleet/fakes/FakeFleetPorts.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../audit/AuditLogPort.ts";
import { RetentionDeletionPort } from "./RetentionDeletionPort.ts";
import {
  makeFakeBlobStorageBackendPort,
  makeFakeDeletionHooksPort,
} from "../fakes/FakeOpsPorts.ts";
import * as ArtifactStore from "../../evidence/artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import { runFactorySnapshotMigrations } from "../../evidence/snapshots/SnapshotMigrations.ts";
import { layer as auditLogLayer } from "../audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../audit/ComplianceMigrations.ts";
import {
  deleteDecisionCascade,
  layer as cascadingDeleterLayer,
  RetentionPolicyActor,
} from "./CascadingDeleter.ts";

const sha = (input: string) => NodeCrypto.createHash("sha256").update(input).digest("hex");

describe("CascadingDeleter", () => {
  it.effect("preserves a held snapshot's shared blob during fallback artifact deletion", () => {
    const blobs = makeFakeBlobStorageBackendPort();
    const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
    const services = Layer.merge(sqlite, blobs.layer);
    const deleter = cascadingDeleterLayer.pipe(Layer.provide(services));

    return Effect.gen(function* () {
      yield* runComplianceMigrations();
      yield* runFactoryEvidenceMigrations();
      yield* runFactorySnapshotMigrations();
      const sql = yield* SqlClient.SqlClient;
      const retention = yield* RetentionDeletionPort;
      const digest = sha("shared");
      yield* blobs.service.putBlob(digest, new TextEncoder().encode("shared"));
      yield* sql`
        INSERT INTO factory_evidence_artifacts (
          artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
          head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
          kind, mime_type, bytes, rel_path, recorded_at_ms
        ) VALUES (
          'art', 'req', 'run', 'step', 'attempt', 'crit', 'build',
          'rev', 'call', ${digest}, 1, '["owner"]', 'screenshot', 'image/png', 6, ${digest}, 1000
        )
      `;
      yield* sql`
        INSERT INTO factory_snapshots (
          snapshot_id, request_id, run_id, project_id, captured_at_ms, trigger,
          source_identity, frame_sha256, bytes, mime_type, rel_path, expires_at_ms
        ) VALUES (
          'snap', 'held-req', 'held-run', 'other', 1000, 'interaction',
          'web', ${digest}, 6, 'image/png', 'snap.png', 2000
        )
      `;
      yield* retention.placeLegalHold({
        projectId: ProjectId.make("other"),
        targetKind: "request",
        targetId: "held-req",
        ownerId: SteeringAuthorId.make("owner"),
        reason: "Preserve snapshot",
      });

      const result = yield* retention.deleteArtifactCascade({
        projectId: ProjectId.make("project"),
        artifactId: ArtifactId.make("art"),
        actorId: SteeringAuthorId.make("operator"),
        reason: "Remove artifact",
      });
      assert.isTrue(result.deleted);
      assert.isTrue(yield* blobs.service.hasBlob(digest));
    }).pipe(Effect.provide(Layer.merge(services, deleter)));
  });

  it.effect(
    "blocks artifact deletion while under legal hold, then removes blob, records tombstone, and notifies DeletionHooksPort after release",
    () => {
      const blobController = makeFakeBlobStorageBackendPort();
      const hooksController = makeFakeDeletionHooksPort({ derivedCountPerArtifact: 3 });
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const deleter = cascadingDeleterLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, blobController.layer, hooksController.layer, audit)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        blobController.layer,
        hooksController.layer,
        audit,
        deleter,
      );

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* runFactoryEvidenceMigrations();

        const sql = yield* SqlClient.SqlClient;
        const retention = yield* RetentionDeletionPort;
        const auditLog = yield* AuditLogPort;

        const proj = ProjectId.make("proj-cascade");
        const artId = ArtifactId.make("art-001");
        const decId = SteeringDecisionId.make("dec-001");
        const owner = SteeringAuthorId.make("legal-owner");
        const operator = SteeringAuthorId.make("ops-admin");
        const blobSha = sha("artifact-payload-001");

        yield* blobController.service.putBlob(blobSha, new Uint8Array([1, 2, 3, 4]));
        yield* sql`
          INSERT INTO factory_evidence_artifacts (
            artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
            head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
            kind, mime_type, bytes, rel_path, recorded_at_ms
          ) VALUES (
            ${artId}, 'req-001', 'run-001', 'step-1', 'att-1', 'crit-1', 'b-1',
            'rev-1', 'tc-1', ${blobSha}, 1, '["pm-1"]', 'screenshot', 'image/png',
            4, ${blobSha}, 1000
          )
        `;

        // Set & retrieve retention policy
        const savedPolicy = yield* retention.setRetentionPolicy({
          projectId: proj,
          ambientSnapshotRetentionDays: 5,
          artifactRetentionDays: 30,
          auditRetentionDays: 365,
          updatedAtMs: 1_500,
        });
        assert.strictEqual(savedPolicy.ambientSnapshotRetentionDays, 5);
        const fetchedPolicy = yield* retention.getRetentionPolicy(proj);
        assert.isTrue(Option.isSome(fetchedPolicy));
        if (Option.isSome(fetchedPolicy)) {
          assert.strictEqual(fetchedPolicy.value.artifactRetentionDays, 30);
        }

        // Place legal hold on artifact
        const hold = yield* retention.placeLegalHold({
          projectId: proj,
          targetKind: "artifact",
          targetId: artId,
          ownerId: owner,
          reason: "Audit preservation",
          nowMs: 2_000,
        });
        assert.isNull(hold.releasedAtMs);
        assert.isTrue(
          Option.isSome(
            yield* retention.isUnderLegalHold({
              projectId: proj,
              targetKind: "artifact",
              targetId: artId,
            }),
          ),
        );

        // Attempt deletion while under legal hold -> strictly refused
        const blocked = yield* retention.deleteArtifactCascade({
          projectId: proj,
          artifactId: artId,
          actorId: operator,
          reason: "Cleanup request",
          nowMs: 2_500,
        });
        assert.isFalse(blocked.deleted);
        assert.strictEqual(blocked.blockedByHoldId, hold.holdId);
        assert.isNull(blocked.tombstoneRecordedAtMs);
        assert.isTrue(yield* blobController.service.hasBlob(blobSha));
        assert.strictEqual(hooksController.deletedArtifacts.length, 0);

        // Release legal hold
        const released = yield* retention.releaseLegalHold({
          projectId: proj,
          holdId: hold.holdId,
          actorId: owner,
          reason: "Hold cleared",
          nowMs: 3_000,
        });
        assert.strictEqual(released.releasedAtMs, 3_000);
        assert.isTrue(
          Option.isNone(
            yield* retention.isUnderLegalHold({
              projectId: proj,
              targetKind: "artifact",
              targetId: artId,
            }),
          ),
        );

        // Delete now succeeds: removes blob, records tombstone, invokes DeletionHooksPort
        const deleted = yield* retention.deleteArtifactCascade({
          projectId: proj,
          artifactId: artId,
          actorId: operator,
          reason: "Post-hold purge",
          nowMs: 3_500,
        });
        assert.isTrue(deleted.deleted);
        assert.isNull(deleted.blockedByHoldId);
        assert.strictEqual(deleted.purgedDerivedCount, 3);
        assert.strictEqual(deleted.tombstoneRecordedAtMs, 3_500);
        assert.isFalse(yield* blobController.service.hasBlob(blobSha));
        assert.strictEqual(hooksController.deletedArtifacts.length, 1);

        // Verify decision cascade deletion hook & hold protection (Milestone F readiness)
        const decHold = yield* retention.placeLegalHold({
          projectId: proj,
          targetKind: "decision",
          targetId: decId,
          ownerId: owner,
          reason: "Decision hold",
          nowMs: 4_000,
        });
        const decBlocked = yield* deleteDecisionCascade({
          projectId: proj,
          decisionId: decId,
          actorId: operator,
          reason: "Purge decision",
          nowMs: 4_100,
        });
        assert.isFalse(decBlocked.deleted);
        assert.strictEqual(decBlocked.blockedByHoldId, decHold.holdId);

        yield* retention.releaseLegalHold({
          projectId: proj,
          holdId: decHold.holdId,
          actorId: owner,
          nowMs: 4_200,
        });
        const decDeleted = yield* deleteDecisionCascade({
          projectId: proj,
          decisionId: decId,
          actorId: operator,
          reason: "Purge decision after release",
          nowMs: 4_300,
        });
        assert.isTrue(decDeleted.deleted);
        assert.strictEqual(decDeleted.purgedDerivedCount, 3);
        assert.strictEqual(hooksController.deletedDecisions.length, 1);

        const tombstones = yield* sql<{
          readonly target_kind: string;
          readonly target_id: string;
        }>`SELECT target_kind, target_id FROM factory_deletion_tombstones ORDER BY deleted_at_ms ASC`;
        assert.deepStrictEqual(tombstones, [
          { target_kind: "artifact", target_id: artId },
          { target_kind: "decision", target_id: decId },
        ]);

        const chain = yield* auditLog.verifyHashChain();
        assert.isTrue(chain.valid);
        assert.isAbove(chain.checkedCount, 0);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "S3-05: blocks cross-project deletion and enforces legal holds across all projects",
    () => {
      const blobController = makeFakeBlobStorageBackendPort();
      const roles = makeFakeProjectRoleStore();
      const rolesLayer = Layer.succeed(ProjectRolePort, roles.service);
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const deleter = cascadingDeleterLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, blobController.layer, audit, rolesLayer)),
      );
      const testLayer = Layer.mergeAll(sqlite, blobController.layer, audit, rolesLayer, deleter);

      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* runFactoryEvidenceMigrations();

        const sql = yield* SqlClient.SqlClient;
        const retention = yield* RetentionDeletionPort;

        const projA = ProjectId.make("proj-a");
        const projB = ProjectId.make("proj-b");
        const artX = ArtifactId.make("art-x-owned-by-b");
        const reqB = FactoryRequestId.make("req-b-1");
        const blobSha = sha("project-b-artifact-bytes");

        yield* roles.service.bindRequestProject(reqB, projB);
        yield* blobController.service.putBlob(blobSha, new Uint8Array([9, 8, 7]));
        yield* sql`
          INSERT INTO factory_evidence_artifacts (
            artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
            head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
            kind, mime_type, bytes, rel_path, recorded_at_ms
          ) VALUES (
            ${artX}, ${reqB}, 'run-b', 'step-1', 'att-1', 'crit-1', 'b-1',
            'rev-1', 'tc-1', ${blobSha}, 1, '["pm-b"]', 'screenshot', 'image/png',
            3, ${blobSha}, 1000
          )
        `;

        // Project B places a legal hold on artX
        const holdB = yield* retention.placeLegalHold({
          projectId: projB,
          targetKind: "artifact",
          targetId: artX,
          ownerId: SteeringAuthorId.make("owner-b"),
          reason: "Legal hold in B",
        });

        // Project A tries to delete artX while held by B -> blocked by B's hold!
        const heldAttempt = yield* retention.deleteArtifactCascade({
          projectId: projA,
          artifactId: artX,
          actorId: SteeringAuthorId.make("ops-a"),
          reason: "Cross-project purge attempt",
        });
        assert.isFalse(heldAttempt.deleted);
        assert.strictEqual(heldAttempt.blockedByHoldId, holdB.holdId);
        assert.isTrue(yield* blobController.service.hasBlob(blobSha));

        // Even after B releases the hold, Project A operator STILL cannot delete B's artifact!
        yield* retention.releaseLegalHold({
          projectId: projB,
          holdId: holdB.holdId,
          actorId: SteeringAuthorId.make("owner-b"),
        });
        const crossProjectExit = yield* Effect.exit(
          retention.deleteArtifactCascade({
            projectId: projA,
            artifactId: artX,
            actorId: SteeringAuthorId.make("ops-a"),
            reason: "Cross-project purge attempt after release",
          }),
        );
        assert.isTrue(Exit.isFailure(crossProjectExit));
        assert.isTrue(yield* blobController.service.hasBlob(blobSha));

        // R2-S3-14: Project A CANNOT place a legal hold on Project B's artifact or request!
        const crossHoldArtErr = yield* Effect.flip(
          retention.placeLegalHold({
            projectId: projA,
            targetKind: "artifact",
            targetId: artX,
            ownerId: SteeringAuthorId.make("ops-a"),
            reason: "Cross-project hold attempt",
          }),
        );
        assert.strictEqual(crossHoldArtErr.reason, "not_permitted");

        const crossHoldReqErr = yield* Effect.flip(
          retention.placeLegalHold({
            projectId: projA,
            targetKind: "request",
            targetId: reqB,
            ownerId: SteeringAuthorId.make("ops-a"),
            reason: "Cross-project request hold attempt",
          }),
        );
        assert.strictEqual(crossHoldReqErr.reason, "not_permitted");

        // R2-S3-15: Deleting a non-existent artifact returns not_found and writes NO tombstone!
        const missingArtErr = yield* Effect.flip(
          retention.deleteArtifactCascade({
            projectId: projB,
            artifactId: ArtifactId.make("art-does-not-exist"),
            actorId: SteeringAuthorId.make("ops-b"),
            reason: "Missing artifact purge",
          }),
        );
        assert.strictEqual(missingArtErr.reason, "not_found");
        const tombRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM factory_deletion_tombstones
        `;
        assert.strictEqual(tombRows[0]?.cnt, 0);
      }).pipe(Effect.provide(testLayer));
    },
  );

  it.effect(
    "R2-S3-03 & R2-S3-16: removes local ArtifactStore evidence file on disk, fails closed without storage backend, and records real RetentionPolicyActor",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-cascade-r2s303-"));
      const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
      const configLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-cascade-r2s303-",
      }).pipe(Layer.provideMerge(NodeServices.layer));
      const audit = auditLogLayer.pipe(Layer.provide(sqlite));
      const hooks = makeFakeDeletionHooksPort({ derivedCountPerArtifact: 2 });
      const artifactStore = ArtifactStore.layer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, configLayer, hooks.layer)),
      );
      const deleterWithStore = cascadingDeleterLayer.pipe(
        Layer.provide(Layer.mergeAll(sqlite, artifactStore, hooks.layer, audit)),
      );
      const testLayer = Layer.mergeAll(
        sqlite,
        configLayer,
        audit,
        artifactStore,
        hooks.layer,
        deleterWithStore,
      );

      return Effect.ensuring(
        Effect.gen(function* () {
          yield* runComplianceMigrations();
          yield* runFactoryEvidenceMigrations();

          const cfg = yield* ServerConfig.ServerConfig;
          const store = yield* ArtifactStorePort;
          const retention = yield* RetentionDeletionPort;
          const auditLog = yield* AuditLogPort;

          const proj = ProjectId.make("proj-disk-delete");
          const opActor = SteeringAuthorId.make("operator:real-human");
          const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
          const contentSha = NodeCrypto.createHash("sha256").update(pngBytes).digest("hex");
          const artId = ArtifactId.make("art-local-disk-1");

          yield* store.record({
            artifactId: artId,
            requestId: FactoryRequestId.make("req-disk-1"),
            runId: FactoryRunId.make("run-disk-1"),
            stepId: FactoryStepId.make("step-disk-1"),
            kind: "screenshot",
            mimeType: "image/png",
            binding: {
              buildId: TrimmedNonEmptyString.make("build-1"),
              headRevision: TrimmedNonEmptyString.make("rev-1"),
              attemptId: FactoryAttemptId.make("att-1"),
              criterionId: CriterionId.make("crit-1"),
              toolCallId: TrimmedNonEmptyString.make("tool-1"),
              contentSha256: contentSha,
              intentRevision: FactoryIntentRevision.make(0),
              viewers: [opActor],
            },
            bytes: pngBytes,
            recordedAtMs: 1_000,
          });

          const localFilePath = NodePath.join(cfg.stateDir, "factory", "evidence", contentSha);
          assert.isTrue(NodeFS.existsSync(localFilePath));

          const delRes = yield* retention.deleteArtifactCascade({
            projectId: proj,
            artifactId: artId,
            actorId: opActor,
            reason: "GDPR erasure",
            nowMs: 2_000,
          });
          assert.isTrue(delRes.deleted);
          assert.strictEqual(delRes.purgedDerivedCount, 2);
          // File on disk MUST be deleted (R2-S3-03)!
          assert.isFalse(NodeFS.existsSync(localFilePath));
          // DeletionHooksPort invoked exactly once (not duplicated)!
          assert.strictEqual(hooks.deletedArtifacts.length, 1);

          // R2-S3-16: RetentionPolicyActor propagates into setRetentionPolicy audit event.
          yield* Effect.provideService(
            retention.setRetentionPolicy({
              projectId: proj,
              ambientSnapshotRetentionDays: 3,
              artifactRetentionDays: 14,
              auditRetentionDays: 90,
              updatedAtMs: 3_000,
            }),
            RetentionPolicyActor,
            opActor,
          );
          const audits = yield* auditLog.query({ projectId: proj, category: "retention" });
          assert.isTrue(
            audits.some((a) => a.actorId === opActor && a.summary.includes("Set retention policy")),
          );
        }).pipe(Effect.provide(testLayer)),
        Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      );
    },
  );

  it.effect(
    "R2-S3-03: fails closed instead of returning deleted: true when no storage backend is mounted",
    () => {
      const sqlite2 = NodeSqliteClient.layer({ filename: ":memory:" });
      const bareDeleter = cascadingDeleterLayer.pipe(Layer.provide(sqlite2));
      return Effect.gen(function* () {
        yield* runComplianceMigrations();
        yield* runFactoryEvidenceMigrations();
        const sql2 = yield* SqlClient.SqlClient;
        const ret2 = yield* RetentionDeletionPort;
        const contentSha = sha("orphan-risk-bytes");
        yield* sql2`
          INSERT INTO factory_evidence_artifacts (
            artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
            head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
            kind, mime_type, bytes, rel_path, recorded_at_ms
          ) VALUES (
            'art-orphan-risk', 'req-1', 'run-1', 'step-1', 'att-1', 'crit-1', 'b-1',
            'rev-1', 'tc-1', ${contentSha}, 1, '["op"]', 'screenshot', 'image/png',
            10, ${contentSha}, 1000
          )
        `;
        const failClosedErr = yield* Effect.flip(
          ret2.deleteArtifactCascade({
            projectId: ProjectId.make("proj-disk-delete"),
            artifactId: ArtifactId.make("art-orphan-risk"),
            actorId: SteeringAuthorId.make("operator:real-human"),
            reason: "Should fail closed",
          }),
        );
        assert.strictEqual(failClosedErr.reason, "store");
      }).pipe(Effect.provide(Layer.mergeAll(sqlite2, bareDeleter)));
    },
  );
});

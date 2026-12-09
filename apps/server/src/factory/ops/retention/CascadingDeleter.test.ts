// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 test digests.
import * as NodeCrypto from "node:crypto";

import {
  ArtifactId,
  FactoryRequestId,
  ProjectId,
  SteeringAuthorId,
  SteeringDecisionId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { makeFakeProjectRoleStore } from "../../c1/fakes/FakeC1Ports.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import { RetentionDeletionPort } from "../../e/ports/RetentionDeletionPort.ts";
import {
  makeFakeBlobStorageBackendPort,
  makeFakeDeletionHooksPort,
} from "../../e/fakes/FakeEPorts.ts";
import { runFactoryEvidenceMigrations } from "../../evidence/EvidenceMigrations.ts";
import { layer as auditLogLayer } from "../audit/AuditLogStore.ts";
import { runComplianceMigrations } from "../audit/ComplianceMigrations.ts";
import { deleteDecisionCascade, layer as cascadingDeleterLayer } from "./CascadingDeleter.ts";

const sha = (input: string) => NodeCrypto.createHash("sha256").update(input).digest("hex");

describe("CascadingDeleter", () => {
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
      }).pipe(Effect.provide(testLayer));
    },
  );
});

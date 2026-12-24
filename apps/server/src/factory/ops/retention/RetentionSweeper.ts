// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 digests, random UUIDs, and local snapshot/artifact file cleanup.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import type { RetentionPolicy } from "@t3tools/contracts/factoryCompliance";
import { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ArtifactStorePort } from "../../evidence/artifacts/ArtifactStorePort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../audit/AuditLogPort.ts";
import { BlobStorageBackendPort } from "../storage/BlobStorageBackendPort.ts";
import {
  DeletionHooksPort,
  RetentionDeletionPortError,
  type SnapshotSweepResult,
} from "./RetentionDeletionPort.ts";

import { storagePath } from "../backup/StoragePath.ts";

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const MS_PER_DAY = 86_400_000;
const DEFAULT_SNAPSHOT_RETENTION_DAYS = 7;
const isRetentionDeletionPortError = Schema.is(RetentionDeletionPortError);
const DEFAULT_ARTIFACT_RETENTION_DAYS = 90;
const SYSTEM_RETENTION_ACTOR = SteeringAuthorId.make("system:retention-sweeper");

const sha256Hex = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const storeError = (cause: unknown): RetentionDeletionPortError =>
  new RetentionDeletionPortError({
    reason: "store",
    message: `RetentionSweeper SQLite error: ${String(cause)}`,
  });

export interface ArtifactSweepResult {
  readonly sweptArtifactIds: ReadonlyArray<ArtifactId>;
  readonly skippedUnderHoldIds: ReadonlyArray<ArtifactId>;
  readonly purgedDerivedCount: number;
  readonly sweptAtMs: number;
}

export interface RetentionSweeperOptions {
  readonly snapshotsDir?: string;
  readonly evidenceDir?: string;
  readonly defaultSnapshotRetentionDays?: number;
  readonly defaultArtifactRetentionDays?: number;
}

interface SnapshotCandidateRow {
  readonly snapshot_id: string;
  readonly request_id: string;
  readonly project_id: string;
  readonly captured_at_ms: number;
  readonly frame_sha256: string;
  readonly rel_path: string;
  readonly expires_at_ms: number;
}

interface ArtifactCandidateRow {
  readonly artifact_id: string;
  readonly request_id: string;
  readonly content_sha256: string;
  readonly rel_path: string;
  readonly recorded_at_ms: number;
}

interface PolicyRow {
  readonly project_id: string;
  readonly ambient_snapshot_retention_days: number;
  readonly artifact_retention_days: number;
  readonly audit_retention_days: number;
  readonly updated_at_ms: number;
}

export class RetentionSweeper extends Context.Service<
  RetentionSweeper,
  {
    readonly sweepExpiredSnapshots: (
      nowMs?: number,
      projectId?: ProjectId,
    ) => Effect.Effect<SnapshotSweepResult, RetentionDeletionPortError>;
    readonly sweepExpiredArtifacts: (input: {
      readonly projectId: ProjectId;
      readonly nowMs?: number;
    }) => Effect.Effect<ArtifactSweepResult, RetentionDeletionPortError>;
  }
>()("t3/factory/ops/retention/RetentionSweeper") {}

export const makeWith = Effect.fn("RetentionSweeper.makeWith")(function* (
  options: RetentionSweeperOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const constructedArtifactStore = yield* Effect.serviceOption(ArtifactStorePort);
  const constructedBlobBackend = yield* Effect.serviceOption(BlobStorageBackendPort);
  const constructedDeletionHooks = yield* Effect.serviceOption(DeletionHooksPort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedFs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const constructedPath = yield* Effect.serviceOption(Path.Path);

  const checkedPath = (root: string, relative: string) =>
    Effect.try({
      try: () => storagePath(root, relative),
      catch: (cause) =>
        new RetentionDeletionPortError({
          reason: "invalid_input",
          message: `Retention paused. Check storage path before retrying. ${String(cause)}`,
        }),
    });
  const assertWritable = Effect.fn("RetentionSweeper.assertWritable")(function* () {
    const locked =
      yield* sql`SELECT 1 FROM factory_restore_recovery_state WHERE singleton_id=1 AND mode='read_only_recovery'`.pipe(
        Effect.mapError(storeError),
      );
    if (locked.length)
      return yield* new RetentionDeletionPortError({
        reason: "not_permitted",
        message:
          "Retention paused during read-only recovery. Reconcile pending effects and verify storage before retrying.",
      });
  });
  const removeContainedLocalFile = Effect.fn("RetentionSweeper.removeContainedLocalFile")(
    function* (rootDir: string, relPath: string) {
      const resolvedTarget = yield* checkedPath(rootDir, relPath);
      if (Option.isSome(constructedFs) && Option.isSome(constructedPath)) {
        yield* constructedFs.value
          .remove(resolvedTarget, { force: true })
          .pipe(Effect.mapError(storeError));
      } else {
        yield* Effect.tryPromise({
          try: () => NodeFS.promises.rm(resolvedTarget, { force: true }),
          catch: storeError,
        });
      }
    },
  );

  const tableExists = (tableName: string) =>
    sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${tableName}
      `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(storeError),
    );

  const loadPolicyMap = () =>
    sql<PolicyRow>`
        SELECT
          project_id,
          ambient_snapshot_retention_days,
          artifact_retention_days,
          audit_retention_days,
          updated_at_ms
        FROM factory_retention_policies
      `.pipe(
      Effect.map((rows) => {
        const map = new Map<string, RetentionPolicy>();
        for (const row of rows) {
          map.set(row.project_id, {
            projectId: row.project_id as ProjectId,
            ambientSnapshotRetentionDays: row.ambient_snapshot_retention_days,
            artifactRetentionDays: row.artifact_retention_days,
            auditRetentionDays: row.audit_retention_days,
            updatedAtMs: row.updated_at_ms,
          });
        }
        return map;
      }),
      Effect.mapError(storeError),
    );

  const hasActiveHold = (
    projectId: string | null,
    targetKind: "request" | "artifact" | "decision",
    targetId: string,
  ) =>
    sql<{ readonly hold_id: string }>`
        SELECT hold_id
        FROM factory_legal_holds
        WHERE released_at_ms IS NULL
          AND target_kind = ${targetKind}
          AND target_id = ${targetId}
          AND (${projectId} IS NULL OR project_id = ${projectId})
        LIMIT 1
      `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(storeError),
    );

  const appendRetentionAudit = Effect.fn("RetentionSweeper.appendRetentionAudit")(function* (
    projectId: ProjectId | null,
    entityId: string,
    summary: string,
    nowMs: number,
  ) {
    const auditOpt = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isNone(auditOpt)) return;
    yield* auditOpt.value
      .append({
        actorId: SYSTEM_RETENTION_ACTOR,
        projectId,
        category: "retention",
        entityId,
        summary,
        payloadSha256: sha256Hex(`${projectId ?? ""}|${entityId}|${summary}|${nowMs}`),
        createdAtMs: nowMs,
      })
      .pipe(Effect.mapError(storeError));
  });

  const sweepExpiredSnapshots: RetentionSweeper["Service"]["sweepExpiredSnapshots"] = Effect.fn(
    "RetentionSweeper.sweepExpiredSnapshots",
  )(function* (nowMsInput?: number, projectId?: ProjectId) {
    const nowMs = nowMsInput ?? (yield* Clock.currentTimeMillis);
    const hasSnapshotsTable = yield* tableExists("factory_snapshots");
    if (!hasSnapshotsTable) {
      return {
        sweptSnapshotIds: [],
        skippedUnderHoldIds: [],
        sweptAtMs: nowMs,
      } satisfies SnapshotSweepResult;
    }

    yield* assertWritable();
    const policyMap = yield* loadPolicyMap();
    const hasArtifacts = yield* tableExists("factory_evidence_artifacts");
    const filterProject = projectId ?? null;
    const candidates = yield* sql<SnapshotCandidateRow>`
        SELECT
          snapshot_id,
          request_id,
          project_id,
          captured_at_ms,
          frame_sha256,
          rel_path,
          expires_at_ms
        FROM factory_snapshots
        WHERE (${filterProject} IS NULL OR project_id = ${filterProject})
        ORDER BY captured_at_ms ASC, snapshot_id ASC
      `.pipe(Effect.mapError(storeError));

    const blobBackend = Option.orElse(
      yield* Effect.serviceOption(BlobStorageBackendPort),
      () => constructedBlobBackend,
    );

    const sweptSnapshotIds: Array<string> = [];
    const skippedUnderHoldIds: Array<string> = [];

    for (const snap of candidates) {
      const policy = policyMap.get(snap.project_id);
      const retentionDays =
        policy?.ambientSnapshotRetentionDays ??
        options.defaultSnapshotRetentionDays ??
        DEFAULT_SNAPSHOT_RETENTION_DAYS;
      const policyCutoffMs = nowMs - retentionDays * MS_PER_DAY;
      const isExpired = snap.captured_at_ms <= policyCutoffMs || snap.expires_at_ms <= nowMs;
      if (!isExpired) continue;

      // S3-05: Check legal holds across ALL projects so cross-project holds are never bypassed.
      const heldByRequest = yield* hasActiveHold(null, "request", snap.request_id);
      const heldByArtifact = yield* hasActiveHold(null, "artifact", snap.snapshot_id);
      if (heldByRequest || heldByArtifact) {
        skippedUnderHoldIds.push(snap.snapshot_id);
        continue;
      }

      if (options.snapshotsDir !== undefined)
        yield* checkedPath(options.snapshotsDir, snap.rel_path);
      const shouldDeleteBlob = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* assertWritable();
            yield* sql`
              DELETE FROM factory_snapshots
              WHERE snapshot_id = ${snap.snapshot_id}
            `;

            const [remaining] = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM factory_snapshots
              WHERE frame_sha256 = ${snap.frame_sha256}
            `;

            const tombstoneId = `tomb:snap:${snap.snapshot_id}:${NodeCrypto.randomUUID()}`;
            yield* sql`
              INSERT INTO factory_deletion_tombstones (
                tombstone_id,
                project_id,
                target_kind,
                target_id,
                content_sha256,
                actor_id,
                reason,
                purged_derived_count,
                deleted_at_ms
              ) VALUES (
                ${tombstoneId},
                ${snap.project_id},
                'snapshot',
                ${snap.snapshot_id},
                ${snap.frame_sha256},
                ${SYSTEM_RETENTION_ACTOR},
                'Ambient snapshot retention policy expired',
                0,
                ${nowMs}
              )
            `;

            return (remaining?.count ?? 0) === 0;
          }),
        )
        .pipe(
          Effect.mapError((err) => (isRetentionDeletionPortError(err) ? err : storeError(err))),
        );

      if (shouldDeleteBlob) {
        const shared =
          hasArtifacts &&
          (yield* sql`SELECT 1 FROM factory_evidence_artifacts WHERE content_sha256 = ${snap.frame_sha256} LIMIT 1`.pipe(
            Effect.mapError(storeError),
          )).length > 0;
        if (!shared && Option.isSome(blobBackend)) {
          yield* blobBackend.value.deleteBlob(snap.frame_sha256).pipe(Effect.mapError(storeError));
        }
        if (options.snapshotsDir !== undefined) {
          yield* removeContainedLocalFile(options.snapshotsDir, snap.rel_path);
        }
      }

      sweptSnapshotIds.push(snap.snapshot_id);
    }

    if (sweptSnapshotIds.length > 0 || skippedUnderHoldIds.length > 0) {
      yield* appendRetentionAudit(
        projectId ?? null,
        `sweep:snapshots:${nowMs}`,
        `Expired ${sweptSnapshotIds.length} ambient snapshot(s); skipped ${skippedUnderHoldIds.length} under legal hold.`,
        nowMs,
      );
    }

    return {
      sweptSnapshotIds,
      skippedUnderHoldIds,
      sweptAtMs: nowMs,
    } satisfies SnapshotSweepResult;
  });

  const sweepExpiredArtifacts: RetentionSweeper["Service"]["sweepExpiredArtifacts"] = Effect.fn(
    "RetentionSweeper.sweepExpiredArtifacts",
  )(function* ({ projectId, nowMs: nowMsInput }) {
    const nowMs = nowMsInput ?? (yield* Clock.currentTimeMillis);
    const hasArtifactsTable = yield* tableExists("factory_evidence_artifacts");
    if (!hasArtifactsTable) {
      return {
        sweptArtifactIds: [],
        skippedUnderHoldIds: [],
        purgedDerivedCount: 0,
        sweptAtMs: nowMs,
      } satisfies ArtifactSweepResult;
    }

    yield* assertWritable();
    const policyMap = yield* loadPolicyMap();
    const policy = policyMap.get(projectId);
    const retentionDays =
      policy?.artifactRetentionDays ??
      options.defaultArtifactRetentionDays ??
      DEFAULT_ARTIFACT_RETENTION_DAYS;
    const cutoffMs = nowMs - retentionDays * MS_PER_DAY;

    const hasSnapshots = yield* tableExists("factory_snapshots");
    const hasRequestProjectMap = yield* tableExists("factory_request_project_map");
    const rolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );

    // S3-05: Constrain candidate artifacts strictly to the target project via request_id -> project_id when mapping exists.
    if (!hasRequestProjectMap && Option.isNone(rolesOpt)) {
      return yield* new RetentionDeletionPortError({
        reason: "invalid_input",
        message:
          "Artifact retention paused. Restore the request-to-project map or provide ProjectRolePort before retrying.",
      });
    }
    const candidates = hasRequestProjectMap
      ? yield* sql<ArtifactCandidateRow>`
          SELECT
            a.artifact_id,
            a.request_id,
            a.content_sha256,
            a.rel_path,
            a.recorded_at_ms
          FROM factory_evidence_artifacts a
          INNER JOIN factory_request_project_map m ON m.request_id = a.request_id
          WHERE m.project_id = ${projectId}
            AND a.recorded_at_ms <= ${cutoffMs}
          ORDER BY a.recorded_at_ms ASC, a.artifact_id ASC
        `.pipe(Effect.mapError(storeError))
      : yield* sql<ArtifactCandidateRow>`
          SELECT
            artifact_id,
            request_id,
            content_sha256,
            rel_path,
            recorded_at_ms
          FROM factory_evidence_artifacts
          WHERE recorded_at_ms <= ${cutoffMs}
          ORDER BY recorded_at_ms ASC, artifact_id ASC
        `.pipe(Effect.mapError(storeError));

    const artifactStore = Option.orElse(
      yield* Effect.serviceOption(ArtifactStorePort),
      () => constructedArtifactStore,
    );
    const blobBackend = Option.orElse(
      yield* Effect.serviceOption(BlobStorageBackendPort),
      () => constructedBlobBackend,
    );
    const deletionHooks = Option.orElse(
      yield* Effect.serviceOption(DeletionHooksPort),
      () => constructedDeletionHooks,
    );

    const sweptArtifactIds: Array<ArtifactId> = [];
    const skippedUnderHoldIds: Array<ArtifactId> = [];
    let totalPurgedDerived = 0;

    for (const row of candidates) {
      if (!hasRequestProjectMap && Option.isSome(rolesOpt)) {
        const boundProject = yield* rolesOpt.value
          .getProjectForRequest(FactoryRequestId.make(row.request_id))
          .pipe(Effect.mapError(storeError));
        if (Option.isNone(boundProject) || boundProject.value !== projectId) {
          continue;
        }
      }

      const artifactId = ArtifactId.make(row.artifact_id);
      // S3-05: Check legal holds across ALL projects so a foreign project's hold is never bypassed.
      const heldByArtifact = yield* hasActiveHold(null, "artifact", row.artifact_id);
      const heldByRequest = yield* hasActiveHold(null, "request", row.request_id);
      if (heldByArtifact || heldByRequest) {
        skippedUnderHoldIds.push(artifactId);
        continue;
      }

      if (options.evidenceDir !== undefined)
        yield* checkedPath(options.evidenceDir, row.content_sha256);
      if (Option.isSome(artifactStore) && artifactStore.value.deleteArtifact !== undefined) {
        // R2-S3-03 / R2-S3-08: Route artifact expiry through ArtifactStorePort.deleteArtifact
        // so blobLifecycleLock is respected and local/blob bytes are removed cleanly.
        yield* assertWritable();
        const deleteEffect = artifactStore.value
          .deleteArtifact({
            artifactId,
            projectId,
            actorId: SYSTEM_RETENTION_ACTOR,
            reason: "Artifact retention policy expired",
            deletedAtMs: nowMs,
          })
          .pipe(Effect.mapError(storeError));
        const storeOutcome = Option.isSome(deletionHooks)
          ? yield* Effect.provideService(deleteEffect, DeletionHooksPort, deletionHooks.value)
          : yield* deleteEffect;

        if (!storeOutcome.deleted) {
          continue;
        }

        const tombstoneId = `tomb:art:${row.artifact_id}:${NodeCrypto.randomUUID()}`;
        yield* sql`
          INSERT INTO factory_deletion_tombstones (
            tombstone_id,
            project_id,
            target_kind,
            target_id,
            content_sha256,
            actor_id,
            reason,
            purged_derived_count,
            deleted_at_ms
          ) VALUES (
            ${tombstoneId},
            ${projectId},
            'artifact',
            ${row.artifact_id},
            ${row.content_sha256},
            ${SYSTEM_RETENTION_ACTOR},
            'Artifact retention policy expired',
            ${storeOutcome.purgedDerivedCount},
            ${nowMs}
          )
        `.pipe(Effect.mapError(storeError));

        totalPurgedDerived += storeOutcome.purgedDerivedCount;
        sweptArtifactIds.push(artifactId);
        continue;
      }

      const { shouldDeleteBlob, purgedDerivedCount } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* assertWritable();
            yield* sql`
              DELETE FROM factory_evidence_artifacts
              WHERE artifact_id = ${row.artifact_id}
            `.pipe(Effect.mapError(storeError));

            const [remaining] = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count
              FROM factory_evidence_artifacts
              WHERE content_sha256 = ${row.content_sha256}
            `.pipe(Effect.mapError(storeError));

            let derivedCount = 0;
            if (Option.isSome(deletionHooks)) {
              const res = yield* deletionHooks.value.onArtifactDeleted({
                artifactId,
                projectId,
                actorId: SYSTEM_RETENTION_ACTOR,
                reason: "Artifact retention policy expired",
                deletedAtMs: nowMs,
              });
              derivedCount = res.purgedCount;
            }

            const tombstoneId = `tomb:art:${row.artifact_id}:${NodeCrypto.randomUUID()}`;
            yield* sql`
              INSERT INTO factory_deletion_tombstones (
                tombstone_id,
                project_id,
                target_kind,
                target_id,
                content_sha256,
                actor_id,
                reason,
                purged_derived_count,
                deleted_at_ms
              ) VALUES (
                ${tombstoneId},
                ${projectId},
                'artifact',
                ${row.artifact_id},
                ${row.content_sha256},
                ${SYSTEM_RETENTION_ACTOR},
                'Artifact retention policy expired',
                ${derivedCount},
                ${nowMs}
              )
            `.pipe(Effect.mapError(storeError));

            return {
              shouldDeleteBlob: (remaining?.count ?? 0) === 0,
              purgedDerivedCount: derivedCount,
            };
          }),
        )
        .pipe(
          Effect.mapError((err) => (isRetentionDeletionPortError(err) ? err : storeError(err))),
        );

      totalPurgedDerived += purgedDerivedCount;

      if (shouldDeleteBlob) {
        const shared =
          hasSnapshots &&
          (yield* sql`SELECT 1 FROM factory_snapshots WHERE frame_sha256 = ${row.content_sha256} LIMIT 1`.pipe(
            Effect.mapError(storeError),
          )).length > 0;
        if (!shared && Option.isSome(blobBackend)) {
          yield* blobBackend.value.deleteBlob(row.content_sha256).pipe(Effect.mapError(storeError));
        }
        if (options.evidenceDir !== undefined && SHA256_HEX_RE.test(row.content_sha256)) {
          yield* removeContainedLocalFile(options.evidenceDir, row.content_sha256);
        }
      }

      sweptArtifactIds.push(artifactId);
    }

    if (sweptArtifactIds.length > 0 || skippedUnderHoldIds.length > 0) {
      yield* appendRetentionAudit(
        projectId,
        `sweep:artifacts:${nowMs}`,
        `Expired ${sweptArtifactIds.length} artifact(s); skipped ${skippedUnderHoldIds.length} under legal hold.`,
        nowMs,
      );
    }

    return {
      sweptArtifactIds,
      skippedUnderHoldIds,
      purgedDerivedCount: totalPurgedDerived,
      sweptAtMs: nowMs,
    } satisfies ArtifactSweepResult;
  });

  return RetentionSweeper.of({
    sweepExpiredSnapshots,
    sweepExpiredArtifacts,
  });
});

export const layerWith = (
  options: RetentionSweeperOptions = {},
): Layer.Layer<RetentionSweeper, never, SqlClient.SqlClient> =>
  Layer.effect(RetentionSweeper, makeWith(options));

export const layer: Layer.Layer<RetentionSweeper, never, SqlClient.SqlClient> = layerWith();

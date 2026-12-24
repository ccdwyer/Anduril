// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 digests, random UUIDs, and local artifact file cleanup.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  LegalHoldId,
  type LegalHoldRecord,
  type LegalHoldTargetKind,
  type RetentionPolicy,
} from "@t3tools/contracts/factoryCompliance";
import { SteeringAuthorId, type SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ArtifactStorePort } from "../../evidence/artifacts/ArtifactStorePort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../audit/AuditLogPort.ts";
import { BlobStorageBackendPort } from "../storage/BlobStorageBackendPort.ts";
import {
  type DeleteArtifactCascadeInput,
  type DeleteArtifactCascadeResult,
  DeletionHooksPort,
  type PlaceLegalHoldInput,
  type ReleaseLegalHoldInput,
  RetentionDeletionPort,
  RetentionDeletionPortError,
} from "./RetentionDeletionPort.ts";
import { MemoryDeletionSubscriberPort } from "../../memory/MemoryDeletionSubscriberPort.ts";
import {
  makeWith as makeRetentionSweeperWith,
  type RetentionSweeperOptions,
} from "./RetentionSweeper.ts";

const isRetentionDeletionPortError = Schema.is(RetentionDeletionPortError);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const decodeDecisionCardHeaderOption = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      projectId: Schema.optional(Schema.Unknown),
      requestId: Schema.optional(Schema.Unknown),
    }),
  ),
);

/**
 * Ambient operator actor for `setRetentionPolicy` audit logging (`R2-S3-16`).
 * `ComplianceRpc` provides the authenticated session principal; direct calls default to system.
 */
export class RetentionPolicyActor extends Context.Reference<SteeringAuthorId>(
  "t3/factory/ops/retention/CascadingDeleter/RetentionPolicyActor",
  { defaultValue: () => SteeringAuthorId.make("system:retention-policy") },
) {}

export interface CascadingDeleterOptions extends RetentionSweeperOptions {}

const sha256Hex = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const storeError = (cause: unknown): RetentionDeletionPortError =>
  new RetentionDeletionPortError({
    reason: "store",
    message: `CascadingDeleter SQLite error: ${String(cause)}`,
  });

interface LegalHoldRow {
  readonly hold_id: string;
  readonly project_id: string;
  readonly target_kind: LegalHoldTargetKind;
  readonly target_id: string;
  readonly owner_id: string;
  readonly reason: string;
  readonly created_at_ms: number;
  readonly released_at_ms: number | null;
}

interface PolicyRow {
  readonly project_id: string;
  readonly ambient_snapshot_retention_days: number;
  readonly artifact_retention_days: number;
  readonly audit_retention_days: number;
  readonly updated_at_ms: number;
}

const rowToHold = (row: LegalHoldRow): LegalHoldRecord => ({
  holdId: LegalHoldId.make(row.hold_id),
  projectId: ProjectId.make(row.project_id),
  targetKind: row.target_kind,
  targetId: TrimmedNonEmptyString.make(row.target_id),
  ownerId: SteeringAuthorId.make(row.owner_id),
  reason: TrimmedNonEmptyString.make(row.reason),
  createdAtMs: row.created_at_ms,
  releasedAtMs: row.released_at_ms,
});

export interface DeleteDecisionCascadeInput {
  readonly projectId: ProjectId;
  readonly decisionId: SteeringDecisionId;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly nowMs?: number;
}

export interface DeleteDecisionCascadeResult {
  readonly decisionId: SteeringDecisionId;
  readonly deleted: boolean;
  readonly blockedByHoldId: LegalHoldId | null;
  readonly purgedDerivedCount: number;
  readonly tombstoneRecordedAtMs: number | null;
}

/**
 * Helper for Milestone F (`F-2`) and compliance decision purge:
 * refuses deletion under legal hold, notifies `DeletionHooksPort.onDecisionDeleted`,
 * and records an immutable tombstone in `factory_deletion_tombstones`.
 */
export const deleteDecisionCascade = Effect.fn("CascadingDeleter.deleteDecisionCascade")(function* (
  input: DeleteDecisionCascadeInput,
): Effect.fn.Return<DeleteDecisionCascadeResult, RetentionDeletionPortError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
  const [holdRow] = yield* sql<LegalHoldRow>`
    SELECT
      hold_id, project_id, target_kind, target_id, owner_id, reason, created_at_ms, released_at_ms
    FROM factory_legal_holds
    WHERE target_kind = 'decision'
      AND target_id = ${input.decisionId}
      AND released_at_ms IS NULL
    ORDER BY created_at_ms ASC
    LIMIT 1
  `.pipe(Effect.mapError(storeError));

  if (holdRow !== undefined) {
    return {
      decisionId: input.decisionId,
      deleted: false,
      blockedByHoldId: LegalHoldId.make(holdRow.hold_id),
      purgedDerivedCount: 0,
      tombstoneRecordedAtMs: null,
    } satisfies DeleteDecisionCascadeResult;
  }

  let purgedDerivedCount = 0;
  const hooksOpt = yield* Effect.serviceOption(DeletionHooksPort);
  if (Option.isSome(hooksOpt)) {
    const res = yield* hooksOpt.value.onDecisionDeleted({
      decisionId: input.decisionId,
      projectId: input.projectId,
      actorId: input.actorId,
      reason: input.reason,
      deletedAtMs: nowMs,
    });
    purgedDerivedCount += res.purgedCount;
  }

  const memorySubscriberOpt = yield* Effect.serviceOption(MemoryDeletionSubscriberPort);
  if (Option.isSome(memorySubscriberOpt)) {
    const memRes = yield* memorySubscriberOpt.value
      .purgeDecision({
        decisionId: input.decisionId,
        projectId: input.projectId,
        actorId: input.actorId,
        reason: input.reason,
        deletedAtMs: nowMs,
      })
      .pipe(Effect.mapError(storeError));
    purgedDerivedCount += memRes.purgedCount;
  }

  const tombstoneId = `tomb:dec:${input.decisionId}:${NodeCrypto.randomUUID()}`;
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
      ${input.projectId},
      'decision',
      ${input.decisionId},
      NULL,
      ${input.actorId},
      ${input.reason},
      ${purgedDerivedCount},
      ${nowMs}
    )
  `.pipe(Effect.mapError(storeError));

  return {
    decisionId: input.decisionId,
    deleted: true,
    blockedByHoldId: null,
    purgedDerivedCount,
    tombstoneRecordedAtMs: nowMs,
  } satisfies DeleteDecisionCascadeResult;
});

/**
 * Live SQLite-backed implementation of `RetentionDeletionPort` (`E-11`).
 * Enforces legal holds before deleting artifacts or sweeping ambient snapshots, purges blobs via
 * `BlobStorageBackendPort`, records immutable tombstones in `factory_deletion_tombstones`, and
 * notifies `DeletionHooksPort` subscribers synchronously (ready for Milestone F).
 */
const make = Effect.fn("CascadingDeleter.make")(function* (options: CascadingDeleterOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const sweeper = yield* makeRetentionSweeperWith(options);
  const constructedArtifactStore = yield* Effect.serviceOption(ArtifactStorePort);
  const constructedBlobBackend = yield* Effect.serviceOption(BlobStorageBackendPort);
  const constructedDeletionHooks = yield* Effect.serviceOption(DeletionHooksPort);
  const constructedMemorySubscriber = yield* Effect.serviceOption(MemoryDeletionSubscriberPort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveRequestProject = Effect.fn("CascadingDeleter.resolveRequestProject")(function* (
    requestId: string,
  ): Effect.fn.Return<
    { readonly hasBindingSource: boolean; readonly projectId: ProjectId | null },
    RetentionDeletionPortError
  > {
    let hasBindingSource = false;
    const rolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(rolesOpt)) {
      hasBindingSource = true;
      const bound = yield* rolesOpt.value
        .getProjectForRequest(FactoryRequestId.make(requestId))
        .pipe(Effect.mapError(storeError));
      if (Option.isSome(bound)) {
        return { hasBindingSource: true, projectId: bound.value };
      }
    }

    const [hasMapTable] = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_request_project_map'
    `.pipe(Effect.mapError(storeError));
    if (hasMapTable !== undefined) {
      hasBindingSource = true;
      const [row] = yield* sql<{ readonly project_id: string }>`
        SELECT project_id
        FROM factory_request_project_map
        WHERE request_id = ${requestId}
        LIMIT 1
      `.pipe(Effect.mapError(storeError));
      if (row !== undefined) {
        return { hasBindingSource: true, projectId: ProjectId.make(row.project_id) };
      }
    }

    return { hasBindingSource, projectId: null };
  });

  const appendAudit = Effect.fn("CascadingDeleter.appendAudit")(function* (
    actorId: SteeringAuthorId,
    projectId: ProjectId,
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
        actorId,
        projectId,
        category: "retention",
        entityId,
        summary,
        payloadSha256: sha256Hex(`${actorId}|${projectId}|${entityId}|${summary}|${nowMs}`),
        createdAtMs: nowMs,
      })
      .pipe(Effect.mapError(storeError));
  });

  const findActiveHold = (
    targetKind: LegalHoldTargetKind,
    targetId: string,
    projectId?: ProjectId,
  ) =>
    sql<LegalHoldRow>`
      SELECT
        hold_id, project_id, target_kind, target_id, owner_id, reason, created_at_ms, released_at_ms
      FROM factory_legal_holds
      WHERE released_at_ms IS NULL
        AND target_kind = ${targetKind}
        AND target_id = ${targetId}
        AND (${projectId ?? null} IS NULL OR project_id = ${projectId ?? null})
      ORDER BY created_at_ms ASC
      LIMIT 1
    `.pipe(
      Effect.map((rows) =>
        rows[0] === undefined ? Option.none() : Option.some(rowToHold(rows[0])),
      ),
      Effect.mapError(storeError),
    );

  const setRetentionPolicy: RetentionDeletionPort["Service"]["setRetentionPolicy"] = Effect.fn(
    "CascadingDeleter.setRetentionPolicy",
  )(function* (policy: RetentionPolicy) {
    if (
      policy.ambientSnapshotRetentionDays < 1 ||
      policy.artifactRetentionDays < 1 ||
      policy.auditRetentionDays < 1
    ) {
      return yield* new RetentionDeletionPortError({
        reason: "invalid_input",
        message: "Retention day windows must all be positive integers.",
      });
    }
    const updatedAtMs = policy.updatedAtMs ?? (yield* Clock.currentTimeMillis);
    yield* sql`
      INSERT INTO factory_retention_policies (
        project_id,
        ambient_snapshot_retention_days,
        artifact_retention_days,
        audit_retention_days,
        updated_at_ms
      ) VALUES (
        ${policy.projectId},
        ${policy.ambientSnapshotRetentionDays},
        ${policy.artifactRetentionDays},
        ${policy.auditRetentionDays},
        ${updatedAtMs}
      )
      ON CONFLICT(project_id) DO UPDATE SET
        ambient_snapshot_retention_days = excluded.ambient_snapshot_retention_days,
        artifact_retention_days = excluded.artifact_retention_days,
        audit_retention_days = excluded.audit_retention_days,
        updated_at_ms = excluded.updated_at_ms
    `.pipe(Effect.mapError(storeError));

    const stored: RetentionPolicy = { ...policy, updatedAtMs };
    const actorId = yield* RetentionPolicyActor;
    yield* appendAudit(
      actorId,
      policy.projectId,
      policy.projectId,
      `Set retention policy (snapshots=${policy.ambientSnapshotRetentionDays}d, artifacts=${policy.artifactRetentionDays}d, audit=${policy.auditRetentionDays}d)`,
      updatedAtMs,
    );
    return stored;
  });

  const getRetentionPolicy: RetentionDeletionPort["Service"]["getRetentionPolicy"] = Effect.fn(
    "CascadingDeleter.getRetentionPolicy",
  )(function* (projectId: ProjectId) {
    const [row] = yield* sql<PolicyRow>`
      SELECT
        project_id,
        ambient_snapshot_retention_days,
        artifact_retention_days,
        audit_retention_days,
        updated_at_ms
      FROM factory_retention_policies
      WHERE project_id = ${projectId}
    `.pipe(Effect.mapError(storeError));
    if (row === undefined) return Option.none();
    return Option.some({
      projectId: ProjectId.make(row.project_id),
      ambientSnapshotRetentionDays: row.ambient_snapshot_retention_days,
      artifactRetentionDays: row.artifact_retention_days,
      auditRetentionDays: row.audit_retention_days,
      updatedAtMs: row.updated_at_ms,
    } satisfies RetentionPolicy);
  });

  const sweepExpiredSnapshots: RetentionDeletionPort["Service"]["sweepExpiredSnapshots"] =
    Effect.fn("CascadingDeleter.sweepExpiredSnapshots")(function* (nowMs, projectId) {
      return yield* sweeper.sweepExpiredSnapshots(nowMs, projectId);
    });

  const deleteArtifactCascade: RetentionDeletionPort["Service"]["deleteArtifactCascade"] =
    Effect.fn("CascadingDeleter.deleteArtifactCascade")(function* (
      input: DeleteArtifactCascadeInput,
    ): Effect.fn.Return<DeleteArtifactCascadeResult, RetentionDeletionPortError> {
      const deletedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);

      const [hasArtifactsTable] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_evidence_artifacts'
      `.pipe(Effect.mapError(storeError));

      if (hasArtifactsTable === undefined) {
        return yield* new RetentionDeletionPortError({
          reason: "not_found",
          message: `Artifact ${input.artifactId} not found.`,
        });
      }

      const [artRow] = yield* sql<{
        readonly request_id: string;
        readonly content_sha256: string;
      }>`
        SELECT request_id, content_sha256
        FROM factory_evidence_artifacts
        WHERE artifact_id = ${input.artifactId}
      `.pipe(Effect.mapError(storeError));

      // R2-S3-15: Return not_found when the artifact row is absent (never write a tombstone or return deleted: true).
      if (artRow === undefined) {
        return yield* new RetentionDeletionPortError({
          reason: "not_found",
          message: `Artifact ${input.artifactId} not found.`,
        });
      }

      const contentSha256 = artRow.content_sha256;
      const requestId = artRow.request_id;

      // S3-05: Check legal holds on the artifact across ALL projects, never only caller-supplied projectId.
      const artifactHoldOpt = yield* findActiveHold("artifact", input.artifactId);
      if (Option.isSome(artifactHoldOpt)) {
        yield* appendAudit(
          input.actorId,
          input.projectId,
          input.artifactId,
          `Refused artifact deletion: blocked by legal hold ${artifactHoldOpt.value.holdId}.`,
          deletedAtMs,
        );
        return {
          artifactId: input.artifactId,
          deleted: false,
          blockedByHoldId: artifactHoldOpt.value.holdId,
          purgedDerivedCount: 0,
          tombstoneRecordedAtMs: null,
        };
      }

      // S3-05: Derive the artifact's real project via request_id -> project_id and refuse cross-project deletion.
      const resolvedProject = yield* resolveRequestProject(requestId);
      if (resolvedProject.hasBindingSource) {
        if (resolvedProject.projectId === null || resolvedProject.projectId !== input.projectId) {
          return yield* new RetentionDeletionPortError({
            reason: "not_permitted",
            message: `Artifact ${input.artifactId} (request ${requestId}) does not belong to authorized project ${input.projectId}.`,
          });
        }
      }

      // S3-05: Check parent request holds across ALL projects.
      const requestHoldOpt = yield* findActiveHold("request", requestId);
      if (Option.isSome(requestHoldOpt)) {
        yield* appendAudit(
          input.actorId,
          input.projectId,
          input.artifactId,
          `Refused artifact deletion: parent request ${requestId} blocked by legal hold ${requestHoldOpt.value.holdId}.`,
          deletedAtMs,
        );
        return {
          artifactId: input.artifactId,
          deleted: false,
          blockedByHoldId: requestHoldOpt.value.holdId,
          purgedDerivedCount: 0,
          tombstoneRecordedAtMs: null,
        };
      }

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
      const memorySubscriber = Option.orElse(
        yield* Effect.serviceOption(MemoryDeletionSubscriberPort),
        () => constructedMemorySubscriber,
      );

      // R2-S3-03: Fail closed when neither ArtifactStorePort, BlobStorageBackendPort, nor evidenceDir
      // is available to remove the underlying artifact bytes.
      if (
        Option.isNone(artifactStore) &&
        Option.isNone(blobBackend) &&
        options.evidenceDir === undefined
      ) {
        return yield* new RetentionDeletionPortError({
          reason: "store",
          message: `Cannot delete artifact ${input.artifactId}: no storage backend (ArtifactStorePort, BlobStorageBackendPort, or evidenceDir) is configured to remove artifact bytes.`,
        });
      }

      let purgedDerivedCount = 0;

      if (Option.isSome(artifactStore) && artifactStore.value.deleteArtifact !== undefined) {
        // R2-S3-03: Route through ArtifactStorePort.deleteArtifact so blobLifecycleLock is acquired
        // and local evidenceDir / BlobStorageBackendPort bytes are deleted safely before returning deleted: true.
        const deleteEffect = artifactStore.value
          .deleteArtifact({
            artifactId: input.artifactId,
            projectId: input.projectId,
            actorId: input.actorId,
            reason: input.reason,
            deletedAtMs,
          })
          .pipe(Effect.mapError(storeError));
        const storeOutcome = Option.isSome(deletionHooks)
          ? yield* Effect.provideService(deleteEffect, DeletionHooksPort, deletionHooks.value)
          : yield* deleteEffect;

        if (!storeOutcome.deleted) {
          return yield* new RetentionDeletionPortError({
            reason: "not_found",
            message: `Artifact ${input.artifactId} not found.`,
          });
        }

        purgedDerivedCount = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              let derivedCount = storeOutcome.purgedDerivedCount;
              if (Option.isSome(memorySubscriber)) {
                const memResult = yield* memorySubscriber.value
                  .purgeArtifact({
                    artifactId: input.artifactId,
                    projectId: input.projectId,
                    actorId: input.actorId,
                    reason: input.reason,
                    deletedAtMs,
                  })
                  .pipe(Effect.mapError(storeError));
                derivedCount += memResult.purgedCount;
              }

              const tombstoneId = `tomb:art:${input.artifactId}:${NodeCrypto.randomUUID()}`;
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
                  ${input.projectId},
                  'artifact',
                  ${input.artifactId},
                  ${contentSha256},
                  ${input.actorId},
                  ${input.reason},
                  ${derivedCount},
                  ${deletedAtMs}
                )
              `.pipe(Effect.mapError(storeError));

              yield* appendAudit(
                input.actorId,
                input.projectId,
                input.artifactId,
                `Deleted artifact ${input.artifactId} (purgedDerived=${derivedCount}): ${input.reason}`,
                deletedAtMs,
              );

              return derivedCount;
            }),
          )
          .pipe(
            Effect.mapError((err) => (isRetentionDeletionPortError(err) ? err : storeError(err))),
          );
      } else {
        // Fallback when ArtifactStorePort is not mounted (e.g., direct BlobStorageBackendPort or evidenceDir).
        const txRes = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                DELETE FROM factory_evidence_artifacts
                WHERE artifact_id = ${input.artifactId}
              `.pipe(Effect.mapError(storeError));

              const [remaining] = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM factory_evidence_artifacts
                WHERE content_sha256 = ${contentSha256}
              `.pipe(Effect.mapError(storeError));

              const blobOrphaned = (remaining?.count ?? 0) === 0;

              let derivedCount = 0;
              if (Option.isSome(deletionHooks)) {
                const hookResult = yield* deletionHooks.value.onArtifactDeleted({
                  artifactId: input.artifactId,
                  projectId: input.projectId,
                  actorId: input.actorId,
                  reason: input.reason,
                  deletedAtMs,
                });
                derivedCount += hookResult.purgedCount;
              }

              if (Option.isSome(memorySubscriber)) {
                const memResult = yield* memorySubscriber.value
                  .purgeArtifact({
                    artifactId: input.artifactId,
                    projectId: input.projectId,
                    actorId: input.actorId,
                    reason: input.reason,
                    deletedAtMs,
                  })
                  .pipe(Effect.mapError(storeError));
                derivedCount += memResult.purgedCount;
              }

              const tombstoneId = `tomb:art:${input.artifactId}:${NodeCrypto.randomUUID()}`;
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
                  ${input.projectId},
                  'artifact',
                  ${input.artifactId},
                  ${contentSha256},
                  ${input.actorId},
                  ${input.reason},
                  ${derivedCount},
                  ${deletedAtMs}
                )
              `.pipe(Effect.mapError(storeError));

              yield* appendAudit(
                input.actorId,
                input.projectId,
                input.artifactId,
                `Deleted artifact ${input.artifactId} (purgedDerived=${derivedCount}): ${input.reason}`,
                deletedAtMs,
              );

              return {
                shouldDeleteBlob: blobOrphaned,
                purgedDerivedCount: derivedCount,
              };
            }),
          )
          .pipe(
            Effect.mapError((err) => (isRetentionDeletionPortError(err) ? err : storeError(err))),
          );

        purgedDerivedCount = txRes.purgedDerivedCount;

        if (txRes.shouldDeleteBlob) {
          if (Option.isSome(blobBackend)) {
            const [hasSnapshots] = yield* sql`
              SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_snapshots'
            `.pipe(Effect.mapError(storeError));
            const sharedWithSnapshot =
              hasSnapshots !== undefined &&
              (yield* sql`
                SELECT 1 FROM factory_snapshots WHERE frame_sha256 = ${contentSha256} LIMIT 1
              `.pipe(Effect.mapError(storeError))).length > 0;
            if (!sharedWithSnapshot) {
              yield* blobBackend.value.deleteBlob(contentSha256).pipe(Effect.mapError(storeError));
            }
          }
          if (options.evidenceDir !== undefined && SHA256_HEX_RE.test(contentSha256)) {
            const localPath = NodePath.join(NodePath.resolve(options.evidenceDir), contentSha256);
            yield* Effect.tryPromise({
              try: () => NodeFS.promises.rm(localPath, { force: true }),
              catch: storeError,
            });
          }
        }
      }

      return {
        artifactId: input.artifactId,
        deleted: true,
        blockedByHoldId: null,
        purgedDerivedCount,
        tombstoneRecordedAtMs: deletedAtMs,
      };
    });

  const verifyLegalHoldTargetOwnership = Effect.fn(
    "CascadingDeleter.verifyLegalHoldTargetOwnership",
  )(function* (
    projectId: ProjectId,
    targetKind: LegalHoldTargetKind | "snapshot",
    targetId: string,
  ) {
    if (targetKind === "artifact") {
      const [hasArtifactsTable] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_evidence_artifacts'
      `.pipe(Effect.mapError(storeError));
      if (hasArtifactsTable === undefined) {
        return yield* new RetentionDeletionPortError({
          reason: "not_found",
          message: `Artifact ${targetId} not found for legal hold.`,
        });
      }
      const [artRow] = yield* sql<{ readonly request_id: string }>`
        SELECT request_id
        FROM factory_evidence_artifacts
        WHERE artifact_id = ${targetId}
        LIMIT 1
      `.pipe(Effect.mapError(storeError));
      if (artRow === undefined) {
        return yield* new RetentionDeletionPortError({
          reason: "not_found",
          message: `Artifact ${targetId} not found for legal hold.`,
        });
      }
      const resolved = yield* resolveRequestProject(artRow.request_id);
      if (resolved.hasBindingSource) {
        if (resolved.projectId === null || resolved.projectId !== projectId) {
          return yield* new RetentionDeletionPortError({
            reason: "not_permitted",
            message: `Artifact ${targetId} does not belong to project ${projectId}.`,
          });
        }
      }
      return;
    }

    if (targetKind === "snapshot") {
      const [hasSnapshotsTable] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_snapshots'
      `.pipe(Effect.mapError(storeError));
      if (hasSnapshotsTable === undefined) {
        return yield* new RetentionDeletionPortError({
          reason: "not_found",
          message: `Snapshot ${targetId} not found for legal hold.`,
        });
      }
      const [snapRow] = yield* sql<{ readonly project_id: string }>`
        SELECT project_id
        FROM factory_snapshots
        WHERE snapshot_id = ${targetId}
        LIMIT 1
      `.pipe(Effect.mapError(storeError));
      if (snapRow === undefined) {
        return yield* new RetentionDeletionPortError({
          reason: "not_found",
          message: `Snapshot ${targetId} not found for legal hold.`,
        });
      }
      if (snapRow.project_id !== projectId) {
        return yield* new RetentionDeletionPortError({
          reason: "not_permitted",
          message: `Snapshot ${targetId} does not belong to project ${projectId}.`,
        });
      }
      return;
    }

    if (targetKind === "request") {
      const resolved = yield* resolveRequestProject(targetId);
      if (resolved.hasBindingSource) {
        if (resolved.projectId === null) {
          return yield* new RetentionDeletionPortError({
            reason: "not_found",
            message: `Request ${targetId} is not bound to project ${projectId}.`,
          });
        }
        if (resolved.projectId !== projectId) {
          return yield* new RetentionDeletionPortError({
            reason: "not_permitted",
            message: `Request ${targetId} does not belong to project ${projectId}.`,
          });
        }
      }
      return;
    }

    if (targetKind === "decision") {
      const [hasDecisionsTable] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_steering_decisions'
      `.pipe(Effect.mapError(storeError));
      if (hasDecisionsTable !== undefined) {
        const [decRow] = yield* sql<{ readonly card_json: string }>`
          SELECT card_json
          FROM factory_steering_decisions
          WHERE decision_id = ${targetId}
          LIMIT 1
        `.pipe(Effect.mapError(storeError));
        if (decRow === undefined) {
          return yield* new RetentionDeletionPortError({
            reason: "not_found",
            message: `Decision ${targetId} not found for legal hold.`,
          });
        }
        let cardProjectId: string | null = null;
        let cardRequestId: string | null = null;
        const parsedCardOpt = decodeDecisionCardHeaderOption(decRow.card_json);
        if (Option.isSome(parsedCardOpt)) {
          const parsed = parsedCardOpt.value;
          if (typeof parsed.projectId === "string" && parsed.projectId.trim().length > 0) {
            cardProjectId = parsed.projectId.trim();
          }
          if (typeof parsed.requestId === "string" && parsed.requestId.trim().length > 0) {
            cardRequestId = parsed.requestId.trim();
          }
        }
        if (cardProjectId !== null) {
          if (cardProjectId !== projectId) {
            return yield* new RetentionDeletionPortError({
              reason: "not_permitted",
              message: `Decision ${targetId} does not belong to project ${projectId}.`,
            });
          }
        } else if (cardRequestId !== null) {
          const resolved = yield* resolveRequestProject(cardRequestId);
          if (
            resolved.hasBindingSource &&
            (resolved.projectId === null || resolved.projectId !== projectId)
          ) {
            return yield* new RetentionDeletionPortError({
              reason: "not_permitted",
              message: `Decision ${targetId} (request ${cardRequestId}) does not belong to project ${projectId}.`,
            });
          }
        }
      }
    }
  });

  const placeLegalHold: RetentionDeletionPort["Service"]["placeLegalHold"] = Effect.fn(
    "CascadingDeleter.placeLegalHold",
  )(function* (input: PlaceLegalHoldInput) {
    const targetId = input.targetId.trim();
    const reason = input.reason.trim();
    if (targetId.length === 0 || reason.length === 0) {
      return yield* new RetentionDeletionPortError({
        reason: "invalid_input",
        message: "Legal hold targetId and reason must be non-empty.",
      });
    }
    // R2-S3-14: Verify target belongs to input.projectId before placing a legal hold.
    yield* verifyLegalHoldTargetOwnership(input.projectId, input.targetKind, targetId);
    const createdAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const holdId = LegalHoldId.make(`hold:${NodeCrypto.randomUUID()}`);

    yield* sql`
      INSERT INTO factory_legal_holds (
        hold_id,
        project_id,
        target_kind,
        target_id,
        owner_id,
        reason,
        created_at_ms,
        released_at_ms
      ) VALUES (
        ${holdId},
        ${input.projectId},
        ${input.targetKind},
        ${targetId},
        ${input.ownerId},
        ${reason},
        ${createdAtMs},
        NULL
      )
    `.pipe(Effect.mapError(storeError));

    yield* appendAudit(
      input.ownerId,
      input.projectId,
      holdId,
      `Placed legal hold on ${input.targetKind}:${targetId}: ${reason}`,
      createdAtMs,
    );

    return {
      holdId,
      projectId: input.projectId,
      targetKind: input.targetKind,
      targetId: TrimmedNonEmptyString.make(targetId),
      ownerId: input.ownerId,
      reason: TrimmedNonEmptyString.make(reason),
      createdAtMs,
      releasedAtMs: null,
    } satisfies LegalHoldRecord;
  });

  const releaseLegalHold: RetentionDeletionPort["Service"]["releaseLegalHold"] = Effect.fn(
    "CascadingDeleter.releaseLegalHold",
  )(function* (input: ReleaseLegalHoldInput) {
    const [existing] = yield* sql<LegalHoldRow>`
      SELECT
        hold_id, project_id, target_kind, target_id, owner_id, reason, created_at_ms, released_at_ms
      FROM factory_legal_holds
      WHERE hold_id = ${input.holdId}
        AND project_id = ${input.projectId}
    `.pipe(Effect.mapError(storeError));

    if (existing === undefined) {
      return yield* new RetentionDeletionPortError({
        reason: "not_found",
        holdId: input.holdId,
        message: `Legal hold ${input.holdId} not found in project ${input.projectId}.`,
      });
    }

    const releasedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const releaseReason = input.reason?.trim() || "Released by authorized owner";

    yield* sql`
      UPDATE factory_legal_holds
      SET released_at_ms = ${releasedAtMs},
          released_by = ${input.actorId},
          release_reason = ${releaseReason}
      WHERE hold_id = ${input.holdId}
        AND project_id = ${input.projectId}
    `.pipe(Effect.mapError(storeError));

    yield* appendAudit(
      input.actorId,
      input.projectId,
      input.holdId,
      `Released legal hold on ${existing.target_kind}:${existing.target_id}: ${releaseReason}`,
      releasedAtMs,
    );

    return {
      ...rowToHold(existing),
      releasedAtMs,
    } satisfies LegalHoldRecord;
  });

  const isUnderLegalHold: RetentionDeletionPort["Service"]["isUnderLegalHold"] = Effect.fn(
    "CascadingDeleter.isUnderLegalHold",
  )(function* ({ projectId, targetKind, targetId }) {
    return yield* findActiveHold(targetKind, targetId, projectId);
  });

  return RetentionDeletionPort.of({
    setRetentionPolicy,
    getRetentionPolicy,
    sweepExpiredSnapshots,
    deleteArtifactCascade,
    placeLegalHold,
    releaseLegalHold,
    isUnderLegalHold,
  });
});

export const layerWith = (
  options: CascadingDeleterOptions = {},
): Layer.Layer<RetentionDeletionPort, never, SqlClient.SqlClient> =>
  Layer.effect(RetentionDeletionPort, make(options));

export const layer: Layer.Layer<RetentionDeletionPort, never, SqlClient.SqlClient> = layerWith();

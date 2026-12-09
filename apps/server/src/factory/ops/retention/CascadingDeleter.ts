// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 digests and random UUIDs for legal holds & tombstones.
import * as NodeCrypto from "node:crypto";

import {
  FactoryRequestId,
  LegalHoldId,
  type LegalHoldRecord,
  type LegalHoldTargetKind,
  ProjectId,
  type RetentionPolicy,
  SteeringAuthorId,
  type SteeringDecisionId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import { BlobStorageBackendPort } from "../../e/ports/BlobStorageBackendPort.ts";
import {
  type DeleteArtifactCascadeInput,
  type DeleteArtifactCascadeResult,
  DeletionHooksPort,
  type PlaceLegalHoldInput,
  type ReleaseLegalHoldInput,
  RetentionDeletionPort,
  RetentionDeletionPortError,
} from "../../e/ports/RetentionDeletionPort.ts";

const isRetentionDeletionPortError = Schema.is(RetentionDeletionPortError);
import { MemoryDeletionSubscriberPort } from "../../f/ports/MemoryDeletionSubscriberPort.ts";
import { makeWith as makeRetentionSweeperWith } from "./RetentionSweeper.ts";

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
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sweeper = yield* makeRetentionSweeperWith();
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
    yield* appendAudit(
      SteeringAuthorId.make("system:retention-policy"),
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

      const [hasArtifactsTable] = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_evidence_artifacts'
      `.pipe(Effect.mapError(storeError));

      let contentSha256: string | null = null;
      let requestId: string | null = null;

      if (hasArtifactsTable !== undefined) {
        const [artRow] = yield* sql<{
          readonly request_id: string;
          readonly content_sha256: string;
        }>`
          SELECT request_id, content_sha256
          FROM factory_evidence_artifacts
          WHERE artifact_id = ${input.artifactId}
        `.pipe(Effect.mapError(storeError));

        if (artRow !== undefined) {
          contentSha256 = artRow.content_sha256;
          requestId = artRow.request_id;

          // S3-05: Derive the artifact's real project via request_id -> project_id and refuse cross-project deletion.
          const resolvedProject = yield* resolveRequestProject(requestId);
          if (resolvedProject.hasBindingSource) {
            if (
              resolvedProject.projectId === null ||
              resolvedProject.projectId !== input.projectId
            ) {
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
        }
      }

      const deletionHooks = Option.orElse(
        yield* Effect.serviceOption(DeletionHooksPort),
        () => constructedDeletionHooks,
      );
      const memorySubscriber = Option.orElse(
        yield* Effect.serviceOption(MemoryDeletionSubscriberPort),
        () => constructedMemorySubscriber,
      );

      // S3-25: Wrap DB row delete + tombstone + audit in one atomic transaction, with blob deletion LAST.
      const { shouldDeleteBlob, purgedDerivedCount } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            let blobOrphaned = false;
            if (hasArtifactsTable !== undefined && contentSha256 !== null) {
              yield* sql`
                DELETE FROM factory_evidence_artifacts
                WHERE artifact_id = ${input.artifactId}
              `.pipe(Effect.mapError(storeError));

              const [remaining] = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM factory_evidence_artifacts
                WHERE content_sha256 = ${contentSha256}
              `.pipe(Effect.mapError(storeError));

              blobOrphaned = (remaining?.count ?? 0) === 0;
            }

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

      if (shouldDeleteBlob && contentSha256 !== null) {
        const blobBackend = Option.orElse(
          yield* Effect.serviceOption(BlobStorageBackendPort),
          () => constructedBlobBackend,
        );
        if (Option.isSome(blobBackend)) {
          yield* blobBackend.value.deleteBlob(contentSha256).pipe(Effect.mapError(storeError));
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

export const layer: Layer.Layer<RetentionDeletionPort, never, SqlClient.SqlClient> = Layer.effect(
  RetentionDeletionPort,
  make,
);

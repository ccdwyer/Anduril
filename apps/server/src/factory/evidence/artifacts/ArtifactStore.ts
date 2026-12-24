// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 content addressing & random UUIDs.
import * as NodeCrypto from "node:crypto";

import { CommandId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  ArtifactBinding,
  ArtifactId,
  type VerificationArtifact,
  type VerificationArtifactKind,
} from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../../config.ts";
import {
  ArtifactStoreError,
  ArtifactStorePort,
  type DeleteArtifactInput,
  type DeleteArtifactResult,
} from "./ArtifactStorePort.ts";
import { LeaseFenceVerifierPort } from "../../fleet/leases/LeaseFenceVerifierPort.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { BlobStorageBackendPort } from "../../ops/storage/BlobStorageBackendPort.ts";
import { DeletionHooksPort } from "../../ops/retention/RetentionDeletionPort.ts";

const AMBIENT_ID_PREFIXES = ["snap:", "snapshot:", "ambient:"] as const;

const ALLOWED_ARTIFACT_MIME_TYPES_BY_KIND: Readonly<
  Record<VerificationArtifactKind, ReadonlySet<string>>
> = {
  screenshot: new Set(["image/png", "image/jpeg", "image/webp"]),
  dom_snapshot: new Set(["text/html", "text/plain", "application/json"]),
  console_log: new Set(["application/json", "text/plain"]),
  accessibility_tree: new Set(["application/json", "text/plain"]),
  network_trace: new Set(["application/json", "text/plain"]),
  crash_log: new Set(["application/json", "text/plain"]),
  other: new Set([
    "application/json",
    "text/plain",
    "application/octet-stream",
    "image/png",
    "image/jpeg",
    "image/webp",
  ]),
};

const isAllowedArtifactMimeType = (kind: VerificationArtifactKind, mimeType: string): boolean => {
  const baseMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (baseMime.length === 0) return false;
  return ALLOWED_ARTIFACT_MIME_TYPES_BY_KIND[kind].has(baseMime);
};

export const isAmbientSnapshotId = (id: string): boolean => {
  const normalized = id.trim().toLowerCase();
  return AMBIENT_ID_PREFIXES.some((prefix) => normalized.startsWith(prefix));
};

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const decodeArtifactBinding = Schema.decodeUnknownSync(ArtifactBinding);
const viewersJsonSchema = Schema.fromJsonString(Schema.NonEmptyArray(SteeringAuthorId));
const encodeViewersJson = Schema.encodeSync(viewersJsonSchema);
const decodeViewersJson = Schema.decodeSync(viewersJsonSchema);
const isArtifactStoreError = Schema.is(ArtifactStoreError);

interface ArtifactRow {
  readonly artifact_id: string;
  readonly request_id: string;
  readonly run_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly criterion_id: string;
  readonly build_id: string;
  readonly head_revision: string;
  readonly tool_call_id: string;
  readonly content_sha256: string;
  readonly intent_revision: number;
  readonly viewers_json: string;
  readonly restricted_viewers_json: string | null;
  readonly kind: VerificationArtifactKind;
  readonly mime_type: string;
  readonly bytes: number;
  readonly rel_path: string;
  readonly recorded_at_ms: number;
  readonly invalidated_at_ms: number | null;
  readonly invalidated_by_command_id: string | null;
}

const artifactOfRow = (row: ArtifactRow): VerificationArtifact => ({
  artifactId: ArtifactId.make(row.artifact_id),
  requestId: FactoryRequestId.make(row.request_id),
  runId: FactoryRunId.make(row.run_id),
  stepId: FactoryStepId.make(row.step_id),
  store: "verification",
  kind: row.kind,
  mimeType: TrimmedNonEmptyString.make(row.mime_type),
  bytes: row.bytes,
  binding: {
    buildId: TrimmedNonEmptyString.make(row.build_id),
    headRevision: TrimmedNonEmptyString.make(row.head_revision),
    attemptId: FactoryAttemptId.make(row.attempt_id),
    criterionId: row.criterion_id as VerificationArtifact["binding"]["criterionId"],
    toolCallId: TrimmedNonEmptyString.make(row.tool_call_id),
    contentSha256: row.content_sha256,
    intentRevision: FactoryIntentRevision.make(row.intent_revision),
    viewers: decodeViewersJson(row.viewers_json),
  },
  recordedAtMs: row.recorded_at_ms,
  invalidatedAtMs: row.invalidated_at_ms,
  invalidatedByCommandId:
    row.invalidated_by_command_id === null ? null : CommandId.make(row.invalidated_by_command_id),
  valid: row.invalidated_at_ms === null,
});

const validateBinding = (rawBinding: unknown): ArtifactBinding => {
  try {
    return decodeArtifactBinding(rawBinding);
  } catch (cause) {
    const candidate =
      rawBinding !== null && typeof rawBinding === "object"
        ? (rawBinding as { readonly contentSha256?: unknown })
        : {};
    const reason =
      typeof candidate.contentSha256 === "string" &&
      candidate.contentSha256.length > 0 &&
      !/^[a-f0-9]{64}$/.test(candidate.contentSha256)
        ? ("invalid_sha256" as const)
        : ("missing_binding" as const);
    throw new ArtifactStoreError({
      reason,
      message: `Verification artifact binding rejected (${reason}): ${String(cause)}`,
    });
  }
};

export interface ArtifactStoreOptions {
  readonly evidenceDir: string;
}

const makeWith = Effect.fn("ArtifactStore.make")(function* (options: ArtifactStoreOptions) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const evidenceDir = path.resolve(options.evidenceDir);
  const constructedLeaseFenceVerifier = yield* Effect.serviceOption(LeaseFenceVerifierPort);
  const constructedBlobBackend = yield* Effect.serviceOption(BlobStorageBackendPort);
  const constructedDeletionHooks = yield* Effect.serviceOption(DeletionHooksPort);
  const constructedRoles = yield* Effect.serviceOption(ProjectRolePort);

  // Production always provides roles. A bare layer falls back to the recorded list, never wider.
  const mayRead = Effect.fn("ArtifactStore.mayRead")(function* (
    row: ArtifactRow,
    viewer: SteeringAuthorId,
  ) {
    const roles = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedRoles,
    );
    if (Option.isNone(roles)) return decodeViewersJson(row.viewers_json).includes(viewer);
    if (
      row.restricted_viewers_json !== null &&
      !decodeViewersJson(row.restricted_viewers_json).includes(viewer)
    )
      return false;
    return yield* roles.value
      .canAccessRequest(viewer, FactoryRequestId.make(row.request_id), "read_artifact")
      .pipe(Effect.orElseSucceed(() => false));
  });
  const blobLifecycleLock = yield* Semaphore.make(1);

  const storeError = (artifactId?: string) => (cause: unknown) =>
    isArtifactStoreError(cause)
      ? cause
      : new ArtifactStoreError({
          reason: "store",
          ...(artifactId === undefined ? {} : { artifactId }),
          message: `Verification artifact store failed: ${String(cause)}`,
        });

  const safeBlobPath = (relPath: string): string => {
    if (!/^[a-f0-9]{64}$/.test(relPath)) {
      throw new ArtifactStoreError({
        reason: "store",
        message: `Unsafe content-addressed artifact path: ${relPath}`,
      });
    }
    return path.join(evidenceDir, relPath);
  };

  const writeContentAddressed = Effect.fn("ArtifactStore.writeContentAddressed")(function* (
    sha256: string,
    bytes: Uint8Array,
  ) {
    const blobBackend = Option.orElse(
      yield* Effect.serviceOption(BlobStorageBackendPort),
      () => constructedBlobBackend,
    );
    if (Option.isSome(blobBackend)) {
      yield* blobBackend.value.putBlob(sha256, bytes);
      return;
    }
    const destPath = safeBlobPath(sha256);
    yield* fs.makeDirectory(evidenceDir, { recursive: true });
    const existing = yield* fs.readFile(destPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (existing && sha256Hex(existing) === sha256) return;
    const tmpPath = path.join(evidenceDir, `.tmp-${sha256}-${NodeCrypto.randomUUID()}`);
    yield* fs.writeFile(tmpPath, bytes).pipe(
      Effect.andThen(fs.rename(tmpPath, destPath)),
      Effect.onError(() => fs.remove(tmpPath, { force: true }).pipe(Effect.ignore)),
    );
  });

  const record: ArtifactStorePort["Service"]["record"] = Effect.fn("ArtifactStore.record")(
    function* (input) {
      if (input.artifactId !== undefined && isAmbientSnapshotId(input.artifactId)) {
        return yield* new ArtifactStoreError({
          reason: "ambient_snapshot_forbidden",
          artifactId: input.artifactId,
          message: `Ambient snapshot ID ${input.artifactId} cannot be stored in the verification artifact store.`,
        });
      }
      const binding = yield* Effect.try({
        try: () => validateBinding(input.binding),
        catch: storeError(input.artifactId),
      });
      if (input.mimeType.trim().length === 0) {
        return yield* new ArtifactStoreError({
          reason: "missing_binding",
          ...(input.artifactId === undefined ? {} : { artifactId: input.artifactId }),
          message: "Verification artifact requires a non-empty mimeType.",
        });
      }
      if (!isAllowedArtifactMimeType(input.kind, input.mimeType)) {
        return yield* new ArtifactStoreError({
          reason: "not_permitted",
          ...(input.artifactId === undefined ? {} : { artifactId: input.artifactId }),
          message: `MIME type "${input.mimeType.trim()}" is not permitted for verification artifact kind "${input.kind}".`,
        });
      }
      const actualSha = sha256Hex(input.bytes);
      if (actualSha !== binding.contentSha256) {
        return yield* new ArtifactStoreError({
          reason: "sha256_mismatch",
          ...(input.artifactId === undefined ? {} : { artifactId: input.artifactId }),
          message: `Content SHA-256 mismatch: expected ${binding.contentSha256}, computed ${actualSha}.`,
        });
      }

      // S1-10: Reject ambient snapshot frame bytes by SHA-256 regardless of artifactId prefix.
      const checkCapture = Effect.gen(function* () {
        const snapshotsTable = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_snapshots'
        `.pipe(Effect.mapError(storeError(input.artifactId)));
        if (snapshotsTable.length > 0) {
          const [matchingSnapshot] = yield* sql<{ readonly snapshot_id: string }>`
            SELECT snapshot_id
            FROM factory_snapshots
            WHERE (request_id = ${input.requestId} OR run_id = ${input.runId})
              AND frame_sha256 = ${actualSha}
            LIMIT 1
          `.pipe(Effect.mapError(storeError(input.artifactId)));
          if (matchingSnapshot !== undefined) {
            return yield* new ArtifactStoreError({
              reason: "ambient_snapshot_forbidden",
              ...(input.artifactId === undefined ? {} : { artifactId: input.artifactId }),
              message: `Content SHA-256 ${actualSha} matches ambient snapshot ${matchingSnapshot.snapshot_id} and cannot be recorded as verification proof.`,
            });
          }
        }
      });
      yield* checkCapture;

      const leaseFenceVerifier = Option.orElse(
        yield* Effect.serviceOption(LeaseFenceVerifierPort),
        () => constructedLeaseFenceVerifier,
      );
      const verifyLease = Effect.gen(function* () {
        if (Option.isNone(leaseFenceVerifier)) return;
        const leaseCheck = yield* leaseFenceVerifier.value.verifyWorkerAccessForArtifact({
          requestId: input.requestId,
          stepId: input.stepId,
          attemptId: binding.attemptId,
          leaseFence: input.leaseFence ?? null,
          workerId: input.workerId ?? null,
          projectId: input.projectId ?? null,
        });
        if (!leaseCheck.valid) {
          return yield* new ArtifactStoreError({
            reason: "not_permitted",
            ...(input.artifactId === undefined ? {} : { artifactId: input.artifactId }),
            message:
              leaseCheck.message ??
              `Verification artifact write rejected by lease fence (${leaseCheck.reason ?? "stale_fence"}).`,
          });
        }
      });
      yield* verifyLease;

      const artifactId = input.artifactId ?? ArtifactId.make(`art:${NodeCrypto.randomUUID()}`);
      const recordedAtMs = input.recordedAtMs ?? (yield* Clock.currentTimeMillis);
      const mimeType = TrimmedNonEmptyString.make(input.mimeType.trim());
      const viewersJson = encodeViewersJson(binding.viewers);

      yield* blobLifecycleLock
        .withPermits(1)(
          Effect.gen(function* () {
            yield* writeContentAddressed(actualSha, input.bytes);

            const insert = sql`
              INSERT INTO factory_evidence_artifacts (
                artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
                head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
                kind, mime_type, bytes, rel_path, recorded_at_ms, restricted_viewers_json
              ) VALUES (
                ${artifactId}, ${input.requestId}, ${input.runId}, ${input.stepId},
                ${binding.attemptId}, ${binding.criterionId}, ${binding.buildId},
                ${binding.headRevision}, ${binding.toolCallId}, ${binding.contentSha256},
                ${binding.intentRevision}, ${viewersJson}, ${input.kind}, ${mimeType},
                ${input.bytes.byteLength}, ${actualSha}, ${recordedAtMs},
                ${input.viewersFromProjectRoles === true ? null : viewersJson}
              )
            `;
            // Both the worker lease and ambient frame history can change during blob I/O.
            yield* sql.withTransaction(
              verifyLease.pipe(Effect.andThen(checkCapture), Effect.andThen(insert)),
            );
          }),
        )
        .pipe(Effect.mapError(storeError(artifactId)));

      return {
        artifactId,
        requestId: input.requestId,
        runId: input.runId,
        stepId: input.stepId,
        store: "verification",
        kind: input.kind,
        mimeType,
        bytes: input.bytes.byteLength,
        binding,
        recordedAtMs,
        invalidatedAtMs: null,
        invalidatedByCommandId: null,
        valid: true,
      } satisfies VerificationArtifact;
    },
  );

  const get: ArtifactStorePort["Service"]["get"] = Effect.fn("ArtifactStore.get")(
    function* (artifactId, viewer) {
      if (isAmbientSnapshotId(artifactId)) {
        return yield* new ArtifactStoreError({
          reason: "ambient_snapshot_forbidden",
          artifactId,
          message: `Ambient snapshot ID ${artifactId} is not a verification artifact.`,
        });
      }
      const [row] = yield* sql<ArtifactRow>`
      SELECT artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
             head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
             kind, mime_type, bytes, rel_path, recorded_at_ms, invalidated_at_ms,
             invalidated_by_command_id, restricted_viewers_json
      FROM factory_evidence_artifacts
      WHERE artifact_id = ${artifactId}
    `.pipe(Effect.mapError(storeError(artifactId)));
      if (row === undefined) return Option.none();
      const artifact = artifactOfRow(row);
      if (!(yield* mayRead(row, viewer))) {
        return yield* new ArtifactStoreError({
          reason: "not_permitted",
          artifactId,
          message: `Viewer ${viewer} is not permitted to access verification artifact ${artifactId}.`,
        });
      }
      return Option.some(artifact);
    },
  );

  const listByRequest: ArtifactStorePort["Service"]["listByRequest"] = Effect.fn(
    "ArtifactStore.listByRequest",
  )(function* (requestId, viewer, opts) {
    const rows =
      opts?.runId === undefined
        ? yield* sql<ArtifactRow>`
              SELECT artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
                     head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
                     kind, mime_type, bytes, rel_path, recorded_at_ms, invalidated_at_ms,
                     invalidated_by_command_id, restricted_viewers_json
              FROM factory_evidence_artifacts
              WHERE request_id = ${requestId}
              ORDER BY recorded_at_ms ASC, artifact_id ASC
            `
        : yield* sql<ArtifactRow>`
              SELECT artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
                     head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
                     kind, mime_type, bytes, rel_path, recorded_at_ms, invalidated_at_ms,
                     invalidated_by_command_id, restricted_viewers_json
              FROM factory_evidence_artifacts
              WHERE request_id = ${requestId} AND run_id = ${opts.runId}
              ORDER BY recorded_at_ms ASC, artifact_id ASC
            `;
    const readable = yield* Effect.filter(rows, (row) => mayRead(row, viewer));
    return readable.map(artifactOfRow);
  }, Effect.mapError(storeError()));

  const readBytes: ArtifactStorePort["Service"]["readBytes"] = Effect.fn("ArtifactStore.readBytes")(
    function* (artifactId, viewer) {
      if (isAmbientSnapshotId(artifactId)) {
        return yield* new ArtifactStoreError({
          reason: "ambient_snapshot_forbidden",
          artifactId,
          message: `Ambient snapshot ID ${artifactId} cannot be served from the verification artifact store.`,
        });
      }
      const [row] = yield* sql<ArtifactRow>`
        SELECT artifact_id, request_id, run_id, step_id, attempt_id, criterion_id, build_id,
               head_revision, tool_call_id, content_sha256, intent_revision, viewers_json,
               kind, mime_type, bytes, rel_path, recorded_at_ms, invalidated_at_ms,
               invalidated_by_command_id, restricted_viewers_json
        FROM factory_evidence_artifacts
        WHERE artifact_id = ${artifactId}
      `.pipe(Effect.mapError(storeError(artifactId)));
      if (row === undefined) {
        return yield* new ArtifactStoreError({
          reason: "not_found",
          artifactId,
          message: `Verification artifact ${artifactId} not found.`,
        });
      }
      const artifact = artifactOfRow(row);
      if (!(yield* mayRead(row, viewer))) {
        return yield* new ArtifactStoreError({
          reason: "not_permitted",
          artifactId,
          message: `Viewer ${viewer} is not permitted to read verification artifact ${artifactId}.`,
        });
      }
      const blobBackend = Option.orElse(
        yield* Effect.serviceOption(BlobStorageBackendPort),
        () => constructedBlobBackend,
      );
      let bytes: Uint8Array;
      if (Option.isSome(blobBackend)) {
        const blobOpt = yield* blobBackend.value
          .getBlob(row.rel_path)
          .pipe(Effect.mapError(storeError(artifactId)));
        if (Option.isNone(blobOpt)) {
          return yield* new ArtifactStoreError({
            reason: "not_found",
            artifactId,
            message: `Verification artifact blob ${row.rel_path} not found in blob storage backend.`,
          });
        }
        bytes = blobOpt.value;
      } else {
        const blobPath = yield* Effect.try({
          try: () => safeBlobPath(row.rel_path),
          catch: storeError(artifactId),
        });
        bytes = yield* fs.readFile(blobPath).pipe(
          Effect.mapError((cause) =>
            cause.reason._tag === "NotFound"
              ? new ArtifactStoreError({
                  reason: "not_found",
                  artifactId,
                  message: `Verification artifact blob ${row.rel_path} is missing.`,
                })
              : storeError(artifactId)(cause),
          ),
        );
      }
      const actualSha = sha256Hex(bytes);
      if (actualSha !== artifact.binding.contentSha256) {
        return yield* new ArtifactStoreError({
          reason: "sha256_mismatch",
          artifactId,
          message: `Stored bytes for ${artifactId} failed SHA-256 verification.`,
        });
      }
      // Retention or a revision change can retire the proof while blob storage is reading it.
      const current = yield* get(artifactId, viewer);
      if (
        Option.isNone(current) ||
        current.value.requestId !== artifact.requestId ||
        current.value.binding.contentSha256 !== actualSha
      ) {
        return yield* new ArtifactStoreError({
          reason: "not_found",
          artifactId,
          message: `Verification artifact ${artifactId} not found.`,
        });
      }
      return { artifact: current.value, bytes };
    },
  );

  const invalidateForSteps: ArtifactStorePort["Service"]["invalidateForSteps"] = Effect.fn(
    "ArtifactStore.invalidateForSteps",
  )(function* ({ requestId, stepIds, commandId, invalidatedAtMs }) {
    if (stepIds.length === 0) return 0;
    const at = invalidatedAtMs ?? (yield* Clock.currentTimeMillis);
    const updated = yield* sql<{ readonly artifact_id: string }>`
      UPDATE factory_evidence_artifacts
      SET invalidated_at_ms = ${at}, invalidated_by_command_id = ${commandId}
      WHERE request_id = ${requestId}
        AND step_id IN ${sql.in([...stepIds])}
        AND invalidated_at_ms IS NULL
      RETURNING artifact_id
    `.pipe(Effect.mapError(storeError()));
    return updated.length;
  });

  const deleteArtifact = Effect.fn("ArtifactStore.deleteArtifact")(function* (
    input: DeleteArtifactInput,
  ): Effect.fn.Return<DeleteArtifactResult, ArtifactStoreError> {
    if (isAmbientSnapshotId(input.artifactId)) {
      return yield* new ArtifactStoreError({
        reason: "ambient_snapshot_forbidden",
        artifactId: input.artifactId,
        message: `Ambient snapshot ID ${input.artifactId} is not a verification artifact.`,
      });
    }
    const deleteOutcome = yield* blobLifecycleLock.withPermits(1)(
      Effect.gen(function* () {
        const txResult = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [row] = yield* sql<{ readonly rel_path: string }>`
                SELECT rel_path
                FROM factory_evidence_artifacts
                WHERE artifact_id = ${input.artifactId}
              `;
              if (row === undefined) {
                return { deleted: false as const, relPath: null, remainingCount: 0 };
              }
              yield* sql`
                DELETE FROM factory_evidence_artifacts
                WHERE artifact_id = ${input.artifactId}
              `;
              const [remaining] = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM factory_evidence_artifacts
                WHERE rel_path = ${row.rel_path}
              `;
              return {
                deleted: true as const,
                relPath: row.rel_path,
                remainingCount: remaining?.count ?? 0,
              };
            }),
          )
          .pipe(Effect.mapError(storeError(input.artifactId)));

        if (txResult.deleted && txResult.relPath !== null && txResult.remainingCount === 0) {
          const blobBackend = Option.orElse(
            yield* Effect.serviceOption(BlobStorageBackendPort),
            () => constructedBlobBackend,
          );
          if (Option.isSome(blobBackend)) {
            const [hasSnapshots] = yield* sql`
              SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factory_snapshots'
            `.pipe(Effect.mapError(storeError(input.artifactId)));
            const sharedWithSnapshot =
              hasSnapshots !== undefined &&
              (yield* sql`
                SELECT 1 FROM factory_snapshots WHERE frame_sha256 = ${txResult.relPath} LIMIT 1
              `.pipe(Effect.mapError(storeError(input.artifactId)))).length > 0;
            if (!sharedWithSnapshot) {
              yield* blobBackend.value
                .deleteBlob(txResult.relPath)
                .pipe(Effect.mapError(storeError(input.artifactId)));
            }
          } else {
            const blobPath = yield* Effect.try({
              try: () => safeBlobPath(txResult.relPath!),
              catch: storeError(input.artifactId),
            });
            yield* fs
              .remove(blobPath, { force: true })
              .pipe(Effect.mapError(storeError(input.artifactId)));
          }
        }
        return txResult;
      }),
    );

    if (!deleteOutcome.deleted) {
      return { deleted: false, purgedDerivedCount: 0 };
    }

    let purgedDerivedCount = 0;
    const deletionHooks = Option.orElse(
      yield* Effect.serviceOption(DeletionHooksPort),
      () => constructedDeletionHooks,
    );
    if (Option.isSome(deletionHooks)) {
      const deletedAtMs = input.deletedAtMs ?? (yield* Clock.currentTimeMillis);
      const hookResult = yield* deletionHooks.value
        .onArtifactDeleted({
          artifactId: input.artifactId,
          projectId: input.projectId ?? null,
          actorId: input.actorId,
          reason: input.reason,
          deletedAtMs,
        })
        .pipe(Effect.mapError(storeError(input.artifactId)));
      purgedDerivedCount = hookResult.purgedCount;
    }

    return { deleted: true, purgedDerivedCount };
  });

  return ArtifactStorePort.of({
    record,
    get,
    listByRequest,
    readBytes,
    invalidateForSteps,
    deleteArtifact,
  });
});

export const layer = Layer.effect(
  ArtifactStorePort,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeWith({ evidenceDir: path.join(config.stateDir, "factory", "evidence") });
  }),
);

/** Production store: reads always follow current project roles, never only the recorded list. */
export const layerWithRoles = Layer.effect(
  ArtifactStorePort,
  Effect.gen(function* () {
    const roles = yield* ProjectRolePort;
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeWith({ evidenceDir: path.join(config.stateDir, "factory", "evidence") }).pipe(
      Effect.provideService(ProjectRolePort, roles),
    );
  }),
);

// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 content addressing & random UUIDs.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  CheckpointManifest,
  CheckpointOpenWait,
  FactoryCheckpointId,
} from "@t3tools/contracts/factoryCheckpoints";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../../config.ts";
import {
  CheckpointPort,
  CheckpointPortError,
  type RestoreCheckpointResult,
} from "./CheckpointPort.ts";
import { LeasePort } from "../leases/LeasePort.ts";
import { WorkerRegistryPort } from "../registry/WorkerRegistryPort.ts";
import * as CheckpointRestorer from "./CheckpointRestorer.ts";
import * as CheckpointSecretScanner from "./CheckpointSecretScanner.ts";

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const decodeCheckpointManifest = Schema.decodeUnknownSync(CheckpointManifest);
const openWaitsJsonSchema = Schema.fromJsonString(Schema.Array(CheckpointOpenWait));
const encodeOpenWaitsJson = Schema.encodeSync(openWaitsJsonSchema);
const decodeOpenWaitsJson = Schema.decodeSync(openWaitsJsonSchema);

interface CheckpointRow {
  readonly checkpoint_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly run_id: string;
  readonly step_id: string;
  readonly attempt_id: string;
  readonly source_worker_id: string;
  readonly lease_fence?: number | null;
  readonly source_commit: string;
  readonly dependency_lock_hash: string;
  readonly uncommitted_diff_sha256: string;
  readonly uncommitted_diff_bytes: number;
  readonly intent_revision: number;
  readonly turn_summary: string;
  readonly open_waits_json: string;
  readonly secret_scan_passed: number;
  readonly diff_rel_path: string;
  readonly created_at_ms: number;
}

const manifestOfRow = (row: CheckpointRow): CheckpointManifest => ({
  checkpointId: FactoryCheckpointId.make(row.checkpoint_id),
  projectId: ProjectId.make(row.project_id),
  requestId: FactoryRequestId.make(row.request_id),
  runId: FactoryRunId.make(row.run_id),
  stepId: FactoryStepId.make(row.step_id),
  attemptId: FactoryAttemptId.make(row.attempt_id),
  sourceWorkerId: WorkerId.make(row.source_worker_id),
  sourceCommit: TrimmedNonEmptyString.make(row.source_commit),
  dependencyLockHash: row.dependency_lock_hash,
  uncommittedDiffSha256: row.uncommitted_diff_sha256,
  uncommittedDiffBytes: row.uncommitted_diff_bytes,
  intentRevision: FactoryIntentRevision.make(row.intent_revision),
  turnSummary: row.turn_summary,
  openWaits: [...decodeOpenWaitsJson(row.open_waits_json)],
  secretScanPassed: true,
  createdAtMs: row.created_at_ms,
});

const isCheckpointError = Schema.is(CheckpointPortError);
const storeError =
  (checkpointId?: string) =>
  (cause: unknown): CheckpointPortError =>
    new CheckpointPortError({
      reason: "store",
      ...(checkpointId === undefined ? {} : { checkpointId }),
      message: `Checkpoint store operation failed: ${String(cause)}`,
    });

export interface CheckpointStoreOptions {
  readonly checkpointsDir: string;
}

const makeWith = Effect.fn("CheckpointStore.make")(function* (options: CheckpointStoreOptions) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scanner = yield* CheckpointSecretScanner.CheckpointSecretScanner;
  const restorer = yield* CheckpointRestorer.CheckpointRestorer;
  const workerRegistryOpt = yield* Effect.serviceOption(WorkerRegistryPort);
  const leasePortOpt = yield* Effect.serviceOption(LeasePort);

  const rootDir = path.resolve(options.checkpointsDir);

  const safePatchPath = (relPath: string): string => {
    const resolved = path.resolve(rootDir, relPath);
    const relative = path.relative(rootDir, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Invalid checkpoint diff path outside root: ${relPath}`);
    }
    return resolved;
  };

  const ensureWorkerNotRevoked = Effect.fn("CheckpointStore.ensureWorkerNotRevoked")(function* (
    workerId: WorkerId,
    action: "save" | "restore",
    checkpointId?: string,
  ) {
    if (Option.isNone(workerRegistryOpt)) return;
    const workerOpt = yield* workerRegistryOpt.value.getWorker(workerId).pipe(
      Effect.mapError(
        (err) =>
          new CheckpointPortError({
            reason: "store",
            ...(checkpointId === undefined ? {} : { checkpointId }),
            message: `Worker lookup failed: ${err.message}`,
          }),
      ),
    );
    if (Option.isSome(workerOpt) && workerOpt.value.status === "revoked") {
      return yield* new CheckpointPortError({
        reason: "worker_revoked",
        ...(checkpointId === undefined ? {} : { checkpointId }),
        message: `Revoked worker ${workerId} cannot ${action} checkpoints.`,
      });
    }
  });

  const save: CheckpointPort["Service"]["save"] = Effect.fn("CheckpointStore.save")(
    function* (request) {
      // Keep the inputs stable across lease checks, scanning and publication.
      const input = {
        ...request,
        openWaits: request.openWaits.map((wait) => ({ ...wait })),
        uncommittedDiffBytes: new Uint8Array(request.uncommittedDiffBytes),
      };
      // 1. Refuse revoked source worker before scanning or persisting any bytes.
      yield* ensureWorkerNotRevoked(input.sourceWorkerId, "save", input.checkpointId);

      // 2. Enforce active lease fence AND derive/verify project, request, run from the active lease row.
      let authoritativeProjectId = input.projectId;
      let authoritativeRequestId = input.requestId;
      let authoritativeRunId = input.runId;
      let authoritativeAttemptId = input.attemptId;

      const verifySaveLease = Effect.gen(function* () {
        if (Option.isNone(leasePortOpt)) return;
        const fenceCheck = yield* leasePortOpt.value
          .verifyActiveFence({
            requestId: input.requestId,
            stepId: input.stepId,
            attemptId: input.attemptId,
            fenceToken: input.leaseFence,
            workerId: input.sourceWorkerId,
          })
          .pipe(Effect.mapError(storeError(input.checkpointId)));

        if (!fenceCheck.valid) {
          return yield* new CheckpointPortError({
            reason: fenceCheck.reason === "worker_revoked" ? "worker_revoked" : "stale_fence",
            ...(input.checkpointId === undefined ? {} : { checkpointId: input.checkpointId }),
            message:
              fenceCheck.message ??
              `Lease fence ${input.leaseFence} rejected for checkpoint save on step ${input.stepId}.`,
          });
        }

        const activeLeaseOpt = yield* leasePortOpt.value
          .getActiveLease(input.stepId, input.requestId)
          .pipe(Effect.mapError(storeError(input.checkpointId)));
        if (Option.isNone(activeLeaseOpt)) {
          return yield* new CheckpointPortError({
            reason: "stale_fence",
            ...(input.checkpointId === undefined ? {} : { checkpointId: input.checkpointId }),
            message: `No active lease found for step ${input.stepId} during checkpoint save.`,
          });
        }
        const activeLease = activeLeaseOpt.value;
        if (
          activeLease.workerId !== input.sourceWorkerId ||
          activeLease.fenceToken !== input.leaseFence
        ) {
          return yield* new CheckpointPortError({
            reason: "stale_fence",
            ...(input.checkpointId === undefined ? {} : { checkpointId: input.checkpointId }),
            message: `Active lease on step ${input.stepId} is not held by worker ${input.sourceWorkerId} with fence ${input.leaseFence}.`,
          });
        }
        if (
          input.projectId !== activeLease.projectId ||
          input.requestId !== activeLease.requestId ||
          input.runId !== activeLease.runId
        ) {
          return yield* new CheckpointPortError({
            reason: "not_permitted",
            ...(input.checkpointId === undefined ? {} : { checkpointId: input.checkpointId }),
            message: `Checkpoint scope (project=${input.projectId}, request=${input.requestId}, run=${input.runId}) does not match active lease ${activeLease.leaseId} (project=${activeLease.projectId}, request=${activeLease.requestId}, run=${activeLease.runId}).`,
          });
        }
        authoritativeProjectId = activeLease.projectId;
        authoritativeRequestId = activeLease.requestId;
        authoritativeRunId = activeLease.runId;
        authoritativeAttemptId = activeLease.attemptId;
      });

      yield* verifySaveLease;

      // 3. Mandatory secret scan BEFORE any bytes are persisted to disk or SQLite.
      const diffBytes = input.uncommittedDiffBytes;
      yield* scanner.assertSecretFree(
        {
          sourceCommit: input.sourceCommit,
          dependencyLockHash: input.dependencyLockHash,
          turnSummary: input.turnSummary,
          openWaits: input.openWaits,
          extraManifestFields: [
            authoritativeProjectId,
            authoritativeRequestId,
            authoritativeRunId,
            input.stepId,
            authoritativeAttemptId,
            input.sourceWorkerId,
          ],
          uncommittedDiffBytes: diffBytes,
        },
        input.checkpointId,
      );

      // 4. Validate complete CheckpointManifest contract.
      const checkpointId =
        input.checkpointId ?? FactoryCheckpointId.make(`ckpt:${NodeCrypto.randomUUID()}`);
      const diffSha256 = sha256Hex(diffBytes);
      const createdAtMs = input.createdAtMs ?? (yield* Clock.currentTimeMillis);

      const manifest = yield* Effect.try({
        try: () =>
          decodeCheckpointManifest({
            checkpointId,
            projectId: authoritativeProjectId,
            requestId: authoritativeRequestId,
            runId: authoritativeRunId,
            stepId: input.stepId,
            attemptId: authoritativeAttemptId,
            sourceWorkerId: input.sourceWorkerId,
            sourceCommit: input.sourceCommit,
            dependencyLockHash: input.dependencyLockHash,
            uncommittedDiffSha256: diffSha256,
            uncommittedDiffBytes: diffBytes.byteLength,
            intentRevision: input.intentRevision,
            turnSummary: input.turnSummary,
            openWaits: input.openWaits,
            secretScanPassed: true,
            createdAtMs,
          }),
        catch: (cause) =>
          new CheckpointPortError({
            reason: "invalid_manifest",
            checkpointId,
            message: `Invalid checkpoint manifest: ${String(cause)}`,
          }),
      });

      // 5. Persist content-addressed diff bundle atomically under `<checkpointsDir>/<sha256>.patch`.
      const diffRelPath = `${diffSha256}.patch`;
      const finalPath = yield* Effect.try({
        try: () => safePatchPath(diffRelPath),
        catch: storeError(checkpointId),
      });
      yield* fs
        .makeDirectory(rootDir, { recursive: true })
        .pipe(Effect.mapError(storeError(checkpointId)));

      const tempPath = path.join(rootDir, `.tmp-${NodeCrypto.randomUUID()}.patch`);
      // Stage the bytes outside the writer lock. Publish only after both fence and insert succeed.
      const openWaitsJson = encodeOpenWaitsJson(manifest.openWaits);
      const publish = sql.withTransaction(
        Effect.gen(function* () {
          yield* verifySaveLease;
          yield* sql`
              INSERT INTO factory_checkpoints (
                checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
                source_worker_id, lease_fence, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
                uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
                secret_scan_passed, diff_rel_path, created_at_ms
              ) VALUES (
                ${manifest.checkpointId},
                ${manifest.projectId},
                ${manifest.requestId},
                ${manifest.runId},
                ${manifest.stepId},
                ${manifest.attemptId},
                ${manifest.sourceWorkerId},
                ${input.leaseFence},
                ${manifest.sourceCommit},
                ${manifest.dependencyLockHash},
                ${manifest.uncommittedDiffSha256},
                ${manifest.uncommittedDiffBytes},
                ${manifest.intentRevision},
                ${manifest.turnSummary},
                ${openWaitsJson},
                1,
                ${diffRelPath},
                ${manifest.createdAtMs}
              )
            `;
          yield* fs.rename(tempPath, finalPath);
        }),
      );
      yield* fs.writeFile(tempPath, diffBytes).pipe(
        Effect.andThen(publish),
        Effect.onError(() => fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
        Effect.catchIf(
          (err): err is Exclude<typeof err, CheckpointPortError> => !isCheckpointError(err),
          (cause) => Effect.fail(storeError(checkpointId)(cause)),
        ),
      );

      return manifest;
    },
  );

  const get: CheckpointPort["Service"]["get"] = Effect.fn("CheckpointStore.get")(
    function* (checkpointId) {
      const [row] = yield* sql<CheckpointRow>`
        SELECT checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
               source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
               uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
               secret_scan_passed, diff_rel_path, created_at_ms
        FROM factory_checkpoints
        WHERE checkpoint_id = ${checkpointId}
      `.pipe(Effect.mapError(storeError(checkpointId)));

      return Option.fromNullishOr(row === undefined ? null : manifestOfRow(row));
    },
  );

  const listByRequest: CheckpointPort["Service"]["listByRequest"] = Effect.fn(
    "CheckpointStore.listByRequest",
  )(function* (requestId, opts) {
    const rows =
      opts?.runId !== undefined
        ? yield* sql<CheckpointRow>`
              SELECT checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
                     source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
                     uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
                     secret_scan_passed, diff_rel_path, created_at_ms
              FROM factory_checkpoints
              WHERE request_id = ${requestId} AND run_id = ${opts.runId}
              ORDER BY created_at_ms ASC, checkpoint_id ASC
            `
        : yield* sql<CheckpointRow>`
              SELECT checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
                     source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
                     uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
                     secret_scan_passed, diff_rel_path, created_at_ms
              FROM factory_checkpoints
              WHERE request_id = ${requestId}
              ORDER BY created_at_ms ASC, checkpoint_id ASC
            `;

    return rows.map(manifestOfRow);
  }, Effect.mapError(storeError()));

  const readDiffBundle: CheckpointPort["Service"]["readDiffBundle"] = Effect.fn(
    "CheckpointStore.readDiffBundle",
  )(function* (checkpointId) {
    const [row] = yield* sql<CheckpointRow>`
      SELECT checkpoint_id, project_id, request_id, run_id, step_id, attempt_id,
             source_worker_id, source_commit, dependency_lock_hash, uncommitted_diff_sha256,
             uncommitted_diff_bytes, intent_revision, turn_summary, open_waits_json,
             secret_scan_passed, diff_rel_path, created_at_ms
      FROM factory_checkpoints
      WHERE checkpoint_id = ${checkpointId}
    `.pipe(Effect.mapError(storeError(checkpointId)));

    if (row === undefined) {
      return yield* new CheckpointPortError({
        reason: "not_found",
        checkpointId,
        message: `Checkpoint ${checkpointId} not found.`,
      });
    }

    const manifest = manifestOfRow(row);
    const patchPath = yield* Effect.try({
      try: () => safePatchPath(row.diff_rel_path),
      catch: storeError(checkpointId),
    });

    const diffBytes = yield* fs.readFile(patchPath).pipe(Effect.mapError(storeError(checkpointId)));
    const actualSha = sha256Hex(diffBytes);
    if (actualSha !== manifest.uncommittedDiffSha256) {
      return yield* new CheckpointPortError({
        reason: "sha256_mismatch",
        checkpointId,
        message: `Stored diff bundle for ${checkpointId} failed SHA-256 verification (expected ${manifest.uncommittedDiffSha256}, got ${actualSha}).`,
      });
    }

    return { manifest, diffBytes };
  });

  const restoreToWorkspace: CheckpointPort["Service"]["restoreToWorkspace"] = Effect.fn(
    "CheckpointStore.restoreToWorkspace",
  )(function* (input) {
    yield* ensureWorkerNotRevoked(input.targetWorkerId, "restore", input.checkpointId);

    const { manifest, diffBytes } = yield* readDiffBundle(input.checkpointId);

    // Require an active lease held by targetWorkerId on (manifest.requestId, manifest.stepId)
    // with matching project, request & fenceToken (N-3).
    const verifyRestoreLease = Effect.gen(function* () {
      if (Option.isNone(leasePortOpt)) return;
      const fenceCheck = yield* leasePortOpt.value
        .verifyActiveFence({
          requestId: manifest.requestId,
          stepId: manifest.stepId,
          fenceToken: input.leaseFence,
          workerId: input.targetWorkerId,
        })
        .pipe(Effect.mapError(storeError(input.checkpointId)));

      if (!fenceCheck.valid) {
        return yield* new CheckpointPortError({
          reason: fenceCheck.reason === "worker_revoked" ? "worker_revoked" : "stale_fence",
          checkpointId: input.checkpointId,
          message:
            fenceCheck.message ??
            `Active lease required for worker ${input.targetWorkerId} with fence ${input.leaseFence} to restore checkpoint ${input.checkpointId}.`,
        });
      }

      const activeLeaseOpt = yield* leasePortOpt.value
        .getActiveLease(manifest.stepId, manifest.requestId)
        .pipe(Effect.mapError(storeError(input.checkpointId)));
      if (Option.isNone(activeLeaseOpt)) {
        return yield* new CheckpointPortError({
          reason: "stale_fence",
          checkpointId: input.checkpointId,
          message: `No active lease exists for (${manifest.requestId}, ${manifest.stepId}) to restore checkpoint ${input.checkpointId}.`,
        });
      }
      const activeLease = activeLeaseOpt.value;
      if (
        activeLease.workerId !== input.targetWorkerId ||
        activeLease.fenceToken !== input.leaseFence
      ) {
        return yield* new CheckpointPortError({
          reason: "stale_fence",
          checkpointId: input.checkpointId,
          message: `Stale lease fence ${input.leaseFence} or non-owner worker ${input.targetWorkerId} for (${manifest.requestId}, ${manifest.stepId}).`,
        });
      }
      if (
        activeLease.projectId !== manifest.projectId ||
        activeLease.requestId !== manifest.requestId
      ) {
        return yield* new CheckpointPortError({
          reason: "not_permitted",
          checkpointId: input.checkpointId,
          message: `Active lease scope (project=${activeLease.projectId}, request=${activeLease.requestId}) does not match checkpoint scope (project=${manifest.projectId}, request=${manifest.requestId}).`,
        });
      }
    });

    yield* verifyRestoreLease;
    const verified = yield* restorer.restoreWorkspace({
      manifest,
      diffBytes,
      targetWorkspacePath: input.targetWorkspacePath,
    });

    const restoredAtMs = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* ensureWorkerNotRevoked(input.targetWorkerId, "restore", input.checkpointId);
          yield* verifyRestoreLease;
          const completedAtMs = input.restoredAtMs ?? (yield* Clock.currentTimeMillis);
          yield* sql`
      INSERT INTO factory_checkpoint_restores (
        checkpoint_id, target_worker_id, target_workspace_path, lease_fence,
        verified_commit, verified_dependency_lock_hash, applied_diff_bytes, restored_at_ms
      ) VALUES (
        ${manifest.checkpointId},
        ${input.targetWorkerId},
        ${input.targetWorkspacePath},
        ${input.leaseFence},
        ${verified.verifiedCommit},
        ${verified.verifiedDependencyLockHash},
        ${verified.appliedDiffBytes},
        ${completedAtMs}
      )
    `;
          return completedAtMs;
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isCheckpointError(error) ? error : storeError(input.checkpointId)(error),
        ),
      );

    const result: RestoreCheckpointResult = {
      manifest,
      targetWorkerId: input.targetWorkerId,
      targetWorkspacePath: input.targetWorkspacePath,
      verifiedCommit: verified.verifiedCommit,
      verifiedDependencyLockHash: verified.verifiedDependencyLockHash,
      appliedDiffBytes: verified.appliedDiffBytes,
      restoredAtMs,
    };
    return result;
  });

  return CheckpointPort.of({
    save,
    get,
    listByRequest,
    readDiffBundle,
    restoreToWorkspace,
  });
});

export const layerWith = (options: CheckpointStoreOptions) =>
  Layer.effect(CheckpointPort, makeWith(options));

/** Provides `CheckpointPort` using `<stateDir>/factory/checkpoints` from `ServerConfig`. */
export const layer = Layer.effect(
  CheckpointPort,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeWith({
      checkpointsDir: path.join(config.stateDir, "factory", "checkpoints"),
    });
  }),
);

/** Self-contained live layer providing `CheckpointPort`, `CheckpointSecretScanner`, and `CheckpointRestorer` for C1 Wave 2 wiring. */
export const liveLayer = layer.pipe(
  Layer.provideMerge(
    CheckpointRestorer.layer.pipe(Layer.provideMerge(CheckpointSecretScanner.layer)),
  ),
);

/** Self-contained live layer with an explicit `checkpointsDir` (useful for tests & custom harnesses). */
export const liveLayerWith = (options: CheckpointStoreOptions) =>
  layerWith(options).pipe(
    Layer.provideMerge(
      CheckpointRestorer.layer.pipe(Layer.provideMerge(CheckpointSecretScanner.layer)),
    ),
  );

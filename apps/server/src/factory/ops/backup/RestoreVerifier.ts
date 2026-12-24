// oxlint-disable effecttsgo/node-builtin-import -- File-backed SQLite backup verification, SHA-256 checking, and restore.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { FactoryRequestId } from "@t3tools/contracts/factory";
import { BackupId, type CoordinatorRecoveryMode } from "@t3tools/contracts/factoryCompliance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BlobStorageBackendPort } from "../storage/BlobStorageBackendPort.ts";
import { ReadOnlyRecoveryGuardPort } from "./ReadOnlyRecoveryGuardPort.ts";
import { hasPendingUpgradeSidecar } from "../upgrade/CrashSafeUpgradeRunner.ts";
import {
  type BackupManifest,
  BackupManifestSchema,
  computeManifestDigest,
  discoverReferencedBlobsAndPins,
} from "./BackupBundleCreator.ts";

import { copyPrivate, sha256File } from "./BackupFiles.ts";
import { storagePath } from "./StoragePath.ts";

export class RestoreVerificationError extends Schema.TaggedError<RestoreVerificationError>()(
  "RestoreVerificationError",
  {
    reason: Schema.Literals([
      "manifest_missing",
      "manifest_tampered",
      "db_missing",
      "db_hash_mismatch",
      "db_integrity_failed",
      "db_in_use",
      "config_hash_mismatch",
      "vault_hash_mismatch",
      "missing_blob",
      "corrupted_blob",
      "io_error",
    ]),
    message: Schema.String,
    missingBlobSha256s: Schema.optional(Schema.Array(Schema.String)),
    corruptedBlobSha256s: Schema.optional(Schema.Array(Schema.String)),
  },
) {}

export interface VerifyBackupBundleOptions {
  readonly expectedManifestSha256?: string;
}

export interface VerifyBackupBundleResult {
  readonly valid: true;
  readonly backupId: BackupId;
  readonly manifest: BackupManifest;
  readonly verifiedBlobCount: number;
  readonly dbIntegrityOk: boolean;
}

export interface RestoreFromBundleInput {
  readonly bundleDir: string;
  readonly targetDbPath: string;
  /** Optional sharded blob target directory (`<targetBlobsDir>/<sha[0..1]>/<sha>`). */
  readonly targetBlobsDir?: string;
  /** Optional flat `ArtifactStore` evidence target directory (`<targetEvidenceDir>/<sha>`). */
  readonly targetEvidenceDir?: string;
  /** Optional `SnapshotStore` target directory (`<targetSnapshotsDir>/<runDir>/<sha>.png`). */
  readonly targetSnapshotsDir?: string;
  /** Optional target path to restore bundled `factory-vault.enc.json` (mode `0600`). */
  readonly targetVaultPath?: string;
  /**
   * Required (`true`) when overwriting an existing database file in-place to confirm the
   * coordinator is offline and no live SQLite connection holds the target DB open (`R2-S3-05`).
   */
  readonly offlineConfirmed?: boolean;
  readonly pendingReconciliationRequestIds?: ReadonlyArray<FactoryRequestId>;
  readonly enteredAtMs?: number;
  readonly expectedManifestSha256?: string;
}

export interface RestoreFromBundleResult {
  readonly backupId: BackupId;
  readonly targetDbPath: string;
  readonly restoredBlobCount: number;
  readonly vaultRestored?: boolean;
  readonly recovery: CoordinatorRecoveryMode | null;
}

const ioError = (cause: unknown) =>
  new RestoreVerificationError({
    reason: "io_error",
    message: `Restore stopped. Check file permissions and storage paths before retrying. ${String(cause)}`,
  });

const readVerified = (path: string, expected: string) => {
  const bytes = NodeFS.readFileSync(path);
  if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== expected)
    throw new Error(`File changed after verification: ${path}`);
  return bytes;
};

const writeBlob = (root: string, relative: string, source: string, sha: string) => {
  const dest = storagePath(root, relative);
  if (NodeFS.existsSync(dest)) {
    if (sha256File(dest) !== sha) throw new Error("Existing proof does not match its digest.");
    return;
  }
  NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true, mode: 0o700 });
  const temp = dest + ".restoring." + NodeCrypto.randomUUID();
  try {
    if (copyPrivate(source, temp) !== sha) throw new Error("Proof changed after verification.");
    fsyncFileSync(temp);
    NodeFS.linkSync(temp, dest);
  } finally {
    NodeFS.rmSync(temp, { force: true });
  }
};

const isBackupId = Schema.is(BackupId);
const decodeManifestJson = Schema.decodeUnknownSync(Schema.fromJsonString(BackupManifestSchema));

export const fsyncFileSync = (filePath: string, directory = false): void => {
  const fd = NodeFS.openSync(filePath, directory ? "r" : "r+");
  try {
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
};

interface DiscoveredEffectRow {
  readonly requestId: FactoryRequestId;
  readonly effectKey: string;
  readonly readbackCapable: boolean;
}

const TERMINAL_EFFECT_STATES = new Set([
  "confirmed",
  "reconciled",
  "aborted",
  "cancelled",
  "succeeded",
  "failed",
]);

const stampRecoveryIntoStagingDb = (input: {
  readonly stagingDbPath: string;
  readonly backupId: BackupId;
  readonly explicitPendingRequestIds: ReadonlyArray<FactoryRequestId>;
  readonly enteredAtMs: number;
}): {
  readonly discoveredRequestIds: ReadonlyArray<FactoryRequestId>;
  readonly missingBlobCount: number;
} => {
  const db = new NodeSqlite.DatabaseSync(input.stagingDbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS factory_restore_recovery_state (
        singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
        mode TEXT NOT NULL CHECK (mode IN ('normal', 'read_only_recovery')),
        restored_from_backup_id TEXT CHECK (
          restored_from_backup_id IS NULL OR length(trim(restored_from_backup_id)) > 0
        ),
        missing_blob_count INTEGER NOT NULL DEFAULT 0 CHECK (missing_blob_count >= 0),
        entered_at_ms INTEGER CHECK (entered_at_ms IS NULL OR entered_at_ms >= 0),
        updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS factory_restore_reconciliation_queue (
        request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
        effect_key TEXT NOT NULL CHECK (length(trim(effect_key)) > 0),
        backup_id TEXT NOT NULL CHECK (length(trim(backup_id)) > 0),
        readback_capable INTEGER NOT NULL DEFAULT 0 CHECK (readback_capable IN (0, 1)),
        status TEXT NOT NULL CHECK (
          status IN ('pending', 'reconciled_readback', 'reconciled_manual')
        ),
        reconciled_by TEXT CHECK (reconciled_by IS NULL OR length(trim(reconciled_by)) > 0),
        reconciliation_note TEXT CHECK (
          reconciliation_note IS NULL OR length(trim(reconciliation_note)) > 0
        ),
        created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
        reconciled_at_ms INTEGER CHECK (reconciled_at_ms IS NULL OR reconciled_at_ms >= 0),
        PRIMARY KEY (request_id, effect_key)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS factory_restore_reconciliation_queue_by_status
      ON factory_restore_reconciliation_queue (status, request_id);
    `);

    const discoveredEffects: Array<DiscoveredEffectRow> = [];
    const hasEffectsTable =
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_steering_effects'",
        )
        .get() !== undefined;

    if (hasEffectsTable) {
      const columns = (
        db
          .prepare("PRAGMA table_info(factory_steering_effects)")
          .all() as unknown as ReadonlyArray<{
          readonly name: string;
        }>
      ).map((col) => col.name);
      const hasReadbackKey = columns.includes("readback_key");
      const query = hasReadbackKey
        ? "SELECT effect_key, request_id, state, readback_key FROM factory_steering_effects"
        : "SELECT effect_key, request_id, state FROM factory_steering_effects";
      const rows = db.prepare(query).all() as unknown as ReadonlyArray<{
        readonly effect_key: string;
        readonly request_id: string;
        readonly state: string;
        readonly readback_key?: string | null;
      }>;
      for (const row of rows) {
        if (!TERMINAL_EFFECT_STATES.has(row.state)) {
          discoveredEffects.push({
            requestId: FactoryRequestId.make(row.request_id),
            effectKey: row.effect_key,
            readbackCapable:
              typeof row.readback_key === "string" && row.readback_key.trim().length > 0,
          });
        }
      }
    }

    // Older snapshots can predate any of these tables or the delivery intent column.
    // These writes have no generic readback probe. Keep them locked for an operator.
    const hasColumn = (table: string, column: string) =>
      db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !==
      undefined;
    const queueManual = (query: string) => {
      for (const row of db.prepare(query).iterate()) {
        if (typeof row.request_id !== "string" || typeof row.effect_key !== "string")
          throw new Error("Cannot identify the request for a pending execution effect.");
        discoveredEffects.push({
          requestId: FactoryRequestId.make(row.request_id),
          effectKey: row.effect_key,
          readbackCapable: false,
        });
      }
    };
    if (hasColumn("factory_execution_correlations", "status")) {
      const pending = hasColumn("factory_execution_correlations", "pending_delivery");
      queueManual(`SELECT request_id, 'delivery:' || correlation_id AS effect_key
        FROM factory_execution_correlations
        WHERE status IN ('pr_opened','remote_unknown_parked')
          OR ((pr_number IS NOT NULL OR pr_url IS NOT NULL)
            AND (merge_commit_sha IS NULL OR merge_method IS NULL))
          ${pending ? "OR pending_delivery IS NOT NULL" : ""}`);
    }
    if (hasColumn("factory_revert_operations", "status")) {
      queueManual(`SELECT c.request_id, 'revert:' || r.revert_id AS effect_key
        FROM factory_revert_operations r
        LEFT JOIN factory_execution_correlations c ON c.correlation_id = r.source_correlation_id
        WHERE r.status IN ('checking','pr_opened','merged')
          OR (r.status = 'failed' AND r.revert_pr_number IS NOT NULL)`);
    }
    if (hasColumn("factory_dispatch_outbox", "settled_at_ms")) {
      const debit = hasColumn("factory_dispatch_outbox", "debit_pending");
      queueManual(`SELECT c.request_id, 'dispatch:' || d.dispatch_id AS effect_key
        FROM factory_dispatch_outbox d
        LEFT JOIN factory_execution_correlations c ON c.correlation_id = d.correlation_id
        WHERE d.settled_at_ms IS NULL ${debit ? "OR d.debit_pending = 1" : ""}`);
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `
        INSERT INTO factory_restore_recovery_state (
          singleton_id,
          mode,
          restored_from_backup_id,
          missing_blob_count,
          entered_at_ms,
          updated_at_ms
        ) VALUES (1, 'read_only_recovery', ?, 0, ?, ?)
        ON CONFLICT(singleton_id) DO UPDATE SET
          mode = 'read_only_recovery',
          restored_from_backup_id = excluded.restored_from_backup_id,
          entered_at_ms = excluded.entered_at_ms,
          updated_at_ms = excluded.updated_at_ms
      `,
      ).run(input.backupId, input.enteredAtMs, input.enteredAtMs);

      const insertQueue = db.prepare(`
        INSERT INTO factory_restore_reconciliation_queue (
          request_id,
          effect_key,
          backup_id,
          readback_capable,
          status,
          created_at_ms
        ) VALUES (?, ?, ?, ?, 'pending', ?)
        ON CONFLICT(request_id, effect_key) DO UPDATE SET
          backup_id = excluded.backup_id,
          readback_capable = CASE WHEN status = 'pending'
            THEN MIN(readback_capable, excluded.readback_capable)
            ELSE excluded.readback_capable END,
          created_at_ms = MAX(created_at_ms + 1, excluded.created_at_ms),
          status = 'pending',
          reconciled_by = NULL,
          reconciliation_note = NULL,
          reconciled_at_ms = NULL
      `);

      for (const effect of discoveredEffects) {
        insertQueue.run(
          effect.requestId,
          effect.effectKey,
          input.backupId,
          effect.readbackCapable ? 1 : 0,
          input.enteredAtMs,
        );
      }

      // An operator can flag additional effects that are absent from the snapshot.
      for (const requestId of new Set(input.explicitPendingRequestIds)) {
        insertQueue.run(
          requestId,
          `restore-pending:${requestId}`,
          input.backupId,
          0,
          input.enteredAtMs,
        );
      }

      db.exec("COMMIT");
    } catch (cause) {
      db.exec("ROLLBACK");
      throw cause;
    }

    // The backup can itself have been taken while recovery was in progress.
    const discoveredRequestIds = db
      .prepare(
        "SELECT DISTINCT request_id FROM factory_restore_reconciliation_queue WHERE status = 'pending' ORDER BY request_id",
      )
      .all()
      .map((row) => {
        if (typeof row.request_id !== "string") throw new Error("Invalid recovery request.");
        return FactoryRequestId.make(row.request_id);
      });
    const missingBlobCount = db
      .prepare(
        "SELECT missing_blob_count FROM factory_restore_recovery_state WHERE singleton_id = 1",
      )
      .get()?.missing_blob_count;
    if (
      typeof missingBlobCount !== "number" ||
      !Number.isSafeInteger(missingBlobCount) ||
      missingBlobCount < 0
    )
      throw new Error("Invalid recovery blob count.");
    return { discoveredRequestIds, missingBlobCount };
  } finally {
    db.close();
  }
};

export class RestoreVerifier extends Context.Service<
  RestoreVerifier,
  {
    readonly verifyBundle: (
      bundleDir: string,
      options?: VerifyBackupBundleOptions,
    ) => Effect.Effect<VerifyBackupBundleResult, RestoreVerificationError>;
    readonly restoreFromBundle: (
      input: RestoreFromBundleInput,
    ) => Effect.Effect<RestoreFromBundleResult, RestoreVerificationError>;
  }
>()("t3/factory/ops/backup/RestoreVerifier") {}

const make = Effect.gen(function* () {
  const constructedBlobBackend = yield* Effect.serviceOption(BlobStorageBackendPort);
  const constructedRecoveryGuard = yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort);

  const inspectBundle = Effect.fn("RestoreVerifier.inspectBundle")(function* (
    bundleDir: string,
    options?: VerifyBackupBundleOptions,
  ) {
    const manifestPath = NodePath.join(bundleDir, "manifest.json");
    if (!NodeFS.existsSync(manifestPath)) {
      return yield* new RestoreVerificationError({
        reason: "manifest_missing",
        message: `Backup manifest not found at ${manifestPath}.`,
      });
    }

    const manifest = yield* Effect.try({
      try: () =>
        decodeManifestJson(NodeFS.readFileSync(storagePath(bundleDir, "manifest.json"), "utf8")),
      catch: () =>
        new RestoreVerificationError({
          reason: "manifest_tampered",
          message: "Invalid backup manifest. Recover the original manifest from trusted storage.",
        }),
    });

    const expectedManifestSha = computeManifestDigest({
      schemaVersion: manifest.schemaVersion,
      backupId: manifest.backupId,
      createdAtMs: manifest.createdAtMs,
      dbFile: manifest.dbFile,
      dbSha256: manifest.dbSha256,
      dbBytes: manifest.dbBytes,
      configFile: manifest.configFile,
      configSha256: manifest.configSha256,
      ...(manifest.vaultFile !== undefined ? { vaultFile: manifest.vaultFile } : {}),
      ...(manifest.vaultSha256 !== undefined ? { vaultSha256: manifest.vaultSha256 } : {}),
      versionPins: manifest.versionPins,
      blobs: manifest.blobs,
    });

    if (expectedManifestSha !== manifest.manifestSha256) {
      return yield* new RestoreVerificationError({
        reason: "manifest_tampered",
        message: `Backup manifest digest mismatch: expected ${manifest.manifestSha256}, computed ${expectedManifestSha}.`,
      });
    }

    if (
      options?.expectedManifestSha256 !== undefined &&
      options.expectedManifestSha256 !== manifest.manifestSha256
    ) {
      return yield* new RestoreVerificationError({
        reason: "manifest_tampered",
        message: `Backup manifest digest does not match pinned digest: expected ${options.expectedManifestSha256}, bundle has ${manifest.manifestSha256}.`,
      });
    }

    const entries = new Map(manifest.blobs.map((blob) => [blob.sha256, blob]));
    if (
      !isBackupId(manifest.backupId) ||
      entries.size !== manifest.blobs.length ||
      manifest.blobs.some((blob) => !/^[a-f0-9]{64}$/.test(blob.sha256))
    ) {
      return yield* new RestoreVerificationError({
        reason: "manifest_tampered",
        message: "Invalid backup ID, duplicate blob or malformed digest. Select a trusted backup.",
      });
    }
    const dbPath = yield* Effect.try({
      try: () => storagePath(bundleDir, manifest.dbFile),
      catch: ioError,
    });
    if (!NodeFS.existsSync(dbPath)) {
      return yield* new RestoreVerificationError({
        reason: "db_missing",
        message: `Backup database file missing at ${dbPath}.`,
      });
    }

    const actualDbSha = yield* Effect.try({
      try: () => {
        if (
          ["-wal", "-shm", "-journal"].some((ext) =>
            NodeFS.lstatSync(dbPath + ext, { throwIfNoEntry: false }),
          )
        )
          throw new Error("Backup contains SQLite sidecars. Use a standalone database snapshot.");
        return NodeFS.statSync(dbPath).size === manifest.dbBytes
          ? sha256File(dbPath)
          : "size mismatch";
      },
      catch: ioError,
    });
    if (actualDbSha !== manifest.dbSha256) {
      return yield* new RestoreVerificationError({
        reason: "db_hash_mismatch",
        message: `Backup DB SHA-256 mismatch: expected ${manifest.dbSha256}, computed ${actualDbSha}.`,
      });
    }

    const dbIntegrityOk = yield* Effect.try({
      try: () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db.prepare("PRAGMA integrity_check").get() as
            | { readonly integrity_check?: string }
            | undefined;
          return row?.integrity_check === "ok";
        } finally {
          db.close();
        }
      },
      catch: (cause) =>
        new RestoreVerificationError({
          reason: "db_integrity_failed",
          message: `Failed SQLite integrity check on backup DB: ${String(cause)}`,
        }),
    });
    if (!dbIntegrityOk) {
      return yield* new RestoreVerificationError({
        reason: "db_integrity_failed",
        message: `Backup DB at ${dbPath} failed SQLite PRAGMA integrity_check.`,
      });
    }

    const configPath = NodePath.join(bundleDir, manifest.configFile);
    if (
      !NodeFS.existsSync(configPath) ||
      (yield* Effect.try({
        try: () => sha256File(storagePath(bundleDir, NodePath.basename(configPath))),
        catch: ioError,
      })) !== manifest.configSha256
    ) {
      return yield* new RestoreVerificationError({
        reason: "config_hash_mismatch",
        message: `Backup config file missing or failed SHA-256 check at ${configPath}.`,
      });
    }

    if (manifest.vaultFile !== undefined || manifest.vaultSha256 !== undefined) {
      if (manifest.vaultFile === undefined || manifest.vaultSha256 === undefined) {
        return yield* new RestoreVerificationError({
          reason: "vault_hash_mismatch",
          message: "Backup manifest has incomplete vaultFile/vaultSha256 metadata.",
        });
      }
      const vaultPath = NodePath.join(bundleDir, manifest.vaultFile);
      if (
        !NodeFS.existsSync(vaultPath) ||
        (yield* Effect.try({
          try: () => sha256File(storagePath(bundleDir, NodePath.basename(vaultPath))),
          catch: ioError,
        })) !== manifest.vaultSha256
      ) {
        return yield* new RestoreVerificationError({
          reason: "vault_hash_mismatch",
          message: `Backup credential vault missing or failed SHA-256 check at ${vaultPath}.`,
        });
      }
    }

    const { blobSources, snapshotRelPaths } = yield* Effect.try({
      try: () => discoverReferencedBlobsAndPins(dbPath, [], []),
      catch: ioError,
    });
    const missingBlobSha256s: Array<string> = [];
    for (const [sha, source] of blobSources) {
      if (!entries.has(sha)) missingBlobSha256s.push(sha);
      else if (entries.get(sha)?.source !== source)
        return yield* new RestoreVerificationError({
          reason: "manifest_tampered",
          message: `Blob ${sha} does not match its database storage type.`,
        });
    }
    const corruptedBlobSha256s: Array<string> = [];

    for (const blob of manifest.blobs) {
      const blobPath = NodePath.join(bundleDir, "blobs", blob.sha256);
      if (!NodeFS.existsSync(blobPath)) {
        missingBlobSha256s.push(blob.sha256);
        continue;
      }
      const actualSha = yield* Effect.try({
        try: () => {
          const file = storagePath(bundleDir, `blobs/${blob.sha256}`);
          return NodeFS.statSync(file).size === blob.bytes ? sha256File(file) : null;
        },
        catch: ioError,
      });
      if (actualSha !== blob.sha256) {
        corruptedBlobSha256s.push(blob.sha256);
      }
    }

    if (missingBlobSha256s.length > 0) {
      return yield* new RestoreVerificationError({
        reason: "missing_blob",
        missingBlobSha256s,
        corruptedBlobSha256s,
        message: `Restore aborted: ${missingBlobSha256s.length} required blob(s) missing from backup bundle and ${corruptedBlobSha256s.length} corrupted. Recover the listed digests from trusted storage and verify again.`,
      });
    }

    if (corruptedBlobSha256s.length > 0) {
      return yield* new RestoreVerificationError({
        reason: "corrupted_blob",
        corruptedBlobSha256s,
        message: `Restore aborted: ${corruptedBlobSha256s.length} blob(s) failed SHA-256 verification. Replace damaged blobs and verify again.`,
      });
    }

    const verified = {
      valid: true,
      backupId: BackupId.make(manifest.backupId),
      manifest,
      verifiedBlobCount: manifest.blobs.length,
      dbIntegrityOk,
    } satisfies VerifyBackupBundleResult;
    return { verified, snapshotRelPaths };
  });

  const restoreFromBundle: RestoreVerifier["Service"]["restoreFromBundle"] = Effect.fn(
    "RestoreVerifier.restoreFromBundle",
  )(function* (input: RestoreFromBundleInput) {
    // Recovery guard is mandatory (fail-closed) so restored databases can never boot without read_only_recovery enforcement.
    const guardOpt = Option.orElse(
      yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort),
      () => constructedRecoveryGuard,
    );
    if (Option.isNone(guardOpt)) {
      return yield* new RestoreVerificationError({
        reason: "io_error",
        message:
          "Restore aborted: ReadOnlyRecoveryGuardPort is required to enforce post-restore read_only_recovery (fail-closed).",
      });
    }

    // R2-S3-05: Refuse in-place overwrite of an existing (potentially active/open) DB path
    // unless explicitly marked offline by the operator.
    if (NodeFS.existsSync(input.targetDbPath) && input.offlineConfirmed !== true) {
      return yield* new RestoreVerificationError({
        reason: "db_in_use",
        message: `Restore aborted: refusing to overwrite existing database at ${input.targetDbPath} without offlineConfirmed: true (stop the coordinator first so WAL/inode state is not corrupted).`,
      });
    }

    // Strictly verify complete bundle BEFORE mutating target DB or blob store
    const { verified, snapshotRelPaths } = yield* inspectBundle(
      input.bundleDir,
      input.expectedManifestSha256 !== undefined
        ? { expectedManifestSha256: input.expectedManifestSha256 }
        : undefined,
    );
    const srcDbPath = NodePath.join(input.bundleDir, verified.manifest.dbFile);
    const enteredAtMs = input.enteredAtMs ?? (yield* Clock.currentTimeMillis);

    const blobBackend = Option.orElse(
      yield* Effect.serviceOption(BlobStorageBackendPort),
      () => constructedBlobBackend,
    );

    const checkTarget = () => {
      if (hasPendingUpgradeSidecar(input.targetDbPath)) {
        throw new Error(
          "Recover the interrupted upgrade before replacing the target database or select a fresh path.",
        );
      }
      if (
        ["-wal", "-shm", "-journal"].some((ext) =>
          NodeFS.lstatSync(input.targetDbPath + ext, { throwIfNoEntry: false }),
        )
      )
        throw new Error(
          "SQLite sidecars remain at the target. Stop the coordinator and checkpoint the database or select a fresh path.",
        );
      const target = NodeFS.lstatSync(input.targetDbPath, { throwIfNoEntry: false });
      if (target && !input.offlineConfirmed)
        throw new Error(
          "The target database appeared during restore. Stop the coordinator and verify it is offline.",
        );
      if (target && !target.isFile())
        throw new Error("Choose a regular file for the target database.");
      const targetPath = target
        ? NodeFS.realpathSync(input.targetDbPath)
        : NodePath.resolve(input.targetDbPath);
      const bundlePath = NodeFS.realpathSync(input.bundleDir);
      const vaultPath = input.targetVaultPath;
      if (
        targetPath.startsWith(bundlePath + NodePath.sep) ||
        (vaultPath !== undefined &&
          targetPath ===
            (NodeFS.existsSync(vaultPath)
              ? NodeFS.realpathSync(vaultPath)
              : NodePath.resolve(vaultPath)))
      )
        throw new Error("Choose separate paths for the backup, target database and vault.");
    };
    yield* Effect.try({ try: checkTarget, catch: ioError });
    if (Option.isNone(blobBackend) && input.targetBlobsDir === undefined) {
      const missing = verified.manifest.blobs.find(
        (blob) =>
          blob.source === "checkpoint" ||
          (blob.source === "artifact" && input.targetEvidenceDir === undefined) ||
          ((blob.source === "snapshot" || snapshotRelPaths.has(blob.sha256)) &&
            input.targetSnapshotsDir === undefined),
      );
      if (missing) {
        const source =
          missing.source === "artifact" && input.targetEvidenceDir !== undefined
            ? "snapshot"
            : missing.source;
        return yield* new RestoreVerificationError({
          reason: "io_error",
          message: `No storage destination for ${source} blobs. Configure a blob backend or targetBlobsDir before restoring.`,
        });
      }
    }

    for (const blob of verified.manifest.blobs) {
      const srcBlobPath = NodePath.join(input.bundleDir, "blobs", blob.sha256);
      if (Option.isSome(blobBackend)) {
        const bytes = yield* Effect.try({
          try: () => readVerified(srcBlobPath, blob.sha256),
          catch: ioError,
        });
        yield* blobBackend.value.putBlob(blob.sha256, bytes).pipe(
          Effect.mapError(
            (err) =>
              new RestoreVerificationError({
                reason: "io_error",
                message: `Failed restoring blob ${blob.sha256} into BlobStorageBackendPort: ${err.message}`,
              }),
          ),
        );
      }
      yield* Effect.try({
        try: () => {
          if (input.targetBlobsDir !== undefined)
            writeBlob(
              input.targetBlobsDir,
              `${blob.sha256.slice(0, 2)}/${blob.sha256}`,
              srcBlobPath,
              blob.sha256,
            );
          if (input.targetEvidenceDir !== undefined && blob.source === "artifact")
            writeBlob(input.targetEvidenceDir, blob.sha256, srcBlobPath, blob.sha256);
          const framePaths = snapshotRelPaths.get(blob.sha256);
          const paths = framePaths?.length
            ? framePaths
            : framePaths !== undefined || blob.source === "snapshot"
              ? [blob.relPath ?? `${blob.sha256}.png`]
              : [];
          if (input.targetSnapshotsDir !== undefined) {
            for (const relative of paths) {
              if (![blob.sha256, `${blob.sha256}.png`].includes(NodePath.basename(relative)))
                throw new Error("Snapshot filename must match the frame digest.");
              writeBlob(input.targetSnapshotsDir, relative, srcBlobPath, blob.sha256);
            }
          }
        },
        catch: ioError,
      });
    }

    let vaultRestored = false;
    if (verified.manifest.vaultFile !== undefined && input.targetVaultPath !== undefined) {
      const srcVaultPath = NodePath.join(input.bundleDir, verified.manifest.vaultFile);
      const targetVaultPath = input.targetVaultPath;
      const platform = yield* HostProcess.Platform;
      yield* Effect.try({
        try: () => {
          const vaultBytes = readVerified(srcVaultPath, verified.manifest.vaultSha256!);
          const existing = NodeFS.lstatSync(targetVaultPath, { throwIfNoEntry: false });
          if (existing) {
            if (
              !existing.isFile() ||
              (platform !== "win32" && (existing.mode & 0o777) !== 0o600) ||
              sha256File(targetVaultPath) !== verified.manifest.vaultSha256
            )
              throw new Error(
                "Choose a fresh vault path or verify the existing vault contents and owner-only permissions.",
              );
            return;
          }
          NodeFS.mkdirSync(NodePath.dirname(targetVaultPath), { recursive: true, mode: 0o700 });
          const tmpVault = `${targetVaultPath}.restoring.${process.pid}.${NodeCrypto.randomUUID()}`;
          const fd = NodeFS.openSync(tmpVault, "wx", 0o600);
          try {
            NodeFS.writeFileSync(fd, vaultBytes);
            NodeFS.fsyncSync(fd);
          } finally {
            NodeFS.closeSync(fd);
          }
          try {
            NodeFS.linkSync(tmpVault, targetVaultPath);
          } finally {
            NodeFS.rmSync(tmpVault, { force: true });
          }
        },
        catch: (cause) =>
          new RestoreVerificationError({
            reason: "io_error",
            message: `Failed restoring credential vault to ${targetVaultPath}: ${String(cause)}`,
          }),
      });
      vaultRestored = true;
    }

    const { discoveredRequestIds, missingBlobCount } = yield* Effect.try({
      try: () => {
        NodeFS.mkdirSync(NodePath.dirname(input.targetDbPath), { recursive: true });
        const staging = `${input.targetDbPath}.restoring.${process.pid}.${NodeCrypto.randomUUID()}`;
        checkTarget();
        NodeFS.copyFileSync(srcDbPath, staging, NodeFS.constants.COPYFILE_EXCL);
        try {
          NodeFS.chmodSync(staging, 0o600);
          if (sha256File(staging) !== verified.manifest.dbSha256)
            throw new Error("Database changed after verification.");
          const stamped = stampRecoveryIntoStagingDb({
            stagingDbPath: staging,
            backupId: verified.backupId,
            explicitPendingRequestIds: input.pendingReconciliationRequestIds ?? [],
            enteredAtMs,
          });
          fsyncFileSync(staging);
          checkTarget();
          NodeFS.renameSync(staging, input.targetDbPath);
          return stamped;
        } finally {
          NodeFS.rmSync(staging, { force: true });
        }
      },
      catch: (cause) =>
        new RestoreVerificationError({
          reason: "io_error",
          message: `Failed restoring SQLite database to ${input.targetDbPath}: ${String(cause)}`,
        }),
    });

    const recovery = yield* guardOpt.value
      .enterReadOnlyRecovery({
        backupId: verified.backupId,
        pendingRequestIds: discoveredRequestIds,
        missingBlobCount,
        enteredAtMs,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new RestoreVerificationError({
              reason: "io_error",
              message: `Database installed in read-only recovery. Keep the coordinator offline and reconnect the recovery guard before resuming writes. ${err.message}`,
            }),
        ),
      );

    return {
      backupId: verified.backupId,
      targetDbPath: input.targetDbPath,
      restoredBlobCount: verified.manifest.blobs.length,
      ...(vaultRestored ? { vaultRestored: true } : {}),
      recovery,
    } satisfies RestoreFromBundleResult;
  });

  return RestoreVerifier.of({
    verifyBundle: Effect.fn("RestoreVerifier.verifyBundle")((bundleDir, options) =>
      inspectBundle(bundleDir, options).pipe(Effect.map(({ verified }) => verified)),
    ),
    restoreFromBundle,
  });
});

export const layer: Layer.Layer<RestoreVerifier> = Layer.effect(RestoreVerifier, make);

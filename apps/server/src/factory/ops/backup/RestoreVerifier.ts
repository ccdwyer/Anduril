// @effect-diagnostics nodeBuiltinImport:off -- File-backed SQLite backup verification, SHA-256 checking, and restore.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { BackupId, type CoordinatorRecoveryMode, FactoryRequestId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BlobStorageBackendPort } from "../../e/ports/BlobStorageBackendPort.ts";
import { ReadOnlyRecoveryGuardPort } from "../../e/ports/ReadOnlyRecoveryGuardPort.ts";
import {
  type BackupManifest,
  BackupManifestSchema,
  computeManifestDigest,
} from "./BackupBundleCreator.ts";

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

const resolveContainedDestPath = (rootDir: string, relPath: string): string | null => {
  const resolvedRoot = NodePath.resolve(rootDir);
  const resolvedTarget = NodePath.resolve(resolvedRoot, relPath);
  const rel = NodePath.relative(resolvedRoot, resolvedTarget);
  if (rel.length === 0 || rel.startsWith("..") || NodePath.isAbsolute(rel)) {
    return null;
  }
  return resolvedTarget;
};

const readSnapshotRelPathsFromDb = (dbPath: string): ReadonlyMap<string, ReadonlyArray<string>> => {
  const bySha = new Map<string, Array<string>>();
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable =
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_snapshots'",
        )
        .get() !== undefined;
    if (!hasTable) return bySha;
    const cols = (
      db.prepare("PRAGMA table_info(factory_snapshots)").all() as unknown as ReadonlyArray<{
        readonly name: string;
      }>
    ).map((c) => c.name);
    if (!cols.includes("rel_path")) return bySha;
    const rows = db
      .prepare("SELECT DISTINCT frame_sha256, rel_path FROM factory_snapshots")
      .all() as unknown as ReadonlyArray<{
      readonly frame_sha256: string;
      readonly rel_path: string;
    }>;
    for (const row of rows) {
      if (row.rel_path.trim().length === 0) continue;
      const list = bySha.get(row.frame_sha256) ?? [];
      list.push(row.rel_path.trim());
      bySha.set(row.frame_sha256, list);
    }
  } finally {
    db.close();
  }
  return bySha;
};

const decodeManifestJson = Schema.decodeUnknownSync(Schema.fromJsonString(BackupManifestSchema));

const sha256File = (filePath: string): string =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");

const fsyncFileSync = (filePath: string): void => {
  const fd = NodeFS.openSync(filePath, "r+");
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
}): { readonly discoveredRequestIds: ReadonlyArray<FactoryRequestId> } => {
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

    const requestIdsSet = new Set<FactoryRequestId>(input.explicitPendingRequestIds);
    for (const effect of discoveredEffects) {
      requestIdsSet.add(effect.requestId);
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
          missing_blob_count = 0,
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
          readback_capable = excluded.readback_capable,
          status = 'pending',
          reconciled_by = NULL,
          reconciliation_note = NULL,
          reconciled_at_ms = NULL
      `);

      const requestsWithDiscoveredEffects = new Set<string>();
      for (const effect of discoveredEffects) {
        requestsWithDiscoveredEffects.add(effect.requestId);
        insertQueue.run(
          effect.requestId,
          effect.effectKey,
          input.backupId,
          effect.readbackCapable ? 1 : 0,
          input.enteredAtMs,
        );
      }

      for (const requestId of input.explicitPendingRequestIds) {
        if (!requestsWithDiscoveredEffects.has(requestId)) {
          insertQueue.run(
            requestId,
            `restore-pending:${requestId}`,
            input.backupId,
            0,
            input.enteredAtMs,
          );
        }
      }

      db.exec("COMMIT");
    } catch (cause) {
      db.exec("ROLLBACK");
      throw cause;
    }

    return { discoveredRequestIds: [...requestIdsSet] };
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

  const verifyBundle: RestoreVerifier["Service"]["verifyBundle"] = Effect.fn(
    "RestoreVerifier.verifyBundle",
  )(function* (bundleDir: string, options?: VerifyBackupBundleOptions) {
    const manifestPath = NodePath.join(bundleDir, "manifest.json");
    if (!NodeFS.existsSync(manifestPath)) {
      return yield* new RestoreVerificationError({
        reason: "manifest_missing",
        message: `Backup manifest not found at ${manifestPath}.`,
      });
    }

    const manifest = yield* Effect.try({
      try: () => decodeManifestJson(NodeFS.readFileSync(manifestPath, "utf8")),
      catch: (cause) =>
        new RestoreVerificationError({
          reason: "manifest_tampered",
          message: `Failed decoding backup manifest: ${String(cause)}`,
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

    const dbPath = NodePath.join(bundleDir, manifest.dbFile);
    if (!NodeFS.existsSync(dbPath)) {
      return yield* new RestoreVerificationError({
        reason: "db_missing",
        message: `Backup database file missing at ${dbPath}.`,
      });
    }

    const actualDbSha = sha256File(dbPath);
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
    if (!NodeFS.existsSync(configPath) || sha256File(configPath) !== manifest.configSha256) {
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
      if (!NodeFS.existsSync(vaultPath) || sha256File(vaultPath) !== manifest.vaultSha256) {
        return yield* new RestoreVerificationError({
          reason: "vault_hash_mismatch",
          message: `Backup credential vault missing or failed SHA-256 check at ${vaultPath}.`,
        });
      }
    }

    // Validate EVERY referenced blob SHA-256 — fail loudly on any missing or corrupted blob!
    const missingBlobSha256s: Array<string> = [];
    const corruptedBlobSha256s: Array<string> = [];

    for (const blob of manifest.blobs) {
      const blobPath = NodePath.join(bundleDir, "blobs", blob.sha256);
      if (!NodeFS.existsSync(blobPath)) {
        missingBlobSha256s.push(blob.sha256);
        continue;
      }
      const actualSha = sha256File(blobPath);
      if (actualSha !== blob.sha256) {
        corruptedBlobSha256s.push(blob.sha256);
      }
    }

    if (missingBlobSha256s.length > 0) {
      return yield* new RestoreVerificationError({
        reason: "missing_blob",
        missingBlobSha256s,
        message: `Restore aborted: ${missingBlobSha256s.length} required blob(s) missing from backup bundle (${missingBlobSha256s.join(", ")}).`,
      });
    }

    if (corruptedBlobSha256s.length > 0) {
      return yield* new RestoreVerificationError({
        reason: "corrupted_blob",
        corruptedBlobSha256s,
        message: `Restore aborted: ${corruptedBlobSha256s.length} blob(s) failed SHA-256 verification (${corruptedBlobSha256s.join(", ")}).`,
      });
    }

    return {
      valid: true,
      backupId: BackupId.make(manifest.backupId),
      manifest,
      verifiedBlobCount: manifest.blobs.length,
      dbIntegrityOk,
    } satisfies VerifyBackupBundleResult;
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
    const verified = yield* verifyBundle(
      input.bundleDir,
      input.expectedManifestSha256 !== undefined
        ? { expectedManifestSha256: input.expectedManifestSha256 }
        : undefined,
    );
    const srcDbPath = NodePath.join(input.bundleDir, verified.manifest.dbFile);
    const enteredAtMs = input.enteredAtMs ?? (yield* Clock.currentTimeMillis);

    const { discoveredRequestIds } = yield* Effect.try({
      try: () => {
        NodeFS.mkdirSync(NodePath.dirname(input.targetDbPath), { recursive: true });
        const staging = `${input.targetDbPath}.restoring.${process.pid}.${NodeCrypto.randomUUID()}`;
        NodeFS.copyFileSync(srcDbPath, staging);
        const stamped = stampRecoveryIntoStagingDb({
          stagingDbPath: staging,
          backupId: verified.backupId,
          explicitPendingRequestIds: input.pendingReconciliationRequestIds ?? [],
          enteredAtMs,
        });
        fsyncFileSync(staging);
        NodeFS.rmSync(`${input.targetDbPath}-wal`, { force: true });
        NodeFS.rmSync(`${input.targetDbPath}-shm`, { force: true });
        NodeFS.renameSync(staging, input.targetDbPath);
        return stamped;
      },
      catch: (cause) =>
        new RestoreVerificationError({
          reason: "io_error",
          message: `Failed restoring SQLite database to ${input.targetDbPath}: ${String(cause)}`,
        }),
    });

    const blobBackend = Option.orElse(
      yield* Effect.serviceOption(BlobStorageBackendPort),
      () => constructedBlobBackend,
    );

    const snapshotRelPathsBySha =
      input.targetSnapshotsDir !== undefined
        ? yield* Effect.try({
            try: () => readSnapshotRelPathsFromDb(input.targetDbPath),
            catch: (cause) =>
              new RestoreVerificationError({
                reason: "io_error",
                message: `Failed reading snapshot relative paths: ${String(cause)}`,
              }),
          }).pipe(Effect.orElseSucceed(() => new Map<string, ReadonlyArray<string>>()))
        : new Map<string, ReadonlyArray<string>>();

    for (const blob of verified.manifest.blobs) {
      const srcBlobPath = NodePath.join(input.bundleDir, "blobs", blob.sha256);
      const bytes = new Uint8Array(NodeFS.readFileSync(srcBlobPath));
      if (Option.isSome(blobBackend)) {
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
      if (input.targetBlobsDir !== undefined) {
        const destDir = NodePath.join(input.targetBlobsDir, blob.sha256.slice(0, 2));
        NodeFS.mkdirSync(destDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(destDir, blob.sha256), bytes);
      }
      if (input.targetEvidenceDir !== undefined && blob.source !== "snapshot") {
        // R2-S3-05: Flat `<targetEvidenceDir>/<sha256>` layout matching `ArtifactStore`.
        NodeFS.mkdirSync(input.targetEvidenceDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(input.targetEvidenceDir, blob.sha256), bytes);
      }
      if (input.targetSnapshotsDir !== undefined && blob.source === "snapshot") {
        // R2-S3-05: Restore ambient snapshots into `<targetSnapshotsDir>/<runDir>/<sha>.png` layout matching `SnapshotStore`.
        const dbRelPaths = snapshotRelPathsBySha.get(blob.sha256) ?? [];
        const targetRelPaths =
          dbRelPaths.length > 0 ? dbRelPaths : [blob.relPath ?? `${blob.sha256}.png`];
        for (const relPath of targetRelPaths) {
          const destPath = resolveContainedDestPath(input.targetSnapshotsDir, relPath);
          if (destPath === null) {
            return yield* new RestoreVerificationError({
              reason: "io_error",
              message: `Refused restoring snapshot frame outside targetSnapshotsDir: ${relPath}`,
            });
          }
          NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true });
          NodeFS.writeFileSync(destPath, bytes);
        }
      }
    }

    let vaultRestored = false;
    if (verified.manifest.vaultFile !== undefined && input.targetVaultPath !== undefined) {
      const srcVaultPath = NodePath.join(input.bundleDir, verified.manifest.vaultFile);
      const targetVaultPath = input.targetVaultPath;
      yield* Effect.try({
        try: () => {
          const vaultBytes = NodeFS.readFileSync(srcVaultPath);
          NodeFS.mkdirSync(NodePath.dirname(targetVaultPath), { recursive: true, mode: 0o700 });
          const tmpVault = `${targetVaultPath}.restoring.${process.pid}.${NodeCrypto.randomUUID()}`;
          const fd = NodeFS.openSync(tmpVault, "w", 0o600);
          try {
            NodeFS.writeFileSync(fd, vaultBytes);
            NodeFS.fsyncSync(fd);
          } finally {
            NodeFS.closeSync(fd);
          }
          NodeFS.renameSync(tmpVault, targetVaultPath);
        },
        catch: (cause) =>
          new RestoreVerificationError({
            reason: "io_error",
            message: `Failed restoring credential vault to ${targetVaultPath}: ${String(cause)}`,
          }),
      });
      vaultRestored = true;
    }

    const recovery = yield* guardOpt.value
      .enterReadOnlyRecovery({
        backupId: verified.backupId,
        pendingRequestIds: discoveredRequestIds,
        missingBlobCount: 0,
        enteredAtMs,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new RestoreVerificationError({
              reason: "io_error",
              message: `Failed entering read_only_recovery after restore: ${err.message}`,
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
    verifyBundle,
    restoreFromBundle,
  });
});

export const layer: Layer.Layer<RestoreVerifier> = Layer.effect(RestoreVerifier, make);

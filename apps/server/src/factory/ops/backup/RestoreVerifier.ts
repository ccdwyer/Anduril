// @effect-diagnostics nodeBuiltinImport:off -- File-backed SQLite backup verification, SHA-256 checking, and restore.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { BackupId, type CoordinatorRecoveryMode, type FactoryRequestId } from "@t3tools/contracts";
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
      "config_hash_mismatch",
      "missing_blob",
      "corrupted_blob",
      "io_error",
    ]),
    message: Schema.String,
    missingBlobSha256s: Schema.optional(Schema.Array(Schema.String)),
    corruptedBlobSha256s: Schema.optional(Schema.Array(Schema.String)),
  },
) {}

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
  readonly targetBlobsDir?: string;
  readonly pendingReconciliationRequestIds?: ReadonlyArray<FactoryRequestId>;
  readonly enteredAtMs?: number;
}

export interface RestoreFromBundleResult {
  readonly backupId: BackupId;
  readonly targetDbPath: string;
  readonly restoredBlobCount: number;
  readonly recovery: CoordinatorRecoveryMode | null;
}

const decodeManifestJson = Schema.decodeUnknownSync(Schema.fromJsonString(BackupManifestSchema));

const sha256File = (filePath: string): string =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");

export class RestoreVerifier extends Context.Service<
  RestoreVerifier,
  {
    readonly verifyBundle: (
      bundleDir: string,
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
  )(function* (bundleDir: string) {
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
      versionPins: manifest.versionPins,
      blobs: manifest.blobs,
    });

    if (expectedManifestSha !== manifest.manifestSha256) {
      return yield* new RestoreVerificationError({
        reason: "manifest_tampered",
        message: `Backup manifest digest mismatch: expected ${manifest.manifestSha256}, computed ${expectedManifestSha}.`,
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
    // Strictly verify complete bundle BEFORE mutating target DB or blob store
    const verified = yield* verifyBundle(input.bundleDir);
    const srcDbPath = NodePath.join(input.bundleDir, verified.manifest.dbFile);

    yield* Effect.try({
      try: () => {
        NodeFS.mkdirSync(NodePath.dirname(input.targetDbPath), { recursive: true });
        const staging = `${input.targetDbPath}.restoring.${process.pid}`;
        NodeFS.copyFileSync(srcDbPath, staging);
        NodeFS.rmSync(`${input.targetDbPath}-wal`, { force: true });
        NodeFS.rmSync(`${input.targetDbPath}-shm`, { force: true });
        NodeFS.renameSync(staging, input.targetDbPath);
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
    }

    let recovery: CoordinatorRecoveryMode | null = null;
    const guardOpt = Option.orElse(
      yield* Effect.serviceOption(ReadOnlyRecoveryGuardPort),
      () => constructedRecoveryGuard,
    );
    if (Option.isSome(guardOpt)) {
      recovery = yield* guardOpt.value
        .enterReadOnlyRecovery({
          backupId: verified.backupId,
          pendingRequestIds: input.pendingReconciliationRequestIds ?? [],
          missingBlobCount: 0,
          ...(input.enteredAtMs !== undefined ? { enteredAtMs: input.enteredAtMs } : {}),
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
    }

    return {
      backupId: verified.backupId,
      targetDbPath: input.targetDbPath,
      restoredBlobCount: verified.manifest.blobs.length,
      recovery,
    } satisfies RestoreFromBundleResult;
  });

  return RestoreVerifier.of({
    verifyBundle,
    restoreFromBundle,
  });
});

export const layer: Layer.Layer<RestoreVerifier> = Layer.effect(RestoreVerifier, make);

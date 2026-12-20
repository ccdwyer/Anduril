// oxlint-disable effecttsgo/node-builtin-import -- Consistent VACUUM INTO SQLite backup, blob archival, and SHA-256 manifest hashing.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { BackupId, type Sha256Hex, SteeringAuthorId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../audit/AuditLogPort.ts";
import { BlobStorageBackendPort } from "../storage/BlobStorageBackendPort.ts";

const SHA256_RE = /^[a-f0-9]{64}$/;
const SYSTEM_BACKUP_ACTOR = SteeringAuthorId.make("system:backup-creator");

export const BackupBlobEntrySchema = Schema.Struct({
  sha256: Schema.String,
  bytes: Schema.Number,
  source: Schema.Literals(["artifact", "snapshot", "checkpoint"]),
  relPath: Schema.optional(Schema.String),
});
export type BackupBlobEntry = typeof BackupBlobEntrySchema.Type;

export const BackupVersionPinSchema = Schema.Struct({
  kind: Schema.Literals(["workflow", "prompt_template", "runtime"]),
  ref: Schema.String,
  version: Schema.String,
  sha256: Schema.NullOr(Schema.String),
});
export type BackupVersionPin = typeof BackupVersionPinSchema.Type;

export const BackupManifestPayloadSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  backupId: Schema.String,
  createdAtMs: Schema.Number,
  dbFile: Schema.Literal("db.sqlite"),
  dbSha256: Schema.String,
  dbBytes: Schema.Number,
  configFile: Schema.Literal("config.json"),
  configSha256: Schema.String,
  vaultFile: Schema.optional(Schema.Literal("factory-vault.enc.json")),
  vaultSha256: Schema.optional(Schema.String),
  versionPins: Schema.Array(BackupVersionPinSchema),
  blobs: Schema.Array(BackupBlobEntrySchema),
});
export type BackupManifestPayload = typeof BackupManifestPayloadSchema.Type;

export const BackupManifestSchema = Schema.Struct({
  ...BackupManifestPayloadSchema.fields,
  manifestSha256: Schema.String,
});
export type BackupManifest = typeof BackupManifestSchema.Type;

export class BackupBundleError extends Schema.TaggedError<BackupBundleError>()(
  "BackupBundleError",
  {
    reason: Schema.Literals(["missing_blob", "blob_hash_mismatch", "vacuum_failed", "io_error"]),
    message: Schema.String,
    sha256: Schema.optional(Schema.String),
  },
) {}

export interface BackupBundleCreatorOptions {
  /** Optional default local blobs directory (sharded `<sha[0..1]>/<sha>` or flat `<sha>`). */
  readonly localBlobsDir?: string;
  /** Optional default flat `ArtifactStore` evidence directory (`<evidenceDir>/<sha>`). */
  readonly evidenceDir?: string;
  /** Optional default `SnapshotStore` directory (`<snapshotsDir>/<runDir>/<sha>.png`). */
  readonly snapshotsDir?: string;
  /** Optional default path to encrypted credential vault (`<stateDir>/factory-vault.enc.json`). */
  readonly vaultPath?: string;
}

export interface CreateBackupBundleInput {
  readonly dbPath: string;
  readonly checkpointsDir?: string;
  readonly prepareSnapshot?: (file: string) => void;
  readonly bundleDir: string;
  readonly backupId?: BackupId;
  readonly localBlobsDir?: string;
  /** Flat `ArtifactStore` evidence directory (`<evidenceDir>/<sha>`). */
  readonly evidenceDir?: string;
  /** `SnapshotStore` directory (`<snapshotsDir>/<runDir>/<sha>.png`). */
  readonly snapshotsDir?: string;
  /** Path to encrypted credential vault (`<stateDir>/factory-vault.enc.json`) to bundle when present. */
  readonly vaultPath?: string;
  readonly extraBlobSha256s?: ReadonlyArray<Sha256Hex>;
  readonly deploymentConfig?: Readonly<Record<string, string | number | boolean>>;
  readonly extraVersionPins?: ReadonlyArray<BackupVersionPin>;
  readonly createdAtMs?: number;
}

export interface CreateBackupBundleResult {
  readonly backupId: BackupId;
  readonly bundleDir: string;
  readonly manifestPath: string;
  readonly manifest: BackupManifest;
}

const encodePayloadJson = Schema.encodeSync(Schema.fromJsonString(BackupManifestPayloadSchema));
const encodeManifestJson = Schema.encodeSync(Schema.fromJsonString(BackupManifestSchema));
const encodeConfigJson = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  ),
);

const sha256Bytes = (bytes: Uint8Array | string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sqlStringLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export const computeManifestDigest = (payload: BackupManifestPayload): Sha256Hex =>
  sha256Bytes(encodePayloadJson(payload));

const findLocalBlobPath = (localBlobsDir: string, sha256: Sha256Hex): string | null => {
  const sharded = NodePath.join(localBlobsDir, sha256.slice(0, 2), sha256);
  if (NodeFS.existsSync(sharded)) return sharded;
  const flat = NodePath.join(localBlobsDir, sha256);
  if (NodeFS.existsSync(flat)) return flat;
  return null;
};

const findEvidenceBlobPath = (evidenceDir: string, sha256: Sha256Hex): string | null => {
  const flat = NodePath.join(evidenceDir, sha256);
  if (NodeFS.existsSync(flat)) return flat;
  return null;
};

const resolveContainedPath = (rootDir: string, relPath: string): string | null => {
  const resolvedRoot = NodePath.resolve(rootDir);
  const resolvedTarget = NodePath.resolve(resolvedRoot, relPath);
  const rel = NodePath.relative(resolvedRoot, resolvedTarget);
  if (rel.length === 0 || rel.startsWith("..") || NodePath.isAbsolute(rel)) {
    return null;
  }
  return resolvedTarget;
};

const findSnapshotFramePath = (
  snapshotsDir: string,
  sha256: Sha256Hex,
  relPathHint?: string,
): { readonly fullPath: string; readonly relPath: string } | null => {
  if (relPathHint !== undefined && relPathHint.trim().length > 0) {
    const hinted = resolveContainedPath(snapshotsDir, relPathHint);
    if (hinted !== null && NodeFS.existsSync(hinted)) {
      return { fullPath: hinted, relPath: relPathHint };
    }
  }
  const directPng = NodePath.join(snapshotsDir, `${sha256}.png`);
  if (NodeFS.existsSync(directPng)) {
    return { fullPath: directPng, relPath: `${sha256}.png` };
  }
  const directRaw = NodePath.join(snapshotsDir, sha256);
  if (NodeFS.existsSync(directRaw)) {
    return { fullPath: directRaw, relPath: sha256 };
  }
  if (!NodeFS.existsSync(snapshotsDir)) return null;
  // Match SnapshotStore's `<snapshotsDir>/<runDir>/<sha>.png` layout.
  const entries = NodeFS.readdirSync(snapshotsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidateRel = NodePath.join(entry.name, `${sha256}.png`);
    const candidateFull = resolveContainedPath(snapshotsDir, candidateRel);
    if (candidateFull !== null && NodeFS.existsSync(candidateFull)) {
      return { fullPath: candidateFull, relPath: candidateRel };
    }
  }
  return null;
};

export const discoverReferencedBlobsAndPins = (
  snapshotDbPath: string,
  extraBlobSha256s: ReadonlyArray<Sha256Hex>,
  extraVersionPins: ReadonlyArray<BackupVersionPin>,
): {
  readonly blobSources: ReadonlyMap<Sha256Hex, BackupBlobEntry["source"]>;
  readonly snapshotRelPaths: ReadonlyMap<Sha256Hex, ReadonlyArray<string>>;
  readonly versionPins: ReadonlyArray<BackupVersionPin>;
} => {
  const blobSources = new Map<Sha256Hex, BackupBlobEntry["source"]>();
  const snapshotRelPaths = new Map<Sha256Hex, Array<string>>();
  const versionPins: Array<BackupVersionPin> = [...extraVersionPins];

  const db = new NodeSqlite.DatabaseSync(snapshotDbPath, { readOnly: true });
  try {
    const hasTable = (name: string): boolean =>
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
      undefined;

    // A portable backup cannot rely on the source machine's upgrade journal or checkpoint.
    if (
      hasTable("factory_upgrade_journal") &&
      db
        .prepare(
          "SELECT 1 FROM factory_upgrade_journal WHERE state IN ('started', 'migrating') LIMIT 1",
        )
        .get()
    ) {
      throw new Error(
        "The database has an incomplete upgrade. Recover it before taking a new backup.",
      );
    }

    if (hasTable("factory_evidence_artifacts")) {
      const rows = db
        .prepare("SELECT DISTINCT content_sha256 FROM factory_evidence_artifacts")
        .all() as unknown as ReadonlyArray<{ readonly content_sha256: string }>;
      for (const row of rows) {
        if (!SHA256_RE.test(row.content_sha256))
          throw new Error("Invalid artifact digest in the database.");
        blobSources.set(row.content_sha256, "artifact");
      }
    }

    if (hasTable("factory_snapshots")) {
      const columns = (
        db.prepare("PRAGMA table_info(factory_snapshots)").all() as unknown as ReadonlyArray<{
          readonly name: string;
        }>
      ).map((col) => col.name);
      const hasRelPath = columns.includes("rel_path");
      const rows = hasRelPath
        ? (db
            .prepare("SELECT DISTINCT frame_sha256, rel_path FROM factory_snapshots")
            .all() as unknown as ReadonlyArray<{
            readonly frame_sha256: string;
            readonly rel_path?: string | null;
          }>)
        : (db
            .prepare("SELECT DISTINCT frame_sha256 FROM factory_snapshots")
            .all() as unknown as ReadonlyArray<{
            readonly frame_sha256: string;
            readonly rel_path?: string | null;
          }>);
      for (const row of rows) {
        if (!SHA256_RE.test(row.frame_sha256))
          throw new Error("Invalid snapshot digest in the database.");
        if (!blobSources.has(row.frame_sha256)) {
          blobSources.set(row.frame_sha256, "snapshot");
        }
        const paths = snapshotRelPaths.get(row.frame_sha256) ?? [];
        if (typeof row.rel_path === "string" && row.rel_path.trim())
          paths.push(row.rel_path.trim());
        snapshotRelPaths.set(row.frame_sha256, paths);
      }
    }

    if (hasTable("factory_checkpoints")) {
      for (const row of db
        .prepare("SELECT DISTINCT uncommitted_diff_sha256 FROM factory_checkpoints")
        .iterate()) {
        const sha = row.uncommitted_diff_sha256;
        if (typeof sha !== "string" || !SHA256_RE.test(sha))
          throw new Error("Invalid checkpoint digest in the database.");
        if (!blobSources.has(sha)) blobSources.set(sha, "checkpoint");
      }
    }

    if (hasTable("factory_workflow_published_pointers")) {
      const rows = db
        .prepare(
          "SELECT project_id, workflow_id, active_version FROM factory_workflow_published_pointers ORDER BY project_id, workflow_id",
        )
        .all() as unknown as ReadonlyArray<{
        readonly project_id: string;
        readonly workflow_id: string;
        readonly active_version: number;
      }>;
      for (const row of rows) {
        versionPins.push({
          kind: "workflow",
          ref: `${row.project_id}/${row.workflow_id}`,
          version: String(row.active_version),
          sha256: null,
        });
      }
    }

    if (hasTable("factory_prompt_template_versions")) {
      const rows = db
        .prepare(
          "SELECT project_id, template_id, MAX(version) AS latest_version, content_sha256 FROM factory_prompt_template_versions GROUP BY project_id, template_id ORDER BY project_id, template_id",
        )
        .all() as unknown as ReadonlyArray<{
        readonly project_id: string;
        readonly template_id: string;
        readonly latest_version: number;
        readonly content_sha256: string;
      }>;
      for (const row of rows) {
        versionPins.push({
          kind: "prompt_template",
          ref: `${row.project_id}/${row.template_id}`,
          version: String(row.latest_version),
          sha256: row.content_sha256,
        });
      }
    }
  } finally {
    db.close();
  }

  for (const sha of extraBlobSha256s) {
    if (!SHA256_RE.test(sha)) throw new Error("Invalid extra backup digest.");
    if (!blobSources.has(sha)) {
      blobSources.set(sha, "checkpoint");
    }
  }

  return { blobSources, snapshotRelPaths, versionPins };
};

export class BackupBundleCreator extends Context.Service<
  BackupBundleCreator,
  {
    readonly createBundle: (
      input: CreateBackupBundleInput,
    ) => Effect.Effect<CreateBackupBundleResult, BackupBundleError>;
  }
>()("t3/factory/ops/backup/BackupBundleCreator") {}

const make = Effect.fn("BackupBundleCreator.make")(function* (
  options: BackupBundleCreatorOptions = {},
) {
  const constructedBlobBackend = yield* Effect.serviceOption(BlobStorageBackendPort);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const constructedAudit = yield* Effect.serviceOption(AuditLogPort);

  const createBundle: BackupBundleCreator["Service"]["createBundle"] = Effect.fn(
    "BackupBundleCreator.createBundle",
  )(function* (input: CreateBackupBundleInput) {
    const createdAtMs = input.createdAtMs ?? (yield* Clock.currentTimeMillis);
    const backupId =
      input.backupId ?? BackupId.make(`bkp-${createdAtMs}-${NodeCrypto.randomUUID().slice(0, 8)}`);

    const localBlobsDir = input.localBlobsDir ?? options.localBlobsDir;
    const evidenceDir = input.evidenceDir ?? options.evidenceDir;
    const snapshotsDir = input.snapshotsDir ?? options.snapshotsDir;
    const vaultPath = input.vaultPath ?? options.vaultPath;

    const bundleDir = input.bundleDir;
    const blobsOutDir = NodePath.join(bundleDir, "blobs");
    const dbOutPath = NodePath.join(bundleDir, "db.sqlite");
    const configOutPath = NodePath.join(bundleDir, "config.json");
    const vaultOutPath = NodePath.join(bundleDir, "factory-vault.enc.json");
    const manifestPath = NodePath.join(bundleDir, "manifest.json");

    yield* Effect.try({
      try: () => {
        if (!NodeFS.statSync(input.dbPath, { throwIfNoEntry: false })?.isFile())
          throw new Error("Select an existing source database.");
        NodeFS.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
        if (!NodeFS.lstatSync(bundleDir).isDirectory() || NodeFS.readdirSync(bundleDir).length > 0)
          throw new Error("Choose an empty, non-symlink directory to preserve prior backups.");
        NodeFS.mkdirSync(blobsOutDir, { mode: 0o700 });
        NodeFS.closeSync(NodeFS.openSync(dbOutPath, "wx", 0o600));
      },
      catch: (cause) =>
        new BackupBundleError({
          reason: "io_error",
          message: `Failed preparing backup bundle directory ${bundleDir}: ${String(cause)}`,
        }),
    });

    // Step 1: Consistent SQLite snapshot via VACUUM INTO
    yield* Effect.try({
      try: () => {
        const srcDb = new NodeSqlite.DatabaseSync(input.dbPath, { readOnly: true });
        try {
          srcDb.exec("PRAGMA busy_timeout = 5000;");
          srcDb.exec(`VACUUM INTO ${sqlStringLiteral(dbOutPath)}`);
        } finally {
          srcDb.close();
        }
        input.prepareSnapshot?.(dbOutPath);
      },
      catch: (cause) =>
        new BackupBundleError({
          reason: "vacuum_failed",
          message: `SQLite VACUUM INTO failed for ${input.dbPath}: ${String(cause)}`,
        }),
    });

    const dbBytesBuf = yield* Effect.try({
      try: () => NodeFS.readFileSync(dbOutPath),
      catch: (cause) =>
        new BackupBundleError({
          reason: "io_error",
          message: `Failed reading snapshot DB ${dbOutPath}: ${String(cause)}`,
        }),
    });
    const dbSha256 = sha256Bytes(dbBytesBuf);

    // Step 2: Discover all referenced blobs + workflow/template version pins from the consistent snapshot
    const { blobSources, snapshotRelPaths, versionPins } = yield* Effect.try({
      try: () =>
        discoverReferencedBlobsAndPins(
          dbOutPath,
          input.extraBlobSha256s ?? [],
          input.extraVersionPins ?? [],
        ),
      catch: (cause) =>
        new BackupBundleError({
          reason: "io_error",
          message: `Failed inspecting snapshot DB for blobs & pins: ${String(cause)}`,
        }),
    });

    const blobBackend = Option.orElse(
      yield* Effect.serviceOption(BlobStorageBackendPort),
      () => constructedBlobBackend,
    );

    const archivedBlobs: Array<BackupBlobEntry> = [];
    const sortedShas = [...blobSources.keys()].toSorted((a, b) => a.localeCompare(b));

    for (const sha of sortedShas) {
      const source = blobSources.get(sha)!;
      let bytes: Uint8Array | null = null;
      const framePaths = snapshotRelPaths.get(sha);
      let resolvedRelPath = framePaths?.[0];

      if (Option.isSome(blobBackend)) {
        const opt = yield* blobBackend.value.getBlob(sha).pipe(
          Effect.mapError(
            (err) =>
              new BackupBundleError({
                reason: "io_error",
                sha256: sha,
                message: `Failed reading blob ${sha} from BlobStorageBackendPort: ${err.message}`,
              }),
          ),
        );
        if (Option.isSome(opt)) {
          bytes = opt.value;
        }
      }
      if (bytes === null && localBlobsDir !== undefined) {
        const localPath = findLocalBlobPath(localBlobsDir, sha);
        if (localPath !== null) {
          bytes = NodeFS.readFileSync(localPath);
        }
      }
      if (bytes === null && evidenceDir !== undefined) {
        const evidencePath = findEvidenceBlobPath(evidenceDir, sha);
        if (evidencePath !== null) {
          bytes = NodeFS.readFileSync(evidencePath);
        }
      }
      if (bytes === null && snapshotsDir !== undefined && framePaths !== undefined) {
        const foundSnap = findSnapshotFramePath(snapshotsDir, sha, resolvedRelPath);
        if (foundSnap !== null) {
          bytes = NodeFS.readFileSync(foundSnap.fullPath);
          resolvedRelPath = foundSnap.relPath;
        }
      }
      if (bytes === null && input.checkpointsDir && source === "checkpoint") {
        const patch = NodePath.join(input.checkpointsDir, sha + ".patch");
        if (NodeFS.existsSync(patch)) bytes = NodeFS.readFileSync(patch);
      }
      if (bytes === null) {
        return yield* new BackupBundleError({
          reason: "missing_blob",
          sha256: sha,
          message: `Referenced ${source} blob ${sha} is missing during backup creation.`,
        });
      }
      const actualSha = sha256Bytes(bytes);
      if (actualSha !== sha) {
        return yield* new BackupBundleError({
          reason: "blob_hash_mismatch",
          sha256: sha,
          message: `Referenced ${source} blob ${sha} failed SHA-256 verification (computed ${actualSha}).`,
        });
      }
      yield* Effect.try({
        try: () =>
          NodeFS.writeFileSync(NodePath.join(blobsOutDir, sha), bytes!, {
            flag: "wx",
            mode: 0o600,
          }),
        catch: (cause) =>
          new BackupBundleError({
            reason: "io_error",
            sha256: sha,
            message: `Failed writing blob ${sha} into backup bundle: ${String(cause)}`,
          }),
      });
      archivedBlobs.push({
        sha256: sha,
        bytes: bytes.byteLength,
        source,
        ...(resolvedRelPath !== undefined ? { relPath: resolvedRelPath } : {}),
      });
    }

    // Step 2b: Bundle encrypted credential vault when vaultPath exists (R2-S3-05).
    let vaultSha256: Sha256Hex | undefined;
    if (vaultPath !== undefined && NodeFS.existsSync(vaultPath)) {
      const vaultBytes = yield* Effect.try({
        try: () => NodeFS.readFileSync(vaultPath),
        catch: (cause) =>
          new BackupBundleError({
            reason: "io_error",
            message: `Failed reading credential vault at ${vaultPath}: ${String(cause)}`,
          }),
      });
      vaultSha256 = sha256Bytes(vaultBytes);
      yield* Effect.try({
        try: () => {
          const fd = NodeFS.openSync(vaultOutPath, "wx", 0o600);
          try {
            NodeFS.writeFileSync(fd, vaultBytes);
            NodeFS.fsyncSync(fd);
          } finally {
            NodeFS.closeSync(fd);
          }
        },
        catch: (cause) =>
          new BackupBundleError({
            reason: "io_error",
            message: `Failed writing credential vault into backup bundle: ${String(cause)}`,
          }),
      });
    }

    // Step 3: Write deployment config and canonical SHA-256 manifest
    const configJson = encodeConfigJson(input.deploymentConfig ?? {});
    const configSha256 = sha256Bytes(configJson);
    const payload: BackupManifestPayload = {
      schemaVersion: 1,
      backupId,
      createdAtMs,
      dbFile: "db.sqlite",
      dbSha256,
      dbBytes: dbBytesBuf.byteLength,
      configFile: "config.json",
      configSha256,
      ...(vaultSha256 !== undefined
        ? { vaultFile: "factory-vault.enc.json" as const, vaultSha256 }
        : {}),
      versionPins: [...versionPins],
      blobs: archivedBlobs,
    };
    const manifestSha256 = computeManifestDigest(payload);
    const manifest: BackupManifest = { ...payload, manifestSha256 };
    const manifestJson = encodeManifestJson(manifest);

    yield* Effect.try({
      try: () => {
        NodeFS.writeFileSync(configOutPath, configJson, { flag: "wx", mode: 0o600 });
        const tmpManifest = `${manifestPath}.tmp.${process.pid}`;
        NodeFS.writeFileSync(tmpManifest, manifestJson, { flag: "wx", mode: 0o600 });
        NodeFS.renameSync(tmpManifest, manifestPath);
      },
      catch: (cause) =>
        new BackupBundleError({
          reason: "io_error",
          message: `Failed writing backup config/manifest: ${String(cause)}`,
        }),
    });

    // Step 4: Record manifest in factory_backup_manifests if SqlClient is available
    const sqlOpt = Option.orElse(
      yield* Effect.serviceOption(SqlClient.SqlClient),
      () => constructedSql,
    );
    if (Option.isSome(sqlOpt)) {
      const sql = sqlOpt.value;
      const hasTable = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_backup_manifests'
      `.pipe(Effect.orElseSucceed(() => []));
      if (hasTable.length > 0) {
        yield* sql`
          INSERT INTO factory_backup_manifests (
            backup_id, created_at_ms, db_sha256, manifest_sha256, blob_count, bundle_path, manifest_json
          ) VALUES (
            ${backupId}, ${createdAtMs}, ${dbSha256}, ${manifestSha256}, ${archivedBlobs.length}, ${bundleDir}, ${manifestJson}
          )
          ON CONFLICT(backup_id) DO UPDATE SET
            db_sha256 = excluded.db_sha256,
            manifest_sha256 = excluded.manifest_sha256,
            blob_count = excluded.blob_count,
            bundle_path = excluded.bundle_path,
            manifest_json = excluded.manifest_json
        `.pipe(Effect.ignore);
      }
    }

    const auditOpt = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAudit,
    );
    if (Option.isSome(auditOpt)) {
      yield* auditOpt.value
        .append({
          actorId: SYSTEM_BACKUP_ACTOR,
          projectId: null,
          category: "restore",
          entityId: backupId,
          summary: `Created consistent backup bundle ${backupId} (blobs=${archivedBlobs.length}, dbBytes=${dbBytesBuf.byteLength}).`,
          payloadSha256: manifestSha256,
          createdAtMs,
        })
        .pipe(Effect.ignore);
    }

    return {
      backupId,
      bundleDir,
      manifestPath,
      manifest,
    } satisfies CreateBackupBundleResult;
  });

  return BackupBundleCreator.of({ createBundle });
});

export const layerWith = (options?: BackupBundleCreatorOptions): Layer.Layer<BackupBundleCreator> =>
  Layer.effect(BackupBundleCreator, make(options));

export const layer: Layer.Layer<BackupBundleCreator> = layerWith();

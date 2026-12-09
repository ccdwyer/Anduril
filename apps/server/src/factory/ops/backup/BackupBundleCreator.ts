// @effect-diagnostics nodeBuiltinImport:off -- Consistent VACUUM INTO SQLite backup, blob archival, and SHA-256 manifest hashing.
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

import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import { BlobStorageBackendPort } from "../../e/ports/BlobStorageBackendPort.ts";

const SHA256_RE = /^[a-f0-9]{64}$/;
const SYSTEM_BACKUP_ACTOR = SteeringAuthorId.make("system:backup-creator");

export const BackupBlobEntrySchema = Schema.Struct({
  sha256: Schema.String,
  bytes: Schema.Number,
  source: Schema.Literals(["artifact", "snapshot", "checkpoint"]),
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

export interface CreateBackupBundleInput {
  readonly dbPath: string;
  readonly bundleDir: string;
  readonly backupId?: BackupId;
  readonly localBlobsDir?: string;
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

const discoverReferencedBlobsAndPins = (
  snapshotDbPath: string,
  extraBlobSha256s: ReadonlyArray<Sha256Hex>,
  extraVersionPins: ReadonlyArray<BackupVersionPin>,
): {
  readonly blobSources: ReadonlyMap<Sha256Hex, BackupBlobEntry["source"]>;
  readonly versionPins: ReadonlyArray<BackupVersionPin>;
} => {
  const blobSources = new Map<Sha256Hex, BackupBlobEntry["source"]>();
  const versionPins: Array<BackupVersionPin> = [...extraVersionPins];

  const db = new NodeSqlite.DatabaseSync(snapshotDbPath);
  try {
    const hasTable = (name: string): boolean =>
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
      undefined;

    if (hasTable("factory_evidence_artifacts")) {
      const rows = db
        .prepare("SELECT DISTINCT content_sha256 FROM factory_evidence_artifacts")
        .all() as unknown as ReadonlyArray<{ readonly content_sha256: string }>;
      for (const row of rows) {
        if (SHA256_RE.test(row.content_sha256)) {
          blobSources.set(row.content_sha256, "artifact");
        }
      }
    }

    if (hasTable("factory_snapshots")) {
      const rows = db
        .prepare("SELECT DISTINCT frame_sha256 FROM factory_snapshots")
        .all() as unknown as ReadonlyArray<{ readonly frame_sha256: string }>;
      for (const row of rows) {
        if (SHA256_RE.test(row.frame_sha256) && !blobSources.has(row.frame_sha256)) {
          blobSources.set(row.frame_sha256, "snapshot");
        }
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
    if (SHA256_RE.test(sha) && !blobSources.has(sha)) {
      blobSources.set(sha, "checkpoint");
    }
  }

  return { blobSources, versionPins };
};

export class BackupBundleCreator extends Context.Service<
  BackupBundleCreator,
  {
    readonly createBundle: (
      input: CreateBackupBundleInput,
    ) => Effect.Effect<CreateBackupBundleResult, BackupBundleError>;
  }
>()("t3/factory/ops/backup/BackupBundleCreator") {}

const make = Effect.gen(function* () {
  const constructedBlobBackend = yield* Effect.serviceOption(BlobStorageBackendPort);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const constructedAudit = yield* Effect.serviceOption(AuditLogPort);

  const createBundle: BackupBundleCreator["Service"]["createBundle"] = Effect.fn(
    "BackupBundleCreator.createBundle",
  )(function* (input: CreateBackupBundleInput) {
    const createdAtMs = input.createdAtMs ?? (yield* Clock.currentTimeMillis);
    const backupId =
      input.backupId ?? BackupId.make(`bkp-${createdAtMs}-${NodeCrypto.randomUUID().slice(0, 8)}`);

    const bundleDir = input.bundleDir;
    const blobsOutDir = NodePath.join(bundleDir, "blobs");
    const dbOutPath = NodePath.join(bundleDir, "db.sqlite");
    const configOutPath = NodePath.join(bundleDir, "config.json");
    const manifestPath = NodePath.join(bundleDir, "manifest.json");

    yield* Effect.try({
      try: () => {
        NodeFS.mkdirSync(blobsOutDir, { recursive: true });
        NodeFS.rmSync(dbOutPath, { force: true });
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
        const srcDb = new NodeSqlite.DatabaseSync(input.dbPath);
        try {
          srcDb.exec("PRAGMA busy_timeout = 5000;");
          srcDb.exec(`VACUUM INTO ${sqlStringLiteral(dbOutPath)}`);
        } finally {
          srcDb.close();
        }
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
    const { blobSources, versionPins } = yield* Effect.try({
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
      if (bytes === null && input.localBlobsDir !== undefined) {
        const localPath = findLocalBlobPath(input.localBlobsDir, sha);
        if (localPath !== null) {
          bytes = NodeFS.readFileSync(localPath);
        }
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
        try: () => NodeFS.writeFileSync(NodePath.join(blobsOutDir, sha), bytes!),
        catch: (cause) =>
          new BackupBundleError({
            reason: "io_error",
            sha256: sha,
            message: `Failed writing blob ${sha} into backup bundle: ${String(cause)}`,
          }),
      });
      archivedBlobs.push({ sha256: sha, bytes: bytes.byteLength, source });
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
      versionPins: [...versionPins],
      blobs: archivedBlobs,
    };
    const manifestSha256 = computeManifestDigest(payload);
    const manifest: BackupManifest = { ...payload, manifestSha256 };
    const manifestJson = encodeManifestJson(manifest);

    yield* Effect.try({
      try: () => {
        NodeFS.writeFileSync(configOutPath, configJson, "utf8");
        const tmpManifest = `${manifestPath}.tmp.${process.pid}`;
        NodeFS.writeFileSync(tmpManifest, manifestJson, "utf8");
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

export const layer: Layer.Layer<BackupBundleCreator> = Layer.effect(BackupBundleCreator, make);

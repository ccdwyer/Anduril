// oxlint-disable effecttsgo/node-builtin-import -- Private staging, SQLite snapshot sanitization and atomic directory publication.
import {
  isExactServiceVersion,
  compareExactServiceVersions,
} from "../../../cloud/serviceProtocol.ts";
import { recordRepositories } from "./RepositoryIdentity.ts";
import { copyPrivate, sha256File } from "./BackupFiles.ts";
import { hasTable, newerLedger, supportedLedgers } from "./BackupCompatibility.ts";
import { attachmentName, referencedAttachments } from "./BackupAttachments.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tar from "tar";
import packageJson from "../../../../package.json" with { type: "json" };

import { makeEncryptedFileSecretBackend } from "../../org/credentials/CredentialVaultManager.ts";
import * as Creator from "./BackupBundleCreator.ts";
import * as Restore from "./RestoreVerifier.ts";
import {
  backupFolder,
  cleanStage,
  inspectInputs,
  lockBackup,
  privateDirectory,
  recordBackup,
  startStage,
} from "./BackupStorage.ts";
import { storagePath } from "./StoragePath.ts";

export const accessTables = [
  "auth_sessions",
  "auth_pairing_links",
  "auth_connect_devices",
  "peer_environment_links",
  "factory_setup_grants",
  "factory_project_invitations",
  "factory_fleet_worker_credentials",
  "factory_fleet_wipe_credentials",
  "factory_org_active_cred_sessions",
  "factory_live_viewing_media_grants",
];
export const files = [
  "settings.json",
  "keybindings.json",
  "factory-vault.key",
  "factory-vault-fingerprint.key",
  "factory-audit-hmac.key",
  "factory-audit-anchor.json",
];
export const vault = "factory-vault.enc.json";

export class BackupError extends Schema.TaggedError<BackupError>()("PortableBackupError", {
  message: Schema.String,
}) {}
const invalid = new BackupError({ message: "This backup is damaged. Try another copy." });
const incomplete = new BackupError({
  message: "This backup is incomplete. Copy the entire file again.",
});
const storageError = new BackupError({
  message: "Check folder permissions and free space, then try again.",
});
const isBackupError = Schema.is(BackupError);
function classify(cause: unknown, fallback = invalid) {
  if (isBackupError(cause)) return cause;
  if (
    cause instanceof Error &&
    "code" in cause &&
    ["EACCES", "EPERM", "ENOSPC", "EROFS"].includes(String(cause.code))
  )
    return storageError;
  return fallback;
}
export const attempt = <A>(tryIt: () => A, error = invalid) =>
  Effect.try({ try: tryIt, catch: (cause) => classify(cause, error) });
export const stage = (parent: string) =>
  Effect.acquireRelease(
    attempt(
      () => NodeFS.mkdtempSync(NodePath.join(parent, ".anduril-restore-")),
      new BackupError({ message: "Choose a writable folder with enough space." }),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

function sanitize(file: string) {
  const db = new NodeSqlite.DatabaseSync(file);
  try {
    db.exec("PRAGMA secure_delete=ON; BEGIN");
    for (const table of accessTables) if (hasTable(db, table)) db.exec(`DELETE FROM ${table}`);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function inspectDatabase(
  dir: string,
  heads: ReadonlyMap<string, number>,
  config: Record<string, string>,
) {
  const db = new NodeSqlite.DatabaseSync(storagePath(dir, "db.sqlite"), { readOnly: true });
  try {
    if (newerLedger(db, heads))
      throw new BackupError({
        message:
          "This backup was made by a newer version of Anduril. Install the latest version to restore it.",
      });
    for (const table of accessTables)
      if (hasTable(db, table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw invalid;
    for (const [id, names] of referencedAttachments(db, dir)) {
      if (names.length === 0 && config["missing:" + id] !== "absent") throw incomplete;
      for (const name of names) if (!config[name]) throw incomplete;
    }
    if (!hasTable(db, "factory_org_credential_versions")) return [];
    return db
      .prepare(
        "SELECT backend_key FROM factory_org_credential_versions WHERE backend_kind='encrypted_file' AND status!='revoked'",
      )
      .all()
      .map((row) => String(row.backend_key));
  } finally {
    db.close();
  }
}

export const decodeConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
export const checkHome = Effect.fn("PortableBackup.checkHome")(function* (dir: string) {
  const verifier = yield* Restore.RestoreVerifier;
  const { manifest } = yield* verifier
    .verifyBundle(dir)
    .pipe(Effect.mapError((error) => (error.reason.includes("missing") ? incomplete : invalid)));
  const versionError = new BackupError({
    message: "Could not check the database version. Reinstall Anduril and try again.",
  });
  const heads = yield* supportedLedgers.pipe(Effect.mapError(() => versionError));
  const keys = yield* attempt(() => {
    const config = decodeConfig(NodeFS.readFileSync(storagePath(dir, "config.json"), "utf8"));
    if (!config.version || !isExactServiceVersion(config.version)) throw invalid;
    if (compareExactServiceVersions(config.version, packageJson.version) > 0)
      throw new BackupError({
        message: `This backup was made by a newer version. Install version ${config.version} or later.`,
      });
    if (config.format !== "offline-1") throw invalid;
    for (const name of Object.keys(config).filter((key) => attachmentName.test(key))) {
      const file = storagePath(dir, name);
      if (!NodeFS.existsSync(file)) throw incomplete;
      if (sha256File(file) !== config[name]) throw invalid;
    }
    for (const name of files) {
      const path = storagePath(dir, name);
      if (!config[name] || (config[name] !== "absent" && !NodeFS.existsSync(path)))
        throw incomplete;
      if ((NodeFS.existsSync(path) ? sha256File(path) : "absent") !== config[name]) throw invalid;
    }
    if (Boolean(manifest.vaultFile) !== NodeFS.existsSync(storagePath(dir, vault))) throw invalid;
    return inspectDatabase(dir, heads, config);
  });
  const locked = new BackupError({
    message:
      "The saved key cannot open all stored secrets. Check the local vault and key before making another backup.",
  });
  if (keys.length && !manifest.vaultFile) return yield* locked;
  if (manifest.vaultFile) {
    const backend = yield* attempt(() => {
      const masterKeyHex = NodeFS.readFileSync(
        storagePath(dir, "factory-vault.key"),
        "utf8",
      ).trim();
      if (!/^[0-9a-f]{64}$/i.test(masterKeyHex)) throw locked;
      return makeEncryptedFileSecretBackend({ filePath: storagePath(dir, vault), masterKeyHex });
    }, locked);
    for (const key of keys.length ? keys : [""]) {
      const value = yield* backend.getSecret(key).pipe(Effect.mapError(() => locked));
      if (keys.length && Option.isNone(value)) return yield* locked;
    }
  }
  return manifest;
}, Effect.provide(Restore.layer));

function privateFolder(base: string, dbPath: string, managed: boolean, windows: boolean) {
  if (!NodeFS.statSync(dbPath, { throwIfNoEntry: false })?.isFile())
    throw new BackupError({
      message: `No database found at ${dbPath}. Check --base-dir and try again.`,
    });
  const parent = NodeFS.realpathSync(base);
  const folder = managed ? backupFolder(base) : NodePath.join(parent, "backups");
  const disk = NodeFS.statfsSync(NodePath.dirname(folder));
  if (disk.bavail * disk.bsize < NodeFS.statSync(dbPath).size * 2) throw noSpace;
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const row of db.prepare("SELECT workspace_root FROM projection_projects").iterate()) {
      const root = String(row.workspace_root);
      const rel = NodePath.relative(
        NodeFS.existsSync(root) ? NodeFS.realpathSync(root) : root,
        folder,
      );
      if (
        !rel ||
        (!rel.startsWith(".." + NodePath.sep) && rel !== ".." && !NodePath.isAbsolute(rel))
      )
        throw new BackupError({
          message:
            "This backup would be inside a registered project. Move the Anduril home outside the project first.",
        });
    }
  } finally {
    db.close();
  }
  if (!NodeFS.existsSync(folder)) NodeFS.mkdirSync(folder, { mode: 0o700 });
  const stat = NodeFS.lstatSync(folder);
  if (!privateDirectory(stat, windows))
    throw new BackupError({
      message: `The backups folder must be private. Restrict access to ${folder} to your account.`,
    });
  const ignore = storagePath(folder, ".gitignore");
  if (!NodeFS.existsSync(ignore)) NodeFS.writeFileSync(ignore, "*\n", { mode: 0o600, flag: "wx" });
  else if (NodeFS.readFileSync(ignore, "utf8").trim() !== "*")
    throw new BackupError({ message: `Protect the backup files by putting only * in ${ignore}.` });
  return folder;
}

export const changed = new BackupError({
  message: "Files changed during the backup. Wait for changes to finish and try again.",
});
export const busy = new BackupError({
  message: "A backup is already running. Wait for it to finish.",
});
export const noSpace = new BackupError({
  message: "There is not enough space. Free space on the server and try again.",
});
const snapshot = Effect.fn("PortableBackup.snapshot")(
  function* (base: string, managed: boolean) {
    const state = NodePath.join(base, "userdata");
    const dbPath = NodePath.join(state, "statev2.sqlite");
    const windows = yield* HostProcess.isWindows;
    const parent = yield* attempt(
      () => privateFolder(base, dbPath, managed, windows),
      storageError,
    );
    const inspect = () => inspectInputs(state, [...files, vault], parent);
    const before = yield* attempt(inspect, storageError);
    if (!before.enough) return yield* noSpace;
    const tmp = yield* Effect.acquireRelease(
      attempt(() => startStage(base, parent, managed), storageError),
      () => Effect.sync(() => cleanStage(base)),
    );
    const dir = NodePath.join(tmp, "bundle");
    const repositoryWarnings: ReturnType<typeof recordRepositories> = [];
    const config: Record<string, string> = { version: packageJson.version, format: "offline-1" };
    const saved = yield* attempt(() => {
      const names = [];
      for (const name of files) {
        const source = storagePath(state, name);
        config[name] = "absent";
        if (!NodeFS.existsSync(source)) continue;
        config[name] = copyPrivate(source, NodePath.join(tmp, name));
        names.push(name);
      }
      return names;
    });
    const creator = yield* Creator.BackupBundleCreator;
    const { manifest } = yield* creator.createBundle({
      dbPath,
      bundleDir: dir,
      prepareSnapshot: (file) => {
        sanitize(file);
        const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
        try {
          if (
            hasTable(db, "factory_plugin_project_bindings") &&
            hasTable(db, "projection_projects")
          )
            repositoryWarnings.push(...recordRepositories(db, config));
          if (usesExternalQueue(db)) config.queue = "external";
          const names = referencedAttachments(db, state);
          if (names.size) NodeFS.mkdirSync(NodePath.join(dir, "attachments"), { mode: 0o700 });
          for (const [id, paths] of names) {
            if (!paths.length) config["missing:" + id] = "absent";
            for (const name of paths) {
              try {
                config[name] = copyPrivate(storagePath(state, name), storagePath(dir, name));
              } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
                  throw error;
                if (name === paths[0]) {
                  config["missing:" + id] = "absent";
                  break;
                }
              }
            }
          }
        } finally {
          db.close();
        }
      },
      checkpointsDir: NodePath.join(state, "factory/checkpoints"),
      evidenceDir: NodePath.join(state, "factory/evidence"),
      snapshotsDir: NodePath.join(state, "factory/snapshots"),
      deploymentConfig: config,
      vaultPath: yield* attempt(() => storagePath(state, vault)),
    });
    yield* attempt(() => {
      for (const name of saved)
        NodeFS.renameSync(NodePath.join(tmp, name), NodePath.join(dir, name));
    });
    const after = yield* attempt(inspect, storageError);
    if (
      before.versions.size !== after.versions.size ||
      [...before.versions].some(([path, version]) => after.versions.get(path) !== version)
    )
      return yield* changed;
    if (managed && Object.keys(config).some((key) => key.startsWith("missing:")))
      return yield* incomplete;
    yield* checkHome(dir);
    return yield* Effect.tryPromise({
      try: async () => {
        const file = NodePath.join(tmp, "backup.tar.gz");
        await Tar.create(
          {
            maxReadSize: 256 * 1024,
            file,
            cwd: dir,
            strict: true,
            gzip: true,
            portable: true,
            mode: 0o600,
          },
          [
            "manifest.json",
            "db.sqlite",
            "config.json",
            ...saved,
            ...Object.keys(config).filter((name) => attachmentName.test(name)),
            ...(manifest.vaultFile ? [vault] : []),
            ...manifest.blobs.map((blob) => "blobs/" + blob.sha256),
          ],
        );
        const output = NodePath.join(parent, manifest.backupId + ".tar.gz");
        const digest = managed ? sha256File(file) : "";
        if (managed) await Tar.list({ file, strict: true, gzip: true });
        NodeFS.linkSync(file, output);
        return {
          file: output,
          digest,
          repositoryWarnings,
          externalQueue: config.queue === "external",
          missingAttachments: Object.keys(config).filter((key) => key.startsWith("missing:"))
            .length,
        };
      },
      catch: () => storageError,
    });
  },
  Effect.provide(Creator.layer),
  Effect.scoped,
);

export const backupHome = Effect.fn("PortableBackup.backupHome")(function* (
  base: string,
  keep?: number,
) {
  const managed = keep !== undefined;
  if (!NodeFS.existsSync(base)) return yield* snapshot(base, managed);
  const lock = yield* Effect.acquireRelease(
    attempt(() => lockBackup(base), storageError),
    (db) => Effect.sync(() => db?.close()),
  );
  if (!lock) return yield* busy;
  const result = yield* snapshot(base, managed).pipe(
    Effect.retry({ times: 2, while: (error) => error === changed }),
  );
  if (keep !== undefined) {
    const windows = yield* HostProcess.isWindows;
    const pruneWarning = yield* attempt(
      () =>
        recordBackup(
          base,
          result.file,
          keep,
          result.digest,
          result.repositoryWarnings.map(({ title }) => title),
          result.externalQueue,
          windows,
        ),
      storageError,
    );
    return { ...result, pruneWarning };
  }
  return { ...result, pruneWarning: false };
}, Effect.scoped);

export const restoreHome = Effect.fn("PortableBackup.restoreHome")(function* (
  file: string,
  base: string,
) {
  yield* attempt(() => {
    if (!NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile())
      throw new BackupError({ message: `No backup file found at ${file}.` });
  }, storageError);
  const target = NodePath.resolve(base);
  const occupied = new BackupError({
    message: "Choose a new or empty Anduril home. Existing data cannot be replaced.",
  });
  const empty = () => {
    const stat = NodeFS.lstatSync(target, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || NodeFS.readdirSync(target).length)) throw occupied;
  };
  yield* attempt(empty, occupied);
  const tmp = yield* stage(NodePath.dirname(target));
  const home = NodePath.join(tmp, "home");
  // Even older servers must fail to open SQLite before any runtime or recovery writer can start.
  const dir = NodePath.join(home, "userdata", "statev2.sqlite");
  yield* Effect.tryPromise({
    try: async () => {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const seen = new Set<string>();
      let refused = false;
      await Tar.extract({
        maxReadSize: 32 * 1024,
        file,
        cwd: dir,
        strict: true,
        preserveOwner: false,
        keep: true,
        filter: (name, entry) => {
          if (
            !("type" in entry) ||
            entry.type !== "File" ||
            seen.has(name) ||
            !(
              [...files, vault, "manifest.json", "config.json", "db.sqlite"].includes(name) ||
              attachmentName.test(name) ||
              /^blobs\/[0-9a-f]{64}$/.test(name)
            )
          ) {
            refused = true;
            return false;
          }
          seen.add(name);
          return true;
        },
      });
      if (refused) throw invalid;
      for (const name of seen) NodeFS.chmodSync(storagePath(dir, name), 0o600);
    },
    catch: (cause) => classify(cause),
  });
  const manifest = yield* checkHome(dir);
  yield* attempt(() => {
    empty();
    if (NodeFS.existsSync(target)) NodeFS.rmdirSync(target);
    NodeFS.renameSync(home, target);
  }, occupied);
  return manifest.blobs.length;
}, Effect.scoped);

export function usesExternalQueue(db: NodeSqlite.DatabaseSync) {
  return (
    hasTable(db, "factory_queue_authority") &&
    (db.prepare("SELECT external FROM factory_queue_authority WHERE id=1").get()?.external ?? 0) !==
      0
  );
}

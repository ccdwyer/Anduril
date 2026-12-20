// oxlint-disable effecttsgo/node-builtin-import -- Private staging, SQLite snapshot sanitization and atomic directory publication.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tar from "tar";
import packageJson from "../../../../package.json" with { type: "json" };
import { LATEST_EXECUTION_MIGRATION_ID } from "../../execution/ExecutionMigrations.ts";
import { makeEncryptedFileSecretBackend } from "../../org/credentials/CredentialVaultManager.ts";
import * as Creator from "./BackupBundleCreator.ts";
import * as Restore from "./RestoreVerifier.ts";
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
const files = [
  "settings.json",
  "keybindings.json",
  "factory-vault.key",
  "factory-vault-fingerprint.key",
  "factory-audit-hmac.key",
  "factory-audit-anchor.json",
];
const vault = "factory-vault.enc.json";
const digest = (file: string) => NodeCrypto.hash("sha256", NodeFS.readFileSync(file));
class BackupError extends Schema.TaggedError<BackupError>()("PortableBackupError", {
  message: Schema.String,
}) {}
const invalid = new BackupError({
  message:
    "This backup is incomplete, damaged or from a different version. Use a complete backup with the same version of Anduril.",
});
const attempt = <A>(tryIt: () => A, error = invalid) =>
  Effect.try({ try: tryIt, catch: () => error });
const stage = (parent: string) =>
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
    for (const table of accessTables) db.exec(`DELETE FROM ${table}`);
    db.exec("COMMIT; VACUUM");
  } finally {
    db.close();
  }
}

function inspectDatabase(file: string) {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    if (
      db.prepare("SELECT MAX(migration_id) AS id FROM factory_execution_sql_migrations").get()
        ?.id !== LATEST_EXECUTION_MIGRATION_ID
    )
      throw invalid;
    for (const table of accessTables)
      if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw invalid;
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

const decodeConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const checkHome = Effect.fn("PortableBackup.checkHome")(function* (dir: string) {
  const verifier = yield* Restore.RestoreVerifier;
  const { manifest } = yield* verifier.verifyBundle(dir);
  const keys = yield* attempt(() => {
    const config = decodeConfig(NodeFS.readFileSync(storagePath(dir, "config.json"), "utf8"));
    if (config.version !== packageJson.version || config.format !== "offline-1") throw invalid;
    for (const name of files) {
      const path = storagePath(dir, name);
      if ((NodeFS.existsSync(path) ? digest(path) : "absent") !== config[name]) throw invalid;
    }
    if (Boolean(manifest.vaultFile) !== NodeFS.existsSync(storagePath(dir, vault))) throw invalid;
    return inspectDatabase(storagePath(dir, "db.sqlite"));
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

function privateFolder(base: string, dbPath: string) {
  const parent = NodeFS.realpathSync(base);
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const row of db.prepare("SELECT workspace_root FROM projection_projects").iterate()) {
      const root = String(row.workspace_root);
      const rel = NodePath.relative(
        NodeFS.existsSync(root) ? NodeFS.realpathSync(root) : root,
        parent,
      );
      if (
        !rel ||
        (!rel.startsWith(".." + NodePath.sep) && rel !== ".." && !NodePath.isAbsolute(rel))
      )
        throw invalid;
    }
  } finally {
    db.close();
  }
  for (let dir = parent; ; dir = NodePath.dirname(dir)) {
    if (NodeFS.existsSync(NodePath.join(dir, ".git"))) throw invalid;
    if (NodePath.dirname(dir) === dir) break;
  }
  const folder = NodePath.join(parent, "backups");
  if (NodeFS.existsSync(NodePath.join(folder, ".git"))) throw invalid;
  if (!NodeFS.existsSync(folder)) NodeFS.mkdirSync(folder, { mode: 0o700 });
  const stat = NodeFS.lstatSync(folder);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw invalid;
  return folder;
}

export const backupHome = Effect.fn("PortableBackup.backupHome")(
  function* (base: string) {
    const state = NodePath.join(base, "userdata");
    const dbPath = NodePath.join(state, "statev2.sqlite");
    const parent = yield* attempt(
      () => privateFolder(base, dbPath),
      new BackupError({
        message: "Choose an Anduril home outside project folders with a private backups folder.",
      }),
    );
    const tmp = yield* stage(parent);
    const dir = NodePath.join(tmp, "bundle");
    const config: Record<string, string> = { version: packageJson.version, format: "offline-1" };
    const saved = yield* attempt(() => {
      const names = [];
      for (const name of files) {
        const source = storagePath(state, name);
        config[name] = "absent";
        if (!NodeFS.existsSync(source)) continue;
        const bytes = NodeFS.readFileSync(source);
        NodeFS.writeFileSync(NodePath.join(tmp, name), bytes, { flag: "wx", mode: 0o600 });
        config[name] = NodeCrypto.hash("sha256", bytes);
        names.push(name);
      }
      return names;
    });
    const creator = yield* Creator.BackupBundleCreator;
    const { manifest } = yield* creator.createBundle({
      dbPath,
      bundleDir: dir,
      prepareSnapshot: sanitize,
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
    yield* checkHome(dir);
    return yield* attempt(
      () => {
        const file = NodePath.join(tmp, "backup.tar.gz");
        Tar.create(
          { sync: true, file, cwd: dir, strict: true, gzip: true, portable: true, mode: 0o600 },
          [
            "manifest.json",
            "db.sqlite",
            "config.json",
            ...saved,
            ...(manifest.vaultFile ? [vault] : []),
            ...manifest.blobs.map((blob) => "blobs/" + blob.sha256),
          ],
        );
        const output = NodePath.join(parent, manifest.backupId + ".tar.gz");
        NodeFS.linkSync(file, output);
        return output;
      },
      new BackupError({
        message: "Could not save the backup. Check free space and folder permissions.",
      }),
    );
  },
  Effect.provide(Creator.layer),
  Effect.scoped,
);

export const restoreHome = Effect.fn("PortableBackup.restoreHome")(function* (
  file: string,
  base: string,
) {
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
  yield* attempt(() => {
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const seen = new Set<string>();
    let refused = false;
    Tar.extract({
      sync: true,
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
  });
  const manifest = yield* checkHome(dir);
  yield* attempt(() => {
    empty();
    NodeFS.renameSync(home, target);
  }, occupied);
  return manifest.blobs.length;
}, Effect.scoped);

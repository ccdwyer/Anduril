// oxlint-disable effecttsgo/node-builtin-import -- Private filesystem staging and a process-scoped SQLite lock independent of the live database.
import { BackupStatus } from "@t3tools/contracts/computerSetup";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import { sha256File } from "./BackupFiles.ts";
import { storagePath } from "./StoragePath.ts";

export const Preferences = Schema.Struct({
  daily: Schema.Boolean,
  dismissed: Schema.Boolean,
  keep: BackupStatus.fields.keep,
  attempted: Schema.Number,
  running: Schema.Boolean,
  failure: BackupStatus.fields.failure,
  notice: BackupStatus.fields.notice,
  notify: Schema.Boolean,
});
export type Preferences = typeof Preferences.Type;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Preferences));
export const settingsFile = (base: string) => storagePath(base, ".backup-settings.json");
export const loadSettings = (base: string) =>
  decode(NodeFS.readFileSync(settingsFile(base), "utf8"));
export const privateDirectory = (stat: NodeFS.Stats, windows: boolean) =>
  stat.isDirectory() && (windows || !(stat.mode & 0o077));

export const backupFolder = (base: string) => NodeFS.realpathSync(base) + "-backups";

export function lockBackup(base: string) {
  const db = new NodeSqlite.DatabaseSync(storagePath(base, ".backup-lock.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if (error instanceof Error && "errcode" in error && error.errcode === 5) return null;
    throw error;
  }
}

export function savePrivate(file: string, data: unknown) {
  const tmp = file + "." + NodeCrypto.randomUUID();
  try {
    NodeFS.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx", flush: true });
    NodeFS.renameSync(tmp, file);
  } finally {
    NodeFS.rmSync(tmp, { force: true });
  }
}

const identity = (stat: NodeFS.Stats) => [stat.dev, stat.ino].join("/");
const Stage = Schema.Struct({
  name: Schema.String,
  parent: Schema.String,
  managed: Schema.Boolean,
});
const decodeStage = Schema.decodeUnknownSync(Schema.fromJsonString(Stage));

// Only the holder of the independent lock may clean up an interrupted copy.
export function cleanStage(base: string) {
  const marker = storagePath(base, ".backup-stage");
  if (!NodeFS.existsSync(marker)) return;
  try {
    const record = decodeStage(NodeFS.readFileSync(marker, "utf8"));
    const parent = record.managed ? backupFolder(base) : NodePath.join(base, "backups");
    if (
      !/^\.stage-[a-f0-9-]{36}$/.test(record.name) ||
      identity(NodeFS.lstatSync(parent)) !== record.parent
    )
      throw new Error("Backup folder changed");
    NodeFS.rmSync(NodePath.join(parent, record.name), { recursive: true, force: true });
    NodeFS.unlinkSync(marker);
  } catch (error) {
    NodeFS.renameSync(marker, marker + ".invalid-" + NodeCrypto.randomUUID());
    throw error;
  }
}

export function startStage(base: string, parent: string, managed: boolean) {
  cleanStage(base);
  const name = ".stage-" + NodeCrypto.randomUUID();
  savePrivate(storagePath(base, ".backup-stage"), {
    name,
    parent: identity(NodeFS.lstatSync(parent)),
    managed,
  });
  const dir = NodePath.join(parent, name);
  NodeFS.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

const RecordSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^bkp-\d+-[a-f0-9]{8}$/)),
  size: Schema.Number,
  identity: Schema.String,
  digest: Schema.String,
  at: Schema.Number,
  localCode: Schema.Array(Schema.String),
  externalQueue: Schema.Boolean,
});
const isEntry = Schema.is(RecordSchema);
const decodeList = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      folder: Schema.String,
      records: Schema.Array(RecordSchema),
    }),
  ),
);
type Entry = typeof RecordSchema.Type;

function archives(base: string, windows: boolean) {
  const file = storagePath(base, ".backup-files.json");
  const folder = backupFolder(base);
  const stat = NodeFS.lstatSync(folder, { throwIfNoEntry: false });
  const key = stat && privateDirectory(stat, windows) ? identity(stat) : null;
  const list = NodeFS.existsSync(file) ? decodeList(NodeFS.readFileSync(file, "utf8")) : null;
  const path = (entry: Entry) => NodePath.join(folder, entry.id + ".tar.gz");
  const known =
    list && key === list.folder
      ? list.records.filter((entry) => {
          const info = NodeFS.lstatSync(path(entry), { throwIfNoEntry: false });
          return (
            info?.isFile() &&
            info.size === entry.size &&
            identity(info) + "/" + info.mtimeMs === entry.identity
          );
        })
      : [];
  const missing = list
    ? known.length !== list.records.length
    : !!key && NodeFS.readdirSync(folder).some((name) => name.endsWith(".tar.gz"));
  return { file, key, known, path, missing };
}

export function latestBackup(base: string, windows = false) {
  const { known, path, missing } = archives(base, windows);
  const first = known[0];
  return {
    missing,
    latest: first
      ? {
          at: first.at,
          localCode: first.localCode,
          externalQueue: first.externalQueue,
          file: path(first),
        }
      : null,
  };
}

export function recordBackup(
  base: string,
  file: string,
  keep: number,
  digest: string,
  localCode: readonly string[],
  externalQueue: boolean,
  windows: boolean,
) {
  const list = archives(base, windows);
  const info = NodeFS.lstatSync(file);
  const entry = {
    id: NodePath.basename(file, ".tar.gz"),
    size: info.size,
    identity: identity(info) + "/" + info.mtimeMs,
    digest,
    at: info.mtimeMs,
    localCode,
    externalQueue,
  };
  if (!list.key || list.path(entry) !== file || !isEntry(entry)) throw new Error("Invalid backup");
  for (const path of windows ? [file] : [file, backupFolder(base)]) {
    const fd = NodeFS.openSync(path, windows ? "r+" : "r");
    try {
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
  }
  if (NodeFS.statSync(file).size !== entry.size || sha256File(file) !== entry.digest)
    throw new Error("Backup changed");
  const records = [entry, ...list.known];
  const save = () => savePrivate(list.file, { folder: list.key, records });
  save();
  if (list.missing) return false;
  try {
    const limit = NodeFS.existsSync(settingsFile(base)) ? loadSettings(base).keep : keep;
    for (const old of records.slice(limit).reverse()) {
      if (sha256File(list.path(old)) !== old.digest || !NodeFS.existsSync(file)) return true;
      NodeFS.unlinkSync(list.path(old));
      records.pop();
      save();
    }
    return false;
  } catch {
    return true;
  }
}

export function inspectInputs(state: string, files: readonly string[], folder: string) {
  const versions = new Map<string, string>();
  let size = 0;
  function scan(path: string, watch: boolean) {
    const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const name of NodeFS.readdirSync(path)) scan(NodePath.join(path, name), watch);
    } else if (stat.isFile()) {
      size += Math.max(4096, stat.size);
      if (watch)
        versions.set(path, [identity(stat), stat.size, stat.ctimeMs, stat.mtimeMs].join("/"));
    }
  }
  for (const name of [...files, "attachments"]) scan(NodePath.join(state, name), true);
  // Creator and checkHome compare every copied proof below with its digest in the SQLite snapshot.
  for (const name of [
    "statev2.sqlite",
    "statev2.sqlite-wal",
    "factory/evidence",
    "factory/checkpoints",
    "factory/snapshots",
  ])
    scan(NodePath.join(state, name), false);
  const disk = NodeFS.statfsSync(folder);
  return { enough: disk.bavail * disk.bsize > size * 3 + 128 * 1024 * 1024, versions };
}

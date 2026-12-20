// oxlint-disable effecttsgo/node-builtin-import -- Private filesystem staging and a process-scoped SQLite lock independent of the live database.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import { sha256File } from "./BackupFiles.ts";
import { storagePath } from "./StoragePath.ts";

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

const identity = (stat: NodeFS.Stats) => [stat.dev, stat.ino, stat.birthtimeMs].join("/");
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
  const record = decodeStage(NodeFS.readFileSync(marker, "utf8"));
  const parent = record.managed ? backupFolder(base) : NodePath.join(base, "backups");
  if (
    !/^\.stage-[a-f0-9-]{36}$/.test(record.name) ||
    identity(NodeFS.lstatSync(parent)) !== record.parent
  )
    throw new Error("Backup folder changed");
  NodeFS.rmSync(NodePath.join(parent, record.name), { recursive: true, force: true });
  NodeFS.unlinkSync(marker);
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

function archives(base: string) {
  const file = storagePath(base, ".backup-files.json");
  const folder = backupFolder(base);
  const stat = NodeFS.lstatSync(folder, { throwIfNoEntry: false });
  const key = stat?.isDirectory() && !(stat.mode & 0o077) ? identity(stat) : null;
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

export function latestBackup(base: string) {
  const { known, path, missing } = archives(base);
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
  localCode: readonly string[],
  externalQueue: boolean,
) {
  const list = archives(base);
  const info = NodeFS.lstatSync(file);
  const entry = {
    id: NodePath.basename(file, ".tar.gz"),
    size: info.size,
    identity: identity(info) + "/" + info.mtimeMs,
    digest: sha256File(file),
    at: info.mtimeMs,
    localCode,
    externalQueue,
  };
  if (!list.key || list.path(entry) !== file || !isEntry(entry)) throw new Error("Invalid backup");
  const records = [entry, ...list.known];
  const save = () => savePrivate(list.file, { folder: list.key, records });
  save();
  if (list.missing) return;
  for (const old of records.slice(keep).reverse()) {
    if (sha256File(list.path(old)) !== old.digest || !NodeFS.existsSync(file)) break;
    NodeFS.unlinkSync(list.path(old));
    records.pop();
  }
  save();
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

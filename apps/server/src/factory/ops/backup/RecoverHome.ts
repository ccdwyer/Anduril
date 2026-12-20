// oxlint-disable effecttsgo/node-builtin-import -- Offline SQLite conversion and directory publication.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { runMigrations } from "../../../persistence/Migrations.ts";
import { WORKER_SIGNING_KEY_FILENAME } from "../../fleet/registry/WorkerRegistry.ts";
import { discoverReferencedBlobsAndPins } from "./BackupBundleCreator.ts";
import { attachmentName } from "./BackupAttachments.ts";
import { copyPrivate } from "./BackupFiles.ts";
import { attempt, BackupError, checkHome, files, stage, vault } from "./PortableBackup.ts";
import { pauseRestoredState } from "./RecoveryState.ts";
import { storagePath } from "./StoragePath.ts";

const failed = new BackupError({
  message:
    "Recovery could not finish. The factory is still on hold. Check free space and permissions, then try again.",
});
const occupied = new BackupError({
  message: "Choose a restored home that is still on hold. Existing data cannot be replaced.",
});
const database = "statev2.sqlite";
const holding = "recovery-hold";

function locate(base: string) {
  const target = NodePath.join(base, "userdata");
  const parked = NodePath.join(base, holding);
  const source = NodeFS.existsSync(parked) ? parked : target;
  if (
    (source === parked && NodeFS.existsSync(target)) ||
    !NodeFS.lstatSync(source).isDirectory() ||
    NodeFS.readdirSync(source).length !== 1
  )
    throw occupied;
  const bundle = NodePath.join(source, database);
  const stat = NodeFS.lstatSync(bundle);
  if (!stat.isDirectory()) throw occupied;
  return { target, parked, source, bundle, stat };
}

function unpack(dir: string, state: string) {
  const dbPath = NodePath.join(state, database);
  const { blobSources, snapshotRelPaths, checkpoints } = discoverReferencedBlobsAndPins(
    storagePath(dir, "db.sqlite"),
    [],
    [],
  );
  NodeFS.mkdirSync(state, { mode: 0o700 });
  for (const name of [...files, vault, "db.sqlite"]) {
    const file = storagePath(dir, name);
    if (NodeFS.existsSync(file))
      NodeFS.renameSync(file, name === "db.sqlite" ? dbPath : storagePath(state, name));
  }
  const attachments = NodePath.join(dir, "attachments");
  if (NodeFS.existsSync(attachments)) {
    NodeFS.mkdirSync(NodePath.join(state, "attachments"), { mode: 0o700 });
    for (const name of NodeFS.readdirSync(attachments)) {
      const relative = "attachments/" + name;
      if (!attachmentName.test(relative)) throw failed;
      NodeFS.renameSync(storagePath(dir, relative), storagePath(state, relative));
    }
  }

  for (const [sha, source] of blobSources) {
    const copy = (relative: string) => {
      const to = storagePath(state, "factory/" + relative);
      NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true, mode: 0o700 });
      if (copyPrivate(storagePath(dir, "blobs/" + sha), to) !== sha) throw failed;
    };
    if (source === "artifact") copy("evidence/" + sha);
    if (source === "checkpoint" || checkpoints.has(sha)) copy("checkpoints/" + sha + ".patch");
    const paths = snapshotRelPaths.get(sha);
    for (const path of new Set(paths?.length ? paths : paths ? [sha + ".png"] : [])) {
      if (![sha, sha + ".png"].includes(NodePath.basename(path))) throw failed;
      copy("snapshots/" + path);
    }
  }
}

export const recoverHome = Effect.fn("PortableBackup.recoverHome")(function* (base: string) {
  const home = yield* attempt(() => locate(base), occupied);
  const tmp = yield* stage(base);
  const dir = NodePath.join(tmp, "bundle");
  const state = NodePath.join(tmp, "userdata");
  const path = NodePath.join(state, database);
  yield* attempt(
    () =>
      NodeFS.cpSync(home.bundle, dir, {
        recursive: true,
        filter: (file) => {
          const stat = NodeFS.lstatSync(file);
          if (!stat.isDirectory() && !stat.isFile()) throw failed;
          return true;
        },
      }),
    failed,
  );
  yield* checkHome(dir);
  yield* attempt(() => unpack(dir, state), failed);
  yield* runMigrations().pipe(
    Effect.provide(
      Layer.merge(
        NodeSqliteClient.layer({ filename: path }),
        Logger.layer([], { mergeWithExisting: false }),
      ),
    ),
    Effect.mapError(() => failed),
  );
  const now = yield* Clock.currentTimeMillis;
  yield* attempt(() => {
    const db = new NodeSqlite.DatabaseSync(path);
    try {
      pauseRestoredState(
        db,
        now,
        NodePath.join(base, "unconnected") + NodePath.sep,
        NodeCrypto.randomBytes(24).toString("hex"),
      );
      if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw failed;
    } finally {
      db.close();
    }
    NodeFS.writeFileSync(
      NodePath.join(state, WORKER_SIGNING_KEY_FILENAME),
      NodeCrypto.randomBytes(32).toString("hex") + "\n",
      { flag: "wx", mode: 0o600 },
    );
    const current = locate(base);
    if (
      current.stat.ino !== home.stat.ino ||
      current.stat.dev !== home.stat.dev ||
      current.source !== home.source
    )
      throw occupied;
    // A crash between renames leaves the original bundle at the retry location.
    if (home.source !== home.parked) NodeFS.renameSync(home.source, home.parked);
    NodeFS.renameSync(state, home.target);
  }, failed);
}, Effect.scoped);

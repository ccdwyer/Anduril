// oxlint-disable effecttsgo/node-builtin-import -- Exercise offline recovery against a disposable migrated SQLite home.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { runMigrations } from "../../../persistence/Migrations.ts";
export const fixture = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-recovery-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const state = NodePath.join(root, "userdata");
  NodeFS.mkdirSync(state);
  const path = NodePath.join(state, "statev2.sqlite");
  yield* runMigrations().pipe(
    Effect.provide(
      Layer.merge(
        NodeSqliteClient.layer({ filename: path }),
        Logger.layer([], { mergeWithExisting: false }),
      ),
    ),
  );
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(path)),
    (db) => Effect.sync(() => db.close()),
  );
  return { root, db, target: NodePath.join(root, "new") };
});

// @effect-diagnostics nodeBuiltinImport:off -- File-backed SQLite upgrade & rollback tests in isolated tmp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  CrashSafeUpgradeRunner,
  layer as upgradeRunnerLayer,
  sidecarJournalPathForDb,
} from "./CrashSafeUpgradeRunner.ts";

const makeTempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-e9-test-"));

const seedPopulatedDb = (dbPath: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE factory_requests (
        request_id TEXT PRIMARY KEY NOT NULL,
        intent_revision INTEGER NOT NULL,
        last_seq INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE factory_steering_holds (
        hold_id TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL,
        active INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE factory_steering_effects (
        effect_key TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL,
        state TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    db.exec(`
      INSERT INTO factory_requests VALUES ('req-1', 2, 14), ('req-2', 1, 7);
      INSERT INTO factory_steering_holds VALUES ('hold-1', 'req-1', 1);
      INSERT INTO factory_steering_effects VALUES ('eff-1', 'req-1', 'claimed');
    `);
  } finally {
    db.close();
  }
};

describe("CrashSafeUpgradeRunner", () => {
  it.effect(
    "creates pre-upgrade VACUUM INTO checkpoint, commits clean upgrade, and rolls back automatically on step failure",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(makeTempDir),
        (tmpDir) =>
          Effect.gen(function* () {
            const runner = yield* CrashSafeUpgradeRunner;
            const dbPath = NodePath.join(tmpDir, "coordinator.sqlite");
            const checkpointDir = NodePath.join(tmpDir, "checkpoints");
            seedPopulatedDb(dbPath);

            // 1. Failing upgrade at step 2 -> automatically rolls back step 1 & preserves all seeded rows
            const failedExit = yield* Effect.exit(
              runner.runUpgrade({
                dbPath,
                checkpointDir,
                fromVersion: "1.0.0",
                toVersion: "1.1.0",
                upgradeId: "upg-fail-test",
                steps: [
                  {
                    id: "step-1-add-table",
                    apply: (db) => {
                      db.exec("CREATE TABLE factory_temp_upgrade_table (id TEXT PRIMARY KEY)");
                    },
                  },
                  {
                    id: "step-2-boom",
                    apply: () => {
                      throw new Error("Simulated migration error");
                    },
                  },
                ],
              }),
            );
            assert.isTrue(Exit.isFailure(failedExit));

            // Verify step-1 table was rolled back and journal recorded 'rolled_back'
            const dbAfterRollback = new NodeSqlite.DatabaseSync(dbPath);
            try {
              const tempTable = dbAfterRollback
                .prepare(
                  "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_temp_upgrade_table'",
                )
                .get();
              assert.isUndefined(tempTable);

              const reqCount = (
                dbAfterRollback.prepare("SELECT COUNT(*) AS c FROM factory_requests").get() as {
                  readonly c: number;
                }
              ).c;
              assert.strictEqual(reqCount, 2);

              const journalRow = dbAfterRollback
                .prepare("SELECT state FROM factory_upgrade_journal WHERE upgrade_id = ?")
                .get("upg-fail-test") as { readonly state: string } | undefined;
              assert.strictEqual(journalRow?.state, "rolled_back");
            } finally {
              dbAfterRollback.close();
            }

            // 2. Clean upgrade -> commits cleanly
            const ok = yield* runner.runUpgrade({
              dbPath,
              checkpointDir,
              fromVersion: "1.0.0",
              toVersion: "1.1.0",
              upgradeId: "upg-ok-test",
              steps: [
                {
                  id: "step-1-add-feature-table",
                  apply: (db) => {
                    db.exec(
                      "CREATE TABLE factory_v11_metadata (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
                    );
                    db.exec("INSERT INTO factory_v11_metadata VALUES ('schema', '1.1.0')");
                  },
                },
              ],
            });
            assert.strictEqual(ok.state, "committed");
            assert.isTrue(ok.integrityOk);
            assert.deepStrictEqual(ok.appliedSteps, ["step-1-add-feature-table"]);
            assert.isTrue(NodeFS.existsSync(ok.checkpointPath));
            assert.isTrue(NodeFS.existsSync(sidecarJournalPathForDb(dbPath)));

            // 3. No incomplete upgrade left -> recoverInterrupted is a no-op
            const noOpRecovery = yield* runner.recoverInterrupted(dbPath);
            assert.isFalse(noOpRecovery.recovered);

            // 4. S3-22: Simulate crash between DB journal 'committed' and stale sidecar 'migrating' -> MUST stay committed, never roll back!
            const sidecarPath = sidecarJournalPathForDb(dbPath);
            const committedSidecar = JSON.parse(NodeFS.readFileSync(sidecarPath, "utf8")) as Record<
              string,
              unknown
            >;
            NodeFS.writeFileSync(
              sidecarPath,
              JSON.stringify({ ...committedSidecar, state: "migrating" }),
              "utf8",
            );
            const reconciledRecovery = yield* runner.recoverInterrupted(dbPath);
            assert.isFalse(reconciledRecovery.recovered);

            const dbAfterReconcile = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
            try {
              const row = dbAfterReconcile
                .prepare("SELECT v FROM factory_v11_metadata WHERE k = 'schema'")
                .get() as { readonly v: string } | undefined;
              assert.strictEqual(row?.v, "1.1.0");
            } finally {
              dbAfterReconcile.close();
            }
          }).pipe(Effect.provide(upgradeRunnerLayer)),
        (tmpDir) => Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      ),
  );
});

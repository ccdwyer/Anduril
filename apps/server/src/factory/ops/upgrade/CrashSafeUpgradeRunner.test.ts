// oxlint-disable effecttsgo/node-builtin-import -- File-backed SQLite upgrade & rollback tests in isolated tmp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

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
  it.effect.each([
    "committed",
    "migrating",
    "newer committed",
    "missing",
    "stale pending",
    "unrelated",
    "two pending",
  ] as const)("checks the previous release before replaying an interrupted upgrade (%s)", (state) =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (path) =>
        Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const runner = yield* CrashSafeUpgradeRunner;
      const dbPath = NodePath.join(dir, "coordinator.sqlite");
      const checkpointDir = NodePath.join(dir, "checkpoints");
      seedPopulatedDb(dbPath);
      yield* runner.runUpgrade({
        dbPath,
        checkpointDir,
        fromVersion: "1",
        toVersion: "2",
        steps: [],
      });
      const sidecar = sidecarJournalPathForDb(dbPath);
      const previous = JSON.parse(NodeFS.readFileSync(sidecar, "utf8")) as Record<string, unknown>;
      const next = yield* runner.runUpgrade({
        dbPath,
        checkpointDir,
        fromVersion: "2",
        toVersion: "3",
        steps: [
          {
            id: "step",
            apply(db) {
              db.exec("UPDATE factory_requests SET last_seq = 99");
            },
          },
        ],
      });
      const olderPending = state !== "committed" && state !== "migrating";
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.prepare(
          "UPDATE factory_upgrade_journal SET state = 'migrating', completed_at_ms = NULL WHERE upgrade_id = ?",
        ).run(olderPending ? String(previous.upgradeId) : next.upgradeId);
        if (state === "unrelated")
          db.prepare("DELETE FROM factory_upgrade_journal WHERE upgrade_id = ?").run(
            String(previous.upgradeId),
          );
        if (state === "two pending")
          db.exec("UPDATE factory_upgrade_journal SET state = 'migrating', completed_at_ms = NULL");
      } finally {
        db.close();
      }
      if (olderPending) {
        if (state === "missing" || state === "two pending") NodeFS.unlinkSync(sidecar);
        if (state === "stale pending" || state === "unrelated")
          NodeFS.writeFileSync(
            sidecar,
            JSON.stringify({ ...previous, state: "migrating", completedAtMs: null }),
          );
        const held = yield* Effect.flip(runner.recoverInterrupted(dbPath));
        assert.strictEqual(held.reason, "incomplete_upgrade_present");
        const current = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          assert.strictEqual(
            current
              .prepare("SELECT last_seq FROM factory_requests WHERE request_id = 'req-1'")
              .get()?.last_seq,
            99,
          );
        } finally {
          current.close();
        }
        return;
      }
      NodeFS.writeFileSync(sidecar, JSON.stringify({ ...previous, state }));
      const result = yield* runner.recoverInterrupted(dbPath);
      assert.strictEqual(result.upgradeId, next.upgradeId);
      assert.strictEqual(result.finalState, "rolled_back");
      const restored = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.strictEqual(
          restored.prepare("SELECT last_seq FROM factory_requests WHERE request_id = 'req-1'").get()
            ?.last_seq,
          14,
        );
      } finally {
        restored.close();
      }
    }).pipe(Effect.provide(upgradeRunnerLayer)),
  );

  it.effect.each(["recover", "auto-recover"] as const)(
    "cannot roll back a live migration while an async step is awaiting work (%s)",
    (attempt) =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (path) =>
          Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
        );
        const runner = yield* CrashSafeUpgradeRunner;
        const dbPath = NodePath.join(dir, "coordinator.sqlite");
        seedPopulatedDb(dbPath);
        const input = {
          dbPath,
          checkpointDir: NodePath.join(dir, "checkpoints"),
          fromVersion: "1",
          toVersion: "2",
        };
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const first = yield* runner
          .runUpgrade({
            ...input,
            steps: [
              {
                id: "migrate",
                apply(db) {
                  db.exec("UPDATE factory_requests SET last_seq = 99 WHERE request_id = 'req-1'");
                  started.resolve();
                  return release.promise;
                },
              },
            ],
          })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => started.promise);
        const second =
          attempt === "recover"
            ? yield* Effect.result(runner.recoverInterrupted(dbPath))
            : yield* Effect.result(
                runner.runUpgrade({ ...input, steps: [], autoRecoverIncomplete: true }),
              );
        release.resolve();
        assert.strictEqual((yield* Fiber.join(first)).state, "committed");
        assert.strictEqual(second._tag, "Failure");
        if (second._tag === "Failure")
          assert.strictEqual(second.failure.reason, "incomplete_upgrade_present");
        assert.isFalse((yield* runner.recoverInterrupted(dbPath)).recovered);
        const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          assert.strictEqual(
            db.prepare("SELECT last_seq FROM factory_requests WHERE request_id = 'req-1'").get()
              ?.last_seq,
            99,
          );
        } finally {
          db.close();
        }
      }).pipe(Effect.provide(upgradeRunnerLayer)),
  );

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

            const sentinel = NodePath.join(tmpDir, "prior.checkpoint.sqlite");
            NodeFS.writeFileSync(sentinel, "keep");
            const unsafe = yield* Effect.flip(
              runner.runUpgrade({
                dbPath,
                checkpointDir,
                fromVersion: "1",
                toVersion: "2",
                upgradeId: "../prior",
                steps: [],
              }),
            );
            assert.strictEqual(unsafe.reason, "checkpoint_failed");
            assert.strictEqual(NodeFS.readFileSync(sentinel, "utf8"), "keep");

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
              dbAfterRollback.exec("INSERT INTO factory_requests VALUES ('after-rollback', 1, 1)");
            } finally {
              dbAfterRollback.close();
            }

            const sidecarPath = sidecarJournalPathForDb(dbPath);
            const rolledBack = JSON.parse(NodeFS.readFileSync(sidecarPath, "utf8")) as Record<
              string,
              unknown
            >;
            NodeFS.writeFileSync(
              sidecarPath,
              JSON.stringify({ ...rolledBack, state: "migrating", completedAtMs: null }),
            );
            const staleRecovery = yield* runner.recoverInterrupted(dbPath);
            const recoveredDb = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
            try {
              assert.isDefined(
                recoveredDb
                  .prepare("SELECT 1 FROM factory_requests WHERE request_id='after-rollback'")
                  .get(),
              );
              assert.isFalse(staleRecovery.recovered);
              assert.deepStrictEqual(
                JSON.parse(NodeFS.readFileSync(sidecarPath, "utf8")),
                rolledBack,
              );
            } finally {
              recoveredDb.close();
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

            const duplicate = yield* Effect.flip(
              runner.runUpgrade({
                dbPath,
                checkpointDir,
                fromVersion: "1",
                toVersion: "2",
                upgradeId: ok.upgradeId,
                steps: [],
              }),
            );
            assert.strictEqual(duplicate.reason, "checkpoint_failed");

            // 3. No incomplete upgrade left -> recoverInterrupted is a no-op
            const noOpRecovery = yield* runner.recoverInterrupted(dbPath);
            assert.isFalse(noOpRecovery.recovered);

            // 4. S3-22: Simulate crash between DB journal 'committed' and stale sidecar 'migrating' -> MUST stay committed, never roll back!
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

            const journalFailure = yield* Effect.flip(
              runner.runUpgrade({
                dbPath,
                checkpointDir,
                fromVersion: "1.1.0",
                toVersion: "1.2.0",
                steps: [
                  {
                    id: "upgrade-version",
                    apply(db) {
                      db.exec(`UPDATE factory_v11_metadata SET v='1.2.0';
                  CREATE TRIGGER refuse_commit BEFORE UPDATE ON factory_upgrade_journal
                  WHEN NEW.state='committed' BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END;`);
                    },
                  },
                ],
              }),
            );
            assert.strictEqual(journalFailure.reason, "io_error");
            const repair = new NodeSqlite.DatabaseSync(dbPath);
            try {
              assert.strictEqual(
                repair.prepare("SELECT v FROM factory_v11_metadata").get()?.v,
                "1.2.0",
              );
              repair.exec("DROP TRIGGER refuse_commit");
            } finally {
              repair.close();
            }
            assert.isFalse((yield* runner.recoverInterrupted(dbPath)).recovered);
            const repaired = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
            try {
              assert.strictEqual(
                repaired
                  .prepare("SELECT state FROM factory_upgrade_journal WHERE to_version='1.2.0'")
                  .get()?.state,
                "committed",
              );
            } finally {
              repaired.close();
            }
          }).pipe(Effect.provide(upgradeRunnerLayer)),
        (tmpDir) => Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      ),
  );
});

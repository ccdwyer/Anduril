// oxlint-disable effecttsgo/node-builtin-import -- End-to-end VACUUM INTO backup & missing/corrupted blob verification tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as storage from "./BackupStorage.ts";
import { sha256File } from "./BackupFiles.ts";
import * as Tar from "tar";
import { fixture as recoveryFixture } from "./RecoveryFixture.ts";
import { recoverHome } from "./RecoverHome.ts";
import { mayBackUp } from "./BackupHttp.ts";
import * as TestClock from "effect/testing/TestClock";
import { backupSchedule, due, readPreferences, workerResult } from "./BackupSchedule.ts";
import {
  backupFolder,
  latestBackup,
  lockBackup,
  savePrivate,
  startStage,
} from "./BackupStorage.ts";
import { AuthAdministrativeClientScopes } from "@t3tools/contracts/auth";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { BackupId } from "@t3tools/contracts/factoryCompliance";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import {
  makeFakeBlobStorageBackendPort,
  makeFakeReadOnlyRecoveryGuardPort,
} from "../fakes/FakeOpsPorts.ts";
import { ReadOnlyRecoveryGuardPort } from "./ReadOnlyRecoveryGuardPort.ts";
import { makeEncryptedFileSecretBackend } from "../../org/credentials/CredentialVaultManager.ts";
import { backupHome, restoreHome, accessTables } from "./PortableBackup.ts";
import {
  LATEST_EXECUTION_MIGRATION_ID,
  runFactoryExecutionMigrations,
} from "../../execution/ExecutionMigrations.ts";
import * as Upgrade from "../upgrade/CrashSafeUpgradeRunner.ts";
import * as Recovery from "./ReadOnlyRecoveryGuard.ts";
import { runComplianceMigrations } from "../audit/ComplianceMigrations.ts";
import {
  computeManifestDigest,
  BackupBundleCreator,
  layer as backupCreatorLayer,
} from "./BackupBundleCreator.ts";
import { layer as restoreVerifierLayer, RestoreVerifier } from "./RestoreVerifier.ts";

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const makeTempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-e10-test-"));

describe("BackupBundleCreator & RestoreVerifier", () => {
  const fixture = Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (dir) =>
      Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
    const state = NodePath.join(root, "userdata");
    const proof = Buffer.from("fake build proof");
    const hash = sha256Hex(proof);
    const evidence = NodePath.join(state, "factory/evidence", hash);
    NodeFS.mkdirSync(NodePath.dirname(evidence), { recursive: true });
    NodeFS.writeFileSync(evidence, proof);
    const key = NodeCrypto.randomBytes(32).toString("hex");
    const keyFile = NodePath.join(state, "factory-vault.key");
    NodeFS.writeFileSync(keyFile, key);
    NodeFS.writeFileSync(NodePath.join(state, "settings.json"), '{"enabled":true}');
    const vault = makeEncryptedFileSecretBackend({
      filePath: NodePath.join(state, "factory-vault.enc.json"),
      masterKeyHex: key,
    });
    yield* vault.putSecret("test", "fixture");
    const writer = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeSqlite.DatabaseSync(NodePath.join(state, "statev2.sqlite"))),
      (db) => Effect.sync(() => db.close()),
    );
    const target = NodePath.join(root, "empty");
    NodeFS.mkdirSync(target);
    writer.exec(`PRAGMA journal_mode=WAL;
          CREATE TABLE projection_projects(workspace_root TEXT);
          CREATE TABLE factory_execution_sql_migrations(migration_id INTEGER);
          INSERT INTO factory_execution_sql_migrations VALUES (${LATEST_EXECUTION_MIGRATION_ID});
          CREATE TABLE factory_evidence_artifacts(content_sha256 TEXT);
          INSERT INTO factory_evidence_artifacts VALUES ('${hash}');
          CREATE TABLE factory_org_credential_versions(backend_key TEXT, status TEXT, backend_kind TEXT);
          INSERT INTO factory_org_credential_versions VALUES ('test','active','encrypted_file');
          CREATE TABLE factory_checkpoints(uncommitted_diff_sha256 TEXT);
          INSERT INTO factory_checkpoints VALUES ('${sha256Hex(Buffer.from("patch"))}');
          CREATE TABLE builds(status TEXT);
          INSERT INTO builds VALUES ('waiting_approval'),('queued'),('completed');
`);
    for (const table of accessTables) {
      writer.exec(`CREATE TABLE ${table}(id TEXT); INSERT INTO ${table} VALUES ('old');`);
    }
    const patches = NodePath.join(state, "factory/checkpoints");
    NodeFS.mkdirSync(patches);
    const patch = sha256Hex(Buffer.from("patch"));
    NodeFS.writeFileSync(NodePath.join(patches, patch + ".patch"), "patch");
    return { root, state, writer, keyFile, target, hash, patch, evidence, proof };
  });

  it("accepts only exact worker tokens and respects platform directory permissions", () => {
    assert.strictEqual(workerResult("log\r\nok\r\n"), "ok");
    for (const output of ["ok extra", " ok", "ok\n\n", "ok\nunknown", "constructor", ""])
      assert.strictEqual(workerResult(output), "failed");
    const stat = NodeFS.statSync(NodeOS.tmpdir());
    stat.mode |= 0o077;
    assert.isTrue(storage.privateDirectory(stat, true));
    assert.isFalse(storage.privateDirectory(stat, false));
  });

  it.effect("recovers a stopped child, transient contention and invalid restart state", () =>
    Effect.gen(function* () {
      const { root } = yield* fixture;
      const folder = backupFolder(root);
      NodeFS.mkdirSync(folder, { mode: 0o700 });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
      );
      const file = storage.settingsFile(root);
      const marker = NodePath.join(root, ".backup-stage");
      const initial = readPreferences(root);
      let result = "interrupted";
      const run = yield* backupSchedule(root, true, () =>
        Effect.sync(() => {
          if (result === "interrupted") startStage(root, folder, true);
          return result;
        }),
      );
      const start = Effect.gen(function* () {
        yield* run({ action: "start" });
        yield* TestClock.adjust("1 second");
        return readPreferences(root);
      });
      assert.include((yield* start).failure?.message ?? "", "stopped");
      assert.deepEqual(NodeFS.readdirSync(folder), []);
      result = "busy";
      yield* run({ action: "alert" });
      const prior = readPreferences(root);
      assert.deepEqual(yield* start, prior);
      assert.isNull(yield* run({ action: "alert" }));
      const status = yield* run({ action: "status" });
      assert.isTrue(!!status && "notice" in status && !!status.notice?.includes("Another backup"));
      for (const problem of ["json", "replaced", "removed", "settings"]) {
        savePrivate(file, { ...initial, running: true });
        if (problem === "json") NodeFS.writeFileSync(marker, "{");
        else if (problem === "settings") NodeFS.writeFileSync(file, "{");
        else {
          startStage(root, folder, true);
          NodeFS.renameSync(folder, NodePath.join(root, problem));
          if (problem === "replaced") NodeFS.mkdirSync(folder, { mode: 0o700 });
        }
        yield* TestClock.adjust("1 minute");
        assert.isFalse(NodeFS.existsSync(marker));
        const state = readPreferences(root);
        assert.isFalse(state.running);
        assert.isFalse(state.daily);
        assert.include(state.failure?.message ?? "", "stopped");
        if (problem === "settings") assert.strictEqual(NodeFS.readFileSync(file, "utf8"), "{");
      }
      result = "saved";
      const saved = yield* start;
      assert.isNull(saved.failure);
      assert.include(saved.notice ?? "", "Older copies");
      assert.isNull(yield* run({ action: "alert" }));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("runs six hours past due even with a stuck build", () =>
    Effect.gen(function* () {
      const { root, state, writer } = yield* fixture;
      writer.exec(
        "CREATE TABLE factory_candidate_jobs(status TEXT); CREATE TABLE factory_project_checks(status TEXT); INSERT INTO factory_candidate_jobs VALUES ('pending')",
      );
      savePrivate(storage.settingsFile(root), {
        ...readPreferences(root),
        daily: true,
        attempted: 1,
      });
      yield* TestClock.setTime(30 * 3_600_000);
      let runs = 0;
      yield* Effect.gen(function* () {
        yield* backupSchedule(root, true, () =>
          Effect.sync(() => {
            runs++;
            return "ok";
          }),
        );
        yield* TestClock.adjust("1 second");
        assert.strictEqual(runs, 0);
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(runs, 1);
        assert.include(readPreferences(root).notice ?? "", "six hours");
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({ filename: NodePath.join(state, "statev2.sqlite") }),
        ),
      );
    }),
  );

  it.effect(
    "reads retention at commit, refuses a changed copy and preserves saved status on prune errors",
    () =>
      Effect.gen(function* () {
        const { root } = yield* fixture;
        const folder = backupFolder(root);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
        );
        const first = yield* backupHome(root, 1);
        const prefs = storage.settingsFile(root);
        savePrivate(prefs, { ...readPreferences(root), keep: 3 });
        const second = yield* backupHome(root, 1);
        assert.isTrue(NodeFS.existsSync(first.file));
        savePrivate(prefs, { ...readPreferences(root), keep: 1 });
        const bad = NodePath.join(folder, "bkp-10-abcdef01.tar.gz");
        NodeFS.copyFileSync(first.file, bad);
        NodeFS.appendFileSync(bad, "damage");
        assert.throws(() =>
          storage.recordBackup(root, bad, 1, sha256File(first.file), [], false, false),
        );
        assert.strictEqual(latestBackup(root).latest?.file, second.file);
        const list = NodePath.join(root, ".backup-files.json");
        NodeFS.writeFileSync(
          list,
          NodeFS.readFileSync(list, "utf8").replace(sha256File(first.file), "wrong"),
        );
        const saved = yield* backupHome(root, 1);
        assert.isTrue("pruneWarning" in saved && saved.pruneWarning);
        assert.strictEqual(latestBackup(root).latest?.file, saved.file);
        assert.isTrue(NodeFS.existsSync(first.file));
        assert.isTrue(NodeFS.existsSync(second.file));
      }),
  );

  it.effect("refuses changed evidence, checkpoints and snapshot frames", () =>
    Effect.gen(function* () {
      const { root, state, writer, evidence, patch, hash } = yield* fixture;
      const frame = sha256Hex(Buffer.from("frame"));
      writer.exec(
        `CREATE TABLE factory_snapshots(frame_sha256 TEXT); INSERT INTO factory_snapshots VALUES ('${frame}')`,
      );
      const path = NodePath.join(state, "factory/snapshots", frame + ".png");
      NodeFS.mkdirSync(NodePath.dirname(path));
      NodeFS.writeFileSync(path, "frame");
      for (const [file, digest] of [
        [path, frame],
        [evidence, hash],
        [NodePath.join(state, "factory/checkpoints", patch + ".patch"), patch],
      ] as const) {
        const bytes = NodeFS.readFileSync(file);
        NodeFS.appendFileSync(file, "changed");
        assert.include((yield* Effect.flip(backupHome(root))).message, digest);
        NodeFS.writeFileSync(file, bytes);
      }
    }),
  );
  it.effect("keeps automatic backups off in a recovered home", () =>
    Effect.gen(function* () {
      const { root, target } = yield* recoveryFixture;
      const folder = backupFolder(root);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
      );
      savePrivate(NodePath.join(root, ".backup-settings.json"), {
        ...readPreferences(root),
        daily: true,
      });
      const result = yield* backupHome(root, 7);
      yield* restoreHome(result.file, target);
      yield* recoverHome(target);
      assert.isFalse(readPreferences(target).daily);
      assert.isNull(latestBackup(target).latest);
    }),
  );

  it.effect(
    "defers missed days during checks, emits one alert and clears the failure only after success",
    () =>
      Effect.gen(function* () {
        const { root, writer, state } = yield* fixture;
        writer.exec(
          "CREATE TABLE factory_candidate_jobs(status TEXT); CREATE TABLE factory_project_checks(status TEXT); INSERT INTO factory_project_checks VALUES ('running')",
        );
        savePrivate(NodePath.join(root, ".backup-settings.json"), {
          ...readPreferences(root),
          daily: true,
          attempted: 4 * 86_400_000,
        });
        yield* TestClock.setTime(5 * 86_400_000);
        let calls = 0;
        yield* Effect.gen(function* () {
          const run = yield* backupSchedule(root, true, () =>
            Effect.sync(() => (++calls === 1 ? "space" : "ok")),
          );
          yield* TestClock.adjust("1 minute");
          assert.strictEqual(calls, 0);
          writer.exec("DELETE FROM factory_project_checks");
          yield* TestClock.adjust("4 minutes");
          assert.strictEqual(calls, 1);
          assert.isNotNull(yield* run({ action: "alert" }));
          assert.isNull(yield* run({ action: "alert" }));
          assert.include(readPreferences(root).failure?.message ?? "", "Free space");
          yield* run({ action: "daily", enabled: false });
          yield* run({ action: "dismiss" });
          assert.isTrue(readPreferences(root).dismissed);
          assert.isFalse(readPreferences(root).daily);
          yield* run({ action: "start" });
          yield* TestClock.adjust("1 second");
          assert.strictEqual(calls, 2);
          assert.isNull(readPreferences(root).failure);
        }).pipe(
          Effect.provide(
            NodeSqliteClient.layer({ filename: NodePath.join(state, "statev2.sqlite") }),
          ),
        );
      }),
  );

  it.effect("retries changing inputs and never publishes a mixed or low-space copy", () =>
    Effect.gen(function* () {
      const { root, state } = yield* fixture;
      const folder = backupFolder(root);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
      );
      const prior = yield* backupHome(root, 1);
      const inspect = storage.inspectInputs;
      const spy = vi.spyOn(storage, "inspectInputs");
      try {
        spy.mockImplementationOnce(() => ({ enough: false, versions: new Map() }));
        assert.include((yield* Effect.flip(backupHome(root, 1))).message, "not enough space");
        let calls = 0;
        spy.mockImplementation((...args) => {
          if (++calls % 2 === 0)
            NodeFS.writeFileSync(
              NodePath.join(state, "settings.json"),
              JSON.stringify({ revision: calls }),
            );
          return inspect(...args);
        });
        assert.include((yield* Effect.flip(backupHome(root, 1))).message, "Files changed");
        assert.strictEqual(calls, 6);
        assert.deepEqual(NodeFS.readdirSync(folder).sort(), [
          ".gitignore",
          NodePath.basename(prior.file),
        ]);
        assert.strictEqual(latestBackup(root).latest?.file, prior.file);
      } finally {
        spy.mockRestore();
      }
    }),
  );
  it.effect("requires a full desktop operator even when a member can administer a project", () =>
    Effect.gen(function* () {
      const session = { subject: "member", scopes: AuthAdministrativeClientScopes };
      const resolve = (globalOperator: boolean) => () =>
        Effect.succeedSome({
          actorId: SteeringAuthorId.make("member"),
          displayName: "Member",
          rolesByProject: {},
          globalOperator,
        });
      assert.isFalse(yield* mayBackUp(session, "desktop", resolve(false)));
      assert.isFalse(yield* mayBackUp(session, "mobile", resolve(true)));
      assert.isFalse(yield* mayBackUp({ ...session, scopes: [] }, "desktop", resolve(true)));
      assert.isTrue(yield* mayBackUp(session, "desktop", resolve(true)));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("shares a crash-safe lock with the CLI without locking the live database", () =>
    Effect.gen(function* () {
      const { root, writer } = yield* fixture;
      const lock = lockBackup(root)!;
      try {
        writer.exec("INSERT INTO builds VALUES ('running')");
        assert.include((yield* Effect.flip(backupHome(root))).message, "already running");
        assert.include((yield* Effect.flip(backupHome(root, 1))).message, "already running");
      } finally {
        lock.close();
      }
      const folder = NodePath.join(root, "backups");
      NodeFS.mkdirSync(folder, { mode: 0o700 });
      const dir = startStage(root, folder, false);
      NodeFS.writeFileSync(NodePath.join(dir, "partial"), "unfinished");
      yield* backupHome(root);
      assert.isFalse(NodeFS.existsSync(dir));
    }),
  );

  it.effect("keeps only proven archives and leaves the schedule out of an offline copy", () =>
    Effect.gen(function* () {
      const { root, target, writer, state } = yield* fixture;
      const folder = backupFolder(root);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
      );
      const initial = readPreferences(root);
      assert.isFalse(initial.daily);
      const settings = { ...initial, daily: true, keep: 1 as const, attempted: 10 };
      savePrivate(NodePath.join(root, ".backup-settings.json"), settings);
      assert.isFalse(due(readPreferences(root), 86_400_009));
      assert.isTrue(due(readPreferences(root), 86_400_010));
      assert.isFalse(due({ ...settings, running: true }, 86_400_010));
      writer.exec(`CREATE TABLE orchestration_v2_projection_messages(payload_json TEXT);
    INSERT INTO orchestration_v2_projection_messages VALUES ('{"attachments":[{"id":"chat","type":"image"}]}');`);
      yield* Effect.flip(backupHome(root, 1));
      assert.isNull(latestBackup(root).latest);
      NodeFS.mkdirSync(NodePath.join(state, "attachments"));
      NodeFS.writeFileSync(NodePath.join(state, "attachments/chat.png"), "private");
      const make = Effect.gen(function* () {
        const { file } = yield* backupHome(root, 1);
        return file;
      });
      const first = yield* make;
      assert.strictEqual(NodeFS.statSync(folder).mode & 0o777, 0o700);
      const other = NodePath.join(folder, "bkp-42-aaaaaaaa.tar.gz");
      NodeFS.writeFileSync(other, "mine");
      const second = yield* make;
      assert.isFalse(NodeFS.existsSync(first));
      assert.isTrue(NodeFS.existsSync(other));
      assert.strictEqual(latestBackup(root).latest?.file, second);
      yield* restoreHome(second, target);
      assert.deepEqual(readPreferences(target), initial);
      assert.isNull(latestBackup(target).latest);
      NodeFS.writeFileSync(second, "replacement");
      assert.isTrue(latestBackup(root).missing);
      yield* make;
      assert.strictEqual(NodeFS.readFileSync(second, "utf8"), "replacement");
      NodeFS.unlinkSync(NodePath.join(root, ".backup-files.json"));
      assert.isTrue(latestBackup(root).missing);
      assert.isNull(latestBackup(root).latest);
      const before = NodeFS.readdirSync(folder);
      yield* make;
      assert.isTrue(before.every((name) => NodeFS.existsSync(NodePath.join(folder, name))));
    }),
  );
  it.effect("hashes multiple chunks and a short final chunk without reading the entire file", () =>
    Effect.gen(function* () {
      const { evidence } = yield* fixture;
      const bytes = NodeCrypto.randomBytes(1024 * 1024 + 19);
      NodeFS.writeFileSync(evidence, bytes);
      assert.strictEqual(sha256File(evidence), sha256Hex(bytes));
    }),
  );

  it.effect(
    "keeps committed WAL work, proof and readable secrets but no old access in a private offline home",
    () =>
      Effect.gen(function* () {
        const { root, writer, target, patch, hash, proof } = yield* fixture;
        writer.exec("BEGIN IMMEDIATE; UPDATE builds SET status='running'");
        const { file: archive } = yield* backupHome(root);
        assert.strictEqual(NodeFS.statSync(archive).mode & 0o777, 0o600);
        assert.strictEqual(NodeFS.statSync(NodePath.dirname(archive)).mode & 0o777, 0o700);
        yield* restoreHome(archive, target);
        yield* Effect.flip(restoreHome(archive, target));
        const hold = NodePath.join(target, "userdata/statev2.sqlite");
        assert.throws(() => new NodeSqlite.DatabaseSync(hold));
        assert.throws(() => new NodeSqlite.DatabaseSync(hold, { readOnly: true }));
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(hold, "blobs", patch), "utf8"),
          "patch",
        );
        const db = new NodeSqlite.DatabaseSync(NodePath.join(hold, "db.sqlite"), {
          readOnly: true,
        });
        try {
          assert.strictEqual(
            db.prepare("SELECT COUNT(*) AS n FROM builds WHERE status='queued'").get()?.n,
            1,
          );
          for (const table of accessTables)
            assert.strictEqual(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
        } finally {
          db.close();
        }
        assert.deepEqual(NodeFS.readFileSync(NodePath.join(hold, "blobs", hash)), proof);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(hold, "settings.json"), "utf8"),
          '{"enabled":true}',
        );
      }),
  );

  it.effect(
    "refuses a truncated archive, newer manifest or missing key without touching the target",
    () =>
      Effect.gen(function* () {
        const { root, target, hash, patch } = yield* fixture;
        const { file: archive } = yield* backupHome(root);
        const bad = NodePath.join(root, "broken");
        NodeFS.writeFileSync(bad, NodeFS.readFileSync(archive).subarray(0, 100));
        yield* Effect.flip(restoreHome(bad, target));
        assert.deepEqual(NodeFS.readdirSync(target), []);
        const unpacked = NodePath.join(root, "unpacked");
        NodeFS.mkdirSync(unpacked);
        Tar.extract({ file: archive, cwd: unpacked, sync: true });
        const manifestFile = NodePath.join(unpacked, "manifest.json");
        const manifest = NodeFS.readFileSync(manifestFile, "utf8");
        const repack = () =>
          Tar.create(
            { file: bad, cwd: unpacked, sync: true, gzip: true },
            NodeFS.readdirSync(unpacked)
              .filter((name) => name !== "blobs")
              .concat(["blobs/" + hash, "blobs/" + patch]),
          );
        NodeFS.writeFileSync(
          manifestFile,
          manifest.replace('"schemaVersion":1', '"schemaVersion":2'),
        );
        repack();
        yield* Effect.flip(restoreHome(bad, target));
        NodeFS.writeFileSync(manifestFile, manifest);
        NodeFS.unlinkSync(NodePath.join(unpacked, "factory-vault.key"));
        repack();
        yield* Effect.flip(restoreHome(bad, target));
        assert.deepEqual(NodeFS.readdirSync(target), []);
      }),
  );

  it.effect("refuses an unrelated key, a registered project and missing proof", () =>
    Effect.gen(function* () {
      const { root, writer, keyFile, evidence, hash } = yield* fixture;
      NodeFS.writeFileSync(keyFile, "a".repeat(64));
      yield* Effect.flip(backupHome(root));

      writer.prepare("INSERT INTO projection_projects VALUES (?)").run(root);
      yield* Effect.flip(backupHome(root));
      writer.exec("DELETE FROM projection_projects");
      NodeFS.unlinkSync(evidence);
      assert.include((yield* Effect.flip(backupHome(root))).message, hash);
    }),
  );

  it.effect(
    "distinguishes missing homes and public folders and protects dotfile repositories",
    () =>
      Effect.gen(function* () {
        const { root, target } = yield* fixture;
        assert.include((yield* Effect.flip(backupHome(target))).message, "No database found");
        NodeFS.mkdirSync(NodePath.join(root, ".git"));
        const { file: archive } = yield* backupHome(root);
        const folder = NodePath.dirname(archive);
        assert.strictEqual(NodeFS.readFileSync(NodePath.join(folder, ".gitignore"), "utf8"), "*\n");
        NodeFS.chmodSync(folder, 0o755);
        assert.include((yield* Effect.flip(backupHome(root))).message, folder);
      }),
  );

  it.effect("distinguishes a missing archive or directory from damaged bytes", () =>
    Effect.gen(function* () {
      const { root, target } = yield* fixture;
      for (const path of [root, NodePath.join(root, "missing.tar.gz")]) {
        assert.strictEqual(
          (yield* Effect.flip(restoreHome(path, target))).message,
          `No backup file found at ${path}.`,
        );
      }
    }),
  );

  it.effect("reports already missing chat images but refuses later loss or damage", () =>
    Effect.gen(function* () {
      const { root, state, writer, target } = yield* fixture;
      const name = "attachments/thread-a.png";
      NodeFS.mkdirSync(NodePath.join(state, "attachments"));
      NodeFS.writeFileSync(NodePath.join(state, name), "picture");
      NodeFS.writeFileSync(NodePath.join(state, "attachments/unrelated.png"), "private");
      writer.exec(`CREATE TABLE orchestration_v2_projection_messages(payload_json TEXT);
 INSERT INTO orchestration_v2_projection_messages VALUES ('{"attachments":[{"id":"thread-a","type":"image"},{"id":"thread-b","type":"image"}]}');`);
      const { file: archive, missingAttachments } = yield* backupHome(root);
      assert.strictEqual(missingAttachments, 1);
      yield* restoreHome(archive, target);
      const held = NodePath.join(target, "userdata/statev2.sqlite");
      assert.deepEqual(NodeFS.readdirSync(NodePath.join(held, "attachments")), ["thread-a.png"]);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(held, name), "utf8"), "picture");

      NodeFS.writeFileSync(NodePath.join(held, name), "corrupt");
      const bad = NodePath.join(root, "tampered");
      const repack = () =>
        Tar.create(
          { file: bad, cwd: held, sync: true, gzip: true },
          NodeFS.readdirSync(held, { recursive: true, encoding: "utf8" }).filter((f) =>
            NodeFS.statSync(NodePath.join(held, f)).isFile(),
          ),
        );
      repack();
      assert.include(
        (yield* Effect.flip(restoreHome(bad, NodePath.join(root, "new")))).message,
        "damaged",
      );
      NodeFS.unlinkSync(NodePath.join(held, name));
      repack();
      assert.include(
        (yield* Effect.flip(restoreHome(bad, NodePath.join(root, "new")))).message,
        "incomplete",
      );
    }),
  );

  it.effect(
    "restores older releases with missing access tables and refuses a newer release or ledger",
    () =>
      Effect.gen(function* () {
        const { root, target, writer } = yield* fixture;
        writer.exec(
          "DROP TABLE auth_connect_devices; UPDATE factory_execution_sql_migrations SET migration_id=1",
        );
        const { file: archive } = yield* backupHome(root);
        const tmp = NodePath.join(root, "edit");
        NodeFS.mkdirSync(tmp);
        Tar.extract({ file: archive, cwd: tmp, sync: true });
        const configFile = NodePath.join(tmp, "config.json");
        const manifestFile = NodePath.join(tmp, "manifest.json");
        const version = (v: string) => {
          const config = JSON.parse(NodeFS.readFileSync(configFile, "utf8"));
          NodeFS.writeFileSync(configFile, JSON.stringify({ ...config, version: v }));
          const payload = {
            ...JSON.parse(NodeFS.readFileSync(manifestFile, "utf8")),
            configSha256: sha256File(configFile),
          };
          NodeFS.writeFileSync(
            manifestFile,
            JSON.stringify({ ...payload, manifestSha256: computeManifestDigest(payload) }),
          );
          Tar.create(
            { file: archive, cwd: tmp, sync: true, gzip: true },
            NodeFS.readdirSync(tmp, { recursive: true, encoding: "utf8" }).filter((f) =>
              NodeFS.statSync(NodePath.join(tmp, f)).isFile(),
            ),
          );
        };
        version("999.0.0");
        assert.include(
          (yield* Effect.flip(restoreHome(archive, target))).message,
          "Install version 999.0.0 or later",
        );
        assert.deepEqual(NodeFS.readdirSync(target), []);
        version("0.0.1");
        yield* restoreHome(archive, target);
        writer.exec(
          "CREATE TABLE factory_fleet_sql_migrations(migration_id INTEGER); INSERT INTO factory_fleet_sql_migrations VALUES(99999)",
        );
        assert.include((yield* Effect.flip(backupHome(root))).message, "newer version");
      }),
  );

  it.effect("rejects unfinished source upgrades during both capture and restore", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (path) =>
        Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const dbPath = NodePath.join(dir, "source.sqlite");
      const bundleDir = NodePath.join(dir, "bundle");
      const targetDbPath = NodePath.join(dir, "target.sqlite");
      new NodeSqlite.DatabaseSync(dbPath).close();
      const creator = yield* BackupBundleCreator;
      const verifier = yield* RestoreVerifier;
      const runner = yield* Upgrade.CrashSafeUpgradeRunner;
      yield* runner.runUpgrade({
        dbPath,
        checkpointDir: dir,
        fromVersion: "1",
        toVersion: "2",
        steps: [],
      });
      const bundle = yield* creator.createBundle({ dbPath, bundleDir });
      const archived = NodePath.join(bundleDir, bundle.manifest.dbFile);
      for (const file of [dbPath, archived]) {
        const db = new NodeSqlite.DatabaseSync(file);
        try {
          db.exec("UPDATE factory_upgrade_journal SET state='migrating', completed_at_ms=NULL");
        } finally {
          db.close();
        }
      }
      // A legacy bundle can have valid checksums for a half-applied migration.
      const bytes = NodeFS.readFileSync(archived);
      const payload = { ...bundle.manifest, dbBytes: bytes.length, dbSha256: sha256Hex(bytes) };
      NodeFS.writeFileSync(
        bundle.manifestPath,
        JSON.stringify({ ...payload, manifestSha256: computeManifestDigest(payload) }),
      );
      const capture = yield* Effect.flip(
        creator.createBundle({ dbPath, bundleDir: NodePath.join(dir, "incomplete") }),
      );
      const install = yield* Effect.flip(verifier.restoreFromBundle({ bundleDir, targetDbPath }));
      assert.include(capture.message, "incomplete upgrade");
      assert.include(install.message, "incomplete upgrade");
      assert.isFalse(NodeFS.existsSync(targetDbPath));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Upgrade.layer,
          backupCreatorLayer,
          restoreVerifierLayer.pipe(Layer.provide(makeFakeReadOnlyRecoveryGuardPort().layer)),
        ),
      ),
    ),
  );

  it.effect.each(["manifest", "database alias"] as const)(
    "preserves the backup when the offline target points at its %s",
    (target) =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (path) =>
          Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
        );
        const dbPath = NodePath.join(dir, "source.sqlite");
        const bundleDir = NodePath.join(dir, "bundle");
        new NodeSqlite.DatabaseSync(dbPath).close();
        const creator = yield* BackupBundleCreator;
        const verifier = yield* RestoreVerifier;
        const { manifest } = yield* creator.createBundle({ dbPath, bundleDir });
        const alias = NodePath.join(dir, "another-name");
        NodeFS.symlinkSync(bundleDir, alias, "dir");
        const targetDbPath =
          target === "manifest"
            ? NodePath.join(bundleDir, "manifest.json")
            : NodePath.join(alias, manifest.dbFile);
        const before = sha256Hex(NodeFS.readFileSync(targetDbPath));
        const attempt = yield* Effect.exit(
          verifier.restoreFromBundle({
            bundleDir,
            targetDbPath,
            offlineConfirmed: true,
          }),
        );
        assert.strictEqual(sha256Hex(NodeFS.readFileSync(targetDbPath)), before);
        assert.isTrue(Exit.isFailure(attempt));
        assert.isTrue((yield* verifier.verifyBundle(bundleDir)).valid);
      }).pipe(
        Effect.provide(
          Layer.merge(
            backupCreatorLayer,
            restoreVerifierLayer.pipe(Layer.provide(makeFakeReadOnlyRecoveryGuardPort().layer)),
          ),
        ),
      ),
  );

  it.effect("keeps an interrupted target upgrade from replaying over an offline restore", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (path) =>
        Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
      );
      const dbPath = NodePath.join(dir, "source.sqlite");
      const targetDbPath = NodePath.join(dir, "target.sqlite");
      const bundleDir = NodePath.join(dir, "bundle");
      new NodeSqlite.DatabaseSync(dbPath).close();
      new NodeSqlite.DatabaseSync(targetDbPath).close();
      const runner = yield* Upgrade.CrashSafeUpgradeRunner;
      const creator = yield* BackupBundleCreator;
      const verifier = yield* RestoreVerifier;
      yield* creator.createBundle({ dbPath, bundleDir });
      yield* runner.runUpgrade({
        dbPath: targetDbPath,
        checkpointDir: NodePath.join(dir, "journal"),
        fromVersion: "1",
        toVersion: "2",
        steps: [
          {
            id: "add-table",
            apply(db) {
              db.exec("CREATE TABLE upgraded (id TEXT)");
            },
          },
        ],
      });
      const journal = Upgrade.sidecarJournalPathForDb(targetDbPath);
      const record = JSON.parse(NodeFS.readFileSync(journal, "utf8")) as Record<string, unknown>;
      NodeFS.writeFileSync(
        journal,
        JSON.stringify({ ...record, state: "migrating", completedAtMs: null }),
      );
      const original = sha256Hex(NodeFS.readFileSync(targetDbPath));
      const restore = verifier.restoreFromBundle({
        bundleDir,
        targetDbPath,
        offlineConfirmed: true,
      });
      const attempted = yield* Effect.exit(restore);
      const recovered = yield* runner.recoverInterrupted(targetDbPath);
      assert.isFalse(recovered.recovered);
      assert.isTrue(Exit.isFailure(attempted));
      assert.strictEqual(sha256Hex(NodeFS.readFileSync(targetDbPath)), original);
      const offline = new NodeSqlite.DatabaseSync(targetDbPath);
      try {
        offline.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        offline.close();
      }
      assert.strictEqual((yield* restore).recovery?.mode, "read_only_recovery");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Upgrade.layer,
          backupCreatorLayer,
          restoreVerifierLayer.pipe(Layer.provide(makeFakeReadOnlyRecoveryGuardPort().layer)),
        ),
      ),
    ),
  );

  it.effect.each(["inherited", "explicit"] as const)(
    "keeps an %s manual lock when the restored request also has a readable receipt",
    (lock) =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (path) =>
          Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
        );
        const dbPath = NodePath.join(dir, "source.sqlite");
        const targetDbPath = NodePath.join(dir, "restored.sqlite");
        const bundleDir = NodePath.join(dir, "bundle");
        const requestId = FactoryRequestId.make("req-uncertain");
        const sqlite = NodeSqliteClient.layer({ filename: dbPath });
        yield* runComplianceMigrations().pipe(Effect.provide(sqlite));
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(`
          CREATE TABLE factory_steering_effects (effect_key TEXT, request_id TEXT, state TEXT, readback_key TEXT);
          INSERT INTO factory_steering_effects VALUES ('publish', 'req-uncertain', 'claimed', 'lookup');
        `);
        } finally {
          db.close();
        }
        if (lock === "inherited") {
          yield* Effect.gen(function* () {
            const previous = yield* Recovery.ReadOnlyRecoveryReconciler;
            yield* previous.enqueuePostSnapshotEffects({
              backupId: BackupId.make("prior-restore"),
              effects: [{ requestId, effectKey: "publish", readbackCapable: false }],
            });
          }).pipe(Effect.provide(Recovery.reconcilerLayer.pipe(Layer.provide(sqlite))));
        }
        const creator = yield* BackupBundleCreator;
        const verifier = yield* RestoreVerifier;
        yield* creator.createBundle({ dbPath, bundleDir });
        yield* verifier
          .restoreFromBundle({
            bundleDir,
            targetDbPath,
            pendingReconciliationRequestIds: lock === "explicit" ? [requestId] : [],
          })
          .pipe(Effect.provide(makeFakeReadOnlyRecoveryGuardPort().layer));
        yield* Effect.gen(function* () {
          const guard = yield* ReadOnlyRecoveryGuardPort;
          const reconciler = yield* Recovery.ReadOnlyRecoveryReconciler;
          const scan = yield* reconciler.reconcileReadbackCapable(() =>
            Effect.succeed({
              reconciled: true,
              status: "confirmed_sent",
              note: "found one receipt",
            }),
          );
          assert.strictEqual(scan.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(scan.recovery.pendingReconciliationRequestIds, [requestId]);
          assert.deepStrictEqual(scan.reconciledEffectKeys, lock === "explicit" ? ["publish"] : []);
          const cleared = yield* guard.reconcileRequestManual({
            requestId,
            actorId: SteeringAuthorId.make("operator"),
            note: "Checked remaining external effects",
          });
          assert.strictEqual(cleared.mode, "normal");
        }).pipe(
          Effect.provide(
            Layer.merge(Recovery.layer, Recovery.reconcilerLayer).pipe(
              Layer.provide(NodeSqliteClient.layer({ filename: targetDbPath })),
            ),
          ),
        );
      }).pipe(Effect.provide(Layer.merge(backupCreatorLayer, restoreVerifierLayer))),
  );

  it.effect.each(["empty", "upgraded", "recovering", "missing files"] as const)(
    "reopens a restored %s database through compliance startup without losing the recovery lock",
    (schema) =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (path) =>
          Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
        );
        const dbPath = NodePath.join(dir, "source.sqlite");
        const targetDbPath = NodePath.join(dir, "restored.sqlite");
        const bundleDir = NodePath.join(dir, "bundle");
        if (schema !== "empty") {
          const sqlite = NodeSqliteClient.layer({ filename: dbPath });
          yield* runComplianceMigrations().pipe(Effect.provide(sqlite));
          if (schema !== "upgraded") {
            yield* Effect.gen(function* () {
              const previous = yield* ReadOnlyRecoveryGuardPort;
              yield* previous.enterReadOnlyRecovery({
                backupId: BackupId.make("prior-restore"),
                pendingRequestIds:
                  schema === "recovering" ? [FactoryRequestId.make("prior-request")] : [],
                missingBlobCount: schema === "missing files" ? 2 : 0,
              });
            }).pipe(Effect.provide(Recovery.layer.pipe(Layer.provide(sqlite))));
          }
        } else {
          new NodeSqlite.DatabaseSync(dbPath).close();
        }
        const guard = makeFakeReadOnlyRecoveryGuardPort();
        const creator = yield* BackupBundleCreator;
        const verifier = yield* RestoreVerifier;
        const bundle = yield* creator.createBundle({ dbPath, bundleDir });
        const restored = yield* verifier
          .restoreFromBundle({
            bundleDir,
            targetDbPath,
            expectedManifestSha256: bundle.manifest.manifestSha256,
            pendingReconciliationRequestIds: [FactoryRequestId.make("pending")],
          })
          .pipe(Effect.provide(guard.layer));
        const expectedPending = (
          schema === "recovering" ? ["pending", "prior-request"] : ["pending"]
        ).map((id) => FactoryRequestId.make(id));
        const expectedMissing = schema === "missing files" ? 2 : 0;
        assert.deepStrictEqual(restored.recovery?.pendingReconciliationRequestIds, expectedPending);
        assert.strictEqual(restored.recovery?.missingBlobCount, expectedMissing);
        yield* runComplianceMigrations().pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: targetDbPath })),
        );
        const reopened = new NodeSqlite.DatabaseSync(targetDbPath, { readOnly: true });
        try {
          assert.strictEqual(
            reopened.prepare("SELECT mode FROM factory_restore_recovery_state").get()?.mode,
            "read_only_recovery",
          );
          assert.strictEqual(
            reopened
              .prepare(
                "SELECT status FROM factory_restore_reconciliation_queue WHERE request_id='pending'",
              )
              .get()?.status,
            "pending",
          );
        } finally {
          reopened.close();
        }
        const reopenedGuard = yield* Effect.gen(function* () {
          const recovery = yield* ReadOnlyRecoveryGuardPort;
          return yield* recovery.reconcileRequestManual({
            requestId: FactoryRequestId.make("pending"),
            actorId: SteeringAuthorId.make("operator"),
            note: "checked the new request",
          });
        }).pipe(
          Effect.provide(
            Recovery.layer.pipe(Layer.provide(NodeSqliteClient.layer({ filename: targetDbPath }))),
          ),
        );
        assert.deepStrictEqual(
          reopenedGuard.pendingReconciliationRequestIds,
          expectedPending.slice(1),
        );
        assert.strictEqual(reopenedGuard.missingBlobCount, expectedMissing);
        assert.strictEqual(
          reopenedGuard.mode,
          schema === "empty" || schema === "upgraded" ? "normal" : "read_only_recovery",
        );
      }).pipe(Effect.provide(Layer.merge(backupCreatorLayer, restoreVerifierLayer))),
  );

  it.effect(
    "holds restored delivery, revert and provider writes until their receipts are reconciled",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.acquireRelease(Effect.sync(makeTempDir), (path) =>
          Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
        );
        const dbPath = NodePath.join(dir, "source.sqlite");
        const targetDbPath = NodePath.join(dir, "restored.sqlite");
        const bundleDir = NodePath.join(dir, "bundle");
        yield* runFactoryExecutionMigrations().pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
        );
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(`
          INSERT INTO factory_execution_correlations
            (correlation_id,project_id,request_id,status,pending_delivery,created_at_ms,updated_at_ms)
          VALUES ('c1','p','r1','completed','merge',1,1),
                 ('c2','p','r2','merged',NULL,1,1),
                 ('c3','p','r3','running',NULL,1,1),
                 ('c4','p','r4','merged',NULL,1,1);
          INSERT INTO factory_execution_correlations
            (correlation_id,project_id,request_id,status,pr_number,merge_commit_sha,merge_method,created_at_ms,updated_at_ms)
          VALUES ('c5','p','r5','completed',105,NULL,NULL,1,1),
                 ('c6','p','r6','completed',106,'known',NULL,1,1),
                 ('c7','p','r7','completed',107,'known','squash',1,1);
          INSERT INTO factory_revert_operations
            (revert_id,source_correlation_id,source_merge_sha,source_merge_method,revert_branch,status,actor_id,reason,created_at_ms)
          VALUES ('v2','c2','sha','squash','revert-2','pr_opened','op','review',1),
                 ('v4','c4','sha','squash','revert-4','verified_restored','op','review',1);
          INSERT INTO factory_dispatch_outbox
            (dispatch_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,status,settled_at_ms,created_at_ms,updated_at_ms)
          VALUES ('d3','c3','n','s','a','codex','fixture','dispatched',NULL,1,1),
                 ('d4','c4','n','s','a','codex','fixture','completed',2,1,2);
        `);
        } finally {
          db.close();
        }
        const creator = yield* BackupBundleCreator;
        const verifier = yield* RestoreVerifier;
        const bundle = yield* creator.createBundle({ dbPath, bundleDir });
        yield* verifier
          .restoreFromBundle({
            bundleDir,
            targetDbPath,
            expectedManifestSha256: bundle.manifest.manifestSha256,
          })
          .pipe(Effect.provide(makeFakeReadOnlyRecoveryGuardPort().layer));
        yield* Effect.gen(function* () {
          const guard = yield* ReadOnlyRecoveryGuardPort;
          const reconciler = yield* Recovery.ReadOnlyRecoveryReconciler;
          const scan = yield* reconciler.reconcileReadbackCapable(() =>
            Effect.die("No automatic receipt reader"),
          );
          assert.strictEqual(scan.recovery.mode, "read_only_recovery");
          assert.deepStrictEqual(scan.skippedNonReadbackEffectKeys, [
            "delivery:c1",
            "revert:v2",
            "dispatch:d3",
            "delivery:c5",
            "delivery:c6",
          ]);
          for (const request of ["r1", "r2", "r3", "r5", "r6"]) {
            const requestId = FactoryRequestId.make(request);
            assert.isFalse((yield* guard.assertWriteAllowed(requestId)).allowed);
            const result = yield* guard.reconcileRequestManual({
              requestId,
              actorId: SteeringAuthorId.make("operator"),
              note: "Checked fixture receipt",
            });
            assert.strictEqual(result.mode, request === "r6" ? "normal" : "read_only_recovery");
          }
        }).pipe(
          Effect.provide(
            Layer.merge(Recovery.layer, Recovery.reconcilerLayer).pipe(
              Layer.provide(NodeSqliteClient.layer({ filename: targetDbPath })),
            ),
          ),
        );
      }).pipe(Effect.provide(Layer.merge(backupCreatorLayer, restoreVerifierLayer))),
  );

  it.effect(
    "creates atomic VACUUM INTO backup with blobs, fails loudly on missing/corrupted blob, and boots restored coordinator in read_only_recovery",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(makeTempDir),
        (tmpDir) => {
          const sourceBlobs = makeFakeBlobStorageBackendPort();
          const restoreBlobs = makeFakeBlobStorageBackendPort();
          const recoveryGuard = makeFakeReadOnlyRecoveryGuardPort();

          const creatorLayer = backupCreatorLayer.pipe(Layer.provide(sourceBlobs.layer));
          const verifierLayer = restoreVerifierLayer.pipe(
            Layer.provide(Layer.mergeAll(restoreBlobs.layer, recoveryGuard.layer)),
          );
          const testLayer = Layer.mergeAll(creatorLayer, verifierLayer);

          return Effect.gen(function* () {
            const creator = yield* BackupBundleCreator;
            const verifier = yield* RestoreVerifier;

            const srcDbPath = NodePath.join(tmpDir, "source.sqlite");
            const bundleDir = NodePath.join(tmpDir, "bundle");
            const restoredDbPath = NodePath.join(tmpDir, "restored.sqlite");

            const artBytes = new TextEncoder().encode("evidence-artifact-png-bytes");
            const artSha = sha256Hex(artBytes);
            const ckptBytes = new TextEncoder().encode("checkpoint-tar-bytes");
            const ckptSha = sha256Hex(ckptBytes);

            yield* sourceBlobs.service.putBlob(artSha, artBytes);
            yield* sourceBlobs.service.putBlob(ckptSha, ckptBytes);

            // Seed source DB with artifact reference
            const db = new NodeSqlite.DatabaseSync(srcDbPath);
            try {
              db.exec("PRAGMA journal_mode = WAL;");
              db.exec(`
                CREATE TABLE factory_evidence_artifacts (
                  artifact_id TEXT PRIMARY KEY NOT NULL,
                  content_sha256 TEXT NOT NULL
                ) WITHOUT ROWID;
                INSERT INTO factory_evidence_artifacts VALUES ('art-1', '${artSha}');
              `);
            } finally {
              db.close();
            }

            // 1. Create consistent backup bundle
            const created = yield* creator.createBundle({
              dbPath: srcDbPath,
              bundleDir,
              backupId: BackupId.make("bkp-unit-1"),
              extraBlobSha256s: [ckptSha],
              deploymentConfig: { deploymentMode: "team", region: "us-east-1" },
              extraVersionPins: [
                { kind: "runtime", ref: "node", version: "26.13.1", sha256: null },
              ],
              createdAtMs: 10_000,
            });
            assert.strictEqual(created.manifest.blobs.length, 2);
            assert.strictEqual(created.manifest.versionPins.length, 1);

            const duplicate = yield* Effect.flip(
              creator.createBundle({ dbPath: srcDbPath, bundleDir }),
            );
            assert.strictEqual(duplicate.reason, "io_error");
            const absent = NodePath.join(tmpDir, "missing.sqlite");
            yield* Effect.flip(
              creator.createBundle({ dbPath: absent, bundleDir: NodePath.join(tmpDir, "empty") }),
            );
            assert.isFalse(NodeFS.existsSync(absent));

            // 2. Verify clean bundle succeeds
            const verified = yield* verifier.verifyBundle(bundleDir);
            assert.isTrue(verified.valid);
            assert.strictEqual(verified.verifiedBlobCount, 2);
            assert.isTrue(verified.dbIntegrityOk);

            const omittedDir = NodePath.join(tmpDir, "omitted");
            NodeFS.cpSync(bundleDir, omittedDir, { recursive: true });
            const payload = {
              ...created.manifest,
              blobs: created.manifest.blobs.filter((b) => b.sha256 !== artSha),
            };
            NodeFS.writeFileSync(
              NodePath.join(omittedDir, "manifest.json"),
              JSON.stringify({
                ...payload,
                manifestSha256: computeManifestDigest(payload),
              }),
            );
            const omitted = yield* Effect.flip(verifier.verifyBundle(omittedDir));
            assert.deepStrictEqual(omitted.missingBlobSha256s, [artSha]);

            // 3. Missing blob -> fails loudly with missing_blob
            const missingDir = NodePath.join(tmpDir, "bundle-missing-blob");
            NodeFS.cpSync(bundleDir, missingDir, { recursive: true });
            NodeFS.rmSync(NodePath.join(missingDir, "blobs", artSha));
            const missingExit = yield* Effect.exit(verifier.verifyBundle(missingDir));
            assert.isTrue(Exit.isFailure(missingExit));

            // 4. Corrupted blob -> fails loudly with corrupted_blob
            const corruptDir = NodePath.join(tmpDir, "bundle-corrupt-blob");
            NodeFS.cpSync(bundleDir, corruptDir, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(corruptDir, "blobs", ckptSha),
              new Uint8Array([0, 1, 2, 3]),
            );
            const corruptExit = yield* Effect.exit(verifier.verifyBundle(corruptDir));
            assert.isTrue(Exit.isFailure(corruptExit));

            // 5. Clean restore -> restores DB + blobs and enters read_only_recovery
            const reqPending = FactoryRequestId.make("req-post-snap-1");
            const restored = yield* verifier.restoreFromBundle({
              bundleDir,
              targetDbPath: restoredDbPath,
              pendingReconciliationRequestIds: [reqPending],
              enteredAtMs: 20_000,
            });
            assert.strictEqual(restored.restoredBlobCount, 2);
            assert.isTrue(yield* restoreBlobs.service.hasBlob(artSha));
            assert.isTrue(yield* restoreBlobs.service.hasBlob(ckptSha));
            assert.strictEqual(restored.recovery?.mode, "read_only_recovery");
            assert.deepStrictEqual(restored.recovery?.pendingReconciliationRequestIds, [
              reqPending,
            ]);

            // S3-04: Verify the restored SQLite DB file ITSELF has read_only_recovery stamped atomically before rename!
            const checkDb = new NodeSqlite.DatabaseSync(restoredDbPath, { readOnly: true });
            try {
              const state = checkDb
                .prepare(
                  "SELECT mode, restored_from_backup_id FROM factory_restore_recovery_state WHERE singleton_id = 1",
                )
                .get() as { readonly mode: string; readonly restored_from_backup_id: string };
              assert.strictEqual(state.mode, "read_only_recovery");
              assert.strictEqual(state.restored_from_backup_id, "bkp-unit-1");
            } finally {
              checkDb.close();
            }
          }).pipe(Effect.provide(testLayer));
        },
        (tmpDir) => Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      ),
  );

  it.effect(
    "S3-04 & S3-25: discovers non-terminal steering effects into staging DB before rename, fails closed without guard, and rejects tampered manifest digest",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(makeTempDir),
        (tmpDir) => {
          const recoveryGuard = makeFakeReadOnlyRecoveryGuardPort();
          const creatorLayer = backupCreatorLayer;
          const verifierWithGuard = restoreVerifierLayer.pipe(Layer.provide(recoveryGuard.layer));
          const verifierNoGuard = restoreVerifierLayer;

          return Effect.gen(function* () {
            const srcDbPath = NodePath.join(tmpDir, "src-effects.sqlite");
            const bundleDir = NodePath.join(tmpDir, "bundle-effects");
            const restoredDbPath = NodePath.join(tmpDir, "restored-effects.sqlite");

            const db = new NodeSqlite.DatabaseSync(srcDbPath);
            try {
              db.exec("PRAGMA journal_mode = WAL;");
              db.exec(`
                CREATE TABLE factory_steering_effects (
                  effect_key TEXT PRIMARY KEY NOT NULL,
                  request_id TEXT NOT NULL,
                  state TEXT NOT NULL,
                  readback_key TEXT
                ) WITHOUT ROWID;
                INSERT INTO factory_steering_effects VALUES
                  ('eff-non-readback', 'req-uncertain-1', 'claimed', NULL),
                  ('eff-confirmed', 'req-done-1', 'confirmed', NULL);
              `);
            } finally {
              db.close();
            }

            const created = yield* Effect.gen(function* () {
              const creator = yield* BackupBundleCreator;
              return yield* creator.createBundle({
                dbPath: srcDbPath,
                bundleDir,
                backupId: BackupId.make("bkp-effects-1"),
                createdAtMs: 10_000,
              });
            }).pipe(Effect.provide(creatorLayer));

            // Fail closed when ReadOnlyRecoveryGuardPort is absent
            const noGuardExit = yield* Effect.exit(
              Effect.gen(function* () {
                const verifier = yield* RestoreVerifier;
                return yield* verifier.restoreFromBundle({
                  bundleDir,
                  targetDbPath: restoredDbPath,
                });
              }).pipe(Effect.provide(verifierNoGuard)),
            );
            assert.isTrue(Exit.isFailure(noGuardExit));
            assert.isFalse(NodeFS.existsSync(restoredDbPath));

            // Reject bundle if manifest digest does not match off-host pinned digest (S3-25)
            const badPinExit = yield* Effect.exit(
              Effect.gen(function* () {
                const verifier = yield* RestoreVerifier;
                return yield* verifier.verifyBundle(bundleDir, {
                  expectedManifestSha256: "0".repeat(64),
                });
              }).pipe(Effect.provide(verifierWithGuard)),
            );
            assert.isTrue(Exit.isFailure(badPinExit));

            // Restore with guard discovers non-terminal 'eff-non-readback' automatically (without caller listing it)
            const restored = yield* Effect.gen(function* () {
              const verifier = yield* RestoreVerifier;
              return yield* verifier.restoreFromBundle({
                bundleDir,
                targetDbPath: restoredDbPath,
                expectedManifestSha256: created.manifest.manifestSha256,
                enteredAtMs: 30_000,
              });
            }).pipe(Effect.provide(verifierWithGuard));

            assert.strictEqual(restored.recovery?.mode, "read_only_recovery");
            assert.deepStrictEqual(restored.recovery?.pendingReconciliationRequestIds, [
              FactoryRequestId.make("req-uncertain-1"),
            ]);

            const restoredDb = new NodeSqlite.DatabaseSync(restoredDbPath, { readOnly: true });
            try {
              const queueRows = restoredDb
                .prepare(
                  "SELECT request_id, effect_key, readback_capable, status FROM factory_restore_reconciliation_queue",
                )
                .all() as unknown as ReadonlyArray<{
                readonly request_id: string;
                readonly effect_key: string;
                readonly readback_capable: number;
                readonly status: string;
              }>;
              assert.deepStrictEqual(queueRows, [
                {
                  request_id: "req-uncertain-1",
                  effect_key: "eff-non-readback",
                  readback_capable: 0,
                  status: "pending",
                },
              ]);
            } finally {
              restoredDb.close();
            }
          });
        },
        (tmpDir) => Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      ),
  );

  it.effect.each(["distinct", "shared", "snapshot only"] as const)(
    "R2-S3-05 restores both evidence and snapshot layouts with a vault and protects the live database (%s)",
    (layout) =>
      Effect.acquireUseRelease(
        Effect.sync(makeTempDir),
        (tmpDir) => {
          const recoveryGuard = makeFakeReadOnlyRecoveryGuardPort();
          const testLayer = Layer.mergeAll(
            backupCreatorLayer,
            restoreVerifierLayer.pipe(Layer.provide(recoveryGuard.layer)),
          );

          return Effect.gen(function* () {
            const creator = yield* BackupBundleCreator;
            const verifier = yield* RestoreVerifier;

            const srcDbPath = NodePath.join(tmpDir, "statev2.sqlite");
            const srcEvidenceDir = NodePath.join(tmpDir, "src-evidence");
            const srcSnapshotsDir = NodePath.join(tmpDir, "src-snapshots");
            const srcVaultPath = NodePath.join(tmpDir, "factory-vault.enc.json");
            const bundleDir = NodePath.join(tmpDir, "bundle-real-layout");

            NodeFS.mkdirSync(srcEvidenceDir, { recursive: true });
            NodeFS.mkdirSync(NodePath.join(srcSnapshotsDir, "run_42"), { recursive: true });

            const artBytes = new TextEncoder().encode("real-artifact-screenshot-bytes");
            const artSha = sha256Hex(artBytes);
            if (layout !== "snapshot only")
              NodeFS.writeFileSync(NodePath.join(srcEvidenceDir, artSha), artBytes);

            const snapBytes =
              layout === "distinct"
                ? new TextEncoder().encode("real-ambient-snapshot-png")
                : artBytes;
            const snapSha = sha256Hex(snapBytes);
            const snapRelPath = NodePath.join("run_42", `${snapSha}.png`);
            NodeFS.writeFileSync(NodePath.join(srcSnapshotsDir, snapRelPath), snapBytes);

            const vaultContent = JSON.stringify({
              v: 1,
              ivHex: "aa",
              tagHex: "bb",
              ciphertextHex: "cc",
            });
            NodeFS.writeFileSync(srcVaultPath, vaultContent, { mode: 0o600 });

            const db = new NodeSqlite.DatabaseSync(srcDbPath);
            try {
              db.exec("PRAGMA journal_mode = WAL;");
              db.exec(`
                CREATE TABLE factory_evidence_artifacts (
                  artifact_id TEXT PRIMARY KEY NOT NULL,
                  content_sha256 TEXT NOT NULL
                ) WITHOUT ROWID;
                CREATE TABLE factory_snapshots (
                  snapshot_id TEXT PRIMARY KEY NOT NULL,
                  frame_sha256 TEXT NOT NULL,
                  rel_path TEXT NOT NULL
                ) WITHOUT ROWID;
                INSERT INTO factory_evidence_artifacts VALUES ('art-real-1', '${artSha}');
                INSERT INTO factory_snapshots VALUES ('snap-real-1', '${snapSha}', '${snapRelPath}');
              `);
            } finally {
              db.close();
            }

            const created = yield* creator.createBundle({
              dbPath: srcDbPath,
              bundleDir,
              backupId: BackupId.make("bkp-real-layout-1"),
              evidenceDir: srcEvidenceDir,
              snapshotsDir: srcSnapshotsDir,
              vaultPath: srcVaultPath,
              createdAtMs: 50_000,
            });
            assert.strictEqual(created.manifest.blobs.length, layout === "distinct" ? 2 : 1);
            assert.strictEqual(created.manifest.vaultFile, "factory-vault.enc.json");
            assert.isDefined(created.manifest.vaultSha256);

            // Safety guard: refuses overwriting an existing DB in-place without offlineConfirmed: true
            const inPlaceErr = yield* Effect.flip(
              verifier.restoreFromBundle({
                bundleDir,
                targetDbPath: srcDbPath,
              }),
            );
            assert.strictEqual(inPlaceErr.reason, "db_in_use");

            // Restore into target evidenceDir (flat), snapshotsDir (<runDir>/<sha>.png), and vaultPath
            const targetDbPath = NodePath.join(tmpDir, "restored", "statev2.sqlite");
            const targetEvidenceDir = NodePath.join(tmpDir, "restored", "evidence");
            const targetSnapshotsDir = NodePath.join(tmpDir, "restored", "snapshots");
            const targetVaultPath = NodePath.join(tmpDir, "restored", "factory-vault.enc.json");

            const noStorage = yield* Effect.flip(
              verifier.restoreFromBundle({ bundleDir, targetDbPath }),
            );
            assert.strictEqual(noStorage.reason, "io_error");
            assert.isFalse(NodeFS.existsSync(targetDbPath));
            const noSnapshotTarget = yield* Effect.flip(
              verifier.restoreFromBundle({ bundleDir, targetDbPath, targetEvidenceDir }),
            );
            assert.strictEqual(noSnapshotTarget.reason, "io_error");
            assert.isFalse(NodeFS.existsSync(targetDbPath));
            NodeFS.mkdirSync(targetSnapshotsDir, { recursive: true });
            const outside = NodePath.join(tmpDir, "unrelated");
            NodeFS.mkdirSync(outside);
            const link = NodePath.join(targetSnapshotsDir, "run_42");
            NodeFS.symlinkSync(outside, link, "dir");
            NodeFS.writeFileSync(targetDbPath, "previous");
            const unsafe = yield* Effect.flip(
              verifier.restoreFromBundle({
                bundleDir,
                targetDbPath,
                targetEvidenceDir,
                targetSnapshotsDir,
                offlineConfirmed: true,
              }),
            );
            assert.strictEqual(unsafe.reason, "io_error");
            assert.strictEqual(NodeFS.readFileSync(targetDbPath, "utf8"), "previous");
            assert.deepStrictEqual(NodeFS.readdirSync(outside), []);
            NodeFS.unlinkSync(link);
            NodeFS.unlinkSync(targetDbPath);
            const restored = yield* verifier.restoreFromBundle({
              bundleDir,
              targetDbPath,
              targetEvidenceDir,
              targetSnapshotsDir,
              targetVaultPath,
              enteredAtMs: 60_000,
            });
            assert.strictEqual(restored.restoredBlobCount, layout === "distinct" ? 2 : 1);
            assert.isTrue(restored.vaultRestored);
            assert.deepStrictEqual(
              new Uint8Array(NodeFS.readFileSync(NodePath.join(targetEvidenceDir, artSha))),
              artBytes,
            );
            assert.deepStrictEqual(
              new Uint8Array(NodeFS.readFileSync(NodePath.join(targetSnapshotsDir, snapRelPath))),
              snapBytes,
            );
            assert.strictEqual(NodeFS.readFileSync(targetVaultPath, "utf8"), vaultContent);
            assert.strictEqual(NodeFS.statSync(targetVaultPath).mode & 0o777, 0o600);

            if ((yield* HostProcess.Platform) !== "win32") {
              NodeFS.chmodSync(targetVaultPath, 0o644);
              const original = sha256Hex(NodeFS.readFileSync(targetDbPath));
              const publicVault = yield* Effect.exit(
                verifier.restoreFromBundle({
                  bundleDir,
                  targetDbPath,
                  targetEvidenceDir,
                  targetSnapshotsDir,
                  targetVaultPath,
                  offlineConfirmed: true,
                }),
              );
              assert.isTrue(Exit.isFailure(publicVault));
              assert.strictEqual(sha256Hex(NodeFS.readFileSync(targetDbPath)), original);
              NodeFS.chmodSync(targetVaultPath, 0o600);
            }

            // In-place overwrite succeeds ONLY when offlineConfirmed: true
            const offlineOverwrite = yield* verifier.restoreFromBundle({
              bundleDir,
              targetDbPath,
              targetEvidenceDir,
              targetSnapshotsDir,
              targetVaultPath,
              offlineConfirmed: true,
              enteredAtMs: 70_000,
            });
            assert.strictEqual(offlineOverwrite.backupId, BackupId.make("bkp-real-layout-1"));
          }).pipe(Effect.provide(testLayer));
        },
        (tmpDir) => Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      ),
  );
});

// @effect-diagnostics nodeBuiltinImport:off -- Spawns real child Node process and sends real SIGKILL mid-migration.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeSqlite from "node:sqlite";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const nowEpochMs = (): number => Effect.runSync(Clock.currentTimeMillis);

export interface UpgradeKillDrillReport {
  readonly mode: "autonomous_sigkill";
  readonly childPid: number;
  readonly terminationSignal: NodeJS.Signals | null;
  readonly checkpointSha256: string;
  readonly recoveredFromState: string;
  readonly rollbackDurationMs: number;
  readonly resumeCommitted: boolean;
  readonly integrityCheckOk: boolean;
  readonly openRequestsBefore: number;
  readonly openRequestsAfter: number;
  readonly activeHoldsBefore: number;
  readonly activeHoldsAfter: number;
  readonly outboundClaimsBefore: number;
  readonly outboundClaimsAfter: number;
  readonly newSchemaTablePresentAfterResume: boolean;
  readonly passed: boolean;
}

const SidecarSchema = Schema.Struct({
  upgradeId: Schema.String,
  fromVersion: Schema.String,
  toVersion: Schema.String,
  state: Schema.Literals(["started", "migrating", "committed", "rolled_back"]),
  checkpointPath: Schema.String,
  checkpointSha256: Schema.String,
  migrationStep: Schema.NullOr(Schema.String),
  startedAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
  completedAtMs: Schema.NullOr(Schema.Number),
});

const decodeSidecar = Schema.decodeUnknownSync(Schema.fromJsonString(SidecarSchema));
const encodeSidecar = Schema.encodeSync(Schema.fromJsonString(SidecarSchema));

const sha256File = (filePath: string): string =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");

const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/**
 * Child Node script spawned by the E-9 SIGKILL drill: creates a VACUUM INTO checkpoint,
 * records `started -> migrating`, applies step 1 + opens step 2 tx, then pauses for SIGKILL.
 */
const CHILD_UPGRADE_WORKER_SCRIPT = `
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

const dbPath = process.env.FACTORY_DRILL_DB_PATH;
const checkpointDir = process.env.FACTORY_DRILL_CHECKPOINT_DIR;
const upgradeId = process.env.FACTORY_DRILL_UPGRADE_ID;
const sidecarPath = dbPath + ".upgrade-journal.json";
const checkpointPath = NodePath.join(checkpointDir, upgradeId + ".checkpoint.sqlite");

const writeSidecar = (obj) => {
  const tmp = sidecarPath + ".tmp." + process.pid;
  NodeFs.writeFileSync(tmp, JSON.stringify(obj), "utf8");
  NodeFs.renameSync(tmp, sidecarPath);
};

NodeFs.mkdirSync(checkpointDir, { recursive: true });
const preDb = new DatabaseSync(dbPath);
preDb.exec("PRAGMA busy_timeout = 5000;");
preDb.exec("PRAGMA journal_mode = WAL;");
preDb.exec("VACUUM INTO '" + checkpointPath.replaceAll("'", "''") + "'");
preDb.close();

const checkpointSha = NodeCrypto.createHash("sha256")
  .update(NodeFs.readFileSync(checkpointPath))
  .digest("hex");
const startedAtMs = Date.now();

let state = {
  upgradeId,
  fromVersion: "1.0.0",
  toVersion: "1.1.0",
  state: "started",
  checkpointPath,
  checkpointSha256: checkpointSha,
  migrationStep: null,
  startedAtMs,
  updatedAtMs: startedAtMs,
  completedAtMs: null,
};
writeSidecar(state);

const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = 5000;");
db.exec("PRAGMA journal_mode = WAL;");
db.prepare(\`
  INSERT INTO factory_upgrade_journal (
    upgrade_id, from_version, to_version, state, checkpoint_path, checkpoint_sha256,
    migration_step, error_message, started_at_ms, updated_at_ms, completed_at_ms
  ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)
\`).run(
  state.upgradeId,
  state.fromVersion,
  state.toVersion,
  state.state,
  state.checkpointPath,
  state.checkpointSha256,
  state.migrationStep,
  state.startedAtMs,
  state.updatedAtMs
);

state = { ...state, state: "migrating", migrationStep: "step-1-partial-ddl", updatedAtMs: Date.now() };
writeSidecar(state);
db.prepare("UPDATE factory_upgrade_journal SET state = ?, migration_step = ?, updated_at_ms = ? WHERE upgrade_id = ?")
  .run(state.state, state.migrationStep, state.updatedAtMs, upgradeId);

// Apply partial step 1 DDL and start an uncommitted step 2 transaction right before SIGKILL.
db.exec("CREATE TABLE factory_v11_partial_step (id TEXT PRIMARY KEY NOT NULL, note TEXT NOT NULL)");
db.exec("INSERT INTO factory_v11_partial_step VALUES ('partial-1', 'mid-migration-before-sigkill')");

state = { ...state, migrationStep: "step-2-in-flight-tx", updatedAtMs: Date.now() };
writeSidecar(state);
db.prepare("UPDATE factory_upgrade_journal SET migration_step = ?, updated_at_ms = ? WHERE upgrade_id = ?")
  .run(state.migrationStep, state.updatedAtMs, upgradeId);

db.exec("BEGIN IMMEDIATE");
db.exec("INSERT INTO factory_v11_partial_step VALUES ('partial-2-uncommitted', 'will-be-killed')");

process.stdout.write("READY_FOR_SIGKILL\\n");
// Hold open until parent kills this process with real SIGKILL (kill -9)
setInterval(() => {}, 10_000);
`;

const seedPopulatedCoordinatorDb = (dbPath: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE factory_requests (
        request_id TEXT PRIMARY KEY NOT NULL,
        intent_revision INTEGER NOT NULL,
        last_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE factory_steering_holds (
        hold_id TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        active INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE factory_steering_effects (
        effect_key TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL,
        state TEXT NOT NULL,
        claimed_at_ms INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE factory_upgrade_journal (
        upgrade_id TEXT PRIMARY KEY NOT NULL,
        from_version TEXT NOT NULL,
        to_version TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('started', 'migrating', 'committed', 'rolled_back')),
        checkpoint_path TEXT NOT NULL,
        checkpoint_sha256 TEXT NOT NULL CHECK (length(checkpoint_sha256) = 64),
        migration_step TEXT,
        error_message TEXT,
        started_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        completed_at_ms INTEGER
      ) WITHOUT ROWID;
    `);

    db.exec(`
      INSERT INTO factory_requests VALUES
        ('req-open-1', 3, 21, 1000),
        ('req-open-2', 1, 9, 1010),
        ('req-open-3', 2, 15, 1020);

      INSERT INTO factory_steering_holds VALUES
        ('hold-active-1', 'req-open-1', 'awaiting_pm_decision', 1),
        ('hold-active-2', 'req-open-2', 'budget_review', 1);

      INSERT INTO factory_steering_effects VALUES
        ('eff-claim-1', 'req-open-1', 'claimed', 1050),
        ('eff-claim-2', 'req-open-2', 'dispatched', 1060),
        ('eff-claim-3', 'req-open-3', 'claimed', 1070);
    `);
  } finally {
    db.close();
  }
};

const snapshotCoreCounts = (dbPath: string) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    const requests = db
      .prepare(
        "SELECT request_id, intent_revision, last_seq FROM factory_requests ORDER BY request_id",
      )
      .all();
    const holds = db
      .prepare(
        "SELECT hold_id, request_id, reason, active FROM factory_steering_holds WHERE active = 1 ORDER BY hold_id",
      )
      .all();
    const claims = db
      .prepare(
        "SELECT effect_key, request_id, state FROM factory_steering_effects ORDER BY effect_key",
      )
      .all();
    const integrity = db.prepare("PRAGMA integrity_check").get() as
      | { readonly integrity_check?: string }
      | undefined;
    return {
      requests,
      holds,
      claims,
      integrityOk: integrity?.integrity_check === "ok",
    };
  } finally {
    db.close();
  }
};

const spawnAndSigkillMidMigration = (
  dbPath: string,
  checkpointDir: string,
  upgradeId: string,
): Promise<{ readonly pid: number; readonly signal: NodeJS.Signals | null }> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", CHILD_UPGRADE_WORKER_SCRIPT],
      {
        env: {
          ...process.env,
          FACTORY_DRILL_DB_PATH: dbPath,
          FACTORY_DRILL_CHECKPOINT_DIR: checkpointDir,
          FACTORY_DRILL_UPGRADE_ID: upgradeId,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stderrBuf = "";
    let stdoutBuf = "";
    let killed = false;

    // @effect-diagnostics-next-line globalTimers:off -- Child-process SIGKILL test deadline.
    const timer = setTimeout(() => {
      if (!killed) {
        child.kill("SIGKILL");
      }
      reject(new Error(`Timed out waiting for child READY_FOR_SIGKILL. stderr=${stderrBuf}`));
    }, 15_000);

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      if (!killed && stdoutBuf.includes("READY_FOR_SIGKILL")) {
        killed = true;
        child.kill("SIGKILL");
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("exit", (_code, signal) => {
      clearTimeout(timer);
      if (!killed) {
        reject(
          new Error(`Child exited before SIGKILL: signal=${String(signal)} stderr=${stderrBuf}`),
        );
        return;
      }
      resolve({ pid: child.pid ?? -1, signal });
    });
  });

/**
 * Executes the E-9 real `SIGKILL` upgrade recovery drill end-to-end: spawns child mid-migration,
 * sends real `SIGKILL`, recovers from verified checkpoint, resumes to `committed`, and checks rows.
 */
export const runUpgradeKillDrill = async (): Promise<UpgradeKillDrillReport> => {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-e9-sigkill-drill-"));
  try {
    const dbPath = NodePath.join(tmpDir, "coordinator.sqlite");
    const checkpointDir = NodePath.join(tmpDir, "checkpoints");
    const upgradeId = `upg-sigkill-${NodeCrypto.randomUUID().slice(0, 8)}`;

    seedPopulatedCoordinatorDb(dbPath);
    const before = snapshotCoreCounts(dbPath);

    // Phase 1: Spawn real child process and send real SIGKILL mid-migration
    const killResult = await spawnAndSigkillMidMigration(dbPath, checkpointDir, upgradeId);

    // Phase 2: Restart recovery runner -> detect incomplete 'migrating' upgrade -> verify checkpoint -> rollback
    const rollbackStart = NodePerfHooks.performance.now();
    const sidecarPath = `${dbPath}.upgrade-journal.json`;
    const incomplete = decodeSidecar(NodeFS.readFileSync(sidecarPath, "utf8"));
    const actualCheckpointSha = sha256File(incomplete.checkpointPath);
    if (actualCheckpointSha !== incomplete.checkpointSha256) {
      throw new Error("Checkpoint SHA-256 mismatch during SIGKILL recovery!");
    }

    const stagingPath = `${dbPath}.restoring.${process.pid}`;
    NodeFS.copyFileSync(incomplete.checkpointPath, stagingPath);
    NodeFS.rmSync(`${dbPath}-wal`, { force: true });
    NodeFS.rmSync(`${dbPath}-shm`, { force: true });
    NodeFS.renameSync(stagingPath, dbPath);

    const rolledAtMs = nowEpochMs();
    const rolledSidecar = {
      ...incomplete,
      state: "rolled_back" as const,
      updatedAtMs: rolledAtMs,
      completedAtMs: rolledAtMs,
    };
    NodeFS.writeFileSync(sidecarPath, encodeSidecar(rolledSidecar), "utf8");

    const rollbackDb = new NodeSqlite.DatabaseSync(dbPath);
    try {
      rollbackDb.exec("PRAGMA busy_timeout = 5000;");
      rollbackDb.exec("PRAGMA journal_mode = WAL;");
      // Confirm partial mid-migration table is completely gone after rollback
      const partialTable = rollbackDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_v11_partial_step'",
        )
        .get();
      if (partialTable !== undefined) {
        throw new Error("Partial mid-migration table survived rollback!");
      }
      rollbackDb
        .prepare(
          `
          INSERT INTO factory_upgrade_journal (
            upgrade_id, from_version, to_version, state, checkpoint_path, checkpoint_sha256,
            migration_step, error_message, started_at_ms, updated_at_ms, completed_at_ms
          ) VALUES (?, ?, ?, 'rolled_back', ?, ?, ?, 'Recovered from SIGKILL', ?, ?, ?)
          ON CONFLICT(upgrade_id) DO UPDATE SET
            state = 'rolled_back', updated_at_ms = excluded.updated_at_ms, completed_at_ms = excluded.completed_at_ms
        `,
        )
        .run(
          incomplete.upgradeId,
          incomplete.fromVersion,
          incomplete.toVersion,
          incomplete.checkpointPath,
          incomplete.checkpointSha256,
          incomplete.migrationStep,
          incomplete.startedAtMs,
          rolledAtMs,
          rolledAtMs,
        );
    } finally {
      rollbackDb.close();
    }
    const rollbackDurationMs =
      Math.round((NodePerfHooks.performance.now() - rollbackStart) * 100) / 100;

    // Phase 3: Cleanly re-run upgrade to completion ('committed')
    const resumeUpgradeId = `${upgradeId}-retry`;
    const resumeCkptPath = NodePath.join(checkpointDir, `${resumeUpgradeId}.checkpoint.sqlite`);
    const resumeDb = new NodeSqlite.DatabaseSync(dbPath);
    let resumeCommitted = false;
    let newSchemaTablePresentAfterResume = false;
    try {
      resumeDb.exec("PRAGMA busy_timeout = 5000;");
      resumeDb.exec("PRAGMA journal_mode = WAL;");
      resumeDb.exec(`VACUUM INTO ${sqlLiteral(resumeCkptPath)}`);
      const resumeSha = sha256File(resumeCkptPath);
      const nowMs = nowEpochMs();
      resumeDb
        .prepare(
          `
          INSERT INTO factory_upgrade_journal (
            upgrade_id, from_version, to_version, state, checkpoint_path, checkpoint_sha256,
            migration_step, error_message, started_at_ms, updated_at_ms, completed_at_ms
          ) VALUES (?, '1.0.0', '1.1.0', 'migrating', ?, ?, 'step-1-final', NULL, ?, ?, NULL)
        `,
        )
        .run(resumeUpgradeId, resumeCkptPath, resumeSha, nowMs, nowMs);

      resumeDb.exec(
        "CREATE TABLE factory_v11_ready (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) WITHOUT ROWID",
      );
      resumeDb.exec("INSERT INTO factory_v11_ready VALUES ('upgraded_to', '1.1.0')");
      const doneMs = nowEpochMs();
      resumeDb
        .prepare(
          "UPDATE factory_upgrade_journal SET state = 'committed', updated_at_ms = ?, completed_at_ms = ? WHERE upgrade_id = ?",
        )
        .run(doneMs, doneMs, resumeUpgradeId);

      const finalRow = resumeDb
        .prepare("SELECT state FROM factory_upgrade_journal WHERE upgrade_id = ?")
        .get(resumeUpgradeId) as { readonly state: string } | undefined;
      resumeCommitted = finalRow?.state === "committed";
      newSchemaTablePresentAfterResume =
        resumeDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_v11_ready'",
          )
          .get() !== undefined;
    } finally {
      resumeDb.close();
    }

    const after = snapshotCoreCounts(dbPath);
    const rowsIdentical =
      JSON.stringify(before.requests) === JSON.stringify(after.requests) &&
      JSON.stringify(before.holds) === JSON.stringify(after.holds) &&
      JSON.stringify(before.claims) === JSON.stringify(after.claims);

    const passed =
      killResult.signal === "SIGKILL" &&
      incomplete.state === "migrating" &&
      resumeCommitted &&
      newSchemaTablePresentAfterResume &&
      after.integrityOk &&
      rowsIdentical;

    return {
      mode: "autonomous_sigkill",
      childPid: killResult.pid,
      terminationSignal: killResult.signal,
      checkpointSha256: incomplete.checkpointSha256,
      recoveredFromState: incomplete.state,
      rollbackDurationMs,
      resumeCommitted,
      integrityCheckOk: after.integrityOk,
      openRequestsBefore: before.requests.length,
      openRequestsAfter: after.requests.length,
      activeHoldsBefore: before.holds.length,
      activeHoldsAfter: after.holds.length,
      outboundClaimsBefore: before.claims.length,
      outboundClaimsAfter: after.claims.length,
      newSchemaTablePresentAfterResume,
      passed,
    };
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
};

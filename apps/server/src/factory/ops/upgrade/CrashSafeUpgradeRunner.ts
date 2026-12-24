// oxlint-disable effecttsgo/node-builtin-import -- Pre-upgrade VACUUM INTO checkpointing, atomic sidecar journal, and SQLite recovery.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const nowEpochMs = (): number => Effect.runSync(Clock.currentTimeMillis);

export type UpgradeJournalState = "started" | "migrating" | "committed" | "rolled_back";

export class CrashSafeUpgradeError extends Schema.TaggedError<CrashSafeUpgradeError>()(
  "CrashSafeUpgradeError",
  {
    reason: Schema.Literals([
      "incomplete_upgrade_present",
      "checkpoint_failed",
      "checkpoint_corrupted",
      "migration_failed_rolled_back",
      "rollback_failed",
      "integrity_check_failed",
      "io_error",
    ]),
    message: Schema.String,
    upgradeId: Schema.optional(Schema.String),
  },
) {}

export interface UpgradeStep {
  readonly id: string;
  readonly apply: (db: NodeSqlite.DatabaseSync) => void | Promise<void>;
}

export interface UpgradeRunInput {
  readonly dbPath: string;
  readonly checkpointDir: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly steps: ReadonlyArray<UpgradeStep>;
  readonly upgradeId?: string;
  readonly autoRecoverIncomplete?: boolean;
  readonly onBeforeStep?: (stepId: string) => void | Promise<void>;
}

export interface UpgradeRunResult {
  readonly upgradeId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly state: "committed";
  readonly checkpointPath: string;
  readonly checkpointSha256: Sha256Hex;
  readonly appliedSteps: ReadonlyArray<string>;
  readonly integrityOk: boolean;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
}

export interface UpgradeRecoveryResult {
  readonly recovered: boolean;
  readonly upgradeId: string | null;
  readonly previousState: UpgradeJournalState | null;
  readonly finalState: "rolled_back" | null;
  readonly checkpointPath: string | null;
  readonly checkpointSha256: Sha256Hex | null;
  readonly integrityOk: boolean;
  readonly recoveryDurationMs: number;
}

const UpgradeSidecarSchema = Schema.Struct({
  upgradeId: Schema.String,
  fromVersion: Schema.String,
  toVersion: Schema.String,
  state: Schema.Literals(["started", "migrating", "committed", "rolled_back"]),
  checkpointPath: Schema.String,
  checkpointSha256: Schema.String,
  migrationStep: Schema.NullOr(Schema.String),
  errorMessage: Schema.NullOr(Schema.String),
  startedAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
  completedAtMs: Schema.NullOr(Schema.Number),
});
type UpgradeSidecarRecord = typeof UpgradeSidecarSchema.Type;

const encodeSidecarJson = Schema.encodeSync(Schema.fromJsonString(UpgradeSidecarSchema));
const decodeSidecarJson = Schema.decodeUnknownSync(Schema.fromJsonString(UpgradeSidecarSchema));

const sha256File = (filePath: string): Sha256Hex => {
  const bytes = NodeFS.readFileSync(filePath);
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
};

const sqlStringLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export const sidecarJournalPathForDb = (dbPath: string): string => `${dbPath}.upgrade-journal.json`;

const fsyncFileSync = (filePath: string): void => {
  const fd = NodeFS.openSync(filePath, "r+");
  try {
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
};

const fsyncDirBestEffortSync = (dirPath: string): void => {
  try {
    const fd = NodeFS.openSync(dirPath, "r");
    try {
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    // Some filesystems do not support fsync on directory descriptors.
  }
};

const writeSidecarAtomic = (dbPath: string, record: UpgradeSidecarRecord): void => {
  const target = sidecarJournalPathForDb(dbPath);
  const tmp = `${target}.tmp.${process.pid}.${NodeCrypto.randomUUID()}`;
  const fd = NodeFS.openSync(tmp, "wx", 0o600);
  try {
    NodeFS.writeFileSync(fd, encodeSidecarJson(record), "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  NodeFS.renameSync(tmp, target);
  fsyncDirBestEffortSync(NodePath.dirname(target));
};

const readSidecarIfExists = (dbPath: string): UpgradeSidecarRecord | null => {
  const target = sidecarJournalPathForDb(dbPath);
  if (!NodeFS.existsSync(target)) return null;
  const raw = NodeFS.readFileSync(target, "utf8");
  return decodeSidecarJson(raw);
};

export const hasPendingUpgradeSidecar = (dbPath: string): boolean => {
  const journal = readSidecarIfExists(dbPath);
  return journal?.state === "started" || journal?.state === "migrating";
};

const ensureUpgradeJournalTable = (db: NodeSqlite.DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS factory_upgrade_journal (
      upgrade_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(upgrade_id)) > 0),
      from_version TEXT NOT NULL CHECK (length(trim(from_version)) > 0),
      to_version TEXT NOT NULL CHECK (length(trim(to_version)) > 0),
      state TEXT NOT NULL CHECK (state IN ('started', 'migrating', 'committed', 'rolled_back')),
      checkpoint_path TEXT NOT NULL CHECK (length(trim(checkpoint_path)) > 0),
      checkpoint_sha256 TEXT NOT NULL CHECK (length(checkpoint_sha256) = 64),
      migration_step TEXT CHECK (migration_step IS NULL OR length(trim(migration_step)) > 0),
      error_message TEXT,
      started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
      updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
      completed_at_ms INTEGER CHECK (completed_at_ms IS NULL OR completed_at_ms >= 0)
    ) WITHOUT ROWID
  `);
};

const isCrashSafeUpgradeError = Schema.is(CrashSafeUpgradeError);

const upsertJournalRow = (db: NodeSqlite.DatabaseSync, record: UpgradeSidecarRecord): void => {
  ensureUpgradeJournalTable(db);
  db.prepare(
    `
    INSERT INTO factory_upgrade_journal (
      upgrade_id, from_version, to_version, state, checkpoint_path, checkpoint_sha256,
      migration_step, error_message, started_at_ms, updated_at_ms, completed_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(upgrade_id) DO UPDATE SET
      state = excluded.state,
      migration_step = excluded.migration_step,
      error_message = excluded.error_message,
      updated_at_ms = excluded.updated_at_ms,
      completed_at_ms = excluded.completed_at_ms
  `,
  ).run(
    record.upgradeId,
    record.fromVersion,
    record.toVersion,
    record.state,
    record.checkpointPath,
    record.checkpointSha256,
    record.migrationStep,
    record.errorMessage,
    record.startedAtMs,
    record.updatedAtMs,
    record.completedAtMs,
  );
};

const checkSqliteIntegrity = (db: NodeSqlite.DatabaseSync): boolean => {
  const row = db.prepare("PRAGMA integrity_check").get() as
    | { readonly integrity_check?: string }
    | undefined;
  return row?.integrity_check === "ok";
};

const verifyDatabase = (path: string) => {
  const db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
  try {
    if (!checkSqliteIntegrity(db))
      throw new CrashSafeUpgradeError({
        reason: "integrity_check_failed",
        message:
          "SQLite integrity check failed. Preserve the database and select a verified checkpoint.",
      });
  } finally {
    db.close();
  }
};

const restoreDbFromCheckpoint = (
  dbPath: string,
  checkpointPath: string,
  expectedSha256: Sha256Hex,
): void => {
  if (!NodeFS.existsSync(checkpointPath)) {
    throw new CrashSafeUpgradeError({
      reason: "checkpoint_corrupted",
      message: `Pre-upgrade checkpoint missing at ${checkpointPath}.`,
    });
  }
  if (!NodeFS.lstatSync(checkpointPath).isFile())
    throw new CrashSafeUpgradeError({
      reason: "checkpoint_corrupted",
      message: "Select a regular checkpoint file without symlinks.",
    });
  const stagingPath = `${dbPath}.restoring.${process.pid}.${NodeCrypto.randomUUID()}`;
  NodeFS.copyFileSync(checkpointPath, stagingPath, NodeFS.constants.COPYFILE_EXCL);
  try {
    const actualSha = sha256File(stagingPath);
    if (actualSha !== expectedSha256) {
      throw new CrashSafeUpgradeError({
        reason: "checkpoint_corrupted",
        message: `Pre-upgrade checkpoint SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}.`,
      });
    }
    verifyDatabase(stagingPath);
    fsyncFileSync(stagingPath);
    // Remove WAL and SHM sidecars before swapping so no torn WAL frames from the killed upgrade replay.
    NodeFS.rmSync(`${dbPath}-wal`, { force: true });
    NodeFS.rmSync(`${dbPath}-shm`, { force: true });
    NodeFS.renameSync(stagingPath, dbPath);
    fsyncDirBestEffortSync(NodePath.dirname(dbPath));
  } finally {
    NodeFS.rmSync(stagingPath, { force: true });
  }
};

const readDbJournalRow = (dbPath: string, upgradeId?: string): UpgradeSidecarRecord | null => {
  if (!NodeFS.existsSync(dbPath)) return null;
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    const hasTable = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_upgrade_journal'",
      )
      .get();
    if (hasTable === undefined) return null;
    const row = (
      upgradeId !== undefined
        ? db
            .prepare(
              `
          SELECT
            upgrade_id, from_version, to_version, state, checkpoint_path, checkpoint_sha256,
            migration_step, error_message, started_at_ms, updated_at_ms, completed_at_ms
          FROM factory_upgrade_journal
          WHERE upgrade_id = ?
          LIMIT 1
        `,
            )
            .get(upgradeId)
        : db
            .prepare(
              `
          SELECT
            upgrade_id, from_version, to_version, state, checkpoint_path, checkpoint_sha256,
            migration_step, error_message, started_at_ms, updated_at_ms, completed_at_ms
          FROM factory_upgrade_journal
          WHERE state IN ('started', 'migrating')
          ORDER BY started_at_ms DESC
          LIMIT 1
        `,
            )
            .get()
    ) as
      | {
          readonly upgrade_id: string;
          readonly from_version: string;
          readonly to_version: string;
          readonly state: UpgradeJournalState;
          readonly checkpoint_path: string;
          readonly checkpoint_sha256: string;
          readonly migration_step: string | null;
          readonly error_message: string | null;
          readonly started_at_ms: number;
          readonly updated_at_ms: number;
          readonly completed_at_ms: number | null;
        }
      | undefined;
    if (row === undefined) return null;
    return {
      upgradeId: row.upgrade_id,
      fromVersion: row.from_version,
      toVersion: row.to_version,
      state: row.state,
      checkpointPath: row.checkpoint_path,
      checkpointSha256: row.checkpoint_sha256,
      migrationStep: row.migration_step,
      errorMessage: row.error_message,
      startedAtMs: row.started_at_ms,
      updatedAtMs: row.updated_at_ms,
      completedAtMs: row.completed_at_ms,
    };
  } finally {
    db.close();
  }
};

// A sidecar can describe a live async migration. Lock a separate inode because rollback
// replaces the database. SQLite drops the lock automatically if the owner crashes.
const withUpgradeLock = async <T>(dbPath: string, run: () => T | Promise<T>): Promise<T> => {
  const path = NodeFS.existsSync(dbPath) ? NodeFS.realpathSync(dbPath) : NodePath.resolve(dbPath);
  const lock = new NodeSqlite.DatabaseSync(`${path}.upgrade-lock`);
  try {
    try {
      lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    } catch (cause) {
      if (!(cause instanceof Error && "errcode" in cause && cause.errcode === 5)) throw cause;
      throw new CrashSafeUpgradeError({
        reason: "incomplete_upgrade_present",
        message:
          "An upgrade is running. Wait for it to finish before starting recovery or another upgrade.",
      });
    }
    return await run();
  } finally {
    lock.close();
  }
};

const findIncompleteJournalRecord = (dbPath: string): UpgradeSidecarRecord | null => {
  const sidecar = readSidecarIfExists(dbPath);
  if (sidecar === null) return readDbJournalRow(dbPath);

  const dbRow = readDbJournalRow(dbPath, sidecar.upgradeId);
  if (
    sidecar.state === "committed" &&
    (dbRow?.state === "started" || dbRow?.state === "migrating")
  ) {
    // The sidecar commits first. Repair a crash before the corresponding database update.
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      if (!checkSqliteIntegrity(db)) {
        throw new CrashSafeUpgradeError({
          reason: "integrity_check_failed",
          message: "Check database integrity before repairing the committed upgrade journal.",
        });
      }
      upsertJournalRow(db, sidecar);
    } finally {
      db.close();
    }
  } else if (sidecar.state === "started" || sidecar.state === "migrating") {
    if (dbRow?.state !== "committed" && dbRow?.state !== "rolled_back") return sidecar;
    writeSidecarAtomic(dbPath, dbRow);
  }

  return readDbJournalRow(dbPath);
};

const assertReplayIsCurrent = (dbPath: string, pending: UpgradeSidecarRecord) => {
  if (!NodeFS.existsSync(dbPath)) return;
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_upgrade_journal'",
        )
        .get()
    )
      return;
    const conflict = db
      .prepare(`
      SELECT 1 FROM factory_upgrade_journal
      WHERE upgrade_id <> ? AND (state IN ('started', 'migrating') OR completed_at_ms > ?)
      LIMIT 1
    `)
      .get(pending.upgradeId, pending.startedAtMs);
    if (conflict) {
      throw new CrashSafeUpgradeError({
        reason: "incomplete_upgrade_present",
        upgradeId: pending.upgradeId,
        message:
          "Another upgrade is incomplete or landed later. Check the upgrade journal before restoring a checkpoint.",
      });
    }
  } finally {
    db.close();
  }
};

const recoverInterruptedUpgradeSync = (dbPath: string): UpgradeRecoveryResult => {
  const startedPerf = nowEpochMs();
  const incomplete = findIncompleteJournalRecord(dbPath);
  if (incomplete === null) {
    verifyDatabase(dbPath);
    return {
      recovered: false,
      upgradeId: null,
      previousState: null,
      finalState: null,
      checkpointPath: null,
      checkpointSha256: null,
      integrityOk: true,
      recoveryDurationMs: Math.max(0, nowEpochMs() - startedPerf),
    };
  }

  assertReplayIsCurrent(dbPath, incomplete);
  restoreDbFromCheckpoint(dbPath, incomplete.checkpointPath, incomplete.checkpointSha256);

  const nowMs = nowEpochMs();
  const rolledBackRecord: UpgradeSidecarRecord = {
    ...incomplete,
    state: "rolled_back",
    errorMessage:
      incomplete.errorMessage ??
      `Recovered interrupted upgrade from state=${incomplete.state} (step=${incomplete.migrationStep ?? "init"}).`,
    updatedAtMs: nowMs,
    completedAtMs: nowMs,
  };

  const db = new NodeSqlite.DatabaseSync(dbPath);
  let integrityOk = false;
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    integrityOk = checkSqliteIntegrity(db);
    if (!integrityOk) {
      throw new CrashSafeUpgradeError({
        reason: "integrity_check_failed",
        upgradeId: incomplete.upgradeId,
        message: `SQLite PRAGMA integrity_check failed after rollback of ${incomplete.upgradeId}.`,
      });
    }
    upsertJournalRow(db, rolledBackRecord);
  } finally {
    db.close();
  }

  writeSidecarAtomic(dbPath, rolledBackRecord);

  return {
    recovered: true,
    upgradeId: incomplete.upgradeId,
    previousState: incomplete.state,
    finalState: "rolled_back",
    checkpointPath: incomplete.checkpointPath,
    checkpointSha256: incomplete.checkpointSha256,
    integrityOk,
    recoveryDurationMs: Math.max(0, nowEpochMs() - startedPerf),
  };
};

const runCrashSafeUpgradeAsync = async (input: UpgradeRunInput): Promise<UpgradeRunResult> => {
  const upgradeId = input.upgradeId ?? `upg-${NodeCrypto.randomUUID()}`;
  if (
    !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(upgradeId) ||
    !NodeFS.statSync(input.dbPath, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new CrashSafeUpgradeError({
      reason: "checkpoint_failed",
      message:
        "Select an existing database and a unique upgrade ID using letters, digits, dots, underscores or hyphens.",
    });
  }
  const existingIncomplete = findIncompleteJournalRecord(input.dbPath);
  if (existingIncomplete !== null) {
    if (input.autoRecoverIncomplete) {
      recoverInterruptedUpgradeSync(input.dbPath);
    } else {
      throw new CrashSafeUpgradeError({
        reason: "incomplete_upgrade_present",
        upgradeId: existingIncomplete.upgradeId,
        message: `Incomplete upgrade ${existingIncomplete.upgradeId} in state=${existingIncomplete.state} must be recovered before starting a new upgrade.`,
      });
    }
  }

  const startedAtMs = nowEpochMs();
  NodeFS.mkdirSync(input.checkpointDir, { recursive: true, mode: 0o700 });
  const checkpointPath = NodePath.resolve(input.checkpointDir, `${upgradeId}.checkpoint.sqlite`);

  if (
    NodeFS.lstatSync(checkpointPath, { throwIfNoEntry: false }) ||
    readDbJournalRow(input.dbPath, upgradeId)
  ) {
    throw new CrashSafeUpgradeError({
      reason: "checkpoint_failed",
      upgradeId,
      message:
        "Checkpoint or upgrade ID already exists. Preserve the previous checkpoint and retry with a new upgrade ID.",
    });
  }
  // Step 1: Take consistent pre-upgrade SQLite snapshot via VACUUM INTO
  let checkpointSha256: Sha256Hex;
  const preDb = new NodeSqlite.DatabaseSync(input.dbPath);
  try {
    preDb.exec("PRAGMA busy_timeout = 5000;");
    preDb.exec("PRAGMA journal_mode = WAL;");
    ensureUpgradeJournalTable(preDb);
    NodeFS.closeSync(NodeFS.openSync(checkpointPath, "wx", 0o600));
    preDb.exec(`VACUUM INTO ${sqlStringLiteral(checkpointPath)}`);
  } catch (cause) {
    throw new CrashSafeUpgradeError({
      reason: "checkpoint_failed",
      upgradeId,
      message: `Failed to create pre-upgrade VACUUM INTO checkpoint: ${String(cause)}`,
    });
  } finally {
    preDb.close();
  }
  verifyDatabase(checkpointPath);
  fsyncFileSync(checkpointPath);
  fsyncDirBestEffortSync(input.checkpointDir);
  checkpointSha256 = sha256File(checkpointPath);

  let record: UpgradeSidecarRecord = {
    upgradeId,
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    state: "started",
    checkpointPath,
    checkpointSha256,
    migrationStep: null,
    errorMessage: null,
    startedAtMs,
    updatedAtMs: startedAtMs,
    completedAtMs: null,
  };

  // Step 2: Persist started -> migrating state durably in sidecar + DB journal
  writeSidecarAtomic(input.dbPath, record);
  const appliedSteps: Array<string> = [];
  let committed = false;
  const db = new NodeSqlite.DatabaseSync(input.dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    upsertJournalRow(db, record);

    record = {
      ...record,
      state: "migrating",
      updatedAtMs: nowEpochMs(),
    };
    writeSidecarAtomic(input.dbPath, record);
    upsertJournalRow(db, record);

    for (const step of input.steps) {
      record = {
        ...record,
        migrationStep: step.id,
        updatedAtMs: nowEpochMs(),
      };
      writeSidecarAtomic(input.dbPath, record);
      upsertJournalRow(db, record);
      if (input.onBeforeStep !== undefined) {
        await input.onBeforeStep(step.id);
      }
      await step.apply(db);
      appliedSteps.push(step.id);
    }

    const integrityOk = checkSqliteIntegrity(db);
    if (!integrityOk) {
      throw new Error("SQLite PRAGMA integrity_check failed after applying upgrade steps.");
    }

    const completedAtMs = nowEpochMs();
    record = {
      ...record,
      state: "committed",
      updatedAtMs: completedAtMs,
      completedAtMs,
    };
    // S3-22: Write fsynced sidecar "committed" BEFORE DB journal so a crash between the two never rolls back a committed upgrade.
    writeSidecarAtomic(input.dbPath, record);
    committed = true;
    upsertJournalRow(db, record);

    return {
      upgradeId,
      fromVersion: input.fromVersion,
      toVersion: input.toVersion,
      state: "committed",
      checkpointPath,
      checkpointSha256,
      appliedSteps,
      integrityOk,
      startedAtMs,
      completedAtMs,
    };
  } catch (cause) {
    if (committed) {
      throw new CrashSafeUpgradeError({
        reason: "io_error",
        upgradeId,
        message: `Upgrade ${upgradeId} committed, but its database journal needs repair. Run recoverInterrupted before retrying any migration.`,
      });
    }
    db.close();
    try {
      restoreDbFromCheckpoint(input.dbPath, checkpointPath, checkpointSha256);
      const rolledAtMs = nowEpochMs();
      const rolledRecord: UpgradeSidecarRecord = {
        ...record,
        state: "rolled_back",
        errorMessage: String(cause),
        updatedAtMs: rolledAtMs,
        completedAtMs: rolledAtMs,
      };
      const restoredDb = new NodeSqlite.DatabaseSync(input.dbPath);
      try {
        restoredDb.exec("PRAGMA busy_timeout = 5000;");
        restoredDb.exec("PRAGMA journal_mode = WAL;");
        upsertJournalRow(restoredDb, rolledRecord);
      } finally {
        restoredDb.close();
      }
      writeSidecarAtomic(input.dbPath, rolledRecord);
    } catch (rollbackCause) {
      throw new CrashSafeUpgradeError({
        reason: "rollback_failed",
        upgradeId,
        message: `Upgrade failed (${String(cause)}) and rollback also failed: ${String(rollbackCause)}`,
      });
    }
    throw new CrashSafeUpgradeError({
      reason: "migration_failed_rolled_back",
      upgradeId,
      message: `Upgrade ${upgradeId} failed at step ${record.migrationStep ?? "unknown"} and rolled back cleanly: ${String(cause)}`,
    });
  } finally {
    try {
      db.close();
    } catch {
      // already closed during rollback path
    }
  }
};

const runCrashSafeUpgrade = Effect.fn("CrashSafeUpgradeRunner.runCrashSafeUpgrade")(function* (
  input: UpgradeRunInput,
) {
  return yield* Effect.tryPromise({
    try: () => withUpgradeLock(input.dbPath, () => runCrashSafeUpgradeAsync(input)),
    catch: (cause) =>
      isCrashSafeUpgradeError(cause)
        ? cause
        : new CrashSafeUpgradeError({
            reason: "io_error",
            message: String(cause),
          }),
  });
});

const recoverInterruptedUpgrade = Effect.fn("CrashSafeUpgradeRunner.recoverInterruptedUpgrade")(
  function* (dbPath: string) {
    return yield* Effect.tryPromise({
      try: () => withUpgradeLock(dbPath, () => recoverInterruptedUpgradeSync(dbPath)),
      catch: (cause) =>
        isCrashSafeUpgradeError(cause)
          ? cause
          : new CrashSafeUpgradeError({
              reason: "rollback_failed",
              message: String(cause),
            }),
    });
  },
);

export class CrashSafeUpgradeRunner extends Context.Service<
  CrashSafeUpgradeRunner,
  {
    readonly runUpgrade: (
      input: UpgradeRunInput,
    ) => Effect.Effect<UpgradeRunResult, CrashSafeUpgradeError>;
    readonly recoverInterrupted: (
      dbPath: string,
    ) => Effect.Effect<UpgradeRecoveryResult, CrashSafeUpgradeError>;
  }
>()("t3/factory/ops/upgrade/CrashSafeUpgradeRunner") {}

export const layer: Layer.Layer<CrashSafeUpgradeRunner> = Layer.succeed(
  CrashSafeUpgradeRunner,
  CrashSafeUpgradeRunner.of({
    runUpgrade: runCrashSafeUpgrade,
    recoverInterrupted: recoverInterruptedUpgrade,
  }),
);

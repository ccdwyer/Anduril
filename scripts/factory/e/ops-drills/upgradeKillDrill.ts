// oxlint-disable effecttsgo/node-builtin-import -- Spawns real child Node process driving shipped CrashSafeUpgradeRunner and sends real SIGKILL mid-migration.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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

interface ShippedUpgradeStep {
  readonly id: string;
  readonly apply: (db: NodeSqlite.DatabaseSync) => void | Promise<void>;
}

interface ShippedUpgradeRunnerService {
  readonly runUpgrade: (input: {
    readonly dbPath: string;
    readonly checkpointDir: string;
    readonly fromVersion: string;
    readonly toVersion: string;
    readonly steps: ReadonlyArray<ShippedUpgradeStep>;
    readonly upgradeId?: string;
    readonly autoRecoverIncomplete?: boolean;
    readonly onBeforeStep?: (stepId: string) => void | Promise<void>;
  }) => Effect.Effect<
    {
      readonly upgradeId: string;
      readonly state: "committed";
      readonly checkpointPath: string;
      readonly checkpointSha256: string;
      readonly integrityOk: boolean;
    },
    Error
  >;
  readonly recoverInterrupted: (dbPath: string) => Effect.Effect<
    {
      readonly recovered: boolean;
      readonly upgradeId: string | null;
      readonly previousState: string | null;
      readonly finalState: "rolled_back" | null;
      readonly checkpointPath: string | null;
      readonly checkpointSha256: string | null;
      readonly integrityOk: boolean;
      readonly recoveryDurationMs: number;
    },
    Error
  >;
}

class ShippedUpgradeRunnerTag extends Context.Service<
  ShippedUpgradeRunnerTag,
  ShippedUpgradeRunnerService
>()("@t3tools/scripts/factory/e/ops-drills/upgradeKillDrill/ShippedUpgradeRunnerTag") {}

const UPGRADE_RUNNER_MODULE_URL = new URL(
  "../../../../apps/server/src/factory/ops/upgrade/CrashSafeUpgradeRunner.ts",
  import.meta.url,
).href;

const loadShippedUpgradeRunner = async (): Promise<{
  readonly CrashSafeUpgradeRunner: typeof ShippedUpgradeRunnerTag;
  readonly layer: Layer.Layer<ShippedUpgradeRunnerTag>;
}> =>
  (await import(UPGRADE_RUNNER_MODULE_URL)) as {
    readonly CrashSafeUpgradeRunner: typeof ShippedUpgradeRunnerTag;
    readonly layer: Layer.Layer<ShippedUpgradeRunnerTag>;
  };

/**
 * Child Node script spawned by the E-9 SIGKILL drill: imports and drives the REAL shipped
 * `CrashSafeUpgradeRunner.runUpgrade`, applies step 1 DDL, starts step 2, and pauses for real SIGKILL.
 */
const CHILD_UPGRADE_WORKER_SCRIPT = `
import * as Effect from "effect/Effect";

const dbPath = process.env.FACTORY_DRILL_DB_PATH;
const checkpointDir = process.env.FACTORY_DRILL_CHECKPOINT_DIR;
const upgradeId = process.env.FACTORY_DRILL_UPGRADE_ID;
const runnerUrl = process.env.FACTORY_DRILL_RUNNER_URL;

const mod = await import(runnerUrl);

await Effect.runPromise(
  Effect.gen(function* () {
    const runner = yield* mod.CrashSafeUpgradeRunner;
    return yield* runner.runUpgrade({
      dbPath,
      checkpointDir,
      upgradeId,
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      steps: [
        {
          id: "step-1-partial-ddl",
          apply: (db) => {
            db.exec("CREATE TABLE factory_v11_partial_step (id TEXT PRIMARY KEY NOT NULL, note TEXT NOT NULL)");
            db.exec("INSERT INTO factory_v11_partial_step VALUES ('partial-1', 'mid-migration-before-sigkill')");
          },
        },
        {
          id: "step-2-in-flight-tx",
          apply: async (db) => {
            db.exec("BEGIN IMMEDIATE");
            db.exec("INSERT INTO factory_v11_partial_step VALUES ('partial-2-uncommitted', 'will-be-killed')");
            process.stdout.write("READY_FOR_SIGKILL\\n");
            await new Promise(() => {});
          },
        },
      ],
    });
  }).pipe(Effect.provide(mod.layer)),
);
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
      ["--experimental-strip-types", "--input-type=module", "-e", CHILD_UPGRADE_WORKER_SCRIPT],
      {
        env: {
          ...process.env,
          FACTORY_DRILL_DB_PATH: dbPath,
          FACTORY_DRILL_CHECKPOINT_DIR: checkpointDir,
          FACTORY_DRILL_UPGRADE_ID: upgradeId,
          FACTORY_DRILL_RUNNER_URL: UPGRADE_RUNNER_MODULE_URL,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stderrBuf = "";
    let stdoutBuf = "";
    let killed = false;

    // oxlint-disable-next-line effecttsgo/global-timers -- Child-process SIGKILL test deadline.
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
 * Executes the E-9 real `SIGKILL` upgrade recovery drill end-to-end by driving the real shipped
 * `CrashSafeUpgradeRunner`: spawns a child process running `runUpgrade`, sends real `SIGKILL`
 * mid-migration, recovers via `recoverIncompleteUpgrade`, resumes cleanly via `runUpgrade`,
 * and verifies 100% row integrity.
 */
export const runUpgradeKillDrill = async (): Promise<UpgradeKillDrillReport> => {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-e9-sigkill-drill-"));
  try {
    const runnerMod = await loadShippedUpgradeRunner();
    const dbPath = NodePath.join(tmpDir, "coordinator.sqlite");
    const checkpointDir = NodePath.join(tmpDir, "checkpoints");
    const upgradeId = `upg-sigkill-${NodeCrypto.randomUUID().slice(0, 8)}`;

    seedPopulatedCoordinatorDb(dbPath);
    const before = snapshotCoreCounts(dbPath);

    // Phase 1: Spawn real child process executing shipped CrashSafeUpgradeRunner.runUpgrade and SIGKILL mid-migration
    const killResult = await spawnAndSigkillMidMigration(dbPath, checkpointDir, upgradeId);

    // Phase 2: Invoke shipped CrashSafeUpgradeRunner.recoverInterrupted -> verify checkpoint & rollback
    const recovery = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* runnerMod.CrashSafeUpgradeRunner;
        return yield* runner.recoverInterrupted(dbPath);
      }).pipe(Effect.provide(runnerMod.layer)),
    );

    if (!recovery.recovered) {
      throw new Error("Shipped CrashSafeUpgradeRunner did not detect incomplete SIGKILL upgrade!");
    }

    // Confirm partial mid-migration table is completely gone after rollback
    const checkDb = new NodeSqlite.DatabaseSync(dbPath);
    try {
      const partialTable = checkDb
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_v11_partial_step'",
        )
        .get();
      if (partialTable !== undefined) {
        throw new Error(
          "Partial mid-migration table survived shipped CrashSafeUpgradeRunner rollback!",
        );
      }
    } finally {
      checkDb.close();
    }

    // Phase 3: Cleanly re-run upgrade to completion ('committed') via shipped CrashSafeUpgradeRunner.runUpgrade
    const resumeResult = await Effect.runPromise(
      Effect.gen(function* () {
        const runner = yield* runnerMod.CrashSafeUpgradeRunner;
        return yield* runner.runUpgrade({
          dbPath,
          checkpointDir,
          upgradeId: `${upgradeId}-retry`,
          fromVersion: "1.0.0",
          toVersion: "1.1.0",
          steps: [
            {
              id: "step-1-final",
              apply: (db) => {
                db.exec(
                  "CREATE TABLE factory_v11_ready (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) WITHOUT ROWID",
                );
                db.exec("INSERT INTO factory_v11_ready VALUES ('upgraded_to', '1.1.0')");
              },
            },
          ],
        });
      }).pipe(Effect.provide(runnerMod.layer)),
    );

    let newSchemaTablePresentAfterResume = false;
    const verifyDb = new NodeSqlite.DatabaseSync(dbPath);
    try {
      newSchemaTablePresentAfterResume =
        verifyDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_v11_ready'",
          )
          .get() !== undefined;
    } finally {
      verifyDb.close();
    }

    const after = snapshotCoreCounts(dbPath);
    const rowsIdentical =
      JSON.stringify(before.requests) === JSON.stringify(after.requests) &&
      JSON.stringify(before.holds) === JSON.stringify(after.holds) &&
      JSON.stringify(before.claims) === JSON.stringify(after.claims);

    const passed =
      killResult.signal === "SIGKILL" &&
      recovery.recovered &&
      recovery.previousState === "migrating" &&
      resumeResult.state === "committed" &&
      newSchemaTablePresentAfterResume &&
      after.integrityOk &&
      rowsIdentical;

    return {
      mode: "autonomous_sigkill",
      childPid: killResult.pid,
      terminationSignal: killResult.signal,
      checkpointSha256: recovery.checkpointSha256 ?? "",
      recoveredFromState: recovery.previousState ?? "unknown",
      rollbackDurationMs: recovery.recoveryDurationMs,
      resumeCommitted: resumeResult.state === "committed",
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

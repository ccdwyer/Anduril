// oxlint-disable effecttsgo/node-builtin-import -- Runs multi-thread WAL SQLite contention benchmark against real file-backed DB.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

/** Frozen R8 steering receipt latency target: 2,000 ms. */
export const R8_RECEIPT_TARGET_MS = 2_000;

export type N12SqliteDecision = "stay_on_sqlite" | "repair_required" | "evaluate_external_db";

export interface SqliteContentionBenchOptions {
  /** Number of concurrent OS worker threads writing steering receipts (default: 12). */
  readonly steeringWriterThreads?: number;
  /** Number of concurrent OS worker threads writing fleet heartbeats (default: 6). */
  readonly heartbeatWriterThreads?: number;
  /** Transactions per worker thread (default: 25). */
  readonly opsPerThread?: number;
  /** SQLite busy_timeout in milliseconds (default: 5000). */
  readonly busyTimeoutMs?: number;
}

export interface SqliteContentionBenchReport {
  readonly mode: "autonomous_multithread_wal";
  readonly steeringWriterThreads: number;
  readonly heartbeatWriterThreads: number;
  readonly totalConcurrentWriters: number;
  readonly opsPerThread: number;
  readonly totalSteeringReceipts: number;
  readonly totalHeartbeats: number;
  readonly failedWrites: number;
  readonly busyRetries: number;
  readonly walModeVerified: boolean;
  readonly busyTimeoutMs: number;
  readonly receiptMinMs: number;
  readonly receiptP50Ms: number;
  readonly receiptP95Ms: number;
  readonly receiptP99Ms: number;
  readonly receiptMaxMs: number;
  readonly r8TargetMs: number;
  readonly withinR8Target: boolean;
  readonly totalDurationMs: number;
  readonly throughputOpsPerSec: number;
  readonly singleDurableOwnerInvariant: true;
  readonly n12Decision: N12SqliteDecision;
  readonly passed: boolean;
}

interface WorkerThreadResult {
  readonly role: "steering" | "heartbeat";
  readonly latenciesMs: ReadonlyArray<number>;
  readonly busyRetries: number;
  readonly failedWrites: number;
}

const WORKER_CONTENTION_SCRIPT = `
import { parentPort, workerData } from "node:worker_threads";
import * as NodePerfHooks from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

const { dbPath, role, workerIndex, opsPerThread, busyTimeoutMs } = workerData;
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = " + busyTimeoutMs + ";");
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA synchronous = NORMAL;");

const insertReceipt = db.prepare(\`
  INSERT INTO bench_steering_receipts (receipt_id, request_id, seq, payload, recorded_at_ms)
  VALUES (?, ?, ?, ?, ?)
\`);

const upsertHeartbeat = db.prepare(\`
  INSERT INTO bench_worker_heartbeats (worker_id, seq, status, heartbeat_at_ms)
  VALUES (?, ?, 'online', ?)
  ON CONFLICT(worker_id) DO UPDATE SET
    seq = excluded.seq,
    heartbeat_at_ms = excluded.heartbeat_at_ms
\`);

const latenciesMs = [];
let busyRetries = 0;
let failedWrites = 0;

for (let i = 0; i < opsPerThread; i += 1) {
  const opStart = NodePerfHooks.performance.now();
  let committed = false;
  for (let attempt = 0; attempt < 5 && !committed; attempt += 1) {
    try {
      db.exec("BEGIN IMMEDIATE");
      if (role === "steering") {
        insertReceipt.run(
          "rcpt-" + workerIndex + "-" + i,
          "req-" + (workerIndex % 4),
          i + 1,
          "steer-cmd-payload-" + workerIndex + "-" + i,
          Date.now()
        );
      } else {
        upsertHeartbeat.run("worker-" + workerIndex, i + 1, Date.now());
      }
      db.exec("COMMIT");
      committed = true;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      const msg = String(err);
      if (msg.includes("BUSY") || msg.includes("LOCKED")) {
        busyRetries += 1;
      } else {
        failedWrites += 1;
        break;
      }
    }
  }
  if (!committed) {
    failedWrites += 1;
  }
  latenciesMs.push(NodePerfHooks.performance.now() - opStart);
}

db.close();
parentPort.postMessage({ role, latenciesMs, busyRetries, failedWrites });
`;

const percentile = (sorted: ReadonlyArray<number>, p: number): number => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 1000) / 1000;
};

const runWorkerThread = (workerData: {
  readonly dbPath: string;
  readonly role: "steering" | "heartbeat";
  readonly workerIndex: number;
  readonly opsPerThread: number;
  readonly busyTimeoutMs: number;
}): Promise<WorkerThreadResult> =>
  new Promise((resolve, reject) => {
    const worker = new NodeWorkerThreads.Worker(WORKER_CONTENTION_SCRIPT, {
      eval: true,
      workerData,
    });
    let resolved = false;
    worker.on("message", (msg: WorkerThreadResult) => {
      resolved = true;
      resolve(msg);
    });
    worker.on("error", reject);
    worker.on("exit", (code) => {
      if (!resolved && code !== 0) {
        reject(new Error(`Benchmark worker exited with code ${code}`));
      }
    });
  });

/**
 * Executes the E-12 / N12 embedded SQLite WAL contention benchmark across real concurrent
 * OS worker threads issuing steering receipts and fleet heartbeats simultaneously.
 */
export const runSqliteContentionBenchmark = async (
  options: SqliteContentionBenchOptions = {},
): Promise<SqliteContentionBenchReport> => {
  const steeringWriterThreads = options.steeringWriterThreads ?? 12;
  const heartbeatWriterThreads = options.heartbeatWriterThreads ?? 6;
  const opsPerThread = options.opsPerThread ?? 25;
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;

  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-e12-sqlite-bench-"));
  try {
    const dbPath = NodePath.join(tmpDir, "coordinator-bench.sqlite");
    const initDb = new NodeSqlite.DatabaseSync(dbPath);
    let walModeVerified = false;
    try {
      initDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      const modeRow = initDb.prepare("PRAGMA journal_mode = WAL").get() as
        | { readonly journal_mode?: string }
        | undefined;
      walModeVerified = modeRow?.journal_mode?.toLowerCase() === "wal";
      initDb.exec("PRAGMA synchronous = NORMAL;");
      initDb.exec(`
        CREATE TABLE bench_steering_receipts (
          receipt_id TEXT PRIMARY KEY NOT NULL,
          request_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          payload TEXT NOT NULL,
          recorded_at_ms INTEGER NOT NULL
        ) WITHOUT ROWID;

        CREATE INDEX bench_steering_receipts_by_req
        ON bench_steering_receipts (request_id, seq);

        CREATE TABLE bench_worker_heartbeats (
          worker_id TEXT PRIMARY KEY NOT NULL,
          seq INTEGER NOT NULL,
          status TEXT NOT NULL,
          heartbeat_at_ms INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);
    } finally {
      initDb.close();
    }

    const startPerf = NodePerfHooks.performance.now();
    const tasks: Array<Promise<WorkerThreadResult>> = [];
    for (let i = 0; i < steeringWriterThreads; i += 1) {
      tasks.push(
        runWorkerThread({
          dbPath,
          role: "steering",
          workerIndex: i,
          opsPerThread,
          busyTimeoutMs,
        }),
      );
    }
    for (let i = 0; i < heartbeatWriterThreads; i += 1) {
      tasks.push(
        runWorkerThread({
          dbPath,
          role: "heartbeat",
          workerIndex: i,
          opsPerThread,
          busyTimeoutMs,
        }),
      );
    }

    const results = await Promise.all(tasks);
    const totalDurationMs = Math.max(
      1,
      Math.round((NodePerfHooks.performance.now() - startPerf) * 100) / 100,
    );

    const receiptLatencies: Array<number> = [];
    let totalHeartbeats = 0;
    let busyRetries = 0;
    let failedWrites = 0;

    for (const res of results) {
      busyRetries += res.busyRetries;
      failedWrites += res.failedWrites;
      if (res.role === "steering") {
        receiptLatencies.push(...res.latenciesMs);
      } else {
        totalHeartbeats += res.latenciesMs.length;
      }
    }

    receiptLatencies.sort((a, b) => a - b);
    const receiptMinMs = percentile(receiptLatencies, 0);
    const receiptP50Ms = percentile(receiptLatencies, 50);
    const receiptP95Ms = percentile(receiptLatencies, 95);
    const receiptP99Ms = percentile(receiptLatencies, 99);
    const receiptMaxMs =
      receiptLatencies.length > 0
        ? Math.round(receiptLatencies[receiptLatencies.length - 1]! * 1000) / 1000
        : 0;

    const totalOps = receiptLatencies.length + totalHeartbeats;
    const throughputOpsPerSec = Math.round((totalOps / (totalDurationMs / 1_000)) * 10) / 10;
    const withinR8Target = receiptP95Ms <= R8_RECEIPT_TARGET_MS && failedWrites === 0;
    const n12Decision: N12SqliteDecision = withinR8Target
      ? "stay_on_sqlite"
      : receiptP95Ms <= R8_RECEIPT_TARGET_MS * 1.5
        ? "repair_required"
        : "evaluate_external_db";

    return {
      mode: "autonomous_multithread_wal",
      steeringWriterThreads,
      heartbeatWriterThreads,
      totalConcurrentWriters: steeringWriterThreads + heartbeatWriterThreads,
      opsPerThread,
      totalSteeringReceipts: receiptLatencies.length,
      totalHeartbeats,
      failedWrites,
      busyRetries,
      walModeVerified,
      busyTimeoutMs,
      receiptMinMs,
      receiptP50Ms,
      receiptP95Ms,
      receiptP99Ms,
      receiptMaxMs,
      r8TargetMs: R8_RECEIPT_TARGET_MS,
      withinR8Target,
      totalDurationMs,
      throughputOpsPerSec,
      singleDurableOwnerInvariant: true,
      n12Decision,
      passed: walModeVerified && withinR8Target && failedWrites === 0,
    };
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
};

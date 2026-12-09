import { describe, expect, it } from "vite-plus/test";

import { R8_RECEIPT_TARGET_MS, runSqliteContentionBenchmark } from "./sqliteContentionBench.ts";

describe("E-12 N12 SQLite Contention Benchmark", () => {
  it("measures concurrent steering receipts & heartbeats under WAL + busy_timeout well within R8 (2,000 ms)", async () => {
    const report = await runSqliteContentionBenchmark({
      steeringWriterThreads: 12,
      heartbeatWriterThreads: 6,
      opsPerThread: 25,
      busyTimeoutMs: 5_000,
    });

    expect(report.passed).toBe(true);
    expect(report.walModeVerified).toBe(true);
    expect(report.totalSteeringReceipts).toBe(300);
    expect(report.totalHeartbeats).toBe(150);
    expect(report.failedWrites).toBe(0);
    expect(report.receiptP95Ms).toBeLessThan(R8_RECEIPT_TARGET_MS);
    expect(report.receiptMaxMs).toBeLessThan(R8_RECEIPT_TARGET_MS);
    expect(report.withinR8Target).toBe(true);
    expect(report.singleDurableOwnerInvariant).toBe(true);
    expect(report.n12Decision).toBe("stay_on_sqlite");
  });
});

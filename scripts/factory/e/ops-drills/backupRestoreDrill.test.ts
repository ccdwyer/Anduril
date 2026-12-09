import { describe, expect, it } from "vite-plus/test";

import { runBackupRestoreDrill } from "./backupRestoreDrill.ts";

describe("E-10 Consistent Backup, Missing-Blob Detection & F4 Read-Only Restore Drill", () => {
  it("detects missing and corrupted blobs, restores into read_only_recovery (503), keeps non-readback locked, and unlocks on manual reconciliation (200)", async () => {
    const report = await runBackupRestoreDrill();

    expect(report.passed).toBe(true);
    expect(report.archivedBlobCount).toBe(2);
    expect(report.missingBlobDetected).toBe(true);
    expect(report.missingBlobSha256).toHaveLength(64);
    expect(report.corruptedBlobDetected).toBe(true);
    expect(report.corruptedBlobSha256).toHaveLength(64);
    expect(report.restoredIntoReadOnlyRecovery).toBe(true);
    expect(report.healthHttpStatusWhileRecovering).toBe(503);
    expect(report.writesBlockedWhileRecovering).toBe(true);
    expect(report.readbackCapableReconciledCount).toBe(1);
    expect(report.nonReadbackRemainedLockedAfterReadback).toBe(true);
    expect(report.manualReconciliationUnlockedNormalMode).toBe(true);
    expect(report.healthHttpStatusAfterNormal).toBe(200);
    expect(report.preservedRequestCount).toBe(2);
  });
});

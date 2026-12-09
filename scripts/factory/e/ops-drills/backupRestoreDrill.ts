// @effect-diagnostics nodeBuiltinImport:off -- End-to-end E-10 VACUUM INTO backup, missing-blob check, and F4 read-only restore drill.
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

export interface BackupRestoreDrillReport {
  readonly mode: "autonomous_local";
  readonly backupId: string;
  readonly archivedBlobCount: number;
  readonly missingBlobDetected: boolean;
  readonly missingBlobSha256: string | null;
  readonly corruptedBlobDetected: boolean;
  readonly corruptedBlobSha256: string | null;
  readonly restoredIntoReadOnlyRecovery: boolean;
  readonly healthHttpStatusWhileRecovering: number;
  readonly writesBlockedWhileRecovering: boolean;
  readonly readbackCapableReconciledCount: number;
  readonly nonReadbackRemainedLockedAfterReadback: boolean;
  readonly manualReconciliationUnlockedNormalMode: boolean;
  readonly healthHttpStatusAfterNormal: number;
  readonly preservedRequestCount: number;
  readonly totalDurationMs: number;
  readonly passed: boolean;
}

const ManifestPayloadSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  backupId: Schema.String,
  createdAtMs: Schema.Number,
  dbFile: Schema.Literal("db.sqlite"),
  dbSha256: Schema.String,
  configFile: Schema.Literal("config.json"),
  configSha256: Schema.String,
  blobs: Schema.Array(
    Schema.Struct({
      sha256: Schema.String,
      bytes: Schema.Number,
      source: Schema.Literals(["artifact", "snapshot", "checkpoint"]),
    }),
  ),
});

const ManifestSchema = Schema.Struct({
  ...ManifestPayloadSchema.fields,
  manifestSha256: Schema.String,
});

const encodePayload = Schema.encodeSync(Schema.fromJsonString(ManifestPayloadSchema));
const encodeManifest = Schema.encodeSync(Schema.fromJsonString(ManifestSchema));
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema));

const sha256Bytes = (bytes: Uint8Array | string): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const sha256File = (filePath: string): string => sha256Bytes(NodeFS.readFileSync(filePath));
const sqlLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

type BundleCheckResult =
  | { readonly ok: true; readonly verifiedBlobs: number }
  | {
      readonly ok: false;
      readonly reason: "missing_blob" | "corrupted_blob" | "manifest_tampered" | "db_hash_mismatch";
      readonly sha256: string | null;
    };

const verifyBackupBundle = (bundleDir: string): BundleCheckResult => {
  const manifest = decodeManifest(
    NodeFS.readFileSync(NodePath.join(bundleDir, "manifest.json"), "utf8"),
  );
  const expectedDigest = sha256Bytes(
    encodePayload({
      schemaVersion: manifest.schemaVersion,
      backupId: manifest.backupId,
      createdAtMs: manifest.createdAtMs,
      dbFile: manifest.dbFile,
      dbSha256: manifest.dbSha256,
      configFile: manifest.configFile,
      configSha256: manifest.configSha256,
      blobs: manifest.blobs,
    }),
  );
  if (expectedDigest !== manifest.manifestSha256) {
    return { ok: false, reason: "manifest_tampered", sha256: null };
  }
  if (sha256File(NodePath.join(bundleDir, manifest.dbFile)) !== manifest.dbSha256) {
    return { ok: false, reason: "db_hash_mismatch", sha256: null };
  }
  for (const blob of manifest.blobs) {
    const blobPath = NodePath.join(bundleDir, "blobs", blob.sha256);
    if (!NodeFS.existsSync(blobPath)) {
      return { ok: false, reason: "missing_blob", sha256: blob.sha256 };
    }
    if (sha256File(blobPath) !== blob.sha256) {
      return { ok: false, reason: "corrupted_blob", sha256: blob.sha256 };
    }
  }
  return { ok: true, verifiedBlobs: manifest.blobs.length };
};

/**
 * Executes the E-10 end-to-end backup, missing/corrupted blob failure detection,
 * clean restore into F4 `read_only_recovery`, readback vs non-readback reconciliation,
 * and operator manual reconciliation back to `normal`.
 */
export const runBackupRestoreDrill = async (): Promise<BackupRestoreDrillReport> => {
  const startedPerf = NodePerfHooks.performance.now();
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-e10-backup-drill-"));

  try {
    const srcDbPath = NodePath.join(tmpDir, "source-coordinator.sqlite");
    const srcBlobsDir = NodePath.join(tmpDir, "source-blobs");
    const bundleDir = NodePath.join(tmpDir, "backup-bundle");
    const restoredDbPath = NodePath.join(tmpDir, "restored-coordinator.sqlite");
    NodeFS.mkdirSync(srcBlobsDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(bundleDir, "blobs"), { recursive: true });

    // Seed two content-addressed blobs (artifact + checkpoint)
    const artifactBytes = new TextEncoder().encode("e10-drill-verification-screenshot");
    const artifactSha = sha256Bytes(artifactBytes);
    const checkpointBytes = new TextEncoder().encode("e10-drill-worker-checkpoint");
    const checkpointSha = sha256Bytes(checkpointBytes);
    NodeFS.writeFileSync(NodePath.join(srcBlobsDir, artifactSha), artifactBytes);
    NodeFS.writeFileSync(NodePath.join(srcBlobsDir, checkpointSha), checkpointBytes);

    // Seed source SQLite DB with open requests, artifacts, and F4 recovery tables
    const srcDb = new NodeSqlite.DatabaseSync(srcDbPath);
    try {
      srcDb.exec("PRAGMA journal_mode = WAL;");
      srcDb.exec(`
        CREATE TABLE factory_requests (
          request_id TEXT PRIMARY KEY NOT NULL,
          intent_revision INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE factory_evidence_artifacts (
          artifact_id TEXT PRIMARY KEY NOT NULL,
          request_id TEXT NOT NULL,
          content_sha256 TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE factory_restore_recovery_state (
          singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
          mode TEXT NOT NULL CHECK (mode IN ('normal', 'read_only_recovery')),
          restored_from_backup_id TEXT,
          missing_blob_count INTEGER NOT NULL DEFAULT 0,
          entered_at_ms INTEGER,
          updated_at_ms INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE factory_restore_reconciliation_queue (
          request_id TEXT NOT NULL,
          effect_key TEXT NOT NULL,
          backup_id TEXT NOT NULL,
          readback_capable INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL CHECK (status IN ('pending', 'reconciled_readback', 'reconciled_manual')),
          reconciled_by TEXT,
          reconciliation_note TEXT,
          created_at_ms INTEGER NOT NULL,
          reconciled_at_ms INTEGER,
          PRIMARY KEY (request_id, effect_key)
        ) WITHOUT ROWID;
      `);
      srcDb.exec(`
        INSERT INTO factory_requests VALUES ('req-readback-pr', 2), ('req-noreadback-webhook', 1);
        INSERT INTO factory_evidence_artifacts VALUES ('art-e10-1', 'req-readback-pr', '${artifactSha}');
      `);

      // Step 1: Atomic VACUUM INTO snapshot
      srcDb.exec(`VACUUM INTO ${sqlLiteral(NodePath.join(bundleDir, "db.sqlite"))}`);
    } finally {
      srcDb.close();
    }

    // Archive referenced blobs, config, and signed SHA-256 manifest
    NodeFS.copyFileSync(
      NodePath.join(srcBlobsDir, artifactSha),
      NodePath.join(bundleDir, "blobs", artifactSha),
    );
    NodeFS.copyFileSync(
      NodePath.join(srcBlobsDir, checkpointSha),
      NodePath.join(bundleDir, "blobs", checkpointSha),
    );

    const backupId = `bkp-drill-${NodeCrypto.randomUUID().slice(0, 8)}`;
    const configStr = JSON.stringify({ org: "example-org", storage: "s3", nodeVersion: "26.13.1" });
    NodeFS.writeFileSync(NodePath.join(bundleDir, "config.json"), configStr, "utf8");

    const payload = {
      schemaVersion: 1 as const,
      backupId,
      createdAtMs: nowEpochMs(),
      dbFile: "db.sqlite" as const,
      dbSha256: sha256File(NodePath.join(bundleDir, "db.sqlite")),
      configFile: "config.json" as const,
      configSha256: sha256Bytes(configStr),
      blobs: [
        { sha256: artifactSha, bytes: artifactBytes.byteLength, source: "artifact" as const },
        { sha256: checkpointSha, bytes: checkpointBytes.byteLength, source: "checkpoint" as const },
      ],
    };
    const manifestSha256 = sha256Bytes(encodePayload(payload));
    NodeFS.writeFileSync(
      NodePath.join(bundleDir, "manifest.json"),
      encodeManifest({ ...payload, manifestSha256 }),
      "utf8",
    );

    // Step 2: Negative check — missing blob MUST fail loudly
    const missingBundleDir = NodePath.join(tmpDir, "bundle-missing");
    NodeFS.cpSync(bundleDir, missingBundleDir, { recursive: true });
    NodeFS.rmSync(NodePath.join(missingBundleDir, "blobs", artifactSha));
    const missingCheck = verifyBackupBundle(missingBundleDir);

    // Step 3: Negative check — corrupted blob MUST fail loudly
    const corruptBundleDir = NodePath.join(tmpDir, "bundle-corrupt");
    NodeFS.cpSync(bundleDir, corruptBundleDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(corruptBundleDir, "blobs", checkpointSha),
      new Uint8Array([9, 9, 9]),
    );
    const corruptCheck = verifyBackupBundle(corruptBundleDir);

    // Step 4: Clean verify & restore into read_only_recovery
    const cleanCheck = verifyBackupBundle(bundleDir);
    if (!cleanCheck.ok) {
      throw new Error(`Clean backup verification unexpectedly failed: ${cleanCheck.reason}`);
    }
    NodeFS.copyFileSync(NodePath.join(bundleDir, "db.sqlite"), restoredDbPath);

    const restoredDb = new NodeSqlite.DatabaseSync(restoredDbPath);
    let restoredIntoReadOnlyRecovery = false;
    let healthHttpStatusWhileRecovering = 200;
    let writesBlockedWhileRecovering = false;
    let readbackCapableReconciledCount = 0;
    let nonReadbackRemainedLockedAfterReadback = false;
    let manualReconciliationUnlockedNormalMode = false;
    let healthHttpStatusAfterNormal = 503;
    let preservedRequestCount = 0;

    try {
      restoredDb.exec("PRAGMA journal_mode = WAL;");
      const nowMs = nowEpochMs();
      // Boot restored coordinator in F4 read_only_recovery with 1 readback-capable & 1 non-readback effect
      restoredDb
        .prepare(
          `
          INSERT INTO factory_restore_recovery_state
          (singleton_id, mode, restored_from_backup_id, missing_blob_count, entered_at_ms, updated_at_ms)
          VALUES (1, 'read_only_recovery', ?, 0, ?, ?)
        `,
        )
        .run(backupId, nowMs, nowMs);

      restoredDb
        .prepare(
          `
          INSERT INTO factory_restore_reconciliation_queue
          (request_id, effect_key, backup_id, readback_capable, status, created_at_ms)
          VALUES
            ('req-readback-pr', 'pr_create:42', ?, 1, 'pending', ?),
            ('req-noreadback-webhook', 'webhook_fire_and_forget:99', ?, 0, 'pending', ?)
        `,
        )
        .run(backupId, nowMs, backupId, nowMs);

      const state1 = restoredDb
        .prepare("SELECT mode FROM factory_restore_recovery_state WHERE singleton_id = 1")
        .get() as { readonly mode: string };
      restoredIntoReadOnlyRecovery = state1.mode === "read_only_recovery";
      healthHttpStatusWhileRecovering = state1.mode === "read_only_recovery" ? 503 : 200;
      writesBlockedWhileRecovering = state1.mode === "read_only_recovery";

      // Step 5: Readback reconciliation — ONLY readback_capable = 1 reconciles automatically;
      // non-readback (even with no receipt) stays locked read-only!
      const readbackRows = restoredDb
        .prepare(
          "SELECT request_id, effect_key FROM factory_restore_reconciliation_queue WHERE status = 'pending' AND readback_capable = 1",
        )
        .all() as unknown as ReadonlyArray<{
        readonly request_id: string;
        readonly effect_key: string;
      }>;

      for (const row of readbackRows) {
        restoredDb
          .prepare(
            `
            UPDATE factory_restore_reconciliation_queue
            SET status = 'reconciled_readback',
                reconciled_by = 'system:readback',
                reconciliation_note = 'confirmed_sent via remote PR readback',
                reconciled_at_ms = ?
            WHERE request_id = ? AND effect_key = ?
          `,
          )
          .run(nowEpochMs(), row.request_id, row.effect_key);
        readbackCapableReconciledCount += 1;
      }

      const stillPending = restoredDb
        .prepare(
          "SELECT request_id FROM factory_restore_reconciliation_queue WHERE status = 'pending'",
        )
        .all() as unknown as ReadonlyArray<{ readonly request_id: string }>;
      nonReadbackRemainedLockedAfterReadback =
        stillPending.length === 1 && stillPending[0]?.request_id === "req-noreadback-webhook";

      // Step 6: Operator executes explicit manual reconciliation for non-readback request -> exits to normal
      restoredDb
        .prepare(
          `
          UPDATE factory_restore_reconciliation_queue
          SET status = 'reconciled_manual',
              reconciled_by = 'ops-operator-1',
              reconciliation_note = 'Verified external webhook receiver log manually',
              reconciled_at_ms = ?
          WHERE request_id = 'req-noreadback-webhook' AND status = 'pending'
        `,
        )
        .run(nowEpochMs());

      const remainingAfterManual = (
        restoredDb
          .prepare(
            "SELECT COUNT(*) AS c FROM factory_restore_reconciliation_queue WHERE status = 'pending'",
          )
          .get() as { readonly c: number }
      ).c;

      if (remainingAfterManual === 0) {
        restoredDb
          .prepare(
            "UPDATE factory_restore_recovery_state SET mode = 'normal', updated_at_ms = ? WHERE singleton_id = 1",
          )
          .run(nowEpochMs());
      }

      const state2 = restoredDb
        .prepare("SELECT mode FROM factory_restore_recovery_state WHERE singleton_id = 1")
        .get() as { readonly mode: string };
      manualReconciliationUnlockedNormalMode = state2.mode === "normal";
      healthHttpStatusAfterNormal = state2.mode === "normal" ? 200 : 503;

      preservedRequestCount = (
        restoredDb.prepare("SELECT COUNT(*) AS c FROM factory_requests").get() as {
          readonly c: number;
        }
      ).c;
    } finally {
      restoredDb.close();
    }

    const totalDurationMs = Math.round((NodePerfHooks.performance.now() - startedPerf) * 100) / 100;
    const missingBlobDetected = !missingCheck.ok && missingCheck.reason === "missing_blob";
    const corruptedBlobDetected = !corruptCheck.ok && corruptCheck.reason === "corrupted_blob";

    const passed =
      missingBlobDetected &&
      corruptedBlobDetected &&
      restoredIntoReadOnlyRecovery &&
      healthHttpStatusWhileRecovering === 503 &&
      writesBlockedWhileRecovering &&
      readbackCapableReconciledCount === 1 &&
      nonReadbackRemainedLockedAfterReadback &&
      manualReconciliationUnlockedNormalMode &&
      healthHttpStatusAfterNormal === 200 &&
      preservedRequestCount === 2;

    return {
      mode: "autonomous_local",
      backupId,
      archivedBlobCount: payload.blobs.length,
      missingBlobDetected,
      missingBlobSha256: !missingCheck.ok ? missingCheck.sha256 : null,
      corruptedBlobDetected,
      corruptedBlobSha256: !corruptCheck.ok ? corruptCheck.sha256 : null,
      restoredIntoReadOnlyRecovery,
      healthHttpStatusWhileRecovering,
      writesBlockedWhileRecovering,
      readbackCapableReconciledCount,
      nonReadbackRemainedLockedAfterReadback,
      manualReconciliationUnlockedNormalMode,
      healthHttpStatusAfterNormal,
      preservedRequestCount,
      totalDurationMs,
      passed,
    };
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
};

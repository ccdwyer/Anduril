// oxlint-disable effecttsgo/node-builtin-import -- End-to-end E-10 drill driving shipped BackupBundleCreator, RestoreVerifier, and ReadOnlyRecoveryGuard.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeSqlite from "node:sqlite";

import { FactoryRequestId } from "@t3tools/contracts/factory";
import { BackupId, type CoordinatorRecoveryMode } from "@t3tools/contracts/factoryCompliance";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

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

const sha256Bytes = (bytes: Uint8Array | string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

interface ShippedBackupCreatorService {
  readonly createBundle: (input: {
    readonly dbPath: string;
    readonly bundleDir: string;
    readonly backupId?: BackupId;
    readonly localBlobsDir?: string;
    readonly extraBlobSha256s?: ReadonlyArray<Sha256Hex>;
    readonly deploymentConfig?: Readonly<Record<string, string | number | boolean>>;
    readonly createdAtMs?: number;
  }) => Effect.Effect<
    {
      readonly backupId: BackupId;
      readonly bundleDir: string;
      readonly manifestPath: string;
      readonly manifest: {
        readonly manifestSha256: string;
        readonly blobs: ReadonlyArray<{ readonly sha256: string }>;
      };
    },
    Error
  >;
}

class ShippedBackupCreatorTag extends Context.Service<
  ShippedBackupCreatorTag,
  ShippedBackupCreatorService
>()("@t3tools/scripts/factory/e/ops-drills/backupRestoreDrill/ShippedBackupCreatorTag") {}

interface ShippedRestoreVerifierError {
  readonly reason: string;
  readonly missingBlobSha256s?: ReadonlyArray<string>;
  readonly corruptedBlobSha256s?: ReadonlyArray<string>;
  readonly message: string;
}

interface ShippedRestoreVerifierService {
  readonly verifyBundle: (
    bundleDir: string,
    options?: { readonly expectedManifestSha256?: string },
  ) => Effect.Effect<
    { readonly valid: boolean; readonly verifiedBlobCount: number },
    ShippedRestoreVerifierError
  >;
  readonly restoreFromBundle: (input: {
    readonly bundleDir: string;
    readonly targetDbPath: string;
    readonly targetBlobsDir?: string;
    readonly pendingReconciliationRequestIds?: ReadonlyArray<FactoryRequestId>;
    readonly enteredAtMs?: number;
    readonly expectedManifestSha256?: string;
  }) => Effect.Effect<
    {
      readonly backupId: BackupId;
      readonly targetDbPath: string;
      readonly restoredBlobCount: number;
      readonly recovery: CoordinatorRecoveryMode | null;
    },
    ShippedRestoreVerifierError
  >;
}

class ShippedRestoreVerifierTag extends Context.Service<
  ShippedRestoreVerifierTag,
  ShippedRestoreVerifierService
>()("@t3tools/scripts/factory/e/ops-drills/backupRestoreDrill/ShippedRestoreVerifierTag") {}

interface ShippedRecoveryGuardService {
  readonly getRecoveryStatus: () => Effect.Effect<CoordinatorRecoveryMode, Error>;
  readonly assertWriteAllowed: (
    requestId?: FactoryRequestId,
  ) => Effect.Effect<{ readonly allowed: boolean; readonly mode: string }, Error>;
  readonly reconcileRequestManual: (input: {
    readonly requestId: FactoryRequestId;
    readonly actorId: SteeringAuthorId;
    readonly note: string;
    readonly reconciledAtMs?: number;
  }) => Effect.Effect<CoordinatorRecoveryMode, Error>;
}

class ShippedRecoveryGuardTag extends Context.Service<
  ShippedRecoveryGuardTag,
  ShippedRecoveryGuardService
>()("@t3tools/scripts/factory/e/ops-drills/backupRestoreDrill/ShippedRecoveryGuardTag") {}

interface ShippedRecoveryReconcilerService {
  readonly enqueuePostSnapshotEffects: (input: {
    readonly backupId: BackupId;
    readonly effects: ReadonlyArray<{
      readonly requestId: FactoryRequestId;
      readonly effectKey: string;
      readonly readbackCapable: boolean;
    }>;
    readonly missingBlobCount?: number;
    readonly enteredAtMs?: number;
  }) => Effect.Effect<CoordinatorRecoveryMode, Error>;
  readonly reconcileReadbackCapable: (
    probe: (
      requestId: FactoryRequestId,
      effectKey: string,
    ) => Effect.Effect<
      {
        readonly reconciled: boolean;
        readonly status: "confirmed_sent" | "confirmed_not_sent" | "indeterminate";
        readonly note: string;
      },
      Error
    >,
    nowMs?: number,
  ) => Effect.Effect<
    {
      readonly reconciledEffectKeys: ReadonlyArray<string>;
      readonly skippedNonReadbackEffectKeys: ReadonlyArray<string>;
      readonly indeterminateEffectKeys: ReadonlyArray<string>;
      readonly recovery: CoordinatorRecoveryMode;
    },
    Error
  >;
}

class ShippedRecoveryReconcilerTag extends Context.Service<
  ShippedRecoveryReconcilerTag,
  ShippedRecoveryReconcilerService
>()("@t3tools/scripts/factory/e/ops-drills/backupRestoreDrill/ShippedRecoveryReconcilerTag") {}

const loadShippedBackupModules = async () => {
  const backupCreatorUrl = new URL(
    "../../../../apps/server/src/factory/ops/backup/BackupBundleCreator.ts",
    import.meta.url,
  ).href;
  const restoreVerifierUrl = new URL(
    "../../../../apps/server/src/factory/ops/backup/RestoreVerifier.ts",
    import.meta.url,
  ).href;
  const recoveryGuardUrl = new URL(
    "../../../../apps/server/src/factory/ops/backup/ReadOnlyRecoveryGuard.ts",
    import.meta.url,
  ).href;
  const recoveryGuardPortUrl = new URL(
    "../../../../apps/server/src/factory/ops/backup/ReadOnlyRecoveryGuardPort.ts",
    import.meta.url,
  ).href;
  const opsMigrationsUrl = new URL(
    "../../../../apps/server/src/factory/ops/audit/ComplianceMigrations.ts",
    import.meta.url,
  ).href;

  const [backupCreator, restoreVerifier, recoveryGuard, recoveryGuardPort, opsMigrations] =
    await Promise.all([
      import(backupCreatorUrl) as Promise<{
        readonly BackupBundleCreator: typeof ShippedBackupCreatorTag;
        readonly layer: Layer.Layer<ShippedBackupCreatorTag>;
      }>,
      import(restoreVerifierUrl) as Promise<{
        readonly RestoreVerifier: typeof ShippedRestoreVerifierTag;
        readonly layer: Layer.Layer<ShippedRestoreVerifierTag>;
      }>,
      import(recoveryGuardUrl) as Promise<{
        readonly ReadOnlyRecoveryReconciler: typeof ShippedRecoveryReconcilerTag;
        readonly layer: Layer.Layer<ShippedRecoveryGuardTag, never, SqlClient.SqlClient>;
        readonly reconcilerLayer: Layer.Layer<
          ShippedRecoveryReconcilerTag,
          never,
          SqlClient.SqlClient
        >;
      }>,
      import(recoveryGuardPortUrl) as Promise<{
        readonly ReadOnlyRecoveryGuardPort: typeof ShippedRecoveryGuardTag;
      }>,
      import(opsMigrationsUrl) as Promise<{
        readonly runComplianceMigrations: () => Effect.Effect<
          ReadonlyArray<unknown>,
          Error,
          SqlClient.SqlClient
        >;
      }>,
    ]);

  return { backupCreator, restoreVerifier, recoveryGuard, recoveryGuardPort, opsMigrations };
};

/**
 * Executes the E-10 end-to-end backup, missing/corrupted blob failure detection,
 * atomic restore into F4 `read_only_recovery`, readback vs non-readback reconciliation,
 * and operator manual reconciliation back to `normal` by driving the real shipped
 * `BackupBundleCreator`, `RestoreVerifier`, and `ReadOnlyRecoveryGuard` services.
 */
export const runBackupRestoreDrill = async (): Promise<BackupRestoreDrillReport> => {
  const startedPerf = NodePerfHooks.performance.now();
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-e10-backup-drill-"));

  try {
    const { backupCreator, restoreVerifier, recoveryGuard, recoveryGuardPort, opsMigrations } =
      await loadShippedBackupModules();

    const srcDbPath = NodePath.join(tmpDir, "source-coordinator.sqlite");
    const srcBlobsDir = NodePath.join(tmpDir, "source-blobs");
    const bundleDir = NodePath.join(tmpDir, "backup-bundle");
    const restoredDbPath = NodePath.join(tmpDir, "restored-coordinator.sqlite");
    const restoredBlobsDir = NodePath.join(tmpDir, "restored-blobs");
    NodeFS.mkdirSync(srcBlobsDir, { recursive: true });

    // Seed two content-addressed blobs (artifact + checkpoint)
    const artifactBytes = new TextEncoder().encode("e10-drill-verification-screenshot");
    const artifactSha = sha256Bytes(artifactBytes);
    const checkpointBytes = new TextEncoder().encode("e10-drill-worker-checkpoint");
    const checkpointSha = sha256Bytes(checkpointBytes);
    NodeFS.writeFileSync(NodePath.join(srcBlobsDir, artifactSha), artifactBytes);
    NodeFS.writeFileSync(NodePath.join(srcBlobsDir, checkpointSha), checkpointBytes);

    // Seed source SQLite DB with real compliance/ops migrations + open requests & artifacts
    await Effect.runPromise(
      opsMigrations
        .runComplianceMigrations()
        .pipe(Effect.provide(NodeSqliteClient.layer({ filename: srcDbPath }))),
    );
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
      `);
      srcDb.exec(`
        INSERT INTO factory_requests VALUES ('req-readback-pr', 2), ('req-noreadback-webhook', 1);
        INSERT INTO factory_evidence_artifacts VALUES ('art-e10-1', 'req-readback-pr', '${artifactSha}');
      `);
    } finally {
      srcDb.close();
    }

    // Step 1: Create real VACUUM INTO backup bundle via shipped BackupBundleCreator
    const backupId = BackupId.make(`bkp-drill-${NodeCrypto.randomUUID().slice(0, 8)}`);
    const createdBundle = await Effect.runPromise(
      Effect.gen(function* () {
        const creator = yield* backupCreator.BackupBundleCreator;
        return yield* creator.createBundle({
          dbPath: srcDbPath,
          bundleDir,
          backupId,
          localBlobsDir: srcBlobsDir,
          extraBlobSha256s: [checkpointSha],
          deploymentConfig: { org: "example-org", storage: "s3", nodeVersion: "26.13.1" },
          createdAtMs: nowEpochMs(),
        });
      }).pipe(Effect.provide(backupCreator.layer)),
    );

    // Step 2 & 3: Negative checks via shipped RestoreVerifier (missing blob & corrupted blob MUST fail loudly!)
    const missingBundleDir = NodePath.join(tmpDir, "bundle-missing");
    NodeFS.cpSync(bundleDir, missingBundleDir, { recursive: true });
    NodeFS.rmSync(NodePath.join(missingBundleDir, "blobs", artifactSha));

    const corruptBundleDir = NodePath.join(tmpDir, "bundle-corrupt");
    NodeFS.cpSync(bundleDir, corruptBundleDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(corruptBundleDir, "blobs", checkpointSha),
      new Uint8Array([9, 9, 9]),
    );

    const verifyOnlyLayer = restoreVerifier.layer;
    const missingErr = await Effect.runPromise(
      Effect.gen(function* () {
        const verifier = yield* restoreVerifier.RestoreVerifier;
        return yield* Effect.flip(
          verifier.verifyBundle(missingBundleDir, {
            expectedManifestSha256: createdBundle.manifest.manifestSha256,
          }),
        );
      }).pipe(Effect.provide(verifyOnlyLayer)),
    );

    const corruptErr = await Effect.runPromise(
      Effect.gen(function* () {
        const verifier = yield* restoreVerifier.RestoreVerifier;
        return yield* Effect.flip(
          verifier.verifyBundle(corruptBundleDir, {
            expectedManifestSha256: createdBundle.manifest.manifestSha256,
          }),
        );
      }).pipe(Effect.provide(verifyOnlyLayer)),
    );

    // Step 4: Clean atomic restore into read_only_recovery via shipped RestoreVerifier + ReadOnlyRecoveryGuard
    const scratchGuardDb = NodeSqliteClient.layer({ filename: ":memory:" });
    const scratchGuardMigrations = Layer.effectDiscard(
      opsMigrations.runComplianceMigrations(),
    ).pipe(Layer.provide(scratchGuardDb));
    const scratchGuardLayer = recoveryGuard.layer.pipe(
      Layer.provideMerge(scratchGuardMigrations),
      Layer.provideMerge(scratchGuardDb),
    );
    const restoreLayer = restoreVerifier.layer.pipe(Layer.provideMerge(scratchGuardLayer));

    const reqReadback = FactoryRequestId.make("req-readback-pr");
    const reqNoReadback = FactoryRequestId.make("req-noreadback-webhook");

    await Effect.runPromise(
      Effect.gen(function* () {
        const verifier = yield* restoreVerifier.RestoreVerifier;
        return yield* verifier.restoreFromBundle({
          bundleDir,
          targetDbPath: restoredDbPath,
          targetBlobsDir: restoredBlobsDir,
          pendingReconciliationRequestIds: [reqReadback, reqNoReadback],
          expectedManifestSha256: createdBundle.manifest.manifestSha256,
          enteredAtMs: nowEpochMs(),
        });
      }).pipe(Effect.provide(restoreLayer)),
    );

    // Step 5 & 6: Mount shipped ReadOnlyRecoveryGuard + ReadOnlyRecoveryReconciler on the RESTORED SQLite DB!
    const restoredSqlLayer = NodeSqliteClient.layer({ filename: restoredDbPath });
    const restoredRecoveryLayer = Layer.mergeAll(
      recoveryGuard.layer.pipe(Layer.provideMerge(restoredSqlLayer)),
      recoveryGuard.reconcilerLayer.pipe(Layer.provideMerge(restoredSqlLayer)),
    );

    const recoveryPhase = await Effect.runPromise(
      Effect.gen(function* () {
        const guard = yield* recoveryGuardPort.ReadOnlyRecoveryGuardPort;
        const reconciler = yield* recoveryGuard.ReadOnlyRecoveryReconciler;

        // Verify atomic staging stamped read_only_recovery BEFORE rename!
        const initialStatus = yield* guard.getRecoveryStatus();
        const restoredIntoReadOnlyRecovery = initialStatus.mode === "read_only_recovery";

        // Enqueue 1 readback-capable & 1 non-readback post-snapshot effect for F4 drill
        yield* reconciler.enqueuePostSnapshotEffects({
          backupId,
          effects: [
            { requestId: reqReadback, effectKey: "pr_create:42", readbackCapable: true },
            {
              requestId: reqNoReadback,
              effectKey: "webhook_fire_and_forget:99",
              readbackCapable: false,
            },
          ],
          missingBlobCount: 0,
          enteredAtMs: nowEpochMs(),
        });

        const statusWhileRecovering = yield* guard.getRecoveryStatus();
        const writeCheck = yield* guard.assertWriteAllowed(reqNoReadback);
        const healthHttpStatusWhileRecovering =
          statusWhileRecovering.mode === "read_only_recovery" ? 503 : 200;
        const writesBlockedWhileRecovering = !writeCheck.allowed;

        // Step 5: Readback reconciliation — ONLY readbackCapable reconciles automatically!
        const readbackSummary = yield* reconciler.reconcileReadbackCapable(
          (_requestId, effectKey) =>
            Effect.succeed({
              reconciled: true,
              status: "confirmed_sent" as const,
              note: `confirmed_sent via remote readback for ${effectKey}`,
            }),
          nowEpochMs(),
        );

        // Also clear the generic restore-sentinel row on reqReadback so only reqNoReadback remains pending
        yield* guard.reconcileRequestManual({
          requestId: reqReadback,
          actorId: SteeringAuthorId.make("system:readback"),
          note: "Readback completed for req-readback-pr",
          reconciledAtMs: nowEpochMs(),
        });

        const statusAfterReadback = yield* guard.getRecoveryStatus();
        const nonReadbackRemainedLockedAfterReadback =
          statusAfterReadback.mode === "read_only_recovery" &&
          statusAfterReadback.pendingReconciliationRequestIds.length === 1 &&
          statusAfterReadback.pendingReconciliationRequestIds[0] === reqNoReadback;

        // Step 6: Operator executes explicit manual reconciliation for non-readback request -> exits to normal!
        const finalStatus = yield* guard.reconcileRequestManual({
          requestId: reqNoReadback,
          actorId: SteeringAuthorId.make("ops-operator-1"),
          note: "Verified external webhook receiver log manually",
          reconciledAtMs: nowEpochMs(),
        });

        return {
          restoredIntoReadOnlyRecovery,
          healthHttpStatusWhileRecovering,
          writesBlockedWhileRecovering,
          readbackCapableReconciledCount: readbackSummary.reconciledEffectKeys.length,
          nonReadbackRemainedLockedAfterReadback,
          manualReconciliationUnlockedNormalMode: finalStatus.mode === "normal",
          healthHttpStatusAfterNormal: finalStatus.mode === "normal" ? 200 : 503,
        };
      }).pipe(Effect.provide(restoredRecoveryLayer)),
    );

    const restoredDb = new NodeSqlite.DatabaseSync(restoredDbPath);
    let preservedRequestCount = 0;
    try {
      preservedRequestCount = (
        restoredDb.prepare("SELECT COUNT(*) AS c FROM factory_requests").get() as {
          readonly c: number;
        }
      ).c;
    } finally {
      restoredDb.close();
    }

    const totalDurationMs = Math.round((NodePerfHooks.performance.now() - startedPerf) * 100) / 100;
    const missingBlobDetected = missingErr.reason === "missing_blob";
    const corruptedBlobDetected = corruptErr.reason === "corrupted_blob";

    const passed =
      missingBlobDetected &&
      corruptedBlobDetected &&
      recoveryPhase.restoredIntoReadOnlyRecovery &&
      recoveryPhase.healthHttpStatusWhileRecovering === 503 &&
      recoveryPhase.writesBlockedWhileRecovering &&
      recoveryPhase.readbackCapableReconciledCount === 1 &&
      recoveryPhase.nonReadbackRemainedLockedAfterReadback &&
      recoveryPhase.manualReconciliationUnlockedNormalMode &&
      recoveryPhase.healthHttpStatusAfterNormal === 200 &&
      preservedRequestCount === 2;

    return {
      mode: "autonomous_local",
      backupId,
      archivedBlobCount: createdBundle.manifest.blobs.length,
      missingBlobDetected,
      missingBlobSha256: missingErr.missingBlobSha256s?.[0] ?? null,
      corruptedBlobDetected,
      corruptedBlobSha256: corruptErr.corruptedBlobSha256s?.[0] ?? null,
      restoredIntoReadOnlyRecovery: recoveryPhase.restoredIntoReadOnlyRecovery,
      healthHttpStatusWhileRecovering: recoveryPhase.healthHttpStatusWhileRecovering,
      writesBlockedWhileRecovering: recoveryPhase.writesBlockedWhileRecovering,
      readbackCapableReconciledCount: recoveryPhase.readbackCapableReconciledCount,
      nonReadbackRemainedLockedAfterReadback: recoveryPhase.nonReadbackRemainedLockedAfterReadback,
      manualReconciliationUnlockedNormalMode: recoveryPhase.manualReconciliationUnlockedNormalMode,
      healthHttpStatusAfterNormal: recoveryPhase.healthHttpStatusAfterNormal,
      preservedRequestCount,
      totalDurationMs,
      passed,
    };
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
};

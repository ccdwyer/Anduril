// @effect-diagnostics-next-line nodeBuiltinImport:off -- Join durable evidence/snapshot/vault paths under stateDir.
import * as NodePath from "node:path";

import { ProjectId } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { ArtifactStorePort } from "../b2/ports/ArtifactStorePort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as AuditLogStore from "../ops/audit/AuditLogStore.ts";
import * as ComplianceRpc from "../ops/audit/ComplianceRpc.ts";
import * as OpsHttpHandler from "../ops/audit/OpsHttpHandler.ts";
import * as BackupBundleCreator from "../ops/backup/BackupBundleCreator.ts";
import * as ReadOnlyRecoveryGuard from "../ops/backup/ReadOnlyRecoveryGuard.ts";
import * as RestoreVerifier from "../ops/backup/RestoreVerifier.ts";
import * as CascadingDeleter from "../ops/retention/CascadingDeleter.ts";
import * as RetentionSweeper from "../ops/retention/RetentionSweeper.ts";
import * as CrashSafeUpgradeRunner from "../ops/upgrade/CrashSafeUpgradeRunner.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as OrgRpc from "../org/budgets/OrgRpc.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import * as CredentialVaultManager from "../org/credentials/CredentialVaultManager.ts";
import * as OrgRolePolicyEngine from "../org/policies/OrgRolePolicyEngine.ts";
import * as HarnessCapabilityPolicy from "../providers/HarnessCapabilityPolicy.ts";
import * as ProvidersRpc from "../providers/ProvidersRpc.ts";
import * as QualificationRunner from "../providers/QualificationRunner.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import { MemoryDeletionSubscriberPort } from "../f/ports/MemoryDeletionSubscriberPort.ts";
import { AuditLogPort } from "./ports/AuditLogPort.ts";
import type { BlobStorageBackendPort } from "./ports/BlobStorageBackendPort.ts";
import * as EGateways from "./ports/EGateways.ts";
import { OrgRolePolicyPort } from "./ports/OrgRolePolicyPort.ts";
import type { DeletionHooksPort } from "./ports/RetentionDeletionPort.ts";

export interface ERetentionSweepSchedulerOptions {
  /** Whether the periodic retention sweep fiber runs automatically (default: enabled when T3CODE_FACTORY=1). */
  readonly enabled?: boolean;
  /** Interval between automatic retention sweeps in ms (default: 3_600_000 = 1 hour). */
  readonly intervalMs?: number;
}

export interface ERuntimeOptions {
  readonly stateDir?: string;
  readonly auditLogStore?: AuditLogStore.AuditLogStoreOptions;
  readonly orgRolePolicyEngine?: OrgRolePolicyEngine.OrgRolePolicyEngineOptions;
  readonly credentialVault?: CredentialVaultManager.CredentialVaultManagerOptions;
  readonly budgetTracker?: BudgetTracker.BudgetTrackerOptions;
  readonly orgRpc?: OrgRpc.OrgRpcOptions;
  readonly cascadingDeleter?: CascadingDeleter.CascadingDeleterOptions;
  readonly retentionSweeper?: RetentionSweeper.RetentionSweeperOptions;
  readonly backupBundleCreator?: BackupBundleCreator.BackupBundleCreatorOptions;
  readonly retentionSweepScheduler?: ERetentionSweepSchedulerOptions;
  readonly harnessCapabilityPolicy?: HarnessCapabilityPolicy.HarnessCapabilityPolicyOptions;
  readonly blobStorageBackend?: Layer.Layer<BlobStorageBackendPort>;
  readonly deletionHooks?: Layer.Layer<DeletionHooksPort>;
}

const layerRpcGateway = Layer.effect(
  EGateways.ERpcGateway,
  Effect.gen(function* () {
    const orgRpc = yield* OrgRpc.OrgRpc;
    const complianceRpc = yield* ComplianceRpc.ComplianceRpc;
    const providersRpc = yield* ProvidersRpc.ProvidersRpc;

    return EGateways.ERpcGateway.of({
      // Builder 1: Org role policies, credentials, budgets, and attributable outcomes
      getRolePolicies: orgRpc.getRolePolicies,
      setProjectPolicy: orgRpc.setProjectPolicy,
      listCredentials: orgRpc.listCredentials,
      rotateCredential: orgRpc.rotateCredential,
      revokeCredential: orgRpc.revokeCredential,
      getBudgetUsage: orgRpc.getBudgetUsage,
      setBudgetCap: orgRpc.setBudgetCap,
      listAttributableOutcomes: orgRpc.listAttributableOutcomes,

      // Builder 3: Provider compatibility matrix & harness profiles
      listCompatibilityMatrix: providersRpc.listCompatibilityMatrix,
      getHarnessProfile: providersRpc.getHarnessProfile,
      setDeploymentProviderEnabled: providersRpc.setDeploymentProviderEnabled,

      // Builder 2: Audit log, retention/deletion, legal holds, and read-only recovery
      queryAuditLog: complianceRpc.queryAuditLog,
      exportAuditLog: complianceRpc.exportAuditLog,
      setRetentionPolicy: complianceRpc.setRetentionPolicy,
      requestArtifactDeletion: complianceRpc.requestArtifactDeletion,
      createLegalHold: complianceRpc.createLegalHold,
      releaseLegalHold: complianceRpc.releaseLegalHold,
      getRecoveryStatus: complianceRpc.getRecoveryStatus,
      markManualReconciliationComplete: complianceRpc.markManualReconciliationComplete,
    });
  }),
);

/**
 * Composes live SQLite-backed Milestone E org-policy, credential vault, budget/outcome ledger,
 * compliance/audit/retention/backup/recovery/upgrade, provider qualification, and WS/HTTP
 * gateway layers; reuses ambient `ProjectRolePort` or falls back to `ProjectRoleStore.layer`.
 */
export const layerWith = (options: ERuntimeOptions = {}) => {
  const layerProjectRoles: Layer.Layer<ProjectRolePort, never, SqlClient.SqlClient> = Layer.unwrap(
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(ProjectRolePort, opt.value) : ProjectRoleStore.layer,
      ),
    ),
  );

  const layerOptionalBlobBackend = options.blobStorageBackend ?? Layer.empty;
  const layerOptionalDeletionHooks = options.deletionHooks ?? Layer.empty;
  const layerAmbientMemoryDeletionSubscriber = Layer.unwrap(
    Effect.serviceOption(MemoryDeletionSubscriberPort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(MemoryDeletionSubscriberPort, opt.value) : Layer.empty,
      ),
    ),
  );
  const layerAmbientArtifactStore = Layer.unwrap(
    Effect.serviceOption(ArtifactStorePort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(ArtifactStorePort, opt.value) : Layer.empty,
      ),
    ),
  );

  const resolveStateDir = Effect.gen(function* () {
    const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const envStateDirOpt = yield* Config.option(Config.String("T3_FACTORY_STATE_DIR")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    return (
      options.stateDir ??
      (Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined) ??
      Option.getOrUndefined(envStateDirOpt)
    );
  });

  // Builder 2: Audit log (foundational — R2-S3-09: wire stateDir for durable HMAC key & external anchor)
  const layerAuditLog: Layer.Layer<AuditLogPort, never, SqlClient.SqlClient> = Layer.unwrap(
    Effect.gen(function* () {
      const existingOpt = yield* Effect.serviceOption(AuditLogPort);
      if (Option.isSome(existingOpt) && options.auditLogStore === undefined) {
        return Layer.succeed(AuditLogPort, existingOpt.value);
      }
      const resolvedStateDir = options.auditLogStore?.stateDir ?? (yield* resolveStateDir);
      const auditOptions: AuditLogStore.AuditLogStoreOptions = {
        ...options.auditLogStore,
        ...(resolvedStateDir !== undefined ? { stateDir: resolvedStateDir } : {}),
      };
      return AuditLogStore.layerWith(auditOptions);
    }),
  );

  // Builder 1: Org role policies, credential vault, run outcome ledger, budget tracker, OrgRpc
  const layerOrgRolePolicy: Layer.Layer<
    OrgRolePolicyEngine.OrgRolePolicyEngine | OrgRolePolicyPort,
    never,
    SqlClient.SqlClient
  > =
    options.orgRolePolicyEngine !== undefined
      ? OrgRolePolicyEngine.layerWith(options.orgRolePolicyEngine).pipe(
          Layer.provide(Layer.mergeAll(layerProjectRoles, layerAuditLog)),
        )
      : Layer.unwrap(
          Effect.gen(function* () {
            const engineOpt = yield* Effect.serviceOption(OrgRolePolicyEngine.OrgRolePolicyEngine);
            const portOpt = yield* Effect.serviceOption(OrgRolePolicyPort);
            if (Option.isSome(engineOpt) && Option.isSome(portOpt)) {
              return Layer.mergeAll(
                Layer.succeed(OrgRolePolicyEngine.OrgRolePolicyEngine, engineOpt.value),
                Layer.succeed(OrgRolePolicyPort, portOpt.value),
              );
            }
            return OrgRolePolicyEngine.layer.pipe(
              Layer.provide(Layer.mergeAll(layerProjectRoles, layerAuditLog)),
            );
          }),
        );

  // S3-07: Wire durable EncryptedFileSecretBackend when stateDir / ServerConfig is available.
  const layerCredentialVault: Layer.Layer<
    | CredentialVaultManager.CredentialVaultManager
    | import("./ports/CredentialStatusPort.ts").CredentialStatusPort,
    never,
    SqlClient.SqlClient
  > = Layer.unwrap(
    Effect.gen(function* () {
      const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const envStateDirOpt = yield* Config.option(Config.String("T3_FACTORY_STATE_DIR")).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      const resolvedStateDir: string | undefined =
        options.credentialVault?.stateDir ??
        options.stateDir ??
        (Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined) ??
        Option.getOrUndefined(envStateDirOpt);
      const vaultOptions: CredentialVaultManager.CredentialVaultManagerOptions = {
        ...options.credentialVault,
        ...(options.credentialVault?.backend === undefined && resolvedStateDir !== undefined
          ? { stateDir: resolvedStateDir }
          : {}),
      };
      return CredentialVaultManager.layerWith(vaultOptions).pipe(
        Layer.provide(Layer.mergeAll(layerAuditLog, layerProjectRoles)),
      );
    }),
  );

  const layerRunOutcomeLedger = RunOutcomeLedger.layer;

  const layerBudgetTracker = (
    options.budgetTracker === undefined
      ? BudgetTracker.layer
      : BudgetTracker.layerWith(options.budgetTracker)
  ).pipe(Layer.provide(Layer.mergeAll(layerRunOutcomeLedger, layerProjectRoles)));

  // R2-S3-01: Wire allowedSecretsDir from T3_FACTORY_SECRETS_DIR into OrgRpc's secret ref resolver.
  const layerOrgRpc = Layer.unwrap(
    Effect.gen(function* () {
      const envSecretsDirOpt = yield* Config.option(Config.String("T3_FACTORY_SECRETS_DIR")).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      const envAllowedSecretsDir = Option.getOrUndefined(envSecretsDirOpt)?.trim();
      const orgRpcOptions: OrgRpc.OrgRpcOptions = {
        ...options.orgRpc,
        secretRefResolverOptions: {
          ...(envAllowedSecretsDir !== undefined && envAllowedSecretsDir.length > 0
            ? { allowedSecretsDir: envAllowedSecretsDir }
            : {}),
          ...options.orgRpc?.secretRefResolverOptions,
        },
      };
      return OrgRpc.layerWith(orgRpcOptions);
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectRoles,
        layerOrgRolePolicy,
        layerCredentialVault,
        layerBudgetTracker,
      ),
    ),
  );

  // Builder 2: Retention, cascading deletion, recovery guard, backup/restore, upgrade, ComplianceRpc, OpsHttpHandler
  const layerReadOnlyRecoveryGuard = ReadOnlyRecoveryGuard.layer.pipe(Layer.provide(layerAuditLog));
  const layerReadOnlyRecoveryReconciler = ReadOnlyRecoveryGuard.reconcilerLayer.pipe(
    Layer.provide(layerAuditLog),
  );

  // R2-S3-03: Wire real evidenceDir/snapshotsDir and ambient ArtifactStorePort into CascadingDeleter & RetentionSweeper.
  const layerCascadingDeleter = Layer.unwrap(
    Effect.gen(function* () {
      const resolvedStateDir = yield* resolveStateDir;
      const evidenceDir =
        options.cascadingDeleter?.evidenceDir ??
        options.retentionSweeper?.evidenceDir ??
        (resolvedStateDir !== undefined
          ? NodePath.join(resolvedStateDir, "factory", "evidence")
          : undefined);
      const snapshotsDir =
        options.cascadingDeleter?.snapshotsDir ??
        options.retentionSweeper?.snapshotsDir ??
        (resolvedStateDir !== undefined
          ? NodePath.join(resolvedStateDir, "factory", "snapshots")
          : undefined);
      return CascadingDeleter.layerWith({
        ...options.cascadingDeleter,
        ...(evidenceDir !== undefined ? { evidenceDir } : {}),
        ...(snapshotsDir !== undefined ? { snapshotsDir } : {}),
      });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAuditLog,
        layerProjectRoles,
        layerAmbientArtifactStore,
        layerOptionalBlobBackend,
        layerOptionalDeletionHooks,
        layerAmbientMemoryDeletionSubscriber,
      ),
    ),
  );

  const layerRetentionSweeper = Layer.unwrap(
    Effect.gen(function* () {
      const resolvedStateDir = yield* resolveStateDir;
      const evidenceDir =
        options.retentionSweeper?.evidenceDir ??
        (resolvedStateDir !== undefined
          ? NodePath.join(resolvedStateDir, "factory", "evidence")
          : undefined);
      const snapshotsDir =
        options.retentionSweeper?.snapshotsDir ??
        (resolvedStateDir !== undefined
          ? NodePath.join(resolvedStateDir, "factory", "snapshots")
          : undefined);
      return RetentionSweeper.layerWith({
        ...options.retentionSweeper,
        ...(evidenceDir !== undefined ? { evidenceDir } : {}),
        ...(snapshotsDir !== undefined ? { snapshotsDir } : {}),
      });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAuditLog,
        layerProjectRoles,
        layerAmbientArtifactStore,
        layerOptionalBlobBackend,
        layerOptionalDeletionHooks,
      ),
    ),
  );

  // R2-S3-08: Periodic retention sweep fiber (every 1 hour when T3CODE_FACTORY=1 or explicitly enabled).
  const retentionSweepIntervalMs = Math.max(
    1_000,
    Math.trunc(options.retentionSweepScheduler?.intervalMs ?? 3_600_000),
  );
  const layerRetentionSweepWorker = Layer.effectDiscard(
    Effect.gen(function* () {
      const factoryEnabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(
        Config.withDefault(false),
      );
      const enabled = options.retentionSweepScheduler?.enabled ?? factoryEnabled;
      if (!enabled) return;
      const sweeper = yield* RetentionSweeper.RetentionSweeper;
      const sql = yield* SqlClient.SqlClient;

      const runOneSweep = Effect.gen(function* () {
        yield* sweeper
          .sweepExpiredSnapshots()
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("factory.e.periodic-snapshot-retention-sweep-failed", { cause }),
            ),
          );
        const projectRows = yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id FROM factory_retention_policies
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly project_id: string }>));
        for (const row of projectRows) {
          yield* sweeper.sweepExpiredArtifacts({ projectId: ProjectId.make(row.project_id) }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("factory.e.periodic-artifact-retention-sweep-failed", {
                projectId: row.project_id,
                cause,
              }),
            ),
          );
        }
      });

      const sweepLoop = Effect.sleep(Duration.millis(retentionSweepIntervalMs)).pipe(
        Effect.andThen(
          runOneSweep.pipe(
            Effect.repeat(Schedule.spaced(Duration.millis(retentionSweepIntervalMs))),
          ),
        ),
      );
      yield* Effect.forkScoped(sweepLoop);
    }),
  ).pipe(Layer.provide(layerRetentionSweeper));

  const layerComplianceRpc = ComplianceRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAuditLog,
        layerCascadingDeleter,
        layerReadOnlyRecoveryGuard,
        layerOrgRolePolicy,
        layerProjectRoles,
      ),
    ),
  );

  const layerOpsHttp = OpsHttpHandler.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAuditLog,
        layerReadOnlyRecoveryGuard,
        layerOrgRolePolicy,
        layerProjectRoles,
      ),
    ),
  );

  const layerCrashSafeUpgrade = CrashSafeUpgradeRunner.layer;

  // R2-S3-05: Wire evidenceDir, snapshotsDir, and vaultPath into BackupBundleCreator.
  const layerBackupBundleCreator = Layer.unwrap(
    Effect.gen(function* () {
      const resolvedStateDir = yield* resolveStateDir;
      const evidenceDir =
        options.backupBundleCreator?.evidenceDir ??
        (resolvedStateDir !== undefined
          ? NodePath.join(resolvedStateDir, "factory", "evidence")
          : undefined);
      const snapshotsDir =
        options.backupBundleCreator?.snapshotsDir ??
        (resolvedStateDir !== undefined
          ? NodePath.join(resolvedStateDir, "factory", "snapshots")
          : undefined);
      const vaultPath =
        options.backupBundleCreator?.vaultPath ??
        (resolvedStateDir !== undefined
          ? NodePath.join(resolvedStateDir, "factory-vault.enc.json")
          : undefined);
      return BackupBundleCreator.layerWith({
        ...options.backupBundleCreator,
        ...(evidenceDir !== undefined ? { evidenceDir } : {}),
        ...(snapshotsDir !== undefined ? { snapshotsDir } : {}),
        ...(vaultPath !== undefined ? { vaultPath } : {}),
      });
    }),
  ).pipe(Layer.provide(Layer.mergeAll(layerAuditLog, layerOptionalBlobBackend)));

  const layerRestoreVerifier = RestoreVerifier.layer.pipe(
    Layer.provide(Layer.mergeAll(layerReadOnlyRecoveryGuard, layerOptionalBlobBackend)),
  );

  // Builder 3: Harness capability policy, qualification runner, ProvidersRpc
  const layerHarnessCapabilityPolicy =
    options.harnessCapabilityPolicy === undefined
      ? HarnessCapabilityPolicy.layer
      : HarnessCapabilityPolicy.makeLayer(options.harnessCapabilityPolicy);

  const layerQualificationRunner = QualificationRunner.layer.pipe(
    Layer.provide(layerHarnessCapabilityPolicy),
  );

  const layerProvidersRpc = ProvidersRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerHarnessCapabilityPolicy,
        layerOrgRolePolicy,
        layerProjectRoles,
        layerAuditLog,
      ),
    ),
  );

  // Combined live ERpcGateway
  const layerERpc = layerRpcGateway.pipe(
    Layer.provide(Layer.mergeAll(layerOrgRpc, layerComplianceRpc, layerProvidersRpc)),
  );

  return Layer.mergeAll(
    layerERpc,
    layerOpsHttp,
    layerOrgRolePolicy,
    layerCredentialVault,
    layerRunOutcomeLedger,
    layerBudgetTracker,
    layerOrgRpc,
    layerAuditLog,
    layerRetentionSweeper,
    layerRetentionSweepWorker,
    layerCascadingDeleter,
    layerReadOnlyRecoveryGuard,
    layerReadOnlyRecoveryReconciler,
    layerComplianceRpc,
    layerCrashSafeUpgrade,
    layerBackupBundleCreator,
    layerRestoreVerifier,
    layerHarnessCapabilityPolicy,
    layerQualificationRunner,
    layerProvidersRpc,
  );
};

/**
 * Live Milestone E runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();

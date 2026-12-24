import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type AuditEventCategory,
  type AuditExportFormat,
  type CoordinatorRecoveryMode,
  type FactoryComplianceCreateLegalHoldInput,
  type FactoryComplianceCreateLegalHoldResult,
  FactoryComplianceError,
  type FactoryComplianceExportAuditLogInput,
  type FactoryComplianceExportAuditLogResult,
  type FactoryComplianceGetRecoveryStatusInput,
  type FactoryComplianceGetRecoveryStatusResult,
  type FactoryComplianceMarkManualReconciliationCompleteInput,
  type FactoryComplianceMarkManualReconciliationCompleteResult,
  type FactoryComplianceQueryAuditLogInput,
  type FactoryComplianceQueryAuditLogResult,
  type FactoryComplianceReleaseLegalHoldInput,
  type FactoryComplianceReleaseLegalHoldResult,
  type FactoryComplianceRequestArtifactDeletionInput,
  type FactoryComplianceRequestArtifactDeletionResult,
  type FactoryComplianceSetRetentionPolicyInput,
  type FactoryComplianceSetRetentionPolicyResult,
} from "@t3tools/contracts/factoryCompliance";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  FactoryOrgError,
  type FactoryOrgGetBudgetUsageInput,
  type FactoryOrgGetBudgetUsageResult,
  type FactoryOrgGetRolePoliciesInput,
  type FactoryOrgGetRolePoliciesResult,
  type FactoryOrgListAttributableOutcomesInput,
  type FactoryOrgListAttributableOutcomesResult,
  type FactoryOrgListCredentialsInput,
  type FactoryOrgListCredentialsResult,
  type FactoryOrgRevokeCredentialInput,
  type FactoryOrgRevokeCredentialResult,
  type FactoryOrgRotateCredentialInput,
  type FactoryOrgRotateCredentialResult,
  type FactoryOrgSetBudgetCapInput,
  type FactoryOrgSetBudgetCapResult,
  type FactoryOrgSetProjectPolicyInput,
  type FactoryOrgSetProjectPolicyResult,
} from "@t3tools/contracts/factoryOrg";
import {
  FactoryProvidersError,
  type FactoryProvidersGetHarnessProfileInput,
  type FactoryProvidersGetHarnessProfileResult,
  type FactoryProvidersListMatrixInput,
  type FactoryProvidersListMatrixResult,
  type FactoryProvidersSetDeploymentEnabledInput,
  type FactoryProvidersSetDeploymentEnabledResult,
} from "@t3tools/contracts/factoryProviders";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";

export type ERpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/** Single gateway for all Milestone E WS RPC methods, routed from `apps/server/src/ws.ts`. */
export class ERpcGateway extends Context.Service<
  ERpcGateway,
  {
    readonly getRolePolicies: (
      input: FactoryOrgGetRolePoliciesInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryOrgGetRolePoliciesResult, FactoryOrgError>;
    readonly setProjectPolicy: (
      input: FactoryOrgSetProjectPolicyInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryOrgSetProjectPolicyResult, FactoryOrgError>;
    readonly listCredentials: (
      input: FactoryOrgListCredentialsInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryOrgListCredentialsResult, FactoryOrgError>;
    readonly rotateCredential: (
      input: FactoryOrgRotateCredentialInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryOrgRotateCredentialResult, FactoryOrgError>;
    readonly revokeCredential: (
      input: FactoryOrgRevokeCredentialInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryOrgRevokeCredentialResult, FactoryOrgError>;
    readonly getBudgetUsage: (
      input: FactoryOrgGetBudgetUsageInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryOrgGetBudgetUsageResult, FactoryOrgError>;
    readonly setBudgetCap: (
      input: FactoryOrgSetBudgetCapInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryOrgSetBudgetCapResult, FactoryOrgError>;
    readonly listAttributableOutcomes: (
      input: FactoryOrgListAttributableOutcomesInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryOrgListAttributableOutcomesResult, FactoryOrgError>;

    readonly listCompatibilityMatrix: (
      input: FactoryProvidersListMatrixInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryProvidersListMatrixResult, FactoryProvidersError>;
    readonly getHarnessProfile: (
      input: FactoryProvidersGetHarnessProfileInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryProvidersGetHarnessProfileResult, FactoryProvidersError>;
    readonly setDeploymentProviderEnabled: (
      input: FactoryProvidersSetDeploymentEnabledInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryProvidersSetDeploymentEnabledResult, FactoryProvidersError>;

    readonly queryAuditLog: (
      input: FactoryComplianceQueryAuditLogInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryComplianceQueryAuditLogResult, FactoryComplianceError>;
    readonly exportAuditLog: (
      input: FactoryComplianceExportAuditLogInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryComplianceExportAuditLogResult, FactoryComplianceError>;
    readonly setRetentionPolicy: (
      input: FactoryComplianceSetRetentionPolicyInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryComplianceSetRetentionPolicyResult, FactoryComplianceError>;
    readonly requestArtifactDeletion: (
      input: FactoryComplianceRequestArtifactDeletionInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryComplianceRequestArtifactDeletionResult, FactoryComplianceError>;
    readonly createLegalHold: (
      input: FactoryComplianceCreateLegalHoldInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryComplianceCreateLegalHoldResult, FactoryComplianceError>;
    readonly releaseLegalHold: (
      input: FactoryComplianceReleaseLegalHoldInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryComplianceReleaseLegalHoldResult, FactoryComplianceError>;
    readonly getRecoveryStatus: (
      input: FactoryComplianceGetRecoveryStatusInput,
      session: ERpcSession,
    ) => Effect.Effect<FactoryComplianceGetRecoveryStatusResult, FactoryComplianceError>;
    readonly markManualReconciliationComplete: (
      input: FactoryComplianceMarkManualReconciliationCompleteInput,
      session: ERpcSession,
    ) => Effect.Effect<
      FactoryComplianceMarkManualReconciliationCompleteResult,
      FactoryComplianceError
    >;
  }
>()("t3/factory/ops/OpsGateways/ERpcGateway") {}

export interface EHttpAuditExportInput {
  readonly projectId: ProjectId | null;
  readonly category: AuditEventCategory | null;
  readonly sinceMs: number | null;
  readonly untilMs: number | null;
  readonly format: AuditExportFormat;
  readonly session: ERpcSession;
}

export type EHttpAuditExportResult =
  | {
      readonly _tag: "Ok";
      readonly contentType: string;
      readonly content: string;
      readonly filename: string;
      readonly digestSha256: Sha256Hex;
      readonly chainValid: boolean;
    }
  | {
      readonly _tag: "Error";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

export interface EHttpRecoveryHealthInput {
  readonly session: ERpcSession;
}

export type EHttpRecoveryHealthResult =
  | {
      readonly _tag: "Ok";
      readonly recovery: CoordinatorRecoveryMode;
    }
  | {
      readonly _tag: "Error";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

/**
 * Single HTTP gateway for Milestone E ops routes:
 * - `GET /api/factory/ops/audit/export`
 * - `GET /api/factory/ops/health/recovery`
 */
export class EHttpGateway extends Context.Service<
  EHttpGateway,
  {
    readonly exportAuditLog: (
      input: EHttpAuditExportInput,
    ) => Effect.Effect<EHttpAuditExportResult>;
    readonly getRecoveryHealth: (
      input: EHttpRecoveryHealthInput,
    ) => Effect.Effect<EHttpRecoveryHealthResult>;
  }
>()("t3/factory/ops/OpsGateways/EHttpGateway") {}

const unimplementedOrg = (method: string) =>
  Effect.fail(
    new FactoryOrgError({
      reason: "unimplemented",
      message: `${method} is not wired yet (E Wave 0 stub).`,
    }),
  );

const unimplementedProviders = (method: string) =>
  Effect.fail(
    new FactoryProvidersError({
      reason: "unimplemented",
      message: `${method} is not wired yet (E Wave 0 stub).`,
    }),
  );

const unimplementedCompliance = (method: string) =>
  Effect.fail(
    new FactoryComplianceError({
      reason: "unimplemented",
      message: `${method} is not wired yet (E Wave 0 stub).`,
    }),
  );

/** Wave 0 stub layer; replaced in E Wave 2 with live Builder 1/2/3 RPC implementations. */
export const layerRpcStub = Layer.succeed(
  ERpcGateway,
  ERpcGateway.of({
    getRolePolicies: Effect.fn("ERpcGateway.getRolePolicies")(() =>
      unimplementedOrg("factory.org.getRolePolicies"),
    ),
    setProjectPolicy: Effect.fn("ERpcGateway.setProjectPolicy")(() =>
      unimplementedOrg("factory.org.setProjectPolicy"),
    ),
    listCredentials: Effect.fn("ERpcGateway.listCredentials")(() =>
      unimplementedOrg("factory.org.listCredentials"),
    ),
    rotateCredential: Effect.fn("ERpcGateway.rotateCredential")(() =>
      unimplementedOrg("factory.org.rotateCredential"),
    ),
    revokeCredential: Effect.fn("ERpcGateway.revokeCredential")(() =>
      unimplementedOrg("factory.org.revokeCredential"),
    ),
    getBudgetUsage: Effect.fn("ERpcGateway.getBudgetUsage")(() =>
      unimplementedOrg("factory.org.getBudgetUsage"),
    ),
    setBudgetCap: Effect.fn("ERpcGateway.setBudgetCap")(() =>
      unimplementedOrg("factory.org.setBudgetCap"),
    ),
    listAttributableOutcomes: Effect.fn("ERpcGateway.listAttributableOutcomes")(() =>
      unimplementedOrg("factory.org.listAttributableOutcomes"),
    ),
    listCompatibilityMatrix: Effect.fn("ERpcGateway.listCompatibilityMatrix")(() =>
      unimplementedProviders("factory.providers.listCompatibilityMatrix"),
    ),
    getHarnessProfile: Effect.fn("ERpcGateway.getHarnessProfile")(() =>
      unimplementedProviders("factory.providers.getHarnessProfile"),
    ),
    setDeploymentProviderEnabled: Effect.fn("ERpcGateway.setDeploymentProviderEnabled")(() =>
      unimplementedProviders("factory.providers.setDeploymentProviderEnabled"),
    ),
    queryAuditLog: Effect.fn("ERpcGateway.queryAuditLog")(() =>
      unimplementedCompliance("factory.compliance.queryAuditLog"),
    ),
    exportAuditLog: Effect.fn("ERpcGateway.exportAuditLog")(() =>
      unimplementedCompliance("factory.compliance.exportAuditLog"),
    ),
    setRetentionPolicy: Effect.fn("ERpcGateway.setRetentionPolicy")(() =>
      unimplementedCompliance("factory.compliance.setRetentionPolicy"),
    ),
    requestArtifactDeletion: Effect.fn("ERpcGateway.requestArtifactDeletion")(() =>
      unimplementedCompliance("factory.compliance.requestArtifactDeletion"),
    ),
    createLegalHold: Effect.fn("ERpcGateway.createLegalHold")(() =>
      unimplementedCompliance("factory.compliance.createLegalHold"),
    ),
    releaseLegalHold: Effect.fn("ERpcGateway.releaseLegalHold")(() =>
      unimplementedCompliance("factory.compliance.releaseLegalHold"),
    ),
    getRecoveryStatus: Effect.fn("ERpcGateway.getRecoveryStatus")(() =>
      unimplementedCompliance("factory.compliance.getRecoveryStatus"),
    ),
    markManualReconciliationComplete: Effect.fn("ERpcGateway.markManualReconciliationComplete")(
      () => unimplementedCompliance("factory.compliance.markManualReconciliationComplete"),
    ),
  }),
);

/** Wave 0 HTTP stub layer; replaced in E Wave 2 with live Builder 2 ops HTTP handlers. */
export const layerHttpStub = Layer.succeed(
  EHttpGateway,
  EHttpGateway.of({
    exportAuditLog: Effect.fn("EHttpGateway.exportAuditLog")(() =>
      Effect.succeed({
        _tag: "Error" as const,
        status: 501,
        code: "unimplemented",
        message: "GET /api/factory/ops/audit/export is not wired yet (E Wave 0 stub).",
      }),
    ),
    getRecoveryHealth: Effect.fn("EHttpGateway.getRecoveryHealth")(() =>
      Effect.succeed({
        _tag: "Ok" as const,
        recovery: {
          mode: "normal" as const,
          restoredFromBackupId: null,
          pendingReconciliationRequestIds: [],
          missingBlobCount: 0,
        },
      }),
    ),
  }),
);

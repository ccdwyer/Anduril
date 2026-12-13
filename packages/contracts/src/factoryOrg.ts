import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRequestId, FactoryRunId } from "./factory.ts";
import { WorkflowDefId } from "./factoryAuthoring.ts";
import { Sha256Hex } from "./factoryEvidence.ts";
import { ProviderFamily } from "./factoryProviders.ts";
import { FactoryProjectRole, ProjectAccessAction } from "./factoryRoles.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

const memberCap = Schema.NullOr(
  Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000_000 })),
);
// Null means unlimited. Zero pauses dispatch and is a distinct concurrency precondition.
export const FactoryMemberCapChange = Schema.Struct({
  action: Schema.Literal("cap"),
  actorId: SteeringAuthorId,
  expectedMaxCostUsd: memberCap,
  maxCostUsd: memberCap,
});
export type FactoryMemberCapChange = typeof FactoryMemberCapChange.Type;

/**
 * Milestone E (`E-5`, `E-6`, `E-7`): Organization deployment policies, credential metadata
 * (never plaintext secrets), per-request/per-project budget caps, and immutable attributable run
 * outcomes handed off to Milestone F (`F-4`..`F-10`).
 */

export const OrgCredentialId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryOrgCredentialId"));
export type OrgCredentialId = typeof OrgCredentialId.Type;

export const OrgBudgetId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryOrgBudgetId"));
export type OrgBudgetId = typeof OrgBudgetId.Type;

export const RunOutcomeId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryRunOutcomeId"));
export type RunOutcomeId = typeof RunOutcomeId.Type;

/** E-5: Project-scoped role policy rule seeded from Milestone D's frozen editor role matrix. */
export const OrgRolePolicyRule = Schema.Struct({
  role: FactoryProjectRole,
  allowedActions: Schema.Array(ProjectAccessAction),
  projectScoped: Schema.Literal(true),
});
export type OrgRolePolicyRule = typeof OrgRolePolicyRule.Type;

export const OrgProjectPolicyOverride = Schema.Struct({
  projectId: ProjectId,
  role: FactoryProjectRole,
  allowedActions: Schema.Array(ProjectAccessAction),
  updatedBy: SteeringAuthorId,
  updatedAtMs: NonNegativeInt,
});
export type OrgProjectPolicyOverride = typeof OrgProjectPolicyOverride.Type;

export const CredentialStatus = Schema.Literals(["active", "rotated_grace", "revoked"]);
export type CredentialStatus = typeof CredentialStatus.Type;

/**
 * E-6: Credential metadata/version/status view ONLY.
 * Plaintext secret bytes must NEVER appear in this schema or any RPC payload.
 */
export const CredentialRecordView = Schema.Struct({
  credentialId: OrgCredentialId,
  projectId: ProjectId,
  secretName: TrimmedNonEmptyString,
  version: PositiveInt,
  status: CredentialStatus,
  fingerprintSha256: Schema.optional(Sha256Hex),
  rotatedAtMs: Schema.NullOr(NonNegativeInt),
  revokedAtMs: Schema.NullOr(NonNegativeInt),
});
export type CredentialRecordView = typeof CredentialRecordView.Type;

/** E-7: Hard budget cap specification for a single request or an entire project. */
export const BudgetCapSpec = Schema.Struct({
  maxTurns: Schema.optional(PositiveInt),
  maxDurationMs: Schema.optional(PositiveInt),
  maxCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type BudgetCapSpec = typeof BudgetCapSpec.Type;

export const BudgetScopeKind = Schema.Literals(["request", "project"]);
export type BudgetScopeKind = typeof BudgetScopeKind.Type;

export const BudgetBreachReason = Schema.Literals(["max_turns", "max_duration_ms", "max_cost_usd"]);
export type BudgetBreachReason = typeof BudgetBreachReason.Type;

export const BudgetUsageView = Schema.Struct({
  budgetId: OrgBudgetId,
  scopeKind: BudgetScopeKind,
  scopeId: TrimmedNonEmptyString,
  projectId: ProjectId,
  requestId: Schema.optional(Schema.NullOr(FactoryRequestId)),
  cap: BudgetCapSpec,
  spentTurns: NonNegativeInt,
  spentDurationMs: NonNegativeInt,
  spentCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  exceeded: Schema.Boolean,
  exceededReason: Schema.NullOr(BudgetBreachReason),
  updatedAtMs: NonNegativeInt,
});
export type BudgetUsageView = typeof BudgetUsageView.Type;

export const AttributableVerdictCounts = Schema.Struct({
  pass: NonNegativeInt,
  fail: NonNegativeInt,
  blocked: NonNegativeInt,
  exception: NonNegativeInt,
});
export type AttributableVerdictCounts = typeof AttributableVerdictCounts.Type;

/**
 * E-7 -> Milestone F handoff: immutable per-run attributable outcome linking harness family,
 * workflow version, verdicts, cost, duration, and deterministic failure signatures.
 */
export const AttributableRunOutcome = Schema.Struct({
  outcomeId: RunOutcomeId,
  runId: FactoryRunId,
  projectId: ProjectId,
  requestId: FactoryRequestId,
  workflowId: WorkflowDefId,
  workflowVersion: PositiveInt,
  harnessFamily: ProviderFamily,
  modelId: TrimmedNonEmptyString,
  effortLevel: Schema.NullOr(TrimmedNonEmptyString),
  verdictCounts: AttributableVerdictCounts,
  totalCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  totalDurationMs: NonNegativeInt,
  failureSignatures: Schema.Array(TrimmedNonEmptyString),
  completedAtMs: NonNegativeInt,
});
export type AttributableRunOutcome = typeof AttributableRunOutcome.Type;

export const FACTORY_ORG_WS_METHODS = {
  getRolePolicies: "factory.org.getRolePolicies",
  setProjectPolicy: "factory.org.setProjectPolicy",
  listCredentials: "factory.org.listCredentials",
  rotateCredential: "factory.org.rotateCredential",
  revokeCredential: "factory.org.revokeCredential",
  getBudgetUsage: "factory.org.getBudgetUsage",
  setBudgetCap: "factory.org.setBudgetCap",
  listAttributableOutcomes: "factory.org.listAttributableOutcomes",
} as const;

export const FactoryOrgGetRolePoliciesInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type FactoryOrgGetRolePoliciesInput = typeof FactoryOrgGetRolePoliciesInput.Type;

export const FactoryOrgGetRolePoliciesResult = Schema.Struct({
  defaults: Schema.Array(OrgRolePolicyRule),
  overrides: Schema.Array(OrgProjectPolicyOverride),
});
export type FactoryOrgGetRolePoliciesResult = typeof FactoryOrgGetRolePoliciesResult.Type;

export const FactoryOrgSetProjectPolicyInput = Schema.Struct({
  projectId: ProjectId,
  role: FactoryProjectRole,
  allowedActions: Schema.Array(ProjectAccessAction),
  expectedActions: Schema.optionalKey(Schema.Array(ProjectAccessAction)),
});
export type FactoryOrgSetProjectPolicyInput = typeof FactoryOrgSetProjectPolicyInput.Type;

export const FactoryOrgSetProjectPolicyResult = Schema.Struct({
  override: OrgProjectPolicyOverride,
});
export type FactoryOrgSetProjectPolicyResult = typeof FactoryOrgSetProjectPolicyResult.Type;

export const FactoryOrgListCredentialsInput = Schema.Struct({
  projectId: ProjectId,
  includeRevoked: Schema.optional(Schema.Boolean),
});
export type FactoryOrgListCredentialsInput = typeof FactoryOrgListCredentialsInput.Type;

export const FactoryOrgListCredentialsResult = Schema.Struct({
  credentials: Schema.Array(CredentialRecordView),
});
export type FactoryOrgListCredentialsResult = typeof FactoryOrgListCredentialsResult.Type;

export const FactoryOrgRotateCredentialInput = Schema.Struct({
  projectId: ProjectId,
  secretName: TrimmedNonEmptyString,
  /** Secret material or external vault reference consumed server-side; never echoed back. */
  secretMaterialRef: TrimmedNonEmptyString,
  gracePeriodMs: Schema.optional(NonNegativeInt),
});
export type FactoryOrgRotateCredentialInput = typeof FactoryOrgRotateCredentialInput.Type;

export const FactoryOrgRotateCredentialResult = Schema.Struct({
  credential: CredentialRecordView,
  previousVersion: Schema.NullOr(PositiveInt),
});
export type FactoryOrgRotateCredentialResult = typeof FactoryOrgRotateCredentialResult.Type;

export const FactoryOrgRevokeCredentialInput = Schema.Struct({
  projectId: ProjectId,
  credentialId: Schema.optional(OrgCredentialId),
  secretName: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type FactoryOrgRevokeCredentialInput = typeof FactoryOrgRevokeCredentialInput.Type;

export const FactoryOrgRevokeCredentialResult = Schema.Struct({
  credential: CredentialRecordView,
  terminatedSessionsCount: NonNegativeInt,
  reconciliationTriggeredCount: NonNegativeInt,
});
export type FactoryOrgRevokeCredentialResult = typeof FactoryOrgRevokeCredentialResult.Type;

export const FactoryOrgGetBudgetUsageInput = Schema.Struct({
  projectId: ProjectId,
  requestId: Schema.optional(FactoryRequestId),
});
export type FactoryOrgGetBudgetUsageInput = typeof FactoryOrgGetBudgetUsageInput.Type;

export const FactoryOrgGetBudgetUsageResult = Schema.Struct({
  projectBudget: Schema.NullOr(BudgetUsageView),
  requestBudget: Schema.NullOr(BudgetUsageView),
});
export type FactoryOrgGetBudgetUsageResult = typeof FactoryOrgGetBudgetUsageResult.Type;

export const FactoryOrgSetBudgetCapInput = Schema.Struct({
  scopeKind: BudgetScopeKind,
  scopeId: TrimmedNonEmptyString,
  projectId: ProjectId,
  requestId: Schema.optional(FactoryRequestId),
  cap: BudgetCapSpec,
});
export type FactoryOrgSetBudgetCapInput = typeof FactoryOrgSetBudgetCapInput.Type;

export const FactoryOrgSetBudgetCapResult = Schema.Struct({
  usage: BudgetUsageView,
});
export type FactoryOrgSetBudgetCapResult = typeof FactoryOrgSetBudgetCapResult.Type;

export const FactoryOrgListAttributableOutcomesInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
  workflowId: Schema.optional(WorkflowDefId),
  harnessFamily: Schema.optional(ProviderFamily),
  sinceMs: Schema.optional(NonNegativeInt),
  limit: Schema.optional(PositiveInt),
});
export type FactoryOrgListAttributableOutcomesInput =
  typeof FactoryOrgListAttributableOutcomesInput.Type;

export const FactoryOrgListAttributableOutcomesResult = Schema.Struct({
  outcomes: Schema.Array(AttributableRunOutcome),
});
export type FactoryOrgListAttributableOutcomesResult =
  typeof FactoryOrgListAttributableOutcomesResult.Type;

export class FactoryOrgError extends Schema.TaggedError<FactoryOrgError>()("FactoryOrgError", {
  reason: Schema.Literals([
    "not_found",
    "not_permitted",
    "credential_revoked",
    "budget_cap_reached",
    "read_only_recovery",
    "invalid_input",
    "store",
    "unimplemented",
  ]),
  message: Schema.String,
  projectId: Schema.optional(ProjectId),
}) {}

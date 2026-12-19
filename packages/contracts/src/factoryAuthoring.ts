import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { Sha256Hex } from "./factoryEvidence.ts";
import { SlotPoolKind, WorkerCapability } from "./factoryFleet.ts";
import { ManagedPromptTemplateId } from "./factoryPromptTemplates.ts";
import { FactoryProjectRole } from "./factoryRoles.ts";
import { SteeringAuthorId } from "./factorySteering.ts";
import {
  DetachedCancellationPolicy,
  SlotHandoffMode,
  WorkflowBudget,
  WorkflowPin,
} from "./factoryWorkflows.ts";

/**
 * Milestone D (`D-1`..`D-11`): Admin workflow authoring, declarative graph schema, opaque trusted
 * action references (N13 / D-4), bounded control flow (D-5), per-step budgets & approval gates
 * (D-6), optimistic-concurrency drafts (D-7), sandboxed dry-run reports (D-8), versioned publish
 * & rollback (D-9), and editor RBAC summaries (D-10).
 */

export const WorkflowDefId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryWorkflowDefId"));
export type WorkflowDefId = typeof WorkflowDefId.Type;

export const WorkflowNodeId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryWorkflowNodeId"));
export type WorkflowNodeId = typeof WorkflowNodeId.Type;

export const WorkflowDraftId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryWorkflowDraftId"));
export type WorkflowDraftId = typeof WorkflowDraftId.Type;

export const TrustedActionId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryTrustedActionId"));
export type TrustedActionId = typeof TrustedActionId.Type;

export const DryRunId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryDryRunId"));
export type DryRunId = typeof DryRunId.Type;

export const WorkflowNodeKind = Schema.Literals([
  "step",
  "call",
  "send_task",
  "branch",
  "fanout",
  "join",
  "approval_gate",
  "trusted_action",
]);
export type WorkflowNodeKind = typeof WorkflowNodeKind.Type;

/**
 * N13 / D-4: Opaque reference to an operator-approved trusted script.
 * Declarative workflow graphs strictly reference scripts by `(actionId, version, contentSha256)`
 * and NEVER inline executable script source.
 */
export const TrustedActionRef = Schema.Struct({
  actionId: TrustedActionId,
  version: PositiveInt,
  contentSha256: Sha256Hex,
  displayLabel: TrimmedNonEmptyString,
  editable: Schema.Literal(false),
});
export type TrustedActionRef = typeof TrustedActionRef.Type;

/** Operator-registered trusted action metadata exposed by `TrustedActionRegistryPort`. */
export const TrustedActionDescriptor = Schema.Struct({
  actionId: TrustedActionId,
  version: PositiveInt,
  scriptRelPath: TrimmedNonEmptyString,
  contentSha256: Sha256Hex,
  displayLabel: TrimmedNonEmptyString,
  description: Schema.String,
  registeredAtMs: NonNegativeInt,
});
export type TrustedActionDescriptor = typeof TrustedActionDescriptor.Type;

/** D-6: Per-step execution budget limits. */
export const StepBudgetSpec = Schema.Struct({
  maxTurns: PositiveInt,
  maxDurationMs: PositiveInt,
  maxCostUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type StepBudgetSpec = typeof StepBudgetSpec.Type;

/**
 * D-5: Required non-optional fan-out bounds so unbounded fan-out is unrepresentable in valid
 * declarative workflow definitions.
 */
export const FanOutBounds = Schema.Struct({
  maxBranches: PositiveInt,
  maxConcurrency: PositiveInt,
  joinNodeId: WorkflowNodeId,
});
export type FanOutBounds = typeof FanOutBounds.Type;

/**
 * D-6: Explicit approval gate node specification.
 * Removal or weakening requires the caller to hold `remove_approval_gate`.
 */
export const ApprovalGateSpec = Schema.Struct({
  gateId: TrimmedNonEmptyString,
  requiredRole: FactoryProjectRole,
  promptTitle: TrimmedNonEmptyString,
  promptBody: Schema.optional(Schema.String),
  removableOnlyWithPermission: Schema.Literal("remove_approval_gate"),
});
export type ApprovalGateSpec = typeof ApprovalGateSpec.Type;

const workflowNodeCommonFields = {
  nodeId: WorkflowNodeId,
  label: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  requiredCapabilities: Schema.optional(Schema.Array(WorkerCapability)),
  requiredPool: Schema.optional(SlotPoolKind),
  budget: Schema.optional(StepBudgetSpec),
  extensions: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
};

export const WorkflowStepNode = Schema.Struct({
  ...workflowNodeCommonFields,
  kind: Schema.Literal("step"),
  templateId: Schema.optional(ManagedPromptTemplateId),
  role: Schema.optional(TrimmedNonEmptyString),
});
export type WorkflowStepNode = typeof WorkflowStepNode.Type;

export const WorkflowCallNode = Schema.Struct({
  ...workflowNodeCommonFields,
  kind: Schema.Literal("call"),
  callTarget: WorkflowPin,
  timeoutMs: PositiveInt,
  slotHandoff: SlotHandoffMode,
  childRequiresInteractiveSlot: Schema.optional(Schema.Boolean),
});
export type WorkflowCallNode = typeof WorkflowCallNode.Type;

export const WorkflowSendTaskNode = Schema.Struct({
  ...workflowNodeCommonFields,
  kind: Schema.Literal("send_task"),
  taskTarget: WorkflowPin,
  cancellationPolicy: DetachedCancellationPolicy,
  taskBudget: WorkflowBudget,
  correlationKey: Schema.optional(TrimmedNonEmptyString),
});
export type WorkflowSendTaskNode = typeof WorkflowSendTaskNode.Type;

export const WorkflowBranchNode = Schema.Struct({
  ...workflowNodeCommonFields,
  kind: Schema.Literal("branch"),
  conditionExpr: TrimmedNonEmptyString,
  defaultEdgeTarget: Schema.optional(WorkflowNodeId),
});
export type WorkflowBranchNode = typeof WorkflowBranchNode.Type;

export const WorkflowFanOutNode = Schema.Struct({
  ...workflowNodeCommonFields,
  kind: Schema.Literal("fanout"),
  fanOutBounds: FanOutBounds,
});
export type WorkflowFanOutNode = typeof WorkflowFanOutNode.Type;

export const WorkflowJoinNode = Schema.Struct({
  ...workflowNodeCommonFields,
  kind: Schema.Literal("join"),
  fanOutNodeId: WorkflowNodeId,
  joinPolicy: Schema.optional(Schema.Literals(["all", "fail_fast"])),
});
export type WorkflowJoinNode = typeof WorkflowJoinNode.Type;

export const WorkflowApprovalGateNode = Schema.Struct({
  ...workflowNodeCommonFields,
  kind: Schema.Literal("approval_gate"),
  approvalGate: ApprovalGateSpec,
});
export type WorkflowApprovalGateNode = typeof WorkflowApprovalGateNode.Type;

export const WorkflowTrustedActionNode = Schema.Struct({
  ...workflowNodeCommonFields,
  kind: Schema.Literal("trusted_action"),
  trustedAction: TrustedActionRef,
});
export type WorkflowTrustedActionNode = typeof WorkflowTrustedActionNode.Type;

/** Discriminated union of all 8 declarative workflow node kinds (`D-1`..`D-6`). */
export const WorkflowGraphNode = Schema.Union([
  WorkflowStepNode,
  WorkflowCallNode,
  WorkflowSendTaskNode,
  WorkflowBranchNode,
  WorkflowFanOutNode,
  WorkflowJoinNode,
  WorkflowApprovalGateNode,
  WorkflowTrustedActionNode,
]);
export type WorkflowGraphNode = typeof WorkflowGraphNode.Type;

export const WorkflowGraphEdge = Schema.Struct({
  edgeId: TrimmedNonEmptyString,
  fromNodeId: WorkflowNodeId,
  toNodeId: WorkflowNodeId,
  label: Schema.optional(Schema.String),
  condition: Schema.optional(TrimmedNonEmptyString),
  extensions: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
});
export type WorkflowGraphEdge = typeof WorkflowGraphEdge.Type;

export const WorkflowNodeLayout = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
});
export type WorkflowNodeLayout = typeof WorkflowNodeLayout.Type;

/**
 * D-1 / D-3: Declarative workflow definition v1.
 * Versioned definitions are immutable once published; `layout` and `extensions` preserve visual
 * canvas coordinates and unknown metadata losslessly across round-trips (`R21`).
 */
export const WorkflowDefinitionV1 = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  workflowId: WorkflowDefId,
  version: PositiveInt,
  projectId: ProjectId,
  name: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.String),
  entryNodeId: WorkflowNodeId,
  pinnedTemplates: Schema.Record(TrimmedNonEmptyString, PositiveInt),
  nodes: Schema.Array(WorkflowGraphNode),
  edges: Schema.Array(WorkflowGraphEdge),
  layout: Schema.Record(WorkflowNodeId, WorkflowNodeLayout),
  extensions: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
});
export type WorkflowDefinitionV1 = typeof WorkflowDefinitionV1.Type;

export const PublishedWorkflowRecord = Schema.Struct({
  definition: WorkflowDefinitionV1,
  canonicalSha256: Sha256Hex,
  reviewedDryRunId: Schema.optionalKey(DryRunId),
  publishedBy: SteeringAuthorId,
  publishedAtMs: NonNegativeInt,
  isActive: Schema.Boolean,
});
export type PublishedWorkflowRecord = typeof PublishedWorkflowRecord.Type;

export const WorkflowDefinitionSummary = Schema.Struct({
  workflowId: WorkflowDefId,
  projectId: ProjectId,
  name: Schema.NullOr(TrimmedNonEmptyString),
  activeVersion: Schema.NullOr(PositiveInt),
  latestVersion: NonNegativeInt,
  canonicalSha256: Schema.NullOr(Sha256Hex),
  updatedAtMs: NonNegativeInt,
});
export type WorkflowDefinitionSummary = typeof WorkflowDefinitionSummary.Type;

export const WorkflowDraftRecord = Schema.Struct({
  draftId: WorkflowDraftId,
  workflowId: WorkflowDefId,
  projectId: ProjectId,
  baseVersion: NonNegativeInt,
  draftRevision: PositiveInt,
  definition: WorkflowDefinitionV1,
  updatedBy: SteeringAuthorId,
  updatedAtMs: NonNegativeInt,
});
export type WorkflowDraftRecord = typeof WorkflowDraftRecord.Type;

export const WorkflowStructuralDiffKind = Schema.Literals([
  "node_added",
  "node_removed",
  "node_modified",
  "edge_added",
  "edge_removed",
  "edge_modified",
  "budget_modified",
  "template_pin_modified",
  "approval_gate_removed",
  "approval_gate_weakened",
  "entry_node_changed",
  "metadata_modified",
]);
export type WorkflowStructuralDiffKind = typeof WorkflowStructuralDiffKind.Type;

export const WorkflowStructuralDiffEntry = Schema.Struct({
  kind: WorkflowStructuralDiffKind,
  path: TrimmedNonEmptyString,
  nodeId: Schema.optional(WorkflowNodeId),
  edgeId: Schema.optional(TrimmedNonEmptyString),
  summary: TrimmedNonEmptyString,
  before: Schema.optional(Schema.Json),
  after: Schema.optional(Schema.Json),
});
export type WorkflowStructuralDiffEntry = typeof WorkflowStructuralDiffEntry.Type;

/** D-7: Optimistic-concurrency conflict details with exact structural diff. */
export const WorkflowDraftConflict = Schema.Struct({
  draftId: WorkflowDraftId,
  expectedBaseVersion: NonNegativeInt,
  currentLatestVersion: NonNegativeInt,
  expectedDraftRevision: Schema.optional(NonNegativeInt),
  currentDraftRevision: Schema.optional(NonNegativeInt),
  diffEntries: Schema.Array(WorkflowStructuralDiffEntry),
});
export type WorkflowDraftConflict = typeof WorkflowDraftConflict.Type;

export const WorkflowValidationIssueCode = Schema.Literals([
  "missing_entry_node",
  "duplicate_node_id",
  "duplicate_edge_id",
  "dangling_edge_ref",
  "unreachable_node",
  "cycle_detected",
  "unbounded_fanout",
  "unmatched_join",
  "dangling_template_ref",
  "dangling_trusted_action_ref",
  "trusted_action_hash_mismatch",
  "inline_code_forbidden",
  "interactive_slot_deadlock",
  "approval_gate_removal_forbidden",
  "invalid_budget",
  "invalid_node_config",
]);
export type WorkflowValidationIssueCode = typeof WorkflowValidationIssueCode.Type;

export const WorkflowValidationIssue = Schema.Struct({
  severity: Schema.Literals(["error", "warning"]),
  code: WorkflowValidationIssueCode,
  message: TrimmedNonEmptyString,
  nodeId: Schema.optional(WorkflowNodeId),
  edgeId: Schema.optional(TrimmedNonEmptyString),
});
export type WorkflowValidationIssue = typeof WorkflowValidationIssue.Type;

export const WorkflowValidationResult = Schema.Struct({
  valid: Schema.Boolean,
  issues: Schema.Array(WorkflowValidationIssue),
});
export type WorkflowValidationResult = typeof WorkflowValidationResult.Type;

export const DryRunStepTrace = Schema.Struct({
  seq: PositiveInt,
  nodeId: WorkflowNodeId,
  nodeKind: WorkflowNodeKind,
  status: Schema.Literals(["completed", "failed", "skipped", "budget_exceeded", "blocked_egress"]),
  durationMs: NonNegativeInt,
  summary: Schema.String,
  budgetUsed: Schema.optional(
    Schema.Struct({
      turns: NonNegativeInt,
      durationMs: NonNegativeInt,
      costUsd: Schema.Finite,
    }),
  ),
});
export type DryRunStepTrace = typeof DryRunStepTrace.Type;

export const DryRunFakeEffectReceipt = Schema.Struct({
  receiptId: TrimmedNonEmptyString,
  nodeId: WorkflowNodeId,
  effectKind: TrimmedNonEmptyString,
  target: Schema.String,
  blockedExternalEgress: Schema.Boolean,
  summary: Schema.String,
});
export type DryRunFakeEffectReceipt = typeof DryRunFakeEffectReceipt.Type;

export const DryRunTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("draft"),
    draftId: WorkflowDraftId,
    draftRevision: Schema.optional(PositiveInt),
  }),
  Schema.Struct({
    kind: Schema.Literal("version"),
    version: PositiveInt,
  }),
]);
export type DryRunTarget = typeof DryRunTarget.Type;

/** D-8: Sandboxed dry-run execution report with fake effect receipts and isolation proof. */
export const DryRunReport = Schema.Struct({
  /** Absent on historical reports, which cannot be used to publish a draft. */
  canonicalSha256: Schema.optional(Sha256Hex),
  dryRunId: DryRunId,
  workflowId: WorkflowDefId,
  draftOrVersion: DryRunTarget,
  status: Schema.Literals(["passed", "failed"]),
  stepTraces: Schema.Array(DryRunStepTrace),
  fakeEffectReceipts: Schema.Array(DryRunFakeEffectReceipt),
  sandboxIsolationVerified: Schema.Boolean,
  blockedEgressAttempts: NonNegativeInt,
  startedAtMs: NonNegativeInt,
  completedAtMs: NonNegativeInt,
  failureMessage: Schema.NullOr(Schema.String),
});
export type DryRunReport = typeof DryRunReport.Type;

/** D-10 & E handoff: Frozen role capabilities assumed by the admin workflow editor. */
export const EditorRoleSummary = Schema.Struct({
  role: FactoryProjectRole,
  canViewEditor: Schema.Boolean,
  canAuthorWorkflow: Schema.Boolean,
  canPublishWorkflow: Schema.Boolean,
  canRemoveApprovalGate: Schema.Boolean,
  canEditPromptTemplates: Schema.Boolean,
  canApproveGate: Schema.Boolean,
  description: Schema.String,
});
export type EditorRoleSummary = typeof EditorRoleSummary.Type;

export const WorkflowExportFormat = Schema.Literals(["json", "yaml"]);
export type WorkflowExportFormat = typeof WorkflowExportFormat.Type;

export const FACTORY_AUTHORING_WS_METHODS = {
  listDefinitions: "factory.authoring.listDefinitions",
  getDefinition: "factory.authoring.getDefinition",
  exportDefinition: "factory.authoring.exportDefinition",
  listDrafts: "factory.authoring.listDrafts",
  saveDraft: "factory.authoring.saveDraft",
  validateDefinition: "factory.authoring.validateDefinition",
  publishDraft: "factory.authoring.publishDraft",
  rollbackVersion: "factory.authoring.rollbackVersion",
  runDryRun: "factory.authoring.runDryRun",
  listTrustedActions: "factory.authoring.listTrustedActions",
  listEditorRoles: "factory.authoring.listEditorRoles",
} as const;

export const FactoryAuthoringListDefinitionsInput = Schema.Struct({
  projectId: ProjectId,
});
export type FactoryAuthoringListDefinitionsInput = typeof FactoryAuthoringListDefinitionsInput.Type;

export const FactoryAuthoringListDefinitionsResult = Schema.Struct({
  definitions: Schema.Array(WorkflowDefinitionSummary),
});
export type FactoryAuthoringListDefinitionsResult =
  typeof FactoryAuthoringListDefinitionsResult.Type;

export const FactoryAuthoringGetDefinitionInput = Schema.Struct({
  projectId: ProjectId,
  workflowId: WorkflowDefId,
  version: Schema.optional(PositiveInt),
});
export type FactoryAuthoringGetDefinitionInput = typeof FactoryAuthoringGetDefinitionInput.Type;

export const FactoryAuthoringGetDefinitionResult = Schema.Struct({
  record: PublishedWorkflowRecord,
});
export type FactoryAuthoringGetDefinitionResult = typeof FactoryAuthoringGetDefinitionResult.Type;

export const FactoryAuthoringExportDefinitionInput = Schema.Struct({
  projectId: ProjectId,
  workflowId: WorkflowDefId,
  version: PositiveInt,
  format: Schema.optional(WorkflowExportFormat),
});
export type FactoryAuthoringExportDefinitionInput =
  typeof FactoryAuthoringExportDefinitionInput.Type;

export const FactoryAuthoringExportDefinitionResult = Schema.Struct({
  workflowId: WorkflowDefId,
  version: PositiveInt,
  format: WorkflowExportFormat,
  content: Schema.String,
  canonicalSha256: Sha256Hex,
});
export type FactoryAuthoringExportDefinitionResult =
  typeof FactoryAuthoringExportDefinitionResult.Type;

export const FactoryAuthoringListDraftsInput = Schema.Struct({
  projectId: ProjectId,
  workflowId: Schema.optional(WorkflowDefId),
});
export type FactoryAuthoringListDraftsInput = typeof FactoryAuthoringListDraftsInput.Type;

export const FactoryAuthoringListDraftsResult = Schema.Struct({
  drafts: Schema.Array(WorkflowDraftRecord),
});
export type FactoryAuthoringListDraftsResult = typeof FactoryAuthoringListDraftsResult.Type;

export const FactoryAuthoringSaveDraftInput = Schema.Struct({
  projectId: ProjectId,
  draftId: Schema.optional(WorkflowDraftId),
  expectedBaseVersion: NonNegativeInt,
  expectedDraftRevision: Schema.optional(NonNegativeInt),
  definition: WorkflowDefinitionV1,
});
export type FactoryAuthoringSaveDraftInput = typeof FactoryAuthoringSaveDraftInput.Type;

export const FactoryAuthoringSaveDraftResult = Schema.Struct({
  draft: WorkflowDraftRecord,
});
export type FactoryAuthoringSaveDraftResult = typeof FactoryAuthoringSaveDraftResult.Type;

export const FactoryAuthoringValidateDefinitionInput = Schema.Struct({
  projectId: ProjectId,
  definition: WorkflowDefinitionV1,
  baseVersion: Schema.optional(NonNegativeInt),
});
export type FactoryAuthoringValidateDefinitionInput =
  typeof FactoryAuthoringValidateDefinitionInput.Type;

export const FactoryAuthoringValidateDefinitionResult = Schema.Struct({
  result: WorkflowValidationResult,
});
export type FactoryAuthoringValidateDefinitionResult =
  typeof FactoryAuthoringValidateDefinitionResult.Type;

export const FactoryAuthoringPublishDraftInput = Schema.Struct({
  confirmedFeatures: Schema.optionalKey(Schema.Array(Schema.String)),
  reviewStarterVersion: Schema.optionalKey(PositiveInt),
  reviewedDryRunId: DryRunId,
  expectedCanonicalSha256: Sha256Hex,
  expectedDraftRevision: Schema.optional(PositiveInt),
  projectId: ProjectId,
  draftId: WorkflowDraftId,
  expectedBaseVersion: NonNegativeInt,
});
export type FactoryAuthoringPublishDraftInput = typeof FactoryAuthoringPublishDraftInput.Type;

export const FactoryAuthoringPublishDraftResult = Schema.Struct({
  published: PublishedWorkflowRecord,
});
export type FactoryAuthoringPublishDraftResult = typeof FactoryAuthoringPublishDraftResult.Type;

export const FactoryAuthoringRollbackVersionInput = Schema.Struct({
  confirmedFeatures: Schema.optionalKey(Schema.Array(Schema.String)),
  projectId: ProjectId,
  workflowId: WorkflowDefId,
  expectedActiveVersion: PositiveInt,
  targetVersion: PositiveInt,
  reason: TrimmedNonEmptyString,
});
export type FactoryAuthoringRollbackVersionInput = typeof FactoryAuthoringRollbackVersionInput.Type;

export const FactoryAuthoringRollbackVersionResult = Schema.Struct({
  active: PublishedWorkflowRecord,
  previousVersion: PositiveInt,
});
export type FactoryAuthoringRollbackVersionResult =
  typeof FactoryAuthoringRollbackVersionResult.Type;

export const FactoryAuthoringRunDryRunInput = Schema.Struct({
  expectedDraftRevision: Schema.optional(PositiveInt),
  projectId: ProjectId,
  workflowId: WorkflowDefId,
  draftId: Schema.optional(WorkflowDraftId),
  version: Schema.optional(PositiveInt),
  sampleInput: Schema.optional(Schema.Json),
});
export type FactoryAuthoringRunDryRunInput = typeof FactoryAuthoringRunDryRunInput.Type;

export const FactoryAuthoringRunDryRunResult = Schema.Struct({
  report: DryRunReport,
});
export type FactoryAuthoringRunDryRunResult = typeof FactoryAuthoringRunDryRunResult.Type;

export const FactoryAuthoringListTrustedActionsInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type FactoryAuthoringListTrustedActionsInput =
  typeof FactoryAuthoringListTrustedActionsInput.Type;

export const FactoryAuthoringListTrustedActionsResult = Schema.Struct({
  actions: Schema.Array(TrustedActionDescriptor),
});
export type FactoryAuthoringListTrustedActionsResult =
  typeof FactoryAuthoringListTrustedActionsResult.Type;

export const FactoryAuthoringListEditorRolesInput = Schema.Struct({
  projectId: Schema.optional(ProjectId),
});
export type FactoryAuthoringListEditorRolesInput = typeof FactoryAuthoringListEditorRolesInput.Type;

export const FactoryAuthoringListEditorRolesResult = Schema.Struct({
  roles: Schema.Array(EditorRoleSummary),
  callerRoles: Schema.Array(FactoryProjectRole),
  callerCanViewEditor: Schema.Boolean,
});
export type FactoryAuthoringListEditorRolesResult =
  typeof FactoryAuthoringListEditorRolesResult.Type;

export class FactoryAuthoringError extends Schema.TaggedError<FactoryAuthoringError>()(
  "FactoryAuthoringError",
  {
    pendingReviewRequests: Schema.optionalKey(Schema.Array(Schema.String)),
    reason: Schema.Literals([
      "not_found",
      "authoring_forbidden",
      "approval_gate_removal_forbidden",
      "active_version_conflict",
      "draft_conflict",
      "validation_failed",
      "immutable_version",
      "trusted_action_mismatch",
      "dry_run_failed",
      "invalid_input",
      "store",
      "unimplemented",
      "running_features",
      "repair_limit",
      "builds_disabled",
    ]),
    message: Schema.String,
    conflict: Schema.optional(WorkflowDraftConflict),
    runningFeatures: Schema.optionalKey(
      Schema.Array(Schema.Struct({ key: Schema.String, title: Schema.String })),
    ),
    validation: Schema.optional(WorkflowValidationResult),
  },
) {}

/** A draft until explicitly published by a project administrator. */
export function createIntakeWorkflow(projectId: ProjectId): WorkflowDefinitionV1 {
  const build = WorkflowNodeId.make("build");
  const review = WorkflowNodeId.make("review");
  return {
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("factory.intake.triage"),
    name: "Build and review an approved change",
    projectId,
    version: 1,
    pinnedTemplates: { builder: 1 },
    entryNodeId: build,
    nodes: [
      {
        nodeId: build,
        kind: "step",
        label: "Build the accepted change",
        role: "builder",
        templateId: "builder",
      },
      {
        nodeId: review,
        kind: "approval_gate",
        label: "Review build",
        approvalGate: {
          gateId: "release",
          requiredRole: "owner",
          promptTitle: "Review this build for delivery?",
          removableOnlyWithPermission: "remove_approval_gate",
        },
      },
    ],
    edges: [{ edgeId: "build-review", fromNodeId: build, toNodeId: review }],
    layout: { [build]: { x: 80, y: 80 }, [review]: { x: 360, y: 80 } },
  };
}

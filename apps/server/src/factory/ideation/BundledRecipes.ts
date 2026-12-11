import {
  PositiveInt,
  type ProjectId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  WorkflowNodeId,
} from "@t3tools/contracts";

export const FACTORY_RECIPE_FEATURE_FULL_ID = WorkflowDefId.make("factory.recipe.feature-full");
export const FACTORY_RECIPE_FEATURE_SHORT_ID = WorkflowDefId.make("factory.recipe.feature-short");

const nId = (raw: string): WorkflowNodeId => WorkflowNodeId.make(raw);

const PINNED_TEMPLATES = {
  refiner: PositiveInt.make(1),
  planner: PositiveInt.make(1),
  reviewer: PositiveInt.make(1),
  builder: PositiveInt.make(1),
  verifier: PositiveInt.make(1),
} as const;

const STD_READONLY_BUDGET = {
  maxTurns: PositiveInt.make(12),
  maxDurationMs: PositiveInt.make(300_000),
  maxCostUsd: 2.0,
} as const;

const STD_BUILD_BUDGET = {
  maxTurns: PositiveInt.make(40),
  maxDurationMs: PositiveInt.make(1_200_000),
  maxCostUsd: 10.0,
} as const;

const STD_VERIFY_BUDGET = {
  maxTurns: PositiveInt.make(20),
  maxDurationMs: PositiveInt.make(600_000),
  maxCostUsd: 4.0,
} as const;

/**
 * Full PM Ideation -> Feasibility -> Plan -> Draft Tickets -> Spec Review -> Build -> Verify -> PR Approval
 * Milestone D declarative workflow recipe (`factory.recipe.feature-full`).
 */
export const buildFeatureFullRecipe = (
  projectId: ProjectId,
  version: typeof PositiveInt.Type = PositiveInt.make(1),
): WorkflowDefinitionV1 => {
  const discuss = nId("discuss");
  const acceptUnderstanding = nId("accept_understanding");
  const feasibility = nId("feasibility");
  const plan = nId("plan");
  const acceptPlan = nId("accept_plan");
  const draftTickets = nId("draft_tickets");
  const approveDrafts = nId("approve_drafts");
  const specReview = nId("spec_review");
  const build = nId("build");
  const verify = nId("verify");
  const approvePr = nId("approve_pr");

  const nodes: ReadonlyArray<WorkflowGraphNode> = [
    {
      nodeId: discuss,
      kind: "step",
      label: "Discuss Understanding",
      description:
        "Read-only discussion round versioning product understanding and open questions.",
      templateId: "refiner",
      role: "ideation-discuss",
      requiredPool: "interactive",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "discuss" },
    },
    {
      nodeId: acceptUnderstanding,
      kind: "approval_gate",
      label: "Accept Understanding",
      approvalGate: {
        gateId: "gate.accept_understanding",
        requiredRole: "pm",
        promptTitle: "Accept understanding version",
        promptBody:
          "Review the current understanding version and resolve any open product questions.",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: feasibility,
      kind: "step",
      label: "Feasibility Inventory",
      description:
        "Read-only repository inventory covering affected files, dependencies, and risks.",
      templateId: "planner",
      role: "ideation-feasibility",
      requiredPool: "headless",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "feasibility" },
    },
    {
      nodeId: plan,
      kind: "step",
      label: "Implementation Plan",
      description: "Produces bounded deliverable slices, scope exclusions, and dependency order.",
      templateId: "planner",
      role: "ideation-plan",
      requiredPool: "headless",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "plan" },
    },
    {
      nodeId: acceptPlan,
      kind: "approval_gate",
      label: "Accept Plan",
      approvalGate: {
        gateId: "gate.accept_plan",
        requiredRole: "pm",
        promptTitle: "Accept implementation plan",
        promptBody:
          "Confirm scope, exclusions, and deliverable slices before drafting build tickets.",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: draftTickets,
      kind: "step",
      label: "Draft Build Tickets",
      description:
        "Drafts executable scenarios, setup requirements, dependencies, and engineer notes.",
      templateId: "refiner",
      role: "ideation-draft",
      requiredPool: "headless",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "draft" },
    },
    {
      nodeId: approveDrafts,
      kind: "approval_gate",
      label: "Approve Drafts & Freeze Criteria",
      approvalGate: {
        gateId: "gate.approve_drafts",
        requiredRole: "pm",
        promptTitle: "Approve draft tickets",
        promptBody: "Select drafts to approve and freeze executable acceptance criteria.",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: specReview,
      kind: "step",
      label: "Independent Spec Review",
      description:
        "Read-only review grounding conventions and checking ambiguous behavior/evidence.",
      templateId: "reviewer",
      role: "spec-reviewer",
      requiredPool: "headless",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "spec_review" },
    },
    {
      nodeId: build,
      kind: "step",
      label: "Isolated Build",
      description: "Implements the approved specification in an isolated leased worktree.",
      templateId: "builder",
      role: "builder",
      requiredPool: "headless",
      budget: STD_BUILD_BUDGET,
    },
    {
      nodeId: verify,
      kind: "step",
      label: "Independent Verification",
      description: "Runs frozen scenario criteria against the built candidate and captures proof.",
      templateId: "verifier",
      role: "verifier",
      requiredPool: "headless",
      budget: STD_VERIFY_BUDGET,
    },
    {
      nodeId: approvePr,
      kind: "approval_gate",
      label: "Approve Verified PR",
      approvalGate: {
        gateId: "gate.approve_pr",
        requiredRole: "gate_approver",
        promptTitle: "Approve verified build for PR publication",
        promptBody:
          "Confirm executed verification evidence matches the tested head and intent revision.",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
  ];

  const edges: ReadonlyArray<WorkflowGraphEdge> = [
    { edgeId: "e-discuss-accept", fromNodeId: discuss, toNodeId: acceptUnderstanding },
    { edgeId: "e-accept-feasibility", fromNodeId: acceptUnderstanding, toNodeId: feasibility },
    { edgeId: "e-feasibility-plan", fromNodeId: feasibility, toNodeId: plan },
    { edgeId: "e-plan-accept", fromNodeId: plan, toNodeId: acceptPlan },
    { edgeId: "e-accept-draft", fromNodeId: acceptPlan, toNodeId: draftTickets },
    { edgeId: "e-draft-approve", fromNodeId: draftTickets, toNodeId: approveDrafts },
    { edgeId: "e-approve-review", fromNodeId: approveDrafts, toNodeId: specReview },
    { edgeId: "e-review-build", fromNodeId: specReview, toNodeId: build },
    { edgeId: "e-build-verify", fromNodeId: build, toNodeId: verify },
    { edgeId: "e-verify-pr", fromNodeId: verify, toNodeId: approvePr },
  ];

  const layout = {
    [discuss]: { x: 0, y: 0 },
    [acceptUnderstanding]: { x: 240, y: 0 },
    [feasibility]: { x: 480, y: 0 },
    [plan]: { x: 720, y: 0 },
    [acceptPlan]: { x: 960, y: 0 },
    [draftTickets]: { x: 1200, y: 0 },
    [approveDrafts]: { x: 1440, y: 0 },
    [specReview]: { x: 1680, y: 0 },
    [build]: { x: 1920, y: 0 },
    [verify]: { x: 2160, y: 0 },
    [approvePr]: { x: 2400, y: 0 },
  };

  return {
    schemaVersion: 1,
    workflowId: FACTORY_RECIPE_FEATURE_FULL_ID,
    version,
    projectId,
    name: "Feature Delivery (Full Ideation)",
    description:
      "Full PM ideation pipeline (Discuss -> Feasibility -> Plan -> Drafts -> Spec Review -> Build -> Verify -> PR Approval).",
    entryNodeId: discuss,
    pinnedTemplates: { ...PINNED_TEMPLATES },
    nodes,
    edges,
    layout,
    extensions: {
      bundledRecipe: true,
      recipeKind: "feature-full",
      supportsYoloYeet: true,
    },
  };
};

/**
 * Short-Path PM Ideation recipe (`factory.recipe.feature-short`): skips Feasibility & Plan when
 * Discuss produces a valid understanding with 0 open questions and owning PM chooses Short Path,
 * with acyclic forward escalation to Plan if the short-path draft returns `needs_plan`.
 */
export const buildFeatureShortRecipe = (
  projectId: ProjectId,
  version: typeof PositiveInt.Type = PositiveInt.make(1),
): WorkflowDefinitionV1 => {
  const discuss = nId("discuss");
  const shortPathGate = nId("short_path_check");
  const draftSingle = nId("draft_single");
  const needsPlanCheck = nId("needs_plan_check");
  const escalatePlan = nId("escalate_plan");
  const draftAfterPlan = nId("draft_after_plan");
  const approveDrafts = nId("approve_drafts");
  const specReview = nId("spec_review");
  const build = nId("build");
  const verify = nId("verify");
  const approvePr = nId("approve_pr");

  const nodes: ReadonlyArray<WorkflowGraphNode> = [
    {
      nodeId: discuss,
      kind: "step",
      label: "Discuss Understanding",
      description:
        "Versions understanding and offers Short Path only when 0 open questions remain.",
      templateId: "refiner",
      role: "ideation-discuss",
      requiredPool: "interactive",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "discuss", allowShortPathOffer: true },
    },
    {
      nodeId: shortPathGate,
      kind: "branch",
      label: "Short Path Eligible",
      conditionExpr: "shortPath.selected === true && openQuestions === 0",
      defaultEdgeTarget: escalatePlan,
    },
    {
      nodeId: draftSingle,
      kind: "step",
      label: "Short-Path Single Draft",
      description: "Writes one focused build draft without engineer notes, or emits needs_plan.",
      templateId: "refiner",
      role: "ideation-draft-short",
      requiredPool: "headless",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "draft", shortPath: true },
    },
    {
      nodeId: needsPlanCheck,
      kind: "branch",
      label: "Check needs_plan Escalation",
      conditionExpr: "draft.needsPlan === true",
      defaultEdgeTarget: approveDrafts,
    },
    {
      nodeId: escalatePlan,
      kind: "step",
      label: "Escalated Implementation Plan",
      description: "Produces a multi-slice plan when short path is declined or returns needs_plan.",
      templateId: "planner",
      role: "ideation-plan",
      requiredPool: "headless",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "plan" },
    },
    {
      nodeId: draftAfterPlan,
      kind: "step",
      label: "Draft Tickets From Plan",
      description: "Drafts ordered build tickets and engineer notes from the escalated plan.",
      templateId: "refiner",
      role: "ideation-draft",
      requiredPool: "headless",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "draft" },
    },
    {
      nodeId: approveDrafts,
      kind: "approval_gate",
      label: "Approve Drafts & Freeze Criteria",
      approvalGate: {
        gateId: "gate.approve_drafts",
        requiredRole: "pm",
        promptTitle: "Approve draft tickets",
        promptBody: "Review the drafted build ticket(s) and freeze executable scenario criteria.",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: specReview,
      kind: "step",
      label: "Independent Spec Review",
      templateId: "reviewer",
      role: "spec-reviewer",
      requiredPool: "headless",
      budget: STD_READONLY_BUDGET,
      extensions: { ideationStage: "spec_review" },
    },
    {
      nodeId: build,
      kind: "step",
      label: "Isolated Build",
      templateId: "builder",
      role: "builder",
      requiredPool: "headless",
      budget: STD_BUILD_BUDGET,
    },
    {
      nodeId: verify,
      kind: "step",
      label: "Independent Verification",
      templateId: "verifier",
      role: "verifier",
      requiredPool: "headless",
      budget: STD_VERIFY_BUDGET,
    },
    {
      nodeId: approvePr,
      kind: "approval_gate",
      label: "Approve Verified PR",
      approvalGate: {
        gateId: "gate.approve_pr",
        requiredRole: "gate_approver",
        promptTitle: "Approve verified build for PR publication",
        promptBody: "Confirm verification evidence before publishing the pull request.",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
  ];

  const edges: ReadonlyArray<WorkflowGraphEdge> = [
    { edgeId: "e-discuss-branch", fromNodeId: discuss, toNodeId: shortPathGate },
    {
      edgeId: "e-branch-short",
      fromNodeId: shortPathGate,
      toNodeId: draftSingle,
      condition: "shortPath.selected === true && openQuestions === 0",
    },
    { edgeId: "e-draft-needs-plan", fromNodeId: draftSingle, toNodeId: needsPlanCheck },
    {
      edgeId: "e-needs-plan-escalate",
      fromNodeId: needsPlanCheck,
      toNodeId: escalatePlan,
      condition: "draft.needsPlan === true",
    },
    { edgeId: "e-plan-draft", fromNodeId: escalatePlan, toNodeId: draftAfterPlan },
    { edgeId: "e-draft-after-plan-approve", fromNodeId: draftAfterPlan, toNodeId: approveDrafts },
    { edgeId: "e-approve-review", fromNodeId: approveDrafts, toNodeId: specReview },
    { edgeId: "e-review-build", fromNodeId: specReview, toNodeId: build },
    { edgeId: "e-build-verify", fromNodeId: build, toNodeId: verify },
    { edgeId: "e-verify-pr", fromNodeId: verify, toNodeId: approvePr },
  ];

  const layout = {
    [discuss]: { x: 0, y: 0 },
    [shortPathGate]: { x: 240, y: 0 },
    [draftSingle]: { x: 480, y: -120 },
    [needsPlanCheck]: { x: 720, y: -120 },
    [escalatePlan]: { x: 720, y: 120 },
    [draftAfterPlan]: { x: 960, y: 120 },
    [approveDrafts]: { x: 1200, y: 0 },
    [specReview]: { x: 1440, y: 0 },
    [build]: { x: 1680, y: 0 },
    [verify]: { x: 1920, y: 0 },
    [approvePr]: { x: 2160, y: 0 },
  };

  return {
    schemaVersion: 1,
    workflowId: FACTORY_RECIPE_FEATURE_SHORT_ID,
    version,
    projectId,
    name: "Feature Delivery (Short Path)",
    description:
      "Fast-path PM ideation pipeline skipping Feasibility & Plan for single-ticket unambiguous changes, with automatic acyclic escalation to Plan on needs_plan.",
    entryNodeId: discuss,
    pinnedTemplates: { ...PINNED_TEMPLATES },
    nodes,
    edges,
    layout,
    extensions: {
      bundledRecipe: true,
      recipeKind: "feature-short",
      supportsYoloYeet: true,
    },
  };
};

export interface BundledRecipeDescriptor {
  readonly workflowId: WorkflowDefId;
  readonly kind: "feature-full" | "feature-short";
  readonly build: (projectId: ProjectId, version?: typeof PositiveInt.Type) => WorkflowDefinitionV1;
}

export const BUNDLED_FACTORY_RECIPES: ReadonlyArray<BundledRecipeDescriptor> = [
  {
    workflowId: FACTORY_RECIPE_FEATURE_FULL_ID,
    kind: "feature-full",
    build: buildFeatureFullRecipe,
  },
  {
    workflowId: FACTORY_RECIPE_FEATURE_SHORT_ID,
    kind: "feature-short",
    build: buildFeatureShortRecipe,
  },
];

export const getBundledRecipes = (
  projectId: ProjectId,
  version: typeof PositiveInt.Type = PositiveInt.make(1),
): ReadonlyArray<WorkflowDefinitionV1> =>
  BUNDLED_FACTORY_RECIPES.map((recipe) => recipe.build(projectId, version));

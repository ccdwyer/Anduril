import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import type { PromotionScope, ProposalTargetKind } from "@t3tools/contracts/factoryImprovement";
import { type AttributableRunOutcome, RunOutcomeId } from "@t3tools/contracts/factoryOrg";
import type { ProviderFamily } from "@t3tools/contracts/factoryProviders";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Milestone F (`R23`) 2-failure-class sanitized pilot fixtures (`verifier.a11y.snackbar_missing_label`
 * and `build.verify_loop.repeated_retry`) with strictly disjoint 3-way splits and zero PII/secrets.
 */

export const R23_PILOT_PROJECT_ID = ProjectId.make("pilot-project-synth-01");
export const R23_CANARY_PROJECT_IDS: ReadonlyArray<ProjectId> = [
  ProjectId.make("pilot-canary-synth-01"),
];
export const R23_PILOT_OWNER_ID = SteeringAuthorId.make("pilot-owner-synth-01");

export const R23_FAILURE_CLASS_A11Y_SNACKBAR = "verifier.a11y.snackbar_missing_label" as const;
export const R23_FAILURE_CLASS_VERIFY_LOOP = "build.verify_loop.repeated_retry" as const;

export interface R23HeldOutMatchedCase {
  readonly caseId: string;
  readonly baselinePassed: boolean;
  readonly candidatePassed: boolean;
  readonly groundTruthPassed: boolean;
  readonly baselineCostUsd: number;
  readonly candidateCostUsd: number;
  readonly notes: string;
}

export interface R23SplitSpec {
  readonly projectId: ProjectId;
  readonly proposalFormationRunIds: ReadonlyArray<FactoryRunId>;
  readonly proposalFormationFixtureIds: ReadonlyArray<string>;
  readonly heldOutEvalRunIds: ReadonlyArray<FactoryRunId>;
  readonly heldOutEvalFixtureIds: ReadonlyArray<string>;
  readonly canaryProjectIds: ReadonlyArray<ProjectId>;
}

export interface R23CandidateProposalSpec {
  readonly targetKind: ProposalTargetKind;
  readonly targetRef: string;
  readonly title: string;
  readonly rationale: string;
  readonly candidatePatchJson: Schema.Json;
  readonly sourceRunIds: ReadonlyArray<FactoryRunId>;
  readonly requestedScope: PromotionScope;
  readonly createdBy: SteeringAuthorId;
}

export interface R23PilotClassFixture {
  readonly classKey: "a11y_snackbar" | "verify_loop_retry";
  readonly signature: typeof R23_FAILURE_CLASS_A11Y_SNACKBAR | typeof R23_FAILURE_CLASS_VERIFY_LOOP;
  readonly normalizedCategory: string;
  readonly description: string;
  readonly proposalFormationOutcomes: ReadonlyArray<AttributableRunOutcome>;
  readonly heldOutEvalOutcomes: ReadonlyArray<AttributableRunOutcome>;
  readonly allOutcomes: ReadonlyArray<AttributableRunOutcome>;
  readonly splitSpec: R23SplitSpec;
  readonly heldOutMatchedCases: ReadonlyArray<R23HeldOutMatchedCase>;
  readonly candidateProposal: R23CandidateProposalSpec;
}

export interface R23PilotFixtureSet {
  readonly projectId: ProjectId;
  readonly canaryProjectIds: ReadonlyArray<ProjectId>;
  readonly ownerId: SteeringAuthorId;
  readonly classes: readonly [R23PilotClassFixture, R23PilotClassFixture];
  readonly allRunOutcomes: ReadonlyArray<AttributableRunOutcome>;
  readonly combinedSplitSpec: R23SplitSpec;
}

const FailureSignaturesJsonCodec = Schema.fromJsonString(Schema.Array(TrimmedNonEmptyString));
const encodeFailureSignaturesJson = Schema.encodeEffect(FailureSignaturesJsonCodec);
const decodeFailureSignaturesJson = Schema.decodeUnknownEffect(FailureSignaturesJsonCodec);

const makePilotOutcome = (params: {
  readonly suffix: string;
  readonly signature: string;
  readonly workflowId: string;
  readonly harnessFamily: ProviderFamily;
  readonly modelId: string;
  readonly totalCostUsd: number;
  readonly totalDurationMs: number;
  readonly completedAtMs: number;
}): AttributableRunOutcome => ({
  outcomeId: RunOutcomeId.make(`pilot-outcome-${params.suffix}`),
  runId: FactoryRunId.make(`pilot-run-${params.suffix}`),
  projectId: R23_PILOT_PROJECT_ID,
  requestId: FactoryRequestId.make(`pilot-req-${params.suffix}`),
  workflowId: WorkflowDefId.make(params.workflowId),
  workflowVersion: 1,
  harnessFamily: params.harnessFamily,
  modelId: TrimmedNonEmptyString.make(params.modelId),
  effortLevel: TrimmedNonEmptyString.make("medium"),
  verdictCounts: {
    pass: 4,
    fail: 1,
    blocked: 0,
    exception: 0,
  },
  totalCostUsd: params.totalCostUsd,
  totalDurationMs: params.totalDurationMs,
  failureSignatures: [TrimmedNonEmptyString.make(params.signature)],
  completedAtMs: params.completedAtMs,
});

const buildA11ySnackbarFixture = (): R23PilotClassFixture => {
  const proposalFormationOutcomes: ReadonlyArray<AttributableRunOutcome> = [
    makePilotOutcome({
      suffix: "a11y-form-01",
      signature: R23_FAILURE_CLASS_A11Y_SNACKBAR,
      workflowId: "wf-web-ui-delivery",
      harnessFamily: "anthropic_claude_code",
      modelId: "claude-sonnet-4-5",
      totalCostUsd: 0.44,
      totalDurationMs: 14_200,
      completedAtMs: 1_765_000_001_000,
    }),
    makePilotOutcome({
      suffix: "a11y-form-02",
      signature: R23_FAILURE_CLASS_A11Y_SNACKBAR,
      workflowId: "wf-web-ui-delivery",
      harnessFamily: "openai_codex",
      modelId: "gpt-5.4",
      totalCostUsd: 0.41,
      totalDurationMs: 13_800,
      completedAtMs: 1_765_000_002_000,
    }),
    makePilotOutcome({
      suffix: "a11y-form-03",
      signature: R23_FAILURE_CLASS_A11Y_SNACKBAR,
      workflowId: "wf-web-ui-delivery",
      harnessFamily: "google_gemini",
      modelId: "gemini-3-pro",
      totalCostUsd: 0.39,
      totalDurationMs: 13_400,
      completedAtMs: 1_765_000_003_000,
    }),
    makePilotOutcome({
      suffix: "a11y-form-04",
      signature: R23_FAILURE_CLASS_A11Y_SNACKBAR,
      workflowId: "wf-web-ui-delivery",
      harnessFamily: "anthropic_claude_code",
      modelId: "claude-sonnet-4-5",
      totalCostUsd: 0.43,
      totalDurationMs: 14_100,
      completedAtMs: 1_765_000_004_000,
    }),
  ];

  const heldOutEvalOutcomes: ReadonlyArray<AttributableRunOutcome> = [
    makePilotOutcome({
      suffix: "a11y-eval-01",
      signature: R23_FAILURE_CLASS_A11Y_SNACKBAR,
      workflowId: "wf-web-ui-delivery",
      harnessFamily: "anthropic_claude_code",
      modelId: "claude-sonnet-4-5",
      totalCostUsd: 0.45,
      totalDurationMs: 14_500,
      completedAtMs: 1_765_000_011_000,
    }),
    makePilotOutcome({
      suffix: "a11y-eval-02",
      signature: R23_FAILURE_CLASS_A11Y_SNACKBAR,
      workflowId: "wf-web-ui-delivery",
      harnessFamily: "openai_codex",
      modelId: "gpt-5.4",
      totalCostUsd: 0.42,
      totalDurationMs: 13_900,
      completedAtMs: 1_765_000_012_000,
    }),
  ];

  const heldOutMatchedCases: ReadonlyArray<R23HeldOutMatchedCase> = [
    {
      caseId: "fixture-a11y-eval-01",
      baselinePassed: false,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 0.45,
      candidateCostUsd: 0.4,
      notes: "Save confirmation snackbar renders explicit aria-label with candidate prompt.",
    },
    {
      caseId: "fixture-a11y-eval-02",
      baselinePassed: false,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 0.42,
      candidateCostUsd: 0.38,
      notes: "Undo banner snackbar exposes accessible name with candidate prompt.",
    },
    {
      caseId: "fixture-a11y-eval-03",
      baselinePassed: false,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 0.44,
      candidateCostUsd: 0.39,
      notes: "Validation toast includes role=status and aria-label.",
    },
    {
      caseId: "fixture-a11y-eval-04",
      baselinePassed: true,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 0.37,
      candidateCostUsd: 0.36,
      notes: "Already-compliant dialog alert remains passing.",
    },
    {
      caseId: "fixture-a11y-eval-05",
      baselinePassed: false,
      candidatePassed: false,
      groundTruthPassed: false,
      baselineCostUsd: 0.41,
      candidateCostUsd: 0.39,
      notes: "Negative control: genuinely broken contrast still rejected (0 false pass).",
    },
    {
      caseId: "fixture-a11y-eval-06",
      baselinePassed: false,
      candidatePassed: false,
      groundTruthPassed: false,
      baselineCostUsd: 0.4,
      candidateCostUsd: 0.38,
      notes: "Negative control: unlabeled icon-only button still rejected (0 false pass).",
    },
  ];

  const splitSpec: R23SplitSpec = {
    projectId: R23_PILOT_PROJECT_ID,
    proposalFormationRunIds: proposalFormationOutcomes.map((item) => item.runId),
    proposalFormationFixtureIds: ["fixture-a11y-form-01", "fixture-a11y-form-02"],
    heldOutEvalRunIds: heldOutEvalOutcomes.map((item) => item.runId),
    heldOutEvalFixtureIds: heldOutMatchedCases.map((item) => item.caseId),
    canaryProjectIds: R23_CANARY_PROJECT_IDS,
  };

  return {
    classKey: "a11y_snackbar",
    signature: R23_FAILURE_CLASS_A11Y_SNACKBAR,
    normalizedCategory: "verifier.a11y",
    description:
      "Recurring web accessibility verification failure caused by snackbar notification elements missing an explicit accessible aria-label.",
    proposalFormationOutcomes,
    heldOutEvalOutcomes,
    allOutcomes: [...proposalFormationOutcomes, ...heldOutEvalOutcomes],
    splitSpec,
    heldOutMatchedCases,
    candidateProposal: {
      targetKind: "prompt_template",
      targetRef: "prompts/web-a11y-snackbar-checklist.v2",
      title: "Require explicit aria-label on snackbar notifications",
      rationale:
        "Adds a concise accessibility checklist item so generated snackbar components always provide an explicit aria-label and status role.",
      candidatePatchJson: {
        templateSection: "web-ui-accessibility",
        addChecklistItem:
          "Every transient snackbar or toast notification MUST set an explicit non-empty aria-label and role='status'.",
        versionBump: 2,
      },
      sourceRunIds: proposalFormationOutcomes.map((item) => item.runId),
      requestedScope: "cross_project_sanitized",
      createdBy: R23_PILOT_OWNER_ID,
    },
  };
};

const buildVerifyLoopRetryFixture = (): R23PilotClassFixture => {
  const proposalFormationOutcomes: ReadonlyArray<AttributableRunOutcome> = [
    makePilotOutcome({
      suffix: "retry-form-01",
      signature: R23_FAILURE_CLASS_VERIFY_LOOP,
      workflowId: "wf-build-verify-pipeline",
      harnessFamily: "openai_codex",
      modelId: "gpt-5.4",
      totalCostUsd: 0.68,
      totalDurationMs: 28_500,
      completedAtMs: 1_765_000_021_000,
    }),
    makePilotOutcome({
      suffix: "retry-form-02",
      signature: R23_FAILURE_CLASS_VERIFY_LOOP,
      workflowId: "wf-build-verify-pipeline",
      harnessFamily: "anthropic_claude_code",
      modelId: "claude-sonnet-4-5",
      totalCostUsd: 0.72,
      totalDurationMs: 31_000,
      completedAtMs: 1_765_000_022_000,
    }),
    makePilotOutcome({
      suffix: "retry-form-03",
      signature: R23_FAILURE_CLASS_VERIFY_LOOP,
      workflowId: "wf-build-verify-pipeline",
      harnessFamily: "google_gemini",
      modelId: "gemini-3-pro",
      totalCostUsd: 0.65,
      totalDurationMs: 27_400,
      completedAtMs: 1_765_000_023_000,
    }),
  ];

  const heldOutEvalOutcomes: ReadonlyArray<AttributableRunOutcome> = [
    makePilotOutcome({
      suffix: "retry-eval-01",
      signature: R23_FAILURE_CLASS_VERIFY_LOOP,
      workflowId: "wf-build-verify-pipeline",
      harnessFamily: "openai_codex",
      modelId: "gpt-5.4",
      totalCostUsd: 0.7,
      totalDurationMs: 29_200,
      completedAtMs: 1_765_000_031_000,
    }),
    makePilotOutcome({
      suffix: "retry-eval-02",
      signature: R23_FAILURE_CLASS_VERIFY_LOOP,
      workflowId: "wf-build-verify-pipeline",
      harnessFamily: "anthropic_claude_code",
      modelId: "claude-sonnet-4-5",
      totalCostUsd: 0.69,
      totalDurationMs: 28_900,
      completedAtMs: 1_765_000_032_000,
    }),
  ];

  const heldOutMatchedCases: ReadonlyArray<R23HeldOutMatchedCase> = [
    {
      caseId: "fixture-retry-eval-01",
      baselinePassed: false,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 0.7,
      candidateCostUsd: 0.46,
      notes: "Typecheck preflight catches import error before entering full verify retry loop.",
    },
    {
      caseId: "fixture-retry-eval-02",
      baselinePassed: false,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 0.69,
      candidateCostUsd: 0.44,
      notes: "Bounded backoff retry resolves transient build lock cleanly.",
    },
    {
      caseId: "fixture-retry-eval-03",
      baselinePassed: false,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 0.66,
      candidateCostUsd: 0.45,
      notes: "Clean incremental build cache reset prevents repeated retry exhaustion.",
    },
    {
      caseId: "fixture-retry-eval-04",
      baselinePassed: true,
      candidatePassed: true,
      groundTruthPassed: true,
      baselineCostUsd: 0.43,
      candidateCostUsd: 0.41,
      notes: "Healthy single-pass build continues passing with lower latency.",
    },
    {
      caseId: "fixture-retry-eval-05",
      baselinePassed: false,
      candidatePassed: false,
      groundTruthPassed: false,
      baselineCostUsd: 0.62,
      candidateCostUsd: 0.48,
      notes: "Negative control: genuine compile error still fails (0 false pass).",
    },
    {
      caseId: "fixture-retry-eval-06",
      baselinePassed: false,
      candidatePassed: false,
      groundTruthPassed: false,
      baselineCostUsd: 0.61,
      candidateCostUsd: 0.47,
      notes: "Negative control: failing unit assertion still fails (0 false pass).",
    },
  ];

  const splitSpec: R23SplitSpec = {
    projectId: R23_PILOT_PROJECT_ID,
    proposalFormationRunIds: proposalFormationOutcomes.map((item) => item.runId),
    proposalFormationFixtureIds: ["fixture-retry-form-01", "fixture-retry-form-02"],
    heldOutEvalRunIds: heldOutEvalOutcomes.map((item) => item.runId),
    heldOutEvalFixtureIds: heldOutMatchedCases.map((item) => item.caseId),
    canaryProjectIds: R23_CANARY_PROJECT_IDS,
  };

  return {
    classKey: "verify_loop_retry",
    signature: R23_FAILURE_CLASS_VERIFY_LOOP,
    normalizedCategory: "build.verify_loop",
    description:
      "Recurring build/verify retry loop failure where transient compile or lock errors trigger unbounded blind retries without preflight diagnostics.",
    proposalFormationOutcomes,
    heldOutEvalOutcomes,
    allOutcomes: [...proposalFormationOutcomes, ...heldOutEvalOutcomes],
    splitSpec,
    heldOutMatchedCases,
    candidateProposal: {
      targetKind: "workflow_default",
      targetRef: "workflows/verify-loop-retry-backoff.v2",
      title: "Run fast typecheck preflight and bounded retry backoff in verify loop",
      rationale:
        "Adds a fast preflight compile diagnostic before retrying verification and bounds retries with deterministic backoff.",
      candidatePatchJson: {
        workflowStep: "verify",
        preflightTypecheck: true,
        maxVerifyRetries: 2,
        retryBackoffMs: 750,
      },
      sourceRunIds: proposalFormationOutcomes.map((item) => item.runId),
      requestedScope: "cross_project_sanitized",
      createdBy: R23_PILOT_OWNER_ID,
    },
  };
};

export const createR23PilotFixtures = (): R23PilotFixtureSet => {
  const a11yClass = buildA11ySnackbarFixture();
  const retryClass = buildVerifyLoopRetryFixture();

  const allRunOutcomes: ReadonlyArray<AttributableRunOutcome> = [
    ...a11yClass.allOutcomes,
    ...retryClass.allOutcomes,
  ];

  const combinedSplitSpec: R23SplitSpec = {
    projectId: R23_PILOT_PROJECT_ID,
    proposalFormationRunIds: [
      ...a11yClass.splitSpec.proposalFormationRunIds,
      ...retryClass.splitSpec.proposalFormationRunIds,
    ],
    proposalFormationFixtureIds: [
      ...a11yClass.splitSpec.proposalFormationFixtureIds,
      ...retryClass.splitSpec.proposalFormationFixtureIds,
    ],
    heldOutEvalRunIds: [
      ...a11yClass.splitSpec.heldOutEvalRunIds,
      ...retryClass.splitSpec.heldOutEvalRunIds,
    ],
    heldOutEvalFixtureIds: [
      ...a11yClass.splitSpec.heldOutEvalFixtureIds,
      ...retryClass.splitSpec.heldOutEvalFixtureIds,
    ],
    canaryProjectIds: R23_CANARY_PROJECT_IDS,
  };

  return {
    projectId: R23_PILOT_PROJECT_ID,
    canaryProjectIds: R23_CANARY_PROJECT_IDS,
    ownerId: R23_PILOT_OWNER_ID,
    classes: [a11yClass, retryClass],
    allRunOutcomes,
    combinedSplitSpec,
  };
};

export const verifyR23SplitDisjointness = (
  split: R23SplitSpec,
): { readonly disjoint: boolean; readonly overlaps: ReadonlyArray<string> } => {
  const seen = new Map<string, string>();
  const overlaps: Array<string> = [];

  const check = (kind: "run" | "fixture" | "project", id: string, role: string): void => {
    const key = `${kind}:${id.trim()}`;
    const existing = seen.get(key);
    if (existing !== undefined) {
      overlaps.push(`${key} in both ${existing} and ${role}`);
    } else {
      seen.set(key, role);
    }
  };

  for (const id of split.proposalFormationRunIds) check("run", id, "proposal_formation");
  for (const id of split.proposalFormationFixtureIds) check("fixture", id, "proposal_formation");
  for (const id of split.heldOutEvalRunIds) check("run", id, "held_out_eval");
  for (const id of split.heldOutEvalFixtureIds) check("fixture", id, "held_out_eval");
  for (const id of split.canaryProjectIds) check("project", id, "canary_project");

  return {
    disjoint: overlaps.length === 0,
    overlaps,
  };
};

const FIXTURE_UNSANITIZED_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["pii_email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ["secret_api_key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b/],
  ["secret_github_token", /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/],
  ["secret_bearer_token", /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i],
  ["secret_private_key", /BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|DSA\s+)?PRIVATE\s+KEY/],
  ["local_path_macos", /(?:^|[\s"'`(=:])\/[Uu]sers\/[^\s"'`<>|]+/],
  ["local_path_linux", /(?:^|[\s"'`(=:])\/home\/[^\s"'`<>|]+/],
  ["local_path_windows", /(?:^|[\s"'`(=:])[A-Za-z]:\\+[Uu]sers\\+[^\s"'`<>|]+/i],
  [
    "private_ip_address",
    /\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  ],
];

const flattenStrings = (
  value: unknown,
  path: string,
  out: Array<readonly [string, string]>,
): void => {
  if (typeof value === "string") {
    out.push([path, value]);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      flattenStrings(value[i], `${path}[${i}]`, out);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push([`${path}.<key:${k}>`, k]);
      flattenStrings(v, `${path}.${k}`, out);
    }
  }
};

export const scanR23FixturesForUnsanitizedContent = (
  fixtures: R23PilotFixtureSet,
): ReadonlyArray<string> => {
  const findings: Array<string> = [];
  const allStrings: Array<readonly [string, string]> = [];
  flattenStrings(fixtures, "fixtures", allStrings);

  for (const [location, text] of allStrings) {
    for (const [code, pattern] of FIXTURE_UNSANITIZED_PATTERNS) {
      if (pattern.test(text)) {
        findings.push(`${code}@${location}`);
      }
    }
  }

  for (const cls of fixtures.classes) {
    if (cls.candidateProposal.requestedScope === "cross_project_sanitized") {
      const proposalStrings: Array<readonly [string, string]> = [];
      flattenStrings(
        {
          targetRef: cls.candidateProposal.targetRef,
          title: cls.candidateProposal.title,
          rationale: cls.candidateProposal.rationale,
          candidatePatchJson: cls.candidateProposal.candidatePatchJson,
        },
        `classes.${cls.classKey}.candidateProposal`,
        proposalStrings,
      );
      const loweredProjectId = fixtures.projectId.toLowerCase();
      for (const [location, text] of proposalStrings) {
        if (text.toLowerCase().includes(loweredProjectId)) {
          findings.push(`cross_project_raw_project_id@${location}`);
        }
      }
    }
  }

  return findings;
};

/**
 * Ensures the E-7 `factory_run_outcomes` table exists in a standalone SQLite database.
 * Matches `OrgPolicyMigrations.ts` schema verbatim and is a no-op if already created.
 */
export const ensureR23RunOutcomesTable = Effect.fn("R23PilotFixtures.ensureR23RunOutcomesTable")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE IF NOT EXISTS factory_run_outcomes (
        outcome_id TEXT PRIMARY KEY CHECK (length(trim(outcome_id)) > 0),
        run_id TEXT NOT NULL UNIQUE CHECK (length(trim(run_id)) > 0),
        project_id TEXT NOT NULL CHECK (length(trim(project_id)) > 0),
        request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
        workflow_id TEXT NOT NULL CHECK (length(trim(workflow_id)) > 0),
        workflow_version INTEGER NOT NULL CHECK (workflow_version >= 1),
        harness_family TEXT NOT NULL CHECK (
          harness_family IN (
            'anthropic_claude_code',
            'openai_codex',
            'xai_grok_build',
            'meta_muse_code',
            'google_gemini'
          )
        ),
        model_id TEXT NOT NULL CHECK (length(trim(model_id)) > 0),
        effort_level TEXT,
        verdict_pass INTEGER NOT NULL CHECK (verdict_pass >= 0),
        verdict_fail INTEGER NOT NULL CHECK (verdict_fail >= 0),
        verdict_blocked INTEGER NOT NULL CHECK (verdict_blocked >= 0),
        verdict_exception INTEGER NOT NULL CHECK (verdict_exception >= 0),
        total_cost_usd REAL NOT NULL CHECK (total_cost_usd >= 0),
        total_duration_ms INTEGER NOT NULL CHECK (total_duration_ms >= 0),
        failure_signatures_json TEXT NOT NULL CHECK (length(failure_signatures_json) >= 2),
        completed_at_ms INTEGER NOT NULL CHECK (completed_at_ms >= 0)
      ) WITHOUT ROWID
    `;
  },
);

/**
 * Seeds all sanitized R23 pilot `AttributableRunOutcome` rows into SQLite `factory_run_outcomes`.
 */
export const seedR23PilotRunOutcomes = Effect.fn("R23PilotFixtures.seedR23PilotRunOutcomes")(
  function* (fixtures: R23PilotFixtureSet = createR23PilotFixtures()) {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureR23RunOutcomesTable();

    for (const outcome of fixtures.allRunOutcomes) {
      const signaturesJson = yield* encodeFailureSignaturesJson(outcome.failureSignatures);
      yield* sql`
        INSERT OR IGNORE INTO factory_run_outcomes (
          outcome_id, run_id, project_id, request_id, workflow_id, workflow_version,
          harness_family, model_id, effort_level, verdict_pass, verdict_fail,
          verdict_blocked, verdict_exception, total_cost_usd, total_duration_ms,
          failure_signatures_json, completed_at_ms
        ) VALUES (
          ${outcome.outcomeId}, ${outcome.runId}, ${outcome.projectId}, ${outcome.requestId},
          ${outcome.workflowId}, ${outcome.workflowVersion}, ${outcome.harnessFamily},
          ${outcome.modelId}, ${outcome.effortLevel}, ${outcome.verdictCounts.pass},
          ${outcome.verdictCounts.fail}, ${outcome.verdictCounts.blocked},
          ${outcome.verdictCounts.exception}, ${outcome.totalCostUsd}, ${outcome.totalDurationMs},
          ${signaturesJson}, ${outcome.completedAtMs}
        )
      `;
    }

    return fixtures;
  },
);

export interface R23ClusterSummary {
  readonly signature: string;
  readonly normalizedCategory: string;
  readonly runCount: number;
  readonly sourceRunIds: ReadonlyArray<FactoryRunId>;
}

/**
 * Deterministic SQLite clustering verifier over `factory_run_outcomes` for R23 fixture tests.
 */
export const clusterR23RunOutcomesFromSqlite = Effect.fn(
  "R23PilotFixtures.clusterR23RunOutcomesFromSqlite",
)(function* (projectId: ProjectId = R23_PILOT_PROJECT_ID) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly run_id: string;
    readonly failure_signatures_json: string;
    readonly completed_at_ms: number;
  }>`
    SELECT run_id, failure_signatures_json, completed_at_ms
    FROM factory_run_outcomes
    WHERE project_id = ${projectId}
    ORDER BY completed_at_ms ASC, run_id ASC
  `;

  const grouped = new Map<string, Array<FactoryRunId>>();
  for (const row of rows) {
    const sigs = yield* decodeFailureSignaturesJson(row.failure_signatures_json);
    for (const sig of sigs) {
      const list = grouped.get(sig) ?? [];
      const runId = FactoryRunId.make(row.run_id);
      if (!list.includes(runId)) {
        list.push(runId);
      }
      grouped.set(sig, list);
    }
  }

  return [...grouped.entries()]
    .map(([signature, sourceRunIds]): R23ClusterSummary => {
      const parts = signature.split(".");
      const normalizedCategory =
        parts.length >= 2 ? `${parts[0]}.${parts[1]}` : (parts[0] ?? "general");
      return {
        signature,
        normalizedCategory,
        runCount: sourceRunIds.length,
        sourceRunIds,
      };
    })
    .toSorted((a, b) => b.runCount - a.runCount || a.signature.localeCompare(b.signature));
});

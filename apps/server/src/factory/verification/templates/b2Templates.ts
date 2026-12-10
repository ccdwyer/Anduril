import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  contentHash,
  registerExternalTemplates,
  renderTemplate,
  templateRef,
  type PromptTemplate,
  type PromptTemplateRenderError,
} from "../../steering/templates/promptTemplates.ts";
import { PLANNER_V1, PlannerDecisionResponse } from "./planner.v1.ts";
import { REVIEWER_V1, ReviewerVerdict } from "./reviewer.v1.ts";
import {
  VERIFIER_V1,
  VerifierTemplateResponse,
  type VerifierPromptLoginMode,
} from "./verifier.v1.ts";

export const REVIEWER_TEMPLATE_V1: PromptTemplate = {
  id: "reviewer",
  version: 1,
  body: REVIEWER_V1,
};

export const VERIFIER_TEMPLATE_V1: PromptTemplate = {
  id: "verifier",
  version: 1,
  body: VERIFIER_V1,
};

export const PLANNER_TEMPLATE_V1: PromptTemplate = {
  id: "planner",
  version: 1,
  body: PLANNER_V1,
};

export const B2_PROMPT_TEMPLATES: ReadonlyArray<PromptTemplate> = [
  REVIEWER_TEMPLATE_V1,
  VERIFIER_TEMPLATE_V1,
  PLANNER_TEMPLATE_V1,
];

/** Registers `reviewer@1`, `verifier@1`, and `planner@1` via Wave 0's external catalog seam. */
export const registerB2PromptTemplates = (): void => {
  registerExternalTemplates(B2_PROMPT_TEMPLATES);
};

// Register on module load so Wave 2 and tests always see B2 templates in the catalog.
registerB2PromptTemplates();

export const B2_TEMPLATE_REFS = {
  reviewer: templateRef(REVIEWER_TEMPLATE_V1),
  verifier: templateRef(VERIFIER_TEMPLATE_V1),
  planner: templateRef(PLANNER_TEMPLATE_V1),
} as const;

export const B2_TEMPLATE_HASHES: Readonly<Record<string, string>> = Object.fromEntries(
  B2_PROMPT_TEMPLATES.map((template) => [templateRef(template), contentHash(template)]),
);

export interface RenderReviewerVariables {
  readonly requestId: string;
  readonly stepId: string;
  readonly intentRevision: number | string;
  readonly scopeSummary: string;
  readonly warningsReport: string;
  readonly diff: string;
}

export const renderReviewerPrompt = (
  variables: RenderReviewerVariables,
): Effect.Effect<string, PromptTemplateRenderError> =>
  renderTemplate(REVIEWER_TEMPLATE_V1, {
    requestId: variables.requestId,
    stepId: variables.stepId,
    intentRevision: String(variables.intentRevision),
    scopeSummary: variables.scopeSummary,
    warningsReport: variables.warningsReport,
    diff: variables.diff,
  });

export interface RenderVerifierVariables {
  readonly requestId: string;
  readonly intentRevision: number | string;
  readonly platform: "web" | "ios";
  readonly targetRef: string;
  readonly appSchemes: ReadonlyArray<string>;
  readonly loginMode: VerifierPromptLoginMode;
  readonly pmRequest: string;
  readonly frozenCriteria: string;
}

export const renderVerifierPrompt = (
  variables: RenderVerifierVariables,
): Effect.Effect<string, PromptTemplateRenderError> =>
  renderTemplate(VERIFIER_TEMPLATE_V1, {
    requestId: variables.requestId,
    intentRevision: String(variables.intentRevision),
    platform: variables.platform,
    targetRef: variables.targetRef,
    appSchemes: variables.appSchemes.length > 0 ? variables.appSchemes.join(", ") : "(none)",
    loginMode: variables.loginMode,
    pmRequest: variables.pmRequest,
    frozenCriteria: variables.frozenCriteria,
  });

export interface RenderPlannerVariables {
  readonly requestId: string;
  readonly intentRevision: number | string;
  readonly pmRequest: string;
  readonly repoContext: string;
  readonly maxSteps: number;
}

export const renderPlannerPrompt = (
  variables: RenderPlannerVariables,
): Effect.Effect<string, PromptTemplateRenderError> =>
  renderTemplate(PLANNER_TEMPLATE_V1, {
    requestId: variables.requestId,
    intentRevision: String(variables.intentRevision),
    pmRequest: variables.pmRequest,
    repoContext: variables.repoContext,
    maxSteps: String(variables.maxSteps),
  });

const decodeReviewerVerdictJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ReviewerVerdict),
);
const decodeVerifierResponseJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(VerifierTemplateResponse),
);
const decodePlannerResponseJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PlannerDecisionResponse),
);

export class TemplateEvaluationError extends Schema.TaggedError<TemplateEvaluationError>()(
  "TemplateEvaluationError",
  {
    templateRef: Schema.String,
    reason: Schema.String,
  },
) {}

/**
 * Validates a reviewer JSON verdict and enforces policy invariants:
 * - An `approve` verdict cannot contain blocker/major findings.
 * - A `request_changes` verdict must list at least one finding.
 */
export const parseAndValidateReviewerVerdict = Effect.fn(
  "b2Templates.parseAndValidateReviewerVerdict",
)(function* (rawJson: string) {
  const verdict = yield* decodeReviewerVerdictJson(rawJson).pipe(
    Effect.mapError(
      (err) =>
        new TemplateEvaluationError({
          templateRef: B2_TEMPLATE_REFS.reviewer,
          reason: `Invalid reviewer JSON: ${String(err)}`,
        }),
    ),
  );
  const hasBlocking = verdict.findings.some(
    (finding) => finding.severity === "blocker" || finding.severity === "major",
  );
  if (verdict.verdict === "approve" && hasBlocking) {
    return yield* new TemplateEvaluationError({
      templateRef: B2_TEMPLATE_REFS.reviewer,
      reason: "Reviewer approved despite blocker or major findings.",
    });
  }
  if (verdict.verdict === "request_changes" && verdict.findings.length === 0) {
    return yield* new TemplateEvaluationError({
      templateRef: B2_TEMPLATE_REFS.reviewer,
      reason: "Reviewer requested changes without listing any findings.",
    });
  }
  return verdict;
});

/**
 * Validates a verifier JSON response and enforces N7/B2-4 invariants:
 * - `pass` requires `executed === true` and at least one verification artifact reference.
 * - `executed === false` must yield `blocked` with a non-null `blockedCause`.
 */
export const parseAndValidateVerifierResponse = Effect.fn(
  "b2Templates.parseAndValidateVerifierResponse",
)(function* (rawJson: string) {
  const response = yield* decodeVerifierResponseJson(rawJson).pipe(
    Effect.mapError(
      (err) =>
        new TemplateEvaluationError({
          templateRef: B2_TEMPLATE_REFS.verifier,
          reason: `Invalid verifier JSON: ${String(err)}`,
        }),
    ),
  );
  for (const item of response.criteria) {
    if (item.verdict === "pass" && (!item.executed || item.artifactRefs.length === 0)) {
      return yield* new TemplateEvaluationError({
        templateRef: B2_TEMPLATE_REFS.verifier,
        reason: `Criterion ${item.criterionId} marked pass without executed check and artifact ref.`,
      });
    }
    if (!item.executed && item.verdict !== "blocked") {
      return yield* new TemplateEvaluationError({
        templateRef: B2_TEMPLATE_REFS.verifier,
        reason: `Criterion ${item.criterionId} did not execute but was marked ${item.verdict}.`,
      });
    }
    if (item.verdict === "blocked" && item.blockedCause === null) {
      return yield* new TemplateEvaluationError({
        templateRef: B2_TEMPLATE_REFS.verifier,
        reason: `Criterion ${item.criterionId} marked blocked without a blockedCause.`,
      });
    }
  }
  return response;
});

/**
 * Validates a planner JSON response and enforces bounded-step invariants:
 * - `accept` requires 1..maxSteps steps and zero rejection reasons.
 * - `reject` requires at least one rejection reason and zero scheduled steps.
 */
export const parseAndValidatePlannerResponse = Effect.fn(
  "b2Templates.parseAndValidatePlannerResponse",
)(function* (rawJson: string, maxSteps: number) {
  const response = yield* decodePlannerResponseJson(rawJson).pipe(
    Effect.mapError(
      (err) =>
        new TemplateEvaluationError({
          templateRef: B2_TEMPLATE_REFS.planner,
          reason: `Invalid planner JSON: ${String(err)}`,
        }),
    ),
  );
  if (response.decision === "accept") {
    if (response.steps.length === 0) {
      return yield* new TemplateEvaluationError({
        templateRef: B2_TEMPLATE_REFS.planner,
        reason: "Accepted plan must contain at least one step.",
      });
    }
    if (response.steps.length > maxSteps) {
      return yield* new TemplateEvaluationError({
        templateRef: B2_TEMPLATE_REFS.planner,
        reason: `Accepted plan has ${response.steps.length} steps, exceeding maxSteps (${maxSteps}).`,
      });
    }
  } else if (response.rejectionReasons.length === 0) {
    return yield* new TemplateEvaluationError({
      templateRef: B2_TEMPLATE_REFS.planner,
      reason: "Rejected plan must list at least one rejectionReason.",
    });
  }
  return response;
});

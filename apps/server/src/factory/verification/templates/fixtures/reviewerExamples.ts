import type { RenderReviewerVariables } from "../b2Templates.ts";
import type { ReviewerVerdict } from "../reviewer.v1.ts";

export interface ReviewerWorkedExample {
  readonly id: string;
  readonly expectedDecision: "approve" | "request_changes";
  readonly variables: RenderReviewerVariables;
  readonly expectedOutput: ReviewerVerdict;
}

const REVIEWER_ACCEPT_EXAMPLE: ReviewerWorkedExample = {
  id: "reviewer-accept-scoped-fix",
  expectedDecision: "approve",
  variables: {
    requestId: "req:cart-rounding-1",
    stepId: "step:web-fix",
    intentRevision: 1,
    scopeSummary: "Fix subtotal rounding in src/cart/summary.ts so two $12.25 items show $24.50.",
    warningsReport: "0 compiler warnings, 0 lint warnings, 0 runtime warnings.",
    diff: [
      "diff --git a/src/cart/summary.ts b/src/cart/summary.ts",
      "--- a/src/cart/summary.ts",
      "+++ b/src/cart/summary.ts",
      "@@ -10,3 +10,3 @@",
      "-export const formatSubtotal = (cents: number) => `$${Math.floor(cents / 100)}.00`;",
      "+export const formatSubtotal = (cents: number) => formatCentsUsd(cents);",
    ].join("\n"),
  },
  expectedOutput: {
    verdict: "approve",
    summary:
      "Minimal one-line fix reusing existing formatCentsUsd helper with zero warnings or unrelated churn.",
    findings: [],
  },
};

const REVIEWER_REJECT_EXAMPLE: ReviewerWorkedExample = {
  id: "reviewer-reject-warnings-duplication-race-churn-rewrite",
  expectedDecision: "request_changes",
  variables: {
    requestId: "req:cart-rounding-1",
    stepId: "step:web-fix",
    intentRevision: 1,
    scopeSummary: "Fix subtotal rounding in src/cart/summary.ts so two $12.25 items show $24.50.",
    warningsReport:
      "WARN src/cart/summary.ts:14 'legacyRoundingFlag' is declared but never read (no-unused-vars).",
    diff: [
      "diff --git a/src/cart/summary.ts b/src/cart/summary.ts",
      "+++ b/src/cart/summary.ts",
      "+const legacyRoundingFlag = true;",
      "+let cachedTotalCents = 0;",
      "+export async function recomputeCart(fetchTax: () => Promise<number>, cents: number) {",
      "+  const prior = cachedTotalCents;",
      "+  const tax = await fetchTax();",
      "+  // Duplicated tax calculation instead of calling calculateOrderTax()",
      "+  cachedTotalCents = prior + cents + Math.round(cents * tax);",
      "+  return `$${(cachedTotalCents / 100).toFixed(2)}`;",
      "+}",
      "diff --git a/src/theme/colors.ts b/src/theme/colors.ts",
      "+++ b/src/theme/colors.ts",
      "+export const BRAND_BLUE = '#1d4ed8'; // drive-by reformat",
    ].join("\n"),
  },
  expectedOutput: {
    verdict: "request_changes",
    summary:
      "Diff introduces a new lint warning, duplicates tax calculation, adds an async race on module-level state, edits unrelated theme files, and rewrites cart pricing instead of fixing formatSubtotal.",
    findings: [
      {
        category: "warning",
        severity: "major",
        file: "src/cart/summary.ts",
        description: "Introduces unused variable 'legacyRoundingFlag' reported by lint.",
      },
      {
        category: "duplication",
        severity: "major",
        file: "src/cart/summary.ts",
        description:
          "Re-implements tax rounding inline instead of reusing existing calculateOrderTax helper.",
      },
      {
        category: "concurrency",
        severity: "blocker",
        file: "src/cart/summary.ts",
        description:
          "Reads module-level cachedTotalCents before await fetchTax() and writes back after await, creating a lost-update race under concurrent calls.",
      },
      {
        category: "unrelated_churn",
        severity: "major",
        file: "src/theme/colors.ts",
        description: "Modifies unrelated theme color file outside the cart subtotal request scope.",
      },
      {
        category: "oversized_rewrite",
        severity: "major",
        file: "src/cart/summary.ts",
        description:
          "Replaces synchronous subtotal formatting with stateful async recomputation instead of a scoped formatting fix.",
        smallerAlternative: "Delegate formatSubtotal directly to formatCentsUsd(cents).",
      },
    ],
  },
};

export const REVIEWER_WORKED_EXAMPLES: ReadonlyArray<ReviewerWorkedExample> = [
  REVIEWER_ACCEPT_EXAMPLE,
  REVIEWER_REJECT_EXAMPLE,
];

import { TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { describePlanProblem, validateFeaturePlan } from "../features/FeaturePlan.ts";

const Text = TrimmedNonEmptyString;

export const DiscussQuestion = Schema.Struct({
  text: Text,
  audience: Schema.Literals(["product", "engineer"]),
  recommended: Schema.optionalKey(Text),
  whyItMatters: Schema.optionalKey(Text),
});

export const DiscussStepOutput = Schema.Struct({
  understanding: Text,
  outOfScope: Schema.Array(Text),
  questions: Schema.Array(DiscussQuestion),
  shortPath: Schema.Struct({ eligible: Schema.Boolean, reason: Text }),
});
export type DiscussStepOutput = typeof DiscussStepOutput.Type;

export const DISCUSS_OUTPUT_DESCRIPTION = `Return one fenced \`\`\`json block with exactly these keys:
{"understanding": string, "outOfScope": string[], "questions": [{"text": string, "audience": "product" | "engineer", "recommended"?: string, "whyItMatters"?: string}], "shortPath": {"eligible": boolean, "reason": string}}
Use audience "product" for questions only the PM can decide (scope, behaviour, copy) and "engineer" for technical ones. Set shortPath.eligible only for one small, bounded change with no open questions.`;

export const ShortDraftStepOutput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("draft"),
    draft: Schema.Struct({
      title: Text,
      summary: Text,
      acceptance: Schema.NonEmptyArray(Text),
    }),
  }),
  Schema.Struct({ kind: Schema.Literal("needs_plan"), reason: Text }),
]);
export type ShortDraftStepOutput = typeof ShortDraftStepOutput.Type;

export const SHORT_DRAFT_OUTPUT_DESCRIPTION = `Return one fenced \`\`\`json block that is either
{"kind": "draft", "draft": {"title": string, "summary": string, "acceptance": string[] (at least one)}}
for a single focused change with a result a person can see or run, or
{"kind": "needs_plan", "reason": string}
when the change cannot be built as one bounded ticket and needs a plan first.`;

export const FeasibilityStepOutput = Schema.Struct({
  affectedAreas: Schema.NonEmptyArray(Schema.Struct({ path: Text, change: Text })),
  dependencies: Schema.Array(Text),
  risks: Schema.Array(Schema.Struct({ risk: Text, mitigation: Schema.optionalKey(Text) })),
  questions: Schema.Array(DiscussQuestion),
});
export type FeasibilityStepOutput = typeof FeasibilityStepOutput.Type;

export const FEASIBILITY_OUTPUT_DESCRIPTION = `Read the repository without changing it. Return one fenced \`\`\`json block with exactly these keys:
{"affectedAreas": [{"path": string, "change": string}] (at least one), "dependencies": string[], "risks": [{"risk": string, "mitigation"?: string}], "questions": [{"text": string, "audience": "product" | "engineer", "recommended"?: string, "whyItMatters"?: string}]}
Name real paths. Ask a question only when the answer changes the plan.`;

const PlanSlice = Schema.Struct({
  id: Text,
  title: Text,
  outcome: Text,
  dependsOn: Schema.Array(Text),
});

export const PlanStepOutput = Schema.Struct({
  slices: Schema.NonEmptyArray(PlanSlice),
  outOfScope: Schema.Array(Text),
  questions: Schema.Array(DiscussQuestion),
}).check(
  Schema.makeFilter((plan) => {
    const result = validateFeaturePlan(plan.slices);
    if (result.ok) return undefined;
    const titles = new Map(plan.slices.map((slice) => [slice.id, slice.title]));
    return result.problems
      .map((problem) => describePlanProblem(problem, (id) => titles.get(id) ?? id))
      .join(" ");
  }),
);
export type PlanStepOutput = typeof PlanStepOutput.Type;

export const PLAN_OUTPUT_DESCRIPTION = `Return one fenced \`\`\`json block with exactly these keys:
{"slices": [{"id": string, "title": string, "outcome": string, "dependsOn": string[]}] (at least one), "outOfScope": string[], "questions": [{"text": string, "audience": "product" | "engineer", "recommended"?: string, "whyItMatters"?: string}]}
Each slice is one bounded, buildable deliverable with a unique id. Describe a result a person can see or run for each slice on its own. Join work with no observable result to the slice that makes it visible. dependsOn lists ids of slices that must land first; no cycles.`;

import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";

/**
 * B2-4: Optional planner prompt template (`planner@1`), enabled opt-in per workflow.
 * Produces bounded, dependency-ordered steps or explicitly rejects underspecified /
 * unbounded fan-out plans.
 */
export const PLANNER_V1 = `You are an optional workflow planner for request {{requestId}} at intent revision {{intentRevision}}.
Only run when explicitly enabled for this workflow.

PM request:
{{pmRequest}}

Repository context:
{{repoContext}}

Maximum allowed parallel/total steps: {{maxSteps}}

Rules:
1. Keep the plan minimal and bounded: total steps MUST NOT exceed {{maxSteps}}.
2. Every step must declare concrete target files or directories, explicit dependencies, and a checkable verification criterion.
3. Reject the plan ("decision": "reject") if the request is underspecified in a way that would guess product behavior, or if completing it safely requires unbounded fan-out beyond {{maxSteps}} steps.
4. Do not invent unrequested refactors or expand scope beyond the PM request.

Respond with JSON only matching:
{
  "decision": "accept" | "reject",
  "rationale": string,
  "rejectionReasons": string[],
  "steps": [
    {
      "stepId": string,
      "title": string,
      "dependsOn": string[],
      "targetPaths": string[],
      "verificationCheck": string
    }
  ]
}`;

export const PlannerStepSpec = Schema.Struct({
  stepId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  dependsOn: Schema.Array(TrimmedNonEmptyString),
  targetPaths: Schema.NonEmptyArray(TrimmedNonEmptyString),
  verificationCheck: TrimmedNonEmptyString,
});
export type PlannerStepSpec = typeof PlannerStepSpec.Type;

export const PlannerDecisionResponse = Schema.Struct({
  decision: Schema.Literals(["accept", "reject"]),
  rationale: TrimmedNonEmptyString,
  rejectionReasons: Schema.Array(TrimmedNonEmptyString),
  steps: Schema.Array(PlannerStepSpec),
  maxStepsLimit: Schema.optional(PositiveInt),
});
export type PlannerDecisionResponse = typeof PlannerDecisionResponse.Type;

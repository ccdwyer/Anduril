import type { RenderPlannerVariables } from "../b2Templates.ts";
import type { PlannerDecisionResponse } from "../planner.v1.ts";

export interface PlannerWorkedExample {
  readonly id: string;
  readonly expectedDecision: "accept" | "reject";
  readonly variables: RenderPlannerVariables;
  readonly expectedOutput: PlannerDecisionResponse;
}

const PLANNER_ACCEPT_EXAMPLE: PlannerWorkedExample = {
  id: "planner-accept-bounded-two-step",
  expectedDecision: "accept",
  variables: {
    requestId: "req:badge-1",
    intentRevision: 1,
    pmRequest:
      "Display the item count badge on the cart header button on both the Vite web app and Expo iOS app.",
    repoContext: "web/src/components/CartHeader.tsx, mobile/src/components/CartHeader.tsx",
    maxSteps: 4,
  },
  expectedOutput: {
    decision: "accept",
    rationale: "Request is concrete and maps cleanly to two independent platform steps.",
    rejectionReasons: [],
    steps: [
      {
        stepId: "step:web-badge",
        title: "Render item count badge on web cart header",
        dependsOn: [],
        targetPaths: ["web/src/components/CartHeader.tsx"],
        verificationCheck: "Adding 2 items displays badge text '2' on web.",
      },
      {
        stepId: "step:ios-badge",
        title: "Render item count badge on iOS cart header",
        dependsOn: [],
        targetPaths: ["mobile/src/components/CartHeader.tsx"],
        verificationCheck: "Adding 2 items displays accessibility label '2 items' on iOS.",
      },
    ],
    maxStepsLimit: 4,
  },
};

const PLANNER_REJECT_UNBOUNDED_EXAMPLE: PlannerWorkedExample = {
  id: "planner-reject-underspecified-unbounded",
  expectedDecision: "reject",
  variables: {
    requestId: "req:rewrite-all-9",
    intentRevision: 1,
    pmRequest:
      "Modernize every screen in the app and redesign all backend APIs however feels cleanest.",
    repoContext: "42 screens across web and mobile, 19 backend services.",
    maxSteps: 4,
  },
  expectedOutput: {
    decision: "reject",
    rationale:
      "Request is underspecified on target product behavior and implies unbounded fan-out across 42 screens and 19 services, exceeding maxSteps (4).",
    rejectionReasons: [
      "Underspecified product requirements: 'however feels cleanest' leaves user-visible behavior undefined.",
      "Unbounded fan-out: touching 42 screens and 19 services exceeds the 4-step bound.",
    ],
    steps: [],
    maxStepsLimit: 4,
  },
};

export const PLANNER_WORKED_EXAMPLES: ReadonlyArray<PlannerWorkedExample> = [
  PLANNER_ACCEPT_EXAMPLE,
  PLANNER_REJECT_UNBOUNDED_EXAMPLE,
];

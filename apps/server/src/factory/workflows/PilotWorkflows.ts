import { PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  DetachedCancellationPolicy,
  PilotWorkflowSummary,
  SlotHandoffMode,
  WorkflowBudget,
  WorkflowPin,
} from "@t3tools/contracts/factoryWorkflows";

/**
 * C2-12 frozen pilot composed workflow definitions handed off to Milestone D (`R21`).
 * Each definition pins exact child `(workflowName, version)` versions, declares slot handoff
 * and cancellation semantics, and specifies deterministic replay-safe outbound effects.
 */
export interface PilotCallEdgeSpec {
  readonly stepId: string;
  readonly child: WorkflowPin;
  readonly timeoutMs: number;
  readonly slotHandoff: SlotHandoffMode;
  readonly requiresInteractiveSlot: boolean;
  readonly description: string;
}

export interface PilotSendTaskEdgeSpec {
  readonly stepId: string;
  readonly target: WorkflowPin;
  readonly cancellationPolicy: DetachedCancellationPolicy;
  readonly budget: WorkflowBudget;
  readonly description: string;
}

export interface PilotWorkflowDefinition {
  readonly workflowName: string;
  readonly version: number;
  readonly title: string;
  readonly description: string;
  readonly requiresInteractiveSlot: boolean;
  readonly triggerSources: ReadonlyArray<string>;
  readonly calls: ReadonlyArray<PilotCallEdgeSpec>;
  readonly detachedTasks: ReadonlyArray<PilotSendTaskEdgeSpec>;
  readonly replaySafeEffects: ReadonlyArray<string>;
}

const pin = (workflowName: string, version: number): WorkflowPin => ({
  workflowName: TrimmedNonEmptyString.make(workflowName),
  version: PositiveInt.make(version),
});

export const PILOT_WORKFLOW_DEFINITIONS: ReadonlyArray<PilotWorkflowDefinition> = [
  {
    workflowName: TrimmedNonEmptyString.make("feature-verified-preview"),
    version: PositiveInt.make(1),
    title: TrimmedNonEmptyString.make("Feature → Validation Call → Release Notes Send Task"),
    description:
      "Implements a requested feature, invokes a version-pinned interactive preview validation Call with atomic slot transfer, and dispatches an independent detached release-notes Send Task.",
    requiresInteractiveSlot: true,
    triggerSources: ["manual"],
    calls: [
      {
        stepId: "step:validate-preview",
        child: pin("factory.validation.verify-preview", 1),
        timeoutMs: 180_000,
        slotHandoff: "transfer_to_child",
        requiresInteractiveSlot: true,
        description:
          "Transfers the parent interactive slot to the version-pinned preview validation workflow so the sole Mac simulator or browser slot never deadlocks.",
      },
    ],
    detachedTasks: [
      {
        stepId: "step:publish-release-notes",
        target: pin("factory.release.publish-notes", 1),
        cancellationPolicy: "independent",
        budget: {
          maxTurns: PositiveInt.make(8),
          maxDurationMs: PositiveInt.make(120_000),
          maxCostUsd: 1.5,
        },
        description:
          "Detached release-notes publishing workflow with its own turns/duration/cost budget that finishes cleanly even after the parent feature workflow completes.",
      },
    ],
    replaySafeEffects: ["preview_publish", "validation_report_comment", "release_notes_publish"],
  },
  {
    workflowName: TrimmedNonEmptyString.make("incident-triage-verify"),
    version: PositiveInt.make(1),
    title: TrimmedNonEmptyString.make("Incident Triage → Fix → Verify Call"),
    description:
      "Consumes normalized Bugsnag, Sentry, or manual PM intake work items, prepares a targeted fix, and invokes a version-pinned verification Call after releasing the parent slot.",
    requiresInteractiveSlot: true,
    triggerSources: ["bugsnag", "sentry", "manual"],
    calls: [
      {
        stepId: "step:verify-incident-fix",
        child: pin("factory.validation.verify-incident-fix", 1),
        timeoutMs: 120_000,
        slotHandoff: "release_before_call",
        requiresInteractiveSlot: true,
        description:
          "Releases the parent slot before invoking the pinned incident verification workflow so interactive verification acquires the slot without contention.",
      },
    ],
    detachedTasks: [],
    replaySafeEffects: ["incident_fix_pr_create", "incident_verification_post"],
  },
  {
    workflowName: TrimmedNonEmptyString.make("timeout-cancel-recovery"),
    version: PositiveInt.make(1),
    title: TrimmedNonEmptyString.make("Slot-Handoff Call + Budget/Cancel Recovery"),
    description:
      "Reference recovery workflow exercising scarce simulator slot transfer, bounded Call timeout/cancellation cleanup, cascading cancel_with_parent diagnostics, and independent audit recording.",
    requiresInteractiveSlot: true,
    triggerSources: ["manual", "bugsnag", "sentry"],
    calls: [
      {
        stepId: "step:simulator-smoke",
        child: pin("factory.validation.simulator-smoke", 1),
        timeoutMs: 60_000,
        slotHandoff: "transfer_to_child",
        requiresInteractiveSlot: true,
        description:
          "Transfers the sole interactive simulator slot to the pinned smoke-test child and guarantees zero leaked slots, leases, or holds on cancellation or timeout.",
      },
    ],
    detachedTasks: [
      {
        stepId: "step:diagnostics-sidecar",
        target: pin("factory.telemetry.capture-diagnostics", 1),
        cancellationPolicy: "cancel_with_parent",
        budget: {
          maxTurns: PositiveInt.make(4),
          maxDurationMs: PositiveInt.make(45_000),
          maxCostUsd: 0.5,
        },
        description:
          "Cascading diagnostics sidecar cancelled automatically if the parent workflow is cancelled.",
      },
      {
        stepId: "step:audit-recovery",
        target: pin("factory.audit.record-recovery", 1),
        cancellationPolicy: "independent",
        budget: {
          maxTurns: PositiveInt.make(3),
          maxDurationMs: PositiveInt.make(30_000),
          maxCostUsd: 0.25,
        },
        description:
          "Independent audit recorder that survives parent cancellation to log recovery status.",
      },
    ],
    replaySafeEffects: ["simulator_smoke_artifact", "recovery_audit_entry"],
  },
];

export const PILOT_WORKFLOW_SUMMARIES: ReadonlyArray<PilotWorkflowSummary> =
  PILOT_WORKFLOW_DEFINITIONS.map((def) => ({
    workflowName: def.workflowName,
    version: def.version,
    title: def.title,
    description: def.description,
    calls: def.calls.map((edge) => edge.child),
    detachedTasks: def.detachedTasks.map((edge) => edge.target),
    requiresInteractiveSlot: def.requiresInteractiveSlot,
  }));

export const listPilotWorkflowSummaries = (): ReadonlyArray<PilotWorkflowSummary> =>
  PILOT_WORKFLOW_SUMMARIES;

export const getPilotWorkflowDefinition = (
  workflowName: string,
  version?: number,
): PilotWorkflowDefinition | undefined =>
  PILOT_WORKFLOW_DEFINITIONS.find(
    (def) =>
      def.workflowName === workflowName && (version === undefined || def.version === version),
  );

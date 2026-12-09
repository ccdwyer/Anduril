import { RegistryContext } from "@effect/atom-react";
import type {
  CanaryRolloutState,
  EnvironmentId,
  FactoryImprovementRecordOwnerDecisionInput,
  FactoryImprovementRollbackCanaryInput,
  FactoryProjectRole,
  ImprovementProposal,
  OfflineEvalReport,
  OwnerDecisionRecord,
  ProjectId,
  PromotionOutcomeReport,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { ImprovementDashboardPanel } from "../improvement/ImprovementDashboardPanel";
import {
  factoryImprovementEnvironment,
  recordImprovementOwnerDecision,
  rollbackImprovementCanary,
} from "../improvement/improvementRpc";
import {
  canManageProjectMemory,
  DecisionMemoryPanelConnected,
} from "../memory/DecisionMemoryPanel";

export type FactoryFTab = "memory" | "improvement";

export interface FactoryFSlotProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
  readonly defaultTab?: FactoryFTab;
  readonly query?: string;
  readonly proposal?: ImprovementProposal | null;
  readonly evalReport?: OfflineEvalReport | null;
  readonly ownerDecision?: OwnerDecisionRecord | null;
  readonly rollout?: CanaryRolloutState | null;
  readonly outcomeReport?: PromotionOutcomeReport | null;
  readonly onOpenThread?: (threadId: ThreadId) => void;
}

interface ImprovementDashboardConnectedProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly proposal?: ImprovementProposal | null;
  readonly evalReport?: OfflineEvalReport | null;
  readonly ownerDecision?: OwnerDecisionRecord | null;
  readonly rollout?: CanaryRolloutState | null;
  readonly outcomeReport?: PromotionOutcomeReport | null;
}

function formatRpcFailure(cause: Cause.Cause<unknown>): string {
  const squashed = Cause.squash(cause);
  if (squashed instanceof Error && squashed.message.trim().length > 0) {
    return squashed.message;
  }
  if (
    typeof squashed === "object" &&
    squashed !== null &&
    "message" in squashed &&
    typeof squashed.message === "string" &&
    squashed.message.trim().length > 0
  ) {
    return squashed.message;
  }
  return formatEnvironmentQueryError(cause);
}

function ImprovementDashboardConnected(props: ImprovementDashboardConnectedProps) {
  const registry = useContext(RegistryContext);
  const {
    environmentId,
    projectId,
    actorRoles,
    proposal = null,
    evalReport = null,
    ownerDecision: initialOwnerDecision = null,
    rollout: initialRollout = null,
    outcomeReport = null,
  } = props;

  const [recordedDecision, setRecordedDecision] = useState<OwnerDecisionRecord | null>(null);
  const [updatedRollout, setUpdatedRollout] = useState<CanaryRolloutState | null>(null);

  const clustersQuery = useEnvironmentQuery(
    factoryImprovementEnvironment.listFailureClusters({
      environmentId,
      input: { projectId },
    }),
  );

  const canApprove = actorRoles?.includes("owner") ?? false;
  const canRollback = canManageProjectMemory(actorRoles);
  const activeOwnerDecision = recordedDecision ?? initialOwnerDecision;
  const activeRollout = updatedRollout ?? initialRollout;

  const handleRecordOwnerDecision = async (input: FactoryImprovementRecordOwnerDecisionInput) => {
    const result = await recordImprovementOwnerDecision(registry, environmentId, input);
    clustersQuery.refresh();
    if (AsyncResult.isSuccess(result)) {
      setRecordedDecision(result.value.ownerDecision);
      return result.value.ownerDecision;
    }
    if (AsyncResult.isFailure(result)) {
      throw new Error(formatRpcFailure(result.cause));
    }
    throw new Error("Owner decision request did not complete.");
  };

  const handleRollbackCanary = async (input: FactoryImprovementRollbackCanaryInput) => {
    const result = await rollbackImprovementCanary(registry, environmentId, input);
    clustersQuery.refresh();
    if (AsyncResult.isSuccess(result)) {
      setUpdatedRollout(result.value.rollout);
      return result.value.rollout;
    }
    if (AsyncResult.isFailure(result)) {
      throw new Error(formatRpcFailure(result.cause));
    }
    throw new Error("Manual canary rollback request did not complete.");
  };

  return (
    <ImprovementDashboardPanel
      projectId={projectId}
      clusters={clustersQuery.data?.clusters ?? []}
      clustersError={clustersQuery.error}
      proposal={proposal}
      evalReport={evalReport}
      ownerDecision={activeOwnerDecision}
      rollout={activeRollout}
      outcomeReport={outcomeReport}
      canApprove={canApprove}
      canRollback={canRollback}
      onRecordOwnerDecision={handleRecordOwnerDecision}
      onRollbackCanary={handleRollbackCanary}
    />
  );
}

/**
 * Milestone F Wave 2 UI integration seam mounted beside `FactoryESlot` in `ChatView`.
 * Collapsed by default so stock/inactive threads issue zero Milestone F RPC queries; when opened,
 * provides tabbed access to project-scoped Decision Memory (`DecisionMemoryPanelConnected`) and
 * the Reviewed Improvement Dashboard (`ImprovementDashboardPanel`), resilient to missing WS data.
 */
export function FactoryFSlot(props: FactoryFSlotProps) {
  const gt = useGT();
  const {
    environmentId,
    projectId,
    actorRoles,
    defaultOpen = false,
    defaultTab = "memory",
    query,
    proposal,
    evalReport,
    ownerDecision,
    rollout,
    outcomeReport,
    onOpenThread,
  } = props;

  const [open, setOpen] = useState(defaultOpen);
  const [activeTab, setActiveTab] = useState<FactoryFTab>(defaultTab);

  return (
    <div
      data-testid="factory-f-slot"
      className="rounded-md border border-border/70 bg-card/60 text-xs"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <span className="font-medium text-foreground">
          {gt`Decision Memory & Reviewed Improvement`}
        </span>
        <button
          type="button"
          data-testid="factory-f-toggle"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="rounded border border-border px-2 py-0.5 text-2xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        >
          {open ? gt`Hide` : gt`Open`}
        </button>
      </div>

      {open ? (
        <div data-testid="factory-f-body" className="space-y-2 border-t border-border/60 p-2.5">
          <div
            role="tablist"
            aria-label={gt`Milestone F panels`}
            className="flex flex-wrap gap-1.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "memory"}
              data-testid="factory-f-tab-memory"
              onClick={() => setActiveTab("memory")}
              className={`rounded border px-2.5 py-1 text-2xs font-medium ${
                activeTab === "memory"
                  ? "border-primary/60 bg-primary/15 text-foreground"
                  : "border-border bg-background/60 text-muted-foreground hover:text-foreground"
              }`}
            >
              {gt`Decision Memory`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "improvement"}
              data-testid="factory-f-tab-improvement"
              onClick={() => setActiveTab("improvement")}
              className={`rounded border px-2.5 py-1 text-2xs font-medium ${
                activeTab === "improvement"
                  ? "border-primary/60 bg-primary/15 text-foreground"
                  : "border-border bg-background/60 text-muted-foreground hover:text-foreground"
              }`}
            >
              {gt`Reviewed Improvement`}
            </button>
          </div>

          {activeTab === "memory" ? (
            <DecisionMemoryPanelConnected
              environmentId={environmentId}
              projectId={projectId}
              {...(actorRoles !== undefined ? { actorRoles } : {})}
              {...(query !== undefined ? { query } : {})}
              {...(onOpenThread !== undefined ? { onOpenThread } : {})}
            />
          ) : (
            <ImprovementDashboardConnected
              environmentId={environmentId}
              projectId={projectId}
              {...(actorRoles !== undefined ? { actorRoles } : {})}
              {...(proposal !== undefined ? { proposal } : {})}
              {...(evalReport !== undefined ? { evalReport } : {})}
              {...(ownerDecision !== undefined ? { ownerDecision } : {})}
              {...(rollout !== undefined ? { rollout } : {})}
              {...(outcomeReport !== undefined ? { outcomeReport } : {})}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}

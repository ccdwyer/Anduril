import {
  TrimmedNonEmptyString,
  type DetachedCancellationPolicy,
  type FactoryRunId,
  type FactoryWorkflowsCancelNodeInput,
  type PilotWorkflowSummary,
  type SlotHandoffMode,
  type WorkflowBudget,
  type WorkflowCompositionNode,
  type WorkflowCompositionNodeStatus,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

type Translate = ReturnType<typeof useGT>;

export interface WorkflowCompositionTreeProps {
  readonly rootRunId: FactoryRunId | null;
  readonly nodes: ReadonlyArray<WorkflowCompositionNode>;
  readonly pilotWorkflows?: ReadonlyArray<PilotWorkflowSummary>;
  readonly onCancelNode?: (input: FactoryWorkflowsCancelNodeInput) => void | Promise<void>;
}

function statusBadgeClass(status: WorkflowCompositionNodeStatus): string {
  switch (status) {
    case "completed":
      return "border-success/35 bg-success/12 text-success";
    case "running":
      return "border-info/35 bg-info/10 text-info";
    case "pending":
      return "border-border bg-muted text-muted-foreground";
    case "cancelled":
    case "timed_out":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
    case "failed":
      return "border-destructive/40 bg-destructive/12 text-destructive";
  }
}

function statusLabel(status: WorkflowCompositionNodeStatus, gt: Translate): string {
  switch (status) {
    case "pending":
      return gt`pending`;
    case "running":
      return gt`running`;
    case "completed":
      return gt`completed`;
    case "failed":
      return gt`failed`;
    case "cancelled":
      return gt`cancelled`;
    case "timed_out":
      return gt`timed out`;
  }
}

function slotHandoffLabel(
  mode: SlotHandoffMode,
  transferred: boolean,
  gt: Translate,
): string | null {
  if (mode === "none") return null;
  if (mode === "transfer_to_child") {
    return transferred ? gt`slot transferred` : gt`slot transfer`;
  }
  return gt`slot released before call`;
}

function cancellationPolicyLabel(policy: DetachedCancellationPolicy, gt: Translate): string {
  return policy === "independent" ? gt`independent` : gt`cancel with parent`;
}

function formatBudget(budget: WorkflowBudget, gt: Translate): string {
  const parts: Array<string> = [];
  if (budget.maxTurns !== undefined) {
    parts.push(gt`${budget.maxTurns} turns`);
  }
  if (budget.maxDurationMs !== undefined) {
    parts.push(`${Math.round(budget.maxDurationMs / 1_000)}s`);
  }
  if (budget.maxCostUsd !== undefined) {
    parts.push(`$${budget.maxCostUsd.toFixed(2)}`);
  }
  return parts.join(" · ");
}

/**
 * C2-9 / C2-10 / C2-11 / C2-12 Composed Workflow UI: live tree displaying parent run,
 * version-pinned synchronous `Call` children (with slot-handoff badge), detached `Send Task`
 * runs (with independent budget and cancellation policy), frozen pilot workflow reference list,
 * and PM/operator cancellation controls.
 */
export function WorkflowCompositionTree(props: WorkflowCompositionTreeProps) {
  const gt = useGT();
  const { rootRunId, nodes, pilotWorkflows = [], onCancelNode } = props;
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);

  const handleCancel = async (runId: FactoryRunId) => {
    if (!onCancelNode) return;
    setCancellingRunId(runId);
    try {
      await onCancelNode({
        runId,
        reason: TrimmedNonEmptyString.make("cancelled_from_ui"),
      });
    } finally {
      setCancellingRunId(null);
    }
  };

  return (
    <section
      aria-label={gt`Composed workflow tree`}
      data-testid="workflow-composition-tree"
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Workflow composition`}</span>
          <span
            data-testid="workflow-node-count"
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
          >
            {nodes.length}
          </span>
        </div>

        {rootRunId !== null ? (
          <div className="flex items-center gap-2">
            <span
              data-testid="workflow-root-run-id"
              className="font-mono text-2xs text-muted-foreground"
            >
              {gt`Root:`} {rootRunId}
            </span>
            {onCancelNode && nodes.some((n) => n.status === "running" || n.status === "pending") ? (
              <button
                type="button"
                data-testid="workflow-cancel-root-button"
                disabled={cancellingRunId === rootRunId}
                onClick={() => {
                  void handleCancel(rootRunId);
                }}
                className="rounded border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-3xs font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
              >
                {cancellingRunId === rootRunId ? gt`Cancelling…` : gt`Cancel root`}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {nodes.length === 0 ? (
        <p data-testid="workflow-tree-empty" className="text-2xs text-muted-foreground">
          {gt`No child calls or detached tasks recorded for this run yet.`}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="workflow-node-list">
          {nodes.map((node) => {
            const handoffText = slotHandoffLabel(node.slotHandoff, node.slotTransferred, gt);
            const isCancellable = node.status === "running" || node.status === "pending";
            return (
              <li
                key={node.edgeId}
                data-testid={`workflow-node-${node.runId}`}
                className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      data-testid={`workflow-node-kind-${node.runId}`}
                      className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${
                        node.edgeKind === "call"
                          ? "border-info/35 bg-info/10 text-info"
                          : "border-border bg-background text-foreground"
                      }`}
                    >
                      {node.edgeKind === "call" ? gt`Call` : gt`Send Task`}
                    </span>
                    <span className="font-mono font-semibold text-foreground">
                      {`${node.workflowName}@v${node.version}`}
                    </span>
                    <span
                      data-testid={`workflow-node-status-${node.runId}`}
                      className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${statusBadgeClass(node.status)}`}
                    >
                      {statusLabel(node.status, gt)}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {handoffText !== null ? (
                      <span
                        data-testid={`workflow-node-slot-${node.runId}`}
                        className="rounded border border-info/35 bg-info/10 px-1.5 py-0.5 text-3xs text-info"
                      >
                        {handoffText}
                      </span>
                    ) : null}

                    {node.cancellationPolicy !== null ? (
                      <span
                        data-testid={`workflow-node-policy-${node.runId}`}
                        className="rounded border border-border bg-background px-1.5 py-0.5 text-3xs text-muted-foreground"
                      >
                        {cancellationPolicyLabel(node.cancellationPolicy, gt)}
                      </span>
                    ) : null}

                    {onCancelNode && isCancellable ? (
                      <button
                        type="button"
                        data-testid={`workflow-cancel-node-${node.runId}`}
                        disabled={cancellingRunId === node.runId}
                        onClick={() => {
                          void handleCancel(node.runId);
                        }}
                        className="rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-3xs font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
                      >
                        {cancellingRunId === node.runId ? gt`Cancelling…` : gt`Cancel`}
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 font-mono text-3xs text-muted-foreground">
                  <span>
                    {gt`Run:`} {node.runId}
                  </span>
                  {node.budget !== null ? (
                    <span data-testid={`workflow-node-budget-${node.runId}`}>
                      {gt`Budget:`} {formatBudget(node.budget, gt)}
                    </span>
                  ) : null}
                  {node.correlationId !== null ? (
                    <span>
                      {gt`Correlation:`} {node.correlationId}
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {pilotWorkflows.length > 0 ? (
        <div data-testid="workflow-pilot-list" className="space-y-1.5 border-t border-border pt-2">
          <span className="text-2xs font-medium text-muted-foreground">
            {gt`Pilot workflow blueprints`}
          </span>
          <ul className="grid gap-1.5 sm:grid-cols-3">
            {pilotWorkflows.map((wf) => (
              <li
                key={`${wf.workflowName}@v${wf.version}`}
                data-testid={`pilot-workflow-${wf.workflowName}`}
                className="rounded border border-border bg-muted/20 p-2 text-2xs"
              >
                <div className="font-mono font-semibold text-foreground">
                  {`${wf.workflowName}@v${wf.version}`}
                </div>
                <div className="text-3xs text-muted-foreground">{wf.title}</div>
                <div className="mt-1 font-mono text-3xs text-muted-foreground">
                  {gt`${wf.calls.length} calls · ${wf.detachedTasks.length} detached`}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type {
  DetachedCancellationPolicy,
  FactoryWorkflowsCancelNodeInput,
  PilotWorkflowSummary,
  SlotHandoffMode,
  WorkflowBudget,
  WorkflowCompositionNode,
  WorkflowCompositionNodeStatus,
} from "@t3tools/contracts/factoryWorkflows";
import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { requestCost } from "../workspace/operationsModel";

type Translate = ReturnType<typeof useGT>;

export interface WorkflowCompositionTreeProps {
  readonly rootRunId: FactoryRunId | null;
  readonly canCancelRoot?: boolean;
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
    parts.push(`${budget.maxDurationMs / 1_000}s`);
  }
  if (budget.maxCostUsd !== undefined) {
    parts.push(requestCost.format(budget.maxCostUsd));
  }
  return parts.join(" · ") || gt`No limits set`;
}

const isActive = (node: WorkflowCompositionNode) =>
  node.status === "running" || node.status === "pending";

function orderBranches(root: FactoryRunId | null, nodes: ReadonlyArray<WorkflowCompositionNode>) {
  const children = new Map<FactoryRunId, WorkflowCompositionNode[]>();
  for (const node of nodes) {
    if (node.parentRunId === null) continue;
    const group = children.get(node.parentRunId) ?? [];
    group.push(node);
    children.set(node.parentRunId, group);
  }
  const rows: Array<{ node: WorkflowCompositionNode; depth: number; linked: boolean }> = [];
  const seen = new Set<FactoryRunId | null>([root]);
  const stack = (root === null ? [] : (children.get(root) ?? []))
    .map((node) => ({ node, depth: 0, linked: node.cancellationPolicy !== "independent" }))
    .reverse();
  while (stack.length) {
    const row = stack.pop()!;
    if (seen.has(row.node.runId)) continue;
    seen.add(row.node.runId);
    rows.push(row);
    const group = children.get(row.node.runId) ?? [];
    for (let i = group.length - 1; i >= 0; i--) {
      const node = group[i]!;
      stack.push({
        node,
        depth: row.depth + 1,
        linked: row.linked && node.cancellationPolicy !== "independent",
      });
    }
  }
  return { rows, children };
}

export function WorkflowCompositionTree(props: WorkflowCompositionTreeProps) {
  const gt = useGT();
  const { rootRunId, nodes, pilotWorkflows = [], onCancelNode } = props;
  const { rows, children } = orderBranches(rootRunId, nodes);
  const [review, setReview] = useState<{ id: FactoryRunId; snapshot: string } | null>(null);
  const [requested, setRequested] = useState<FactoryRunId | null>(null);
  const [failed, setFailed] = useState<FactoryRunId | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);

  if (rows.length !== nodes.length) {
    if (review) setReview(null);
    return (
      <p
        role="alert"
        className="text-xs"
      >{gt`Could not verify this project’s history. Try again.`}</p>
    );
  }

  const handleCancel = async (runId: FactoryRunId, reviewedDescendantIds: FactoryRunId[]) => {
    if (!onCancelNode || cancellingRunId !== null) return;
    setFailed(null);
    setCancellingRunId(runId);
    try {
      await onCancelNode({
        runId,
        reviewedDescendantIds,
        reason: TrimmedNonEmptyString.make("cancelled_from_ui"),
      });
      setRequested(runId);
      setReview(null);
    } catch {
      setFailed(runId);
    } finally {
      setCancellingRunId(null);
    }
  };

  const descendants = (id: FactoryRunId) => {
    const affected = new Set([id]);
    const activeChildren: FactoryRunId[] = [];
    for (const parent of affected) {
      for (const child of children.get(parent) ?? []) {
        if (child.cancellationPolicy === "independent" || affected.has(child.runId)) continue;
        affected.add(child.runId);
        if (isActive(child)) activeChildren.push(child.runId);
      }
    }
    const ids = [...affected].slice(1).sort();
    return { ids, activeChildren, snapshot: JSON.stringify([ids, activeChildren.sort()]) };
  };

  const canCancelRoot = props.canCancelRoot ?? rows.some((row) => row.linked && isActive(row.node));
  const reviewed = review && descendants(review.id);
  if (review) {
    const active =
      review.id === rootRunId
        ? canCancelRoot
        : rows.some(({ node }) => node.runId === review.id && isActive(node));
    if (!active || !onCancelNode || review.snapshot !== reviewed?.snapshot) setReview(null);
  }

  const cancelControl = (id: FactoryRunId, root: boolean) => {
    if (!onCancelNode) return null;
    const current = review?.id === id ? reviewed : null;
    const warning =
      failed === id ? (
        <p
          role="alert"
          className="text-destructive"
        >{gt`Cancellation unconfirmed. Check the latest run status and your permissions before retrying.`}</p>
      ) : null;
    if (!current)
      return (
        <>
          {warning}
          {requested === id ? (
            <span
              role="status"
              className="text-muted-foreground"
            >{gt`Check the refreshed run status to verify cancellation.`}</span>
          ) : null}
          <Button
            size="compact"
            variant="destructive-outline"
            disabled={cancellingRunId !== null}
            data-testid={root ? "workflow-cancel-root-button" : `workflow-cancel-node-${id}`}
            aria-label={root ? gt`Cancel root` : gt`Cancel run ${id}`}
            onClick={() => {
              setReview({ id, snapshot: descendants(id).snapshot });
              setRequested(null);
              setFailed(null);
            }}
          >
            {root ? gt`Cancel root` : gt`Cancel`}
          </Button>
        </>
      );
    const { activeChildren } = current;
    return (
      <div
        role="group"
        aria-label={gt`Review cancellation`}
        className="min-w-0 space-y-2 rounded-md border border-destructive/30 bg-background p-2 text-xs [overflow-wrap:anywhere]"
      >
        <p>{gt`Cancel ${id}?`}</p>
        <p className="text-muted-foreground">{gt`Active descendants to stop: ${activeChildren.length}. Independent branches keep running.`}</p>
        {activeChildren.length > 0 ? (
          <details>
            <summary className="cursor-pointer">{gt`Show affected run IDs`}</summary>
            <ul className="max-h-40 overflow-y-auto font-mono">
              {activeChildren.map((runId) => (
                <li key={runId}>{runId}</li>
              ))}
            </ul>
          </details>
        ) : null}
        {warning}
        <div className="flex flex-wrap gap-2">
          <Button
            size="compact"
            variant="outline"
            disabled={cancellingRunId !== null}
            onClick={() => {
              setReview(null);
              setFailed(null);
            }}
          >{gt`Keep running`}</Button>
          <Button
            size="compact"
            variant="destructive"
            disabled={cancellingRunId !== null}
            onClick={() => void handleCancel(id, current.ids)}
          >
            {cancellingRunId === id ? gt`Cancelling…` : gt`Confirm cancellation`}
          </Button>
        </div>
      </div>
    );
  };

  return (
    <section
      aria-label={gt`Composed workflow tree`}
      data-testid="workflow-composition-tree"
      className="min-w-0 space-y-3 [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">{gt`Workflow composition`}</span>
          <span
            data-testid="workflow-node-count"
            className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
          >
            {nodes.length}
          </span>
          <span className="text-muted-foreground">{gt`${nodes.filter(isActive).length} active`}</span>
        </div>

        {rootRunId !== null ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span
              data-testid="workflow-root-run-id"
              className="font-mono text-2xs text-muted-foreground"
            >
              {gt`Root:`} {rootRunId}
            </span>
            {canCancelRoot ? cancelControl(rootRunId, true) : null}
          </div>
        ) : null}
      </div>

      {nodes.length === 0 ? (
        <p data-testid="workflow-tree-empty" className="text-2xs text-muted-foreground">
          {gt`No child calls or detached tasks recorded for this run yet.`}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="workflow-node-list">
          {rows.map(({ node, depth }) => {
            const handoffText = slotHandoffLabel(node.slotHandoff, node.slotTransferred, gt);
            const isCancellable = isActive(node);
            return (
              <li
                key={node.edgeId}
                data-testid={`workflow-node-${node.runId}`}
                style={{ marginInlineStart: Math.min(depth, 4) * 12 }}
                className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span
                      data-testid={`workflow-node-kind-${node.runId}`}
                      className={`rounded border px-1.5 py-0.5 font-mono text-2xs font-medium ${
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
                      className={`rounded border px-1.5 py-0.5 font-mono text-2xs font-medium ${statusBadgeClass(node.status)}`}
                    >
                      {statusLabel(node.status, gt)}
                    </span>
                  </div>

                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {handoffText !== null ? (
                      <span
                        data-testid={`workflow-node-slot-${node.runId}`}
                        className="rounded border border-info/35 bg-info/10 px-1.5 py-0.5 text-2xs text-info"
                      >
                        {handoffText}
                      </span>
                    ) : null}

                    {node.cancellationPolicy !== null ? (
                      <span
                        data-testid={`workflow-node-policy-${node.runId}`}
                        className="rounded border border-border bg-background px-1.5 py-0.5 text-2xs text-muted-foreground"
                      >
                        {cancellationPolicyLabel(node.cancellationPolicy, gt)}
                      </span>
                    ) : null}

                    {isCancellable ? cancelControl(node.runId, false) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 font-mono text-2xs text-muted-foreground">
                  <span>
                    {gt`Run:`} {node.runId}
                  </span>
                  {node.parentRunId !== null && node.parentRunId !== rootRunId ? (
                    <span>
                      {gt`Parent:`} {node.parentRunId}
                    </span>
                  ) : null}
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
                <div className="text-2xs text-muted-foreground">{wf.title}</div>
                <div className="mt-1 font-mono text-2xs text-muted-foreground">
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

import {
  PositiveInt,
  TrimmedNonEmptyString,
  WorkflowNodeId,
  type DetachedCancellationPolicy,
  type FactoryProjectRole,
  type KnownWorkerCapability,
  type ManagedPromptTemplateId,
  type SlotHandoffMode,
  type SlotPoolKind,
  type StepBudgetSpec,
  type WorkflowGraphNode,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { TrustedActionNodeCard } from "./TrustedActionNodeCard";

const KNOWN_CAPABILITIES: ReadonlyArray<KnownWorkerCapability> = [
  "os.macos",
  "os.linux",
  "os.windows",
  "browser.chromium",
  "ios.simulator",
  "android.emulator",
  "node.build",
  "xcode.build",
  "capture.window",
];

const MANAGED_TEMPLATE_IDS: ReadonlyArray<ManagedPromptTemplateId> = [
  "refiner",
  "builder",
  "steering-classifier",
  "reviewer",
  "verifier",
  "planner",
];

const APPROVAL_ROLES: ReadonlyArray<FactoryProjectRole> = [
  "pm",
  "gate_approver",
  "workflow_admin",
  "operator",
  "owner",
];

export interface NodeInspectorDrawerProps {
  readonly node: WorkflowGraphNode | null;
  readonly isEntryNode: boolean;
  readonly allNodeIds: ReadonlyArray<WorkflowNodeId>;
  readonly canRemoveApprovalGate: boolean;
  readonly onUpdateNode: (
    nodeId: WorkflowNodeId,
    updater: (node: WorkflowGraphNode) => WorkflowGraphNode,
  ) => void;
  readonly onRemoveNode?: (nodeId: WorkflowNodeId) => void;
  readonly onSetEntryNode?: (nodeId: WorkflowNodeId) => void;
}

function parsePositiveInt(raw: string, fallback: number): number {
  const parsed = Math.floor(Number(raw));
  return PositiveInt.make(Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback);
}

function parseNonNegativeNumber(raw: string, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * D-4 / D-5 / D-6 Inspector drawer for all 8 declarative node kinds (`step`, `call`, `send_task`,
 * `branch`, bounded `fanout`/`join`, `approval_gate`, `trusted_action`), worker capabilities,
 * `StepBudgetSpec` limits, and approval-gate removal permission status.
 */
export function NodeInspectorDrawer(props: NodeInspectorDrawerProps) {
  const gt = useGT();
  const {
    node,
    isEntryNode,
    allNodeIds,
    canRemoveApprovalGate,
    onUpdateNode,
    onRemoveNode,
    onSetEntryNode,
  } = props;
  const [customCap, setCustomCap] = useState("");

  if (node === null) {
    return (
      <aside
        data-testid="node-inspector-empty"
        aria-label={gt`Node inspector`}
        className="rounded-md border border-border bg-muted/15 p-3 text-xs text-muted-foreground"
      >
        {gt`Select a node on the canvas to inspect its configuration, capabilities, and budgets.`}
      </aside>
    );
  }

  const updateCurrent = (updater: (current: WorkflowGraphNode) => WorkflowGraphNode) => {
    onUpdateNode(node.nodeId, updater);
  };

  const capabilities = node.requiredCapabilities ?? [];
  const toggleCapability = (capability: string) => {
    updateCurrent((current) => {
      const existing = current.requiredCapabilities ?? [];
      const next = existing.includes(capability)
        ? existing.filter((cap) => cap !== capability)
        : [...existing, TrimmedNonEmptyString.make(capability)];
      return {
        ...current,
        ...(next.length > 0 ? { requiredCapabilities: next } : { requiredCapabilities: undefined }),
      };
    });
  };

  const addCustomCapability = () => {
    const trimmed = customCap.trim();
    if (trimmed.length === 0) return;
    if (!capabilities.includes(trimmed)) {
      toggleCapability(trimmed);
    }
    setCustomCap("");
  };

  const updateBudget = (patch: Partial<StepBudgetSpec>) => {
    updateCurrent((current) => {
      const base: StepBudgetSpec = current.budget ?? {
        maxTurns: PositiveInt.make(8),
        maxDurationMs: PositiveInt.make(120_000),
        maxCostUsd: 1.0,
      };
      return {
        ...current,
        budget: {
          maxTurns: patch.maxTurns ?? base.maxTurns,
          maxDurationMs: patch.maxDurationMs ?? base.maxDurationMs,
          maxCostUsd: patch.maxCostUsd ?? base.maxCostUsd,
        },
      };
    });
  };

  const clearBudget = () => {
    updateCurrent((current) => {
      const next = { ...current };
      delete next.budget;
      return next;
    });
  };

  const extensionKeyCount = node.extensions ? Object.keys(node.extensions).length : 0;
  const isLockedTrustedAction = node.kind === "trusted_action";
  const removalBlockedByGatePermission = node.kind === "approval_gate" && !canRemoveApprovalGate;

  return (
    <aside
      data-testid="node-inspector-drawer"
      data-node-id={node.nodeId}
      data-node-kind={node.kind}
      aria-label={gt`Node inspector`}
      className="space-y-3 rounded-md border border-border bg-background p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5">
            <span className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-3xs font-semibold uppercase text-foreground">
              {node.kind}
            </span>
            <span
              data-testid="inspector-immutable-node-id"
              className="font-mono text-3xs text-muted-foreground"
            >
              {node.nodeId}
            </span>
          </div>
          {isEntryNode ? (
            <span className="inline-block rounded border border-info/35 bg-info/10 px-1.5 py-0.5 font-mono text-3xs text-info">
              {gt`Entry node`}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5">
          {!isEntryNode && onSetEntryNode ? (
            <button
              type="button"
              data-testid="inspector-set-entry-button"
              onClick={() => onSetEntryNode(node.nodeId)}
              className="rounded border border-border bg-muted/40 px-2 py-0.5 text-3xs text-foreground hover:bg-muted"
            >
              {gt`Set entry`}
            </button>
          ) : null}
          {onRemoveNode ? (
            <button
              type="button"
              data-testid="inspector-remove-node-button"
              disabled={isEntryNode || removalBlockedByGatePermission}
              aria-label={
                removalBlockedByGatePermission
                  ? gt`Remove node (requires remove_approval_gate permission)`
                  : isEntryNode
                    ? gt`Remove node (reassign entry node first)`
                    : gt`Remove node`
              }
              onClick={() => onRemoveNode(node.nodeId)}
              className="rounded border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-3xs font-medium text-destructive hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {gt`Remove`}
            </button>
          ) : null}
        </div>
      </div>

      {isLockedTrustedAction ? (
        <TrustedActionNodeCard node={node} variant="inspector" />
      ) : (
        <div className="space-y-2">
          <label className="block space-y-1">
            <span className="text-3xs font-medium text-muted-foreground">{gt`Label`}</span>
            <input
              type="text"
              data-testid="inspector-label-input"
              value={node.label}
              onChange={(event) => {
                const value = event.target.value.trim();
                if (value.length > 0) {
                  updateCurrent((current) => ({
                    ...current,
                    label: TrimmedNonEmptyString.make(value),
                  }));
                }
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-3xs font-medium text-muted-foreground">{gt`Description`}</span>
            <input
              type="text"
              data-testid="inspector-description-input"
              value={node.description ?? ""}
              onChange={(event) => {
                const value = event.target.value;
                updateCurrent((current) => ({
                  ...current,
                  ...(value.length > 0 ? { description: value } : { description: undefined }),
                }));
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
            />
          </label>
        </div>
      )}

      {/* Kind-specific sections */}
      {node.kind === "step" ? (
        <div data-testid="inspector-kind-step" className="space-y-2 border-t border-border pt-2">
          <div className="font-semibold text-foreground">{gt`Step settings`}</div>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Prompt template`}</span>
            <select
              data-testid="inspector-step-template-select"
              value={node.templateId ?? ""}
              onChange={(event) => {
                const raw = event.target.value;
                updateCurrent((current) =>
                  current.kind === "step"
                    ? {
                        ...current,
                        ...(raw.length > 0
                          ? { templateId: raw as ManagedPromptTemplateId }
                          : { templateId: undefined }),
                      }
                    : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              <option value="">{gt`None (custom step)`}</option>
              {MANAGED_TEMPLATE_IDS.map((tpl) => (
                <option key={tpl} value={tpl}>
                  {tpl}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Agent role`}</span>
            <input
              type="text"
              data-testid="inspector-step-role-input"
              value={node.role ?? ""}
              onChange={(event) => {
                const trimmed = event.target.value.trim();
                updateCurrent((current) =>
                  current.kind === "step"
                    ? {
                        ...current,
                        ...(trimmed.length > 0
                          ? { role: TrimmedNonEmptyString.make(trimmed) }
                          : { role: undefined }),
                      }
                    : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
            />
          </label>
        </div>
      ) : null}

      {node.kind === "call" ? (
        <div data-testid="inspector-kind-call" className="space-y-2 border-t border-border pt-2">
          <div className="font-semibold text-foreground">{gt`Version-pinned child Call`}</div>
          <div className="grid grid-cols-3 gap-1.5">
            <label className="col-span-2 block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Workflow name`}</span>
              <input
                type="text"
                data-testid="inspector-call-workflow-input"
                value={node.callTarget.workflowName}
                onChange={(event) => {
                  const trimmed = event.target.value.trim();
                  if (trimmed.length === 0) return;
                  updateCurrent((current) =>
                    current.kind === "call"
                      ? {
                          ...current,
                          callTarget: {
                            ...current.callTarget,
                            workflowName: TrimmedNonEmptyString.make(trimmed),
                          },
                        }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Version`}</span>
              <input
                type="number"
                min={1}
                data-testid="inspector-call-version-input"
                value={node.callTarget.version}
                onChange={(event) => {
                  const version = parsePositiveInt(event.target.value, node.callTarget.version);
                  updateCurrent((current) =>
                    current.kind === "call"
                      ? {
                          ...current,
                          callTarget: { ...current.callTarget, version },
                        }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Timeout (ms)`}</span>
              <input
                type="number"
                min={1000}
                data-testid="inspector-call-timeout-input"
                value={node.timeoutMs}
                onChange={(event) => {
                  const timeoutMs = parsePositiveInt(event.target.value, node.timeoutMs);
                  updateCurrent((current) =>
                    current.kind === "call" ? { ...current, timeoutMs } : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Slot handoff`}</span>
              <select
                data-testid="inspector-call-handoff-select"
                value={node.slotHandoff}
                onChange={(event) => {
                  const slotHandoff = event.target.value as SlotHandoffMode;
                  updateCurrent((current) =>
                    current.kind === "call" ? { ...current, slotHandoff } : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
              >
                <option value="none">{gt`none`}</option>
                <option value="release_before_call">{gt`release_before_call`}</option>
                <option value="transfer_to_child">{gt`transfer_to_child`}</option>
              </select>
            </label>
          </div>
          <label className="flex items-center gap-2 text-2xs text-foreground">
            <input
              type="checkbox"
              data-testid="inspector-call-interactive-checkbox"
              checked={node.childRequiresInteractiveSlot ?? false}
              onChange={(event) => {
                const checked = event.target.checked;
                updateCurrent((current) =>
                  current.kind === "call"
                    ? { ...current, childRequiresInteractiveSlot: checked }
                    : current,
                );
              }}
            />
            <span>{gt`Child requires interactive slot`}</span>
          </label>
        </div>
      ) : null}

      {node.kind === "send_task" ? (
        <div
          data-testid="inspector-kind-send-task"
          className="space-y-2 border-t border-border pt-2"
        >
          <div className="font-semibold text-foreground">{gt`Detached Send Task`}</div>
          <div className="grid grid-cols-3 gap-1.5">
            <label className="col-span-2 block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Target workflow`}</span>
              <input
                type="text"
                data-testid="inspector-send-task-workflow-input"
                value={node.taskTarget.workflowName}
                onChange={(event) => {
                  const trimmed = event.target.value.trim();
                  if (trimmed.length === 0) return;
                  updateCurrent((current) =>
                    current.kind === "send_task"
                      ? {
                          ...current,
                          taskTarget: {
                            ...current.taskTarget,
                            workflowName: TrimmedNonEmptyString.make(trimmed),
                          },
                        }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Version`}</span>
              <input
                type="number"
                min={1}
                value={node.taskTarget.version}
                onChange={(event) => {
                  const version = parsePositiveInt(event.target.value, node.taskTarget.version);
                  updateCurrent((current) =>
                    current.kind === "send_task"
                      ? { ...current, taskTarget: { ...current.taskTarget, version } }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Cancellation policy`}</span>
            <select
              data-testid="inspector-send-task-policy-select"
              value={node.cancellationPolicy}
              onChange={(event) => {
                const cancellationPolicy = event.target.value as DetachedCancellationPolicy;
                updateCurrent((current) =>
                  current.kind === "send_task" ? { ...current, cancellationPolicy } : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
            >
              <option value="independent">{gt`independent`}</option>
              <option value="cancel_with_parent">{gt`cancel_with_parent`}</option>
            </select>
          </label>
          <div className="grid grid-cols-3 gap-1.5">
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Task turns`}</span>
              <input
                type="number"
                min={1}
                value={node.taskBudget.maxTurns ?? 6}
                onChange={(event) => {
                  const maxTurns = parsePositiveInt(
                    event.target.value,
                    node.taskBudget.maxTurns ?? 6,
                  );
                  updateCurrent((current) =>
                    current.kind === "send_task"
                      ? { ...current, taskBudget: { ...current.taskBudget, maxTurns } }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Task ms`}</span>
              <input
                type="number"
                min={1000}
                value={node.taskBudget.maxDurationMs ?? 60_000}
                onChange={(event) => {
                  const maxDurationMs = parsePositiveInt(
                    event.target.value,
                    node.taskBudget.maxDurationMs ?? 60_000,
                  );
                  updateCurrent((current) =>
                    current.kind === "send_task"
                      ? { ...current, taskBudget: { ...current.taskBudget, maxDurationMs } }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Task USD`}</span>
              <input
                type="number"
                min={0}
                step="0.25"
                value={node.taskBudget.maxCostUsd ?? 1.0}
                onChange={(event) => {
                  const maxCostUsd = parseNonNegativeNumber(
                    event.target.value,
                    node.taskBudget.maxCostUsd ?? 1.0,
                  );
                  updateCurrent((current) =>
                    current.kind === "send_task"
                      ? { ...current, taskBudget: { ...current.taskBudget, maxCostUsd } }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
          </div>
        </div>
      ) : null}

      {node.kind === "branch" ? (
        <div data-testid="inspector-kind-branch" className="space-y-2 border-t border-border pt-2">
          <div className="font-semibold text-foreground">{gt`Branch condition`}</div>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Condition expression`}</span>
            <input
              type="text"
              data-testid="inspector-branch-condition-input"
              value={node.conditionExpr}
              onChange={(event) => {
                const trimmed = event.target.value.trim();
                if (trimmed.length === 0) return;
                updateCurrent((current) =>
                  current.kind === "branch"
                    ? { ...current, conditionExpr: TrimmedNonEmptyString.make(trimmed) }
                    : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Default target`}</span>
            <select
              value={node.defaultEdgeTarget ?? ""}
              onChange={(event) => {
                const target = event.target.value;
                updateCurrent((current) =>
                  current.kind === "branch"
                    ? {
                        ...current,
                        ...(target.length > 0
                          ? { defaultEdgeTarget: WorkflowNodeId.make(target) }
                          : { defaultEdgeTarget: undefined }),
                      }
                    : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
            >
              <option value="">{gt`None`}</option>
              {allNodeIds
                .filter((id) => id !== node.nodeId)
                .map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
            </select>
          </label>
        </div>
      ) : null}

      {node.kind === "fanout" ? (
        <div data-testid="inspector-kind-fanout" className="space-y-2 border-t border-border pt-2">
          <div className="font-semibold text-foreground">{gt`Bounded fan-out (D-5)`}</div>
          <div className="grid grid-cols-2 gap-1.5">
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Max branches`}</span>
              <input
                type="number"
                min={1}
                data-testid="inspector-fanout-max-branches"
                value={node.fanOutBounds.maxBranches}
                onChange={(event) => {
                  const maxBranches = parsePositiveInt(
                    event.target.value,
                    node.fanOutBounds.maxBranches,
                  );
                  updateCurrent((current) =>
                    current.kind === "fanout"
                      ? { ...current, fanOutBounds: { ...current.fanOutBounds, maxBranches } }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-3xs text-muted-foreground">{gt`Max concurrency`}</span>
              <input
                type="number"
                min={1}
                data-testid="inspector-fanout-max-concurrency"
                value={node.fanOutBounds.maxConcurrency}
                onChange={(event) => {
                  const maxConcurrency = parsePositiveInt(
                    event.target.value,
                    node.fanOutBounds.maxConcurrency,
                  );
                  updateCurrent((current) =>
                    current.kind === "fanout"
                      ? { ...current, fanOutBounds: { ...current.fanOutBounds, maxConcurrency } }
                      : current,
                  );
                }}
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
              />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Matching join node`}</span>
            <select
              data-testid="inspector-fanout-join-select"
              value={node.fanOutBounds.joinNodeId}
              onChange={(event) => {
                const joinNodeId = WorkflowNodeId.make(event.target.value);
                updateCurrent((current) =>
                  current.kind === "fanout"
                    ? { ...current, fanOutBounds: { ...current.fanOutBounds, joinNodeId } }
                    : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
            >
              {allNodeIds
                .filter((id) => id !== node.nodeId)
                .map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
            </select>
          </label>
        </div>
      ) : null}

      {node.kind === "join" ? (
        <div data-testid="inspector-kind-join" className="space-y-2 border-t border-border pt-2">
          <div className="font-semibold text-foreground">{gt`Join barrier`}</div>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Matching fan-out node`}</span>
            <select
              data-testid="inspector-join-fanout-select"
              value={node.fanOutNodeId}
              onChange={(event) => {
                const fanOutNodeId = WorkflowNodeId.make(event.target.value);
                updateCurrent((current) =>
                  current.kind === "join" ? { ...current, fanOutNodeId } : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
            >
              {allNodeIds
                .filter((id) => id !== node.nodeId)
                .map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Join policy`}</span>
            <select
              data-testid="inspector-join-policy-select"
              value={node.joinPolicy ?? "all"}
              onChange={(event) => {
                const joinPolicy = event.target.value as "all" | "fail_fast";
                updateCurrent((current) =>
                  current.kind === "join" ? { ...current, joinPolicy } : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
            >
              <option value="all">{gt`all`}</option>
              <option value="fail_fast">{gt`fail_fast`}</option>
            </select>
          </label>
        </div>
      ) : null}

      {node.kind === "approval_gate" ? (
        <div
          data-testid="inspector-kind-approval-gate"
          className="space-y-2 border-t border-border pt-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="font-semibold text-foreground">{gt`Approval gate (D-6)`}</span>
            <span
              data-testid="inspector-approval-gate-permission"
              className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${
                canRemoveApprovalGate
                  ? "border-success/40 bg-success/12 text-success"
                  : "border-warning/40 bg-warning-surface text-warning-foreground"
              }`}
            >
              {canRemoveApprovalGate
                ? gt`remove_approval_gate: granted`
                : gt`remove_approval_gate: required (protected)`}
            </span>
          </div>

          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Gate ID`}</span>
            <input
              type="text"
              data-testid="inspector-gate-id-input"
              value={node.approvalGate.gateId}
              onChange={(event) => {
                const trimmed = event.target.value.trim();
                if (trimmed.length === 0) return;
                updateCurrent((current) =>
                  current.kind === "approval_gate"
                    ? {
                        ...current,
                        approvalGate: {
                          ...current.approvalGate,
                          gateId: TrimmedNonEmptyString.make(trimmed),
                        },
                      }
                    : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Required approver role`}</span>
            <select
              data-testid="inspector-gate-role-select"
              value={node.approvalGate.requiredRole}
              onChange={(event) => {
                const requiredRole = event.target.value as FactoryProjectRole;
                updateCurrent((current) =>
                  current.kind === "approval_gate"
                    ? { ...current, approvalGate: { ...current.approvalGate, requiredRole } }
                    : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
            >
              {APPROVAL_ROLES.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Prompt title`}</span>
            <input
              type="text"
              data-testid="inspector-gate-title-input"
              value={node.approvalGate.promptTitle}
              onChange={(event) => {
                const trimmed = event.target.value.trim();
                if (trimmed.length === 0) return;
                updateCurrent((current) =>
                  current.kind === "approval_gate"
                    ? {
                        ...current,
                        approvalGate: {
                          ...current.approvalGate,
                          promptTitle: TrimmedNonEmptyString.make(trimmed),
                        },
                      }
                    : current,
                );
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
            />
          </label>
        </div>
      ) : null}

      {/* Capabilities & Slot Pool (for all non-trusted-action nodes) */}
      {!isLockedTrustedAction ? (
        <div data-testid="inspector-capabilities" className="space-y-2 border-t border-border pt-2">
          <div className="font-semibold text-foreground">{gt`Worker capabilities & pool`}</div>
          <label className="block space-y-1">
            <span className="text-3xs text-muted-foreground">{gt`Slot pool`}</span>
            <select
              data-testid="inspector-pool-select"
              value={node.requiredPool ?? ""}
              onChange={(event) => {
                const raw = event.target.value;
                updateCurrent((current) => ({
                  ...current,
                  ...(raw.length > 0
                    ? { requiredPool: raw as SlotPoolKind }
                    : { requiredPool: undefined }),
                }));
              }}
              className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
            >
              <option value="">{gt`Default pool`}</option>
              <option value="interactive">{gt`interactive`}</option>
              <option value="headless">{gt`headless`}</option>
            </select>
          </label>

          <div className="flex flex-wrap gap-1">
            {KNOWN_CAPABILITIES.map((cap) => {
              const active = capabilities.includes(cap);
              return (
                <button
                  key={cap}
                  type="button"
                  data-testid={`inspector-cap-${cap}`}
                  onClick={() => toggleCapability(cap)}
                  className={`rounded border px-1.5 py-0.5 font-mono text-3xs ${
                    active
                      ? "border-info/50 bg-info/15 text-info"
                      : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40"
                  }`}
                >
                  {cap}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1">
            <input
              type="text"
              data-testid="inspector-custom-cap-input"
              placeholder={gt`Add custom capability`}
              value={customCap}
              onChange={(event) => setCustomCap(event.target.value)}
              className="flex-1 rounded border border-border bg-background px-2 py-0.5 font-mono text-3xs"
            />
            <button
              type="button"
              data-testid="inspector-custom-cap-add"
              onClick={addCustomCapability}
              className="rounded border border-border bg-muted px-2 py-0.5 text-3xs text-foreground hover:bg-muted/80"
            >
              {gt`Add`}
            </button>
          </div>
        </div>
      ) : null}

      {/* StepBudgetSpec (D-6) */}
      {!isLockedTrustedAction ? (
        <div
          data-testid="inspector-budget-section"
          className="space-y-2 border-t border-border pt-2"
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-foreground">{gt`Step budget (D-6)`}</span>
            {node.budget ? (
              <button
                type="button"
                data-testid="inspector-budget-clear"
                onClick={clearBudget}
                className="text-3xs text-muted-foreground underline hover:text-foreground"
              >
                {gt`Clear`}
              </button>
            ) : (
              <button
                type="button"
                data-testid="inspector-budget-enable"
                onClick={() => updateBudget({})}
                className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-3xs text-foreground hover:bg-muted"
              >
                {gt`Add budget`}
              </button>
            )}
          </div>

          {node.budget ? (
            <div className="grid grid-cols-3 gap-1.5">
              <label className="block space-y-1">
                <span className="text-3xs text-muted-foreground">{gt`Max turns`}</span>
                <input
                  type="number"
                  min={1}
                  data-testid="inspector-budget-turns"
                  value={node.budget.maxTurns}
                  onChange={(event) =>
                    updateBudget({
                      maxTurns: parsePositiveInt(event.target.value, node.budget?.maxTurns ?? 8),
                    })
                  }
                  className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-3xs text-muted-foreground">{gt`Max ms`}</span>
                <input
                  type="number"
                  min={1000}
                  data-testid="inspector-budget-duration"
                  value={node.budget.maxDurationMs}
                  onChange={(event) =>
                    updateBudget({
                      maxDurationMs: parsePositiveInt(
                        event.target.value,
                        node.budget?.maxDurationMs ?? 120_000,
                      ),
                    })
                  }
                  className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-3xs text-muted-foreground">{gt`Max USD`}</span>
                <input
                  type="number"
                  min={0}
                  step="0.25"
                  data-testid="inspector-budget-cost"
                  value={node.budget.maxCostUsd}
                  onChange={(event) =>
                    updateBudget({
                      maxCostUsd: parseNonNegativeNumber(
                        event.target.value,
                        node.budget?.maxCostUsd ?? 1.0,
                      ),
                    })
                  }
                  className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs"
                />
              </label>
            </div>
          ) : (
            <p className="text-3xs text-muted-foreground">
              {gt`No per-step budget cap configured.`}
            </p>
          )}
        </div>
      ) : null}

      {/* Lossless extensions indicator */}
      {extensionKeyCount > 0 ? (
        <div
          data-testid="inspector-extensions-badge"
          className="rounded border border-border bg-muted/20 p-2 font-mono text-3xs text-muted-foreground"
        >
          {gt`Preserved extensions (${extensionKeyCount}):`}{" "}
          {Object.keys(node.extensions ?? {}).join(", ")}
        </div>
      ) : null}
    </aside>
  );
}

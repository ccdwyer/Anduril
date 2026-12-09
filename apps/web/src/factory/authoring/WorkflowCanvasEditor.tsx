import {
  PositiveInt,
  TrimmedNonEmptyString,
  WorkflowNodeId,
  type DryRunReport,
  type FactoryTemplatesCreateVersionInput,
  type ManagedPromptTemplateId,
  type PromptTemplateVersionRecord,
  type TrustedActionDescriptor,
  type WorkflowDefinitionV1,
  type WorkflowDraftConflict,
  type WorkflowExportFormat,
  type WorkflowGraphNode,
  type WorkflowNodeKind,
  type WorkflowValidationResult,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { DraftConflictModal } from "./DraftConflictModal";
import {
  addCanvasEdge,
  addCanvasNode,
  formatDefinitionExport,
  loadDefinitionToCanvas,
  removeCanvasEdge,
  removeCanvasNode,
  serializeCanvasToDefinition,
  updateCanvasNode,
  updateCanvasNodePosition,
  type CanvasWorkflowModel,
} from "./GraphSerializer";
import { NodeInspectorDrawer } from "./NodeInspectorDrawer";
import { PromptTemplateEditor } from "./PromptTemplateEditor";
import { TrustedActionNodeCard } from "./TrustedActionNodeCard";
import { VersionPublishBar } from "./VersionPublishBar";

const PALETTE_NODE_KINDS: ReadonlyArray<Exclude<WorkflowNodeKind, "trusted_action">> = [
  "step",
  "call",
  "send_task",
  "branch",
  "fanout",
  "join",
  "approval_gate",
];

const NODE_CARD_WIDTH = 216;
const NODE_CARD_HEIGHT = 96;

export interface SaveOrPublishOutcome {
  readonly conflict?: WorkflowDraftConflict;
  readonly draftRevision?: number;
  readonly activeVersion?: number;
}

export interface WorkflowCanvasEditorProps {
  readonly definition: WorkflowDefinitionV1;
  readonly activeVersion?: number | null;
  readonly baseVersion?: number;
  readonly draftRevision?: number;
  readonly publishedVersions?: ReadonlyArray<number>;
  readonly trustedActions?: ReadonlyArray<TrustedActionDescriptor>;
  readonly templates?: ReadonlyArray<PromptTemplateVersionRecord>;
  readonly canRemoveApprovalGate?: boolean;
  readonly conflict?: WorkflowDraftConflict | null;
  readonly onSaveDraft?: (
    definition: WorkflowDefinitionV1,
  ) => void | SaveOrPublishOutcome | Promise<void | SaveOrPublishOutcome>;
  readonly onValidate?: (
    definition: WorkflowDefinitionV1,
  ) =>
    | void
    | WorkflowValidationResult
    | undefined
    | Promise<void | WorkflowValidationResult | undefined>;
  readonly onDryRun?: (
    definition: WorkflowDefinitionV1,
  ) => void | DryRunReport | undefined | Promise<void | DryRunReport | undefined>;
  readonly onPublish?: (
    definition: WorkflowDefinitionV1,
  ) => void | SaveOrPublishOutcome | Promise<void | SaveOrPublishOutcome>;
  readonly onRollback?: (targetVersion: number, reason: string) => void | Promise<void>;
  readonly onExport?: (
    definition: WorkflowDefinitionV1,
    format: WorkflowExportFormat,
  ) => void | string | undefined | Promise<void | string | undefined>;
  readonly onCreateTemplateVersion?: (
    input: FactoryTemplatesCreateVersionInput,
  ) => void | Promise<PromptTemplateVersionRecord | undefined>;
  readonly onReloadLatest?: () => void | Promise<void>;
  readonly onDismissConflict?: () => void;
}

function createPaletteNode(
  kind: Exclude<WorkflowNodeKind, "trusted_action">,
  nodeId: WorkflowNodeId,
  existingNodeIds: ReadonlyArray<WorkflowNodeId>,
): WorkflowGraphNode {
  const fallbackRef = existingNodeIds[0] ?? nodeId;
  switch (kind) {
    case "step":
      return {
        nodeId,
        kind: "step",
        label: TrimmedNonEmptyString.make(`Step ${nodeId}`),
        templateId: "builder",
      };
    case "call":
      return {
        nodeId,
        kind: "call",
        label: TrimmedNonEmptyString.make(`Call ${nodeId}`),
        callTarget: {
          workflowName: TrimmedNonEmptyString.make("factory.validation.verify-preview"),
          version: PositiveInt.make(1),
        },
        timeoutMs: PositiveInt.make(120_000),
        slotHandoff: "transfer_to_child",
        childRequiresInteractiveSlot: true,
      };
    case "send_task":
      return {
        nodeId,
        kind: "send_task",
        label: TrimmedNonEmptyString.make(`Send Task ${nodeId}`),
        taskTarget: {
          workflowName: TrimmedNonEmptyString.make("factory.release.publish-notes"),
          version: PositiveInt.make(1),
        },
        cancellationPolicy: "independent",
        taskBudget: {
          maxTurns: PositiveInt.make(6),
          maxDurationMs: PositiveInt.make(60_000),
          maxCostUsd: 1.0,
        },
      };
    case "branch":
      return {
        nodeId,
        kind: "branch",
        label: TrimmedNonEmptyString.make(`Branch ${nodeId}`),
        conditionExpr: TrimmedNonEmptyString.make("verdict == 'pass'"),
      };
    case "fanout":
      return {
        nodeId,
        kind: "fanout",
        label: TrimmedNonEmptyString.make(`Fan-Out ${nodeId}`),
        fanOutBounds: {
          maxBranches: PositiveInt.make(4),
          maxConcurrency: PositiveInt.make(2),
          joinNodeId: fallbackRef,
        },
      };
    case "join":
      return {
        nodeId,
        kind: "join",
        label: TrimmedNonEmptyString.make(`Join ${nodeId}`),
        fanOutNodeId: fallbackRef,
        joinPolicy: "all",
      };
    case "approval_gate":
      return {
        nodeId,
        kind: "approval_gate",
        label: TrimmedNonEmptyString.make(`Approval Gate ${nodeId}`),
        approvalGate: {
          gateId: TrimmedNonEmptyString.make(`gate:${nodeId}`),
          requiredRole: "gate_approver",
          promptTitle: TrimmedNonEmptyString.make("Approve workflow progression"),
          removableOnlyWithPermission: "remove_approval_gate",
        },
      };
  }
}

function kindBadgeStyle(kind: WorkflowNodeKind): string {
  switch (kind) {
    case "step":
      return "border-border bg-muted text-foreground";
    case "call":
      return "border-info/40 bg-info/10 text-info";
    case "send_task":
      return "border-success/40 bg-success/10 text-success";
    case "branch":
    case "fanout":
    case "join":
      return "border-border bg-background text-muted-foreground";
    case "approval_gate":
      return "border-destructive/40 bg-destructive/10 text-destructive";
    case "trusted_action":
      return "border-warning/40 bg-warning-surface text-warning-foreground";
  }
}

/**
 * D-3..D-10 Interactive Lossless Workflow Canvas Editor.
 * Combines the node palette (all 8 node kinds + registered opaque trusted actions), interactive
 * SVG edge + positioned node layout, `NodeInspectorDrawer`, `VersionPublishBar`,
 * `DraftConflictModal`, and `PromptTemplateEditor`.
 */
export function WorkflowCanvasEditor(props: WorkflowCanvasEditorProps) {
  const gt = useGT();
  const {
    definition,
    activeVersion = definition.version,
    baseVersion = definition.version,
    draftRevision,
    publishedVersions = [definition.version],
    trustedActions = [],
    templates = [],
    canRemoveApprovalGate = false,
    conflict: controlledConflict = null,
    onSaveDraft,
    onValidate,
    onDryRun,
    onPublish,
    onRollback,
    onExport,
    onCreateTemplateVersion,
    onReloadLatest,
    onDismissConflict,
  } = props;

  const [model, setModel] = useState<CanvasWorkflowModel>(() => loadDefinitionToCanvas(definition));
  const [selectedNodeId, setSelectedNodeId] = useState<WorkflowNodeId | null>(
    definition.entryNodeId,
  );
  const [activeTab, setActiveTab] = useState<"canvas" | "templates">("canvas");
  const [dirty, setDirty] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [validationResult, setValidationResult] = useState<WorkflowValidationResult | null>(null);
  const [dryRunReport, setDryRunReport] = useState<DryRunReport | null>(null);
  const [exportedPreview, setExportedPreview] = useState<{
    readonly format: WorkflowExportFormat;
    readonly content: string;
  } | null>(null);
  const [internalConflict, setInternalConflict] = useState<WorkflowDraftConflict | null>(null);
  const [canvasNotice, setCanvasNotice] = useState<string | null>(null);
  const [selectedTrustedActionId, setSelectedTrustedActionId] = useState<string>(
    trustedActions[0]?.actionId ?? "",
  );
  const [edgeFromId, setEdgeFromId] = useState<string>(definition.entryNodeId);
  const [edgeToId, setEdgeToId] = useState<string>(
    definition.nodes[1]?.nodeId ?? definition.entryNodeId,
  );

  const activeConflict = controlledConflict ?? internalConflict;
  const allNodeIds = model.nodes.map((entry) => entry.nodeId);
  const selectedCanvasNode = model.nodes.find((entry) => entry.nodeId === selectedNodeId) ?? null;

  const mutateModel = (updater: (current: CanvasWorkflowModel) => CanvasWorkflowModel) => {
    try {
      setModel((current) => updater(current));
      setDirty(true);
      setCanvasNotice(null);
    } catch (error) {
      setCanvasNotice(error instanceof Error ? error.message : String(error));
    }
  };

  const generateUniqueNodeId = (prefix: string): WorkflowNodeId => {
    const existing = new Set<string>(model.nodes.map((entry) => entry.nodeId));
    let seq = model.nodes.length + 1;
    let candidate = `${prefix}-${seq}`;
    while (existing.has(candidate)) {
      seq += 1;
      candidate = `${prefix}-${seq}`;
    }
    return WorkflowNodeId.make(candidate);
  };

  const handleAddPaletteNode = (kind: Exclude<WorkflowNodeKind, "trusted_action">) => {
    const nodeId = generateUniqueNodeId(kind);
    const node = createPaletteNode(kind, nodeId, allNodeIds);
    const position = {
      x: 60 + (model.nodes.length % 3) * 240,
      y: 60 + Math.floor(model.nodes.length / 3) * 140,
    };
    mutateModel((current) => addCanvasNode(current, node, position));
    setSelectedNodeId(nodeId);
  };

  const handleAddTrustedActionNode = () => {
    const descriptor =
      trustedActions.find((action) => action.actionId === selectedTrustedActionId) ??
      trustedActions[0];
    if (!descriptor) return;
    const nodeId = generateUniqueNodeId("trusted");
    const node: WorkflowGraphNode = {
      nodeId,
      kind: "trusted_action",
      label: descriptor.displayLabel,
      trustedAction: {
        actionId: descriptor.actionId,
        version: descriptor.version,
        contentSha256: descriptor.contentSha256,
        displayLabel: descriptor.displayLabel,
        editable: false,
      },
    };
    const position = {
      x: 60 + (model.nodes.length % 3) * 240,
      y: 60 + Math.floor(model.nodes.length / 3) * 140,
    };
    mutateModel((current) => addCanvasNode(current, node, position));
    setSelectedNodeId(nodeId);
  };

  const handleAddEdge = () => {
    if (!edgeFromId || !edgeToId || edgeFromId === edgeToId) return;
    const edgeId = TrimmedNonEmptyString.make(
      `edge:${edgeFromId}->${edgeToId}:${model.edges.length + 1}`,
    );
    mutateModel((current) =>
      addCanvasEdge(current, {
        edgeId,
        fromNodeId: WorkflowNodeId.make(edgeFromId),
        toNodeId: WorkflowNodeId.make(edgeToId),
      }),
    );
  };

  const handlePinTemplateVersion = (templateId: ManagedPromptTemplateId, version: number) => {
    mutateModel((current) => ({
      ...current,
      pinnedTemplates: {
        ...current.pinnedTemplates,
        [templateId]: PositiveInt.make(version),
      },
    }));
  };

  const handleSaveDraft = async () => {
    if (!onSaveDraft) return;
    setBusyAction("save");
    try {
      const serialized = serializeCanvasToDefinition(model);
      const outcome = await onSaveDraft(serialized);
      if (outcome && outcome.conflict) {
        setInternalConflict(outcome.conflict);
      } else {
        setInternalConflict(null);
        setDirty(false);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleValidate = async () => {
    if (!onValidate) return;
    setBusyAction("validate");
    try {
      const serialized = serializeCanvasToDefinition(model);
      const result = await onValidate(serialized);
      if (result) {
        setValidationResult(result);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleDryRun = async () => {
    if (!onDryRun) return;
    setBusyAction("dry_run");
    try {
      const serialized = serializeCanvasToDefinition(model);
      const report = await onDryRun(serialized);
      if (report) {
        setDryRunReport(report);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handlePublish = async () => {
    if (!onPublish) return;
    setBusyAction("publish");
    try {
      const serialized = serializeCanvasToDefinition(model);
      const outcome = await onPublish(serialized);
      if (outcome && outcome.conflict) {
        setInternalConflict(outcome.conflict);
      } else {
        setInternalConflict(null);
        setDirty(false);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRollback = async (targetVersion: number, reason: string) => {
    if (!onRollback) return;
    setBusyAction("rollback");
    try {
      await onRollback(PositiveInt.make(targetVersion), TrimmedNonEmptyString.make(reason));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExport = async (format: WorkflowExportFormat) => {
    setBusyAction("export");
    try {
      const serialized = serializeCanvasToDefinition(model);
      const remoteContent = onExport ? await onExport(serialized, format) : undefined;
      const content =
        typeof remoteContent === "string"
          ? remoteContent
          : formatDefinitionExport(serialized, format);
      setExportedPreview({ format, content });
    } finally {
      setBusyAction(null);
    }
  };

  const stageWidth = Math.max(
    720,
    ...model.nodes.map((entry) => entry.position.x + NODE_CARD_WIDTH + 60),
  );
  const stageHeight = Math.max(
    320,
    ...model.nodes.map((entry) => entry.position.y + NODE_CARD_HEIGHT + 80),
  );
  const nodePositions = new Map(model.nodes.map((entry) => [entry.nodeId, entry.position]));

  return (
    <section
      data-testid="workflow-canvas-editor"
      aria-label={gt`Declarative workflow canvas editor`}
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <VersionPublishBar
        workflowId={model.workflowId}
        activeVersion={activeVersion}
        baseVersion={baseVersion}
        {...(draftRevision !== undefined ? { draftRevision } : {})}
        publishedVersions={publishedVersions}
        dirty={dirty}
        busyAction={busyAction}
        validationResult={validationResult}
        dryRunReport={dryRunReport}
        exportedPreview={exportedPreview}
        {...(onSaveDraft ? { onSaveDraft: handleSaveDraft } : {})}
        {...(onValidate ? { onValidate: handleValidate } : {})}
        {...(onDryRun ? { onDryRun: handleDryRun } : {})}
        {...(onPublish ? { onPublish: handlePublish } : {})}
        {...(onRollback ? { onRollback: handleRollback } : {})}
        onExport={handleExport}
      />

      <DraftConflictModal
        conflict={activeConflict}
        {...(onReloadLatest ? { onReloadLatest } : {})}
        onDismiss={() => {
          setInternalConflict(null);
          onDismissConflict?.();
        }}
      />

      {/* Mode tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <div className="flex items-center gap-1.5" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "canvas"}
            data-testid="canvas-tab-graph"
            onClick={() => setActiveTab("canvas")}
            className={`rounded border px-2.5 py-1 text-2xs font-medium ${
              activeTab === "canvas"
                ? "border-info/50 bg-info/15 text-info"
                : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40"
            }`}
          >
            {gt`Visual Canvas (${model.nodes.length} nodes · ${model.edges.length} edges)`}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "templates"}
            data-testid="canvas-tab-templates"
            onClick={() => setActiveTab("templates")}
            className={`rounded border px-2.5 py-1 text-2xs font-medium ${
              activeTab === "templates"
                ? "border-info/50 bg-info/15 text-info"
                : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40"
            }`}
          >
            {gt`Prompt Templates`}
          </button>
        </div>

        {model.extensions && Object.keys(model.extensions).length > 0 ? (
          <span
            data-testid="canvas-preserved-extensions-count"
            className="rounded border border-border bg-muted/30 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
          >
            {gt`Lossless extensions: ${Object.keys(model.extensions).length} keys`}
          </span>
        ) : null}
      </div>

      {canvasNotice !== null ? (
        <div
          data-testid="canvas-notice"
          className="rounded border border-warning/40 bg-warning-surface p-2 text-3xs text-warning-foreground"
        >
          {canvasNotice}
        </div>
      ) : null}

      {activeTab === "templates" ? (
        <PromptTemplateEditor
          projectId={model.projectId}
          templates={templates}
          pinnedTemplates={model.pinnedTemplates}
          {...(onCreateTemplateVersion ? { onCreateTemplateVersion } : {})}
          onPinTemplateVersion={handlePinTemplateVersion}
        />
      ) : (
        <div className="space-y-3">
          {/* Node palette */}
          <div
            data-testid="canvas-node-palette"
            className="flex flex-wrap items-center gap-1.5 rounded border border-border bg-muted/15 p-2"
          >
            <span className="text-3xs font-medium text-muted-foreground">{gt`Add node:`}</span>
            {PALETTE_NODE_KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                data-testid={`palette-add-${kind}`}
                onClick={() => handleAddPaletteNode(kind)}
                className="rounded border border-border bg-background px-2 py-0.5 font-mono text-3xs text-foreground hover:bg-muted"
              >
                {`+ ${kind}`}
              </button>
            ))}

            {trustedActions.length > 0 ? (
              <div className="ml-auto flex items-center gap-1">
                <select
                  data-testid="palette-trusted-action-select"
                  value={selectedTrustedActionId || trustedActions[0]?.actionId || ""}
                  onChange={(event) => setSelectedTrustedActionId(event.target.value)}
                  className="rounded border border-warning/40 bg-background px-1.5 py-0.5 font-mono text-3xs"
                >
                  {trustedActions.map((action) => (
                    <option key={action.actionId} value={action.actionId}>
                      {`${action.displayLabel} (v${action.version})`}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  data-testid="palette-add-trusted_action"
                  onClick={handleAddTrustedActionNode}
                  className="rounded border border-warning/40 bg-warning-surface px-2 py-0.5 font-mono text-3xs font-medium text-warning-foreground hover:bg-warning/20"
                >
                  {gt`+ trusted_action`}
                </button>
              </div>
            ) : null}
          </div>

          {/* Edge builder */}
          <div
            data-testid="canvas-edge-toolbar"
            className="flex flex-wrap items-center gap-2 rounded border border-border bg-muted/10 p-2 text-3xs"
          >
            <span className="font-medium text-muted-foreground">{gt`Connect edge:`}</span>
            <select
              data-testid="edge-from-select"
              value={edgeFromId}
              onChange={(event) => setEdgeFromId(event.target.value)}
              className="rounded border border-border bg-background px-1.5 py-0.5 font-mono"
            >
              {allNodeIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
            <span aria-hidden="true">→</span>
            <select
              data-testid="edge-to-select"
              value={edgeToId}
              onChange={(event) => setEdgeToId(event.target.value)}
              className="rounded border border-border bg-background px-1.5 py-0.5 font-mono"
            >
              {allNodeIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
            <button
              type="button"
              data-testid="edge-add-button"
              onClick={handleAddEdge}
              className="rounded border border-border bg-background px-2 py-0.5 font-medium text-foreground hover:bg-muted"
            >
              {gt`Add edge`}
            </button>

            {model.edges.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                {model.edges.map((edge) => (
                  <span
                    key={edge.edgeId}
                    data-testid={`canvas-edge-pill-${edge.edgeId}`}
                    className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 font-mono"
                  >
                    <span>{`${edge.fromNodeId}→${edge.toNodeId}`}</span>
                    <button
                      type="button"
                      aria-label={gt`Remove edge ${edge.edgeId}`}
                      onClick={() =>
                        mutateModel((current) => removeCanvasEdge(current, edge.edgeId))
                      }
                      className="text-muted-foreground hover:text-destructive"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          {/* Canvas stage + Inspector */}
          <div className="grid gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(240px,1fr)]">
            <div
              className="min-w-0 overflow-auto rounded-md border border-border bg-muted/10"
              style={{ overflow: "auto", minWidth: 0 }}
            >
              <div
                data-testid="workflow-canvas-stage"
                className="relative"
                style={{ position: "relative", width: stageWidth, height: stageHeight }}
              >
                {/* SVG directed edges */}
                <svg
                  data-testid="workflow-canvas-edges-svg"
                  width={stageWidth}
                  height={stageHeight}
                  className="pointer-events-none absolute inset-0"
                  style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
                >
                  <defs>
                    <marker
                      id="factory-canvas-arrow"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
                    </marker>
                  </defs>
                  {model.edges.map((edge) => {
                    const from = nodePositions.get(edge.fromNodeId);
                    const to = nodePositions.get(edge.toNodeId);
                    if (!from || !to) return null;
                    const x1 = from.x + NODE_CARD_WIDTH / 2;
                    const y1 = from.y + NODE_CARD_HEIGHT / 2;
                    const x2 = to.x + NODE_CARD_WIDTH / 2;
                    const y2 = to.y + NODE_CARD_HEIGHT / 2;
                    return (
                      <g key={edge.edgeId} className="text-muted-foreground">
                        <line
                          data-testid={`canvas-svg-edge-${edge.edgeId}`}
                          x1={x1}
                          y1={y1}
                          x2={x2}
                          y2={y2}
                          stroke="currentColor"
                          strokeWidth="1.5"
                          markerEnd="url(#factory-canvas-arrow)"
                        />
                        {edge.label ? (
                          <text
                            x={(x1 + x2) / 2}
                            y={(y1 + y2) / 2 - 4}
                            fontSize="10"
                            fill="currentColor"
                            textAnchor="middle"
                          >
                            {edge.label}
                          </text>
                        ) : null}
                      </g>
                    );
                  })}
                </svg>

                {/* Positioned node cards */}
                {model.nodes.map((entry) => {
                  const selected = entry.nodeId === selectedNodeId;
                  const isEntry = entry.nodeId === model.entryNodeId;
                  return (
                    <div
                      key={entry.nodeId}
                      data-testid={`canvas-node-${entry.nodeId}`}
                      data-pos-x={entry.position.x}
                      data-pos-y={entry.position.y}
                      className="absolute"
                      style={{
                        position: "absolute",
                        left: entry.position.x,
                        top: entry.position.y,
                        width: NODE_CARD_WIDTH,
                      }}
                    >
                      {entry.node.kind === "trusted_action" ? (
                        <TrustedActionNodeCard
                          node={entry.node}
                          selected={selected}
                          variant="canvas"
                          onSelect={() => setSelectedNodeId(entry.nodeId)}
                        />
                      ) : (
                        <button
                          type="button"
                          data-testid={`canvas-node-select-${entry.nodeId}`}
                          onClick={() => setSelectedNodeId(entry.nodeId)}
                          className={`w-full cursor-pointer space-y-1 rounded-md border bg-background p-2 text-left text-xs shadow-xs ${
                            selected
                              ? "border-info ring-1 ring-info"
                              : "border-border hover:border-foreground/30"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span
                              className={`rounded border px-1.5 py-0.5 font-mono text-3xs font-medium ${kindBadgeStyle(entry.node.kind)}`}
                            >
                              {entry.node.kind}
                            </span>
                            {isEntry ? (
                              <span className="rounded bg-info/15 px-1 py-0.5 font-mono text-3xs text-info">
                                {gt`entry`}
                              </span>
                            ) : null}
                          </div>

                          <div className="truncate font-semibold text-foreground">
                            {entry.node.label}
                          </div>

                          <div className="truncate font-mono text-3xs text-muted-foreground">
                            {entry.node.nodeId}
                          </div>

                          {entry.node.budget ? (
                            <div className="font-mono text-3xs text-muted-foreground">
                              {`${entry.node.budget.maxTurns}t · $${entry.node.budget.maxCostUsd.toFixed(2)}`}
                            </div>
                          ) : null}
                        </button>
                      )}

                      {selected ? (
                        <div className="mt-1 flex items-center justify-end gap-1">
                          <button
                            type="button"
                            data-testid={`canvas-nudge-right-${entry.nodeId}`}
                            aria-label={gt`Move node right`}
                            onClick={() =>
                              mutateModel((current) =>
                                updateCanvasNodePosition(current, entry.nodeId, {
                                  x: entry.position.x + 20,
                                  y: entry.position.y,
                                }),
                              )
                            }
                            className="rounded border border-border bg-background px-1 text-3xs text-muted-foreground hover:bg-muted"
                          >
                            +20x
                          </button>
                          <button
                            type="button"
                            data-testid={`canvas-nudge-down-${entry.nodeId}`}
                            aria-label={gt`Move node down`}
                            onClick={() =>
                              mutateModel((current) =>
                                updateCanvasNodePosition(current, entry.nodeId, {
                                  x: entry.position.x,
                                  y: entry.position.y + 20,
                                }),
                              )
                            }
                            className="rounded border border-border bg-background px-1 text-3xs text-muted-foreground hover:bg-muted"
                          >
                            +20y
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>

            <NodeInspectorDrawer
              node={selectedCanvasNode?.node ?? null}
              isEntryNode={selectedNodeId === model.entryNodeId}
              allNodeIds={allNodeIds}
              canRemoveApprovalGate={canRemoveApprovalGate}
              onUpdateNode={(nodeId, updater) =>
                mutateModel((current) => updateCanvasNode(current, nodeId, updater))
              }
              onRemoveNode={(nodeId) => {
                mutateModel((current) =>
                  removeCanvasNode(current, nodeId, { canRemoveApprovalGate }),
                );
                if (selectedNodeId === nodeId) {
                  setSelectedNodeId(model.entryNodeId);
                }
              }}
              onSetEntryNode={(nodeId) =>
                mutateModel((current) => ({ ...current, entryNodeId: nodeId }))
              }
            />
          </div>
        </div>
      )}
    </section>
  );
}

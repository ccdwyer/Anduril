import {
  PositiveInt,
  TrimmedNonEmptyString,
  type EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import {
  WorkflowNodeId,
  type DryRunReport,
  type DryRunId,
  type TrustedActionDescriptor,
  type WorkflowDefinitionV1,
  type WorkflowDraftConflict,
  type WorkflowExportFormat,
  type WorkflowGraphNode,
  type WorkflowNodeKind,
  type WorkflowValidationResult,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type {
  FactoryTemplatesCreateVersionInput,
  ManagedPromptTemplateId,
  PromptTemplateVersionRecord,
} from "@t3tools/contracts/factoryPromptTemplates";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { Activity, useState } from "react";

import { decodeDryRunInput, WorkflowFileError } from "./workflowFilesValidation";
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
import { PipelineEditor } from "./PipelineEditor";
import { PromptTemplateEditor } from "./PromptTemplateEditor";
import { WorkflowCanvasStage } from "./WorkflowCanvasStage";
import { nextFreePosition, routedEdge, type Connection } from "./WorkflowCanvasLayout";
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

const HISTORY_LIMIT = 80;
const isWorkflowFileError = Schema.is(WorkflowFileError);

export interface SaveOrPublishOutcome {
  readonly conflict?: WorkflowDraftConflict;
  readonly draftRevision?: number;
  readonly activeVersion?: number;
}

export interface WorkflowCanvasEditorProps {
  readonly environmentId?: EnvironmentId;
  readonly definition: WorkflowDefinitionV1;
  readonly activeVersion?: number | null;
  readonly baseVersion?: number;
  readonly draftRevision?: number;
  readonly publishedVersions?: ReadonlyArray<number>;
  readonly trustedActions?: ReadonlyArray<TrustedActionDescriptor>;
  readonly templates?: ReadonlyArray<PromptTemplateVersionRecord>;
  readonly canRemoveApprovalGate?: boolean;
  readonly conflict?: WorkflowDraftConflict | null;
  readonly onEdit?: (dirty: boolean) => void;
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
    sampleInput?: Schema.Json,
  ) => void | DryRunReport | undefined | Promise<void | DryRunReport | undefined>;
  readonly onPublish?: (
    definition: WorkflowDefinitionV1,
    expectedCanonicalSha256: Sha256Hex,
    reviewedDryRunId: DryRunId,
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
        role: "builder",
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
        conditionExpr: TrimmedNonEmptyString.make("input.status"),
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
  const [activeTab, setActiveTab] = useState<"canvas" | "templates" | "pipeline">("canvas");
  const [templateDirty, setTemplateDirty] = useState(false);
  const [renamePending, setRenamePending] = useState(false);
  const [saved, setSaved] = useState(model);
  const dirty = saved !== model;
  const [past, setPast] = useState<CanvasWorkflowModel[]>([]);
  const [future, setFuture] = useState<CanvasWorkflowModel[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [validationResult, setValidationResult] = useState<WorkflowValidationResult | null>(null);
  const [sampleInput, setSampleInput] = useState("");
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
  const paletteLabels = {
    step: gt`Agent step`,
    call: gt`Call workflow`,
    send_task: gt`Send task`,
    branch: gt`Branch`,
    fanout: gt`Fan out`,
    join: gt`Join`,
    approval_gate: gt`Approval gate`,
  };
  const activeConflict = controlledConflict ?? internalConflict;
  const allNodeIds = model.nodes.map((entry) => entry.nodeId);
  const selectedCanvasNode = model.nodes.find((entry) => entry.nodeId === selectedNodeId) ?? null;

  const showModel = (next: CanvasWorkflowModel) => {
    setModel(next);
    setValidationResult(null);
    setDryRunReport(null);
    setExportedPreview(null);
    setCanvasNotice(null);
    setSelectedNodeId((id) => (next.nodes.some((n) => n.nodeId === id) ? id : next.entryNodeId));
    props.onEdit?.(next !== saved || templateDirty);
  };

  const mutateModel = (updater: (current: CanvasWorkflowModel) => CanvasWorkflowModel) => {
    try {
      if (busyAction !== null) return;
      const next = updater(model);
      if (next === model) return;
      setPast([...past.slice(1 - HISTORY_LIMIT), model]);
      setFuture([]);
      showModel(next);
    } catch (error) {
      setCanvasNotice(error instanceof Error ? error.message : String(error));
    }
  };
  const canRestore = (snapshot: CanvasWorkflowModel) => {
    if (canRemoveApprovalGate) return true;
    const gates = new Set(
      snapshot.nodes.filter((n) => n.node.kind === "approval_gate").map((n) => n.nodeId),
    );
    if (saved.nodes.some((n) => n.node.kind === "approval_gate" && !gates.has(n.nodeId))) {
      setCanvasNotice(
        gt`This change would remove a saved approval gate. Ask an administrator with permission to remove it.`,
      );
      return false;
    }
    return true;
  };
  const undo = () => {
    const previous = past.at(-1);
    if (busyAction || !previous || !canRestore(previous)) return;
    setPast(past.slice(0, -1));
    setFuture([...future, model]);
    showModel(previous);
  };
  const redo = () => {
    const next = future.at(-1);
    if (busyAction || !next || !canRestore(next)) return;
    setFuture(future.slice(0, -1));
    setPast([...past, model]);
    showModel(next);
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
    const position = nextFreePosition(model);
    mutateModel((current) => {
      const next = addCanvasNode(current, node, position);
      return node.kind === "step" && !current.pinnedTemplates.builder
        ? { ...next, pinnedTemplates: { ...next.pinnedTemplates, builder: 1 } }
        : next;
    });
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
    const position = nextFreePosition(model);
    mutateModel((current) => addCanvasNode(current, node, position));
    setSelectedNodeId(nodeId);
  };

  const connect = (connection: Connection) => {
    const { fromNodeId, toNodeId } = connection;
    if (
      fromNodeId === toNodeId ||
      !allNodeIds.includes(fromNodeId) ||
      !allNodeIds.includes(toNodeId)
    )
      return;
    mutateModel((current) => {
      const prior = routedEdge(current, connection);
      if (prior) {
        if (prior.toNodeId === toNodeId) return current;
        return {
          ...current,
          edges: current.edges.map((edge) => (edge === prior ? { ...edge, toNodeId } : edge)),
        };
      }
      let index = current.edges.length + 1;
      const prefix = `edge:${fromNodeId}->${toNodeId}:`;
      while (current.edges.some((e) => e.edgeId === prefix + index)) index++;
      return addCanvasEdge(current, {
        ...connection,
        edgeId: TrimmedNonEmptyString.make(prefix + index),
      });
    });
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
      } else if (outcome && outcome.draftRevision !== undefined) {
        setInternalConflict(null);
        setCanvasNotice(null);
        setSaved(model);
      } else {
        setCanvasNotice(gt`Could not save`);
      }
    } catch (error) {
      setCanvasNotice(error instanceof Error ? error.message : gt`Could not save`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleValidate = async () => {
    if (!onValidate) return;
    setBusyAction("validate");
    setValidationResult((previous) => (previous?.valid === false ? previous : null));
    setCanvasNotice(null);
    try {
      const serialized = serializeCanvasToDefinition(model);
      const result = await onValidate(serialized);
      if (result) {
        setValidationResult(result);
      } else setCanvasNotice(gt`Validation failed. Try again before publishing.`);
    } catch (error) {
      setCanvasNotice(
        error instanceof Error
          ? error.message
          : gt`Validation failed. Try again before publishing.`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleDryRun = async () => {
    if (!onDryRun) return;
    setBusyAction("dry_run");
    setDryRunReport(null);
    try {
      const serialized = serializeCanvasToDefinition(model);
      let sample: Schema.Json | undefined;
      if (sampleInput.trim()) {
        try {
          sample = decodeDryRunInput(sampleInput);
          if (sample && typeof sample === "object" && "outputs" in sample) {
            const outputs = sample.outputs;
            if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) {
              setCanvasNotice(gt`Use a JSON object keyed by node ID for outputs.`);
              return;
            }
          }
        } catch (cause) {
          const reason = isWorkflowFileError(cause) ? cause.reason : null;
          setCanvasNotice(
            reason === "duplicate"
              ? gt`Each field in the dry run input must appear only once per object.`
              : reason === "metadata"
                ? gt`Remove __proto__ keys, use finite numbers and quote large integers.`
                : gt`Enter valid JSON for the dry run.`,
          );
          return;
        }
      }
      const report =
        sample === undefined ? await onDryRun(serialized) : await onDryRun(serialized, sample);
      setDryRunReport(report ?? null);
      setCanvasNotice(report ? null : gt`Action failed`);
    } catch (error) {
      setDryRunReport(null);
      setCanvasNotice(error instanceof Error ? error.message : gt`Action failed`);
    } finally {
      setBusyAction(null);
    }
  };

  const handlePublish = async () => {
    if (
      !onPublish ||
      dryRunReport?.status !== "passed" ||
      !dryRunReport.sandboxIsolationVerified ||
      !dryRunReport.canonicalSha256
    )
      return;
    setBusyAction("publish");
    try {
      const serialized = serializeCanvasToDefinition(model);
      const outcome = await onPublish(
        serialized,
        dryRunReport.canonicalSha256,
        dryRunReport.dryRunId,
      );
      if (outcome && outcome.conflict) {
        setInternalConflict(outcome.conflict);
      } else if (outcome && outcome.activeVersion !== undefined) {
        setInternalConflict(null);
        setCanvasNotice(null);
        setSaved(model);
      } else {
        setCanvasNotice(gt`Publish failed`);
      }
    } catch (error) {
      setCanvasNotice(error instanceof Error ? error.message : gt`Publish failed`);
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
    setExportedPreview(null);
    setCanvasNotice(null);
    try {
      const serialized = serializeCanvasToDefinition(model);
      const remoteContent = onExport ? await onExport(serialized, format) : undefined;
      const content =
        typeof remoteContent === "string"
          ? remoteContent
          : formatDefinitionExport(serialized, format);
      setExportedPreview({ format, content });
    } catch (error) {
      setCanvasNotice(
        isWorkflowFileError(error) && error.reason === "size"
          ? gt`Could not export this workflow. The file exceeds the 1 MiB import limit. Try the other format or reduce embedded metadata.`
          : gt`Could not export this workflow. Your edits are still here. Try again.`,
      );
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <section
      data-testid="workflow-canvas-editor"
      onKeyDown={(event) => {
        if (
          activeTab === "templates" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          !(event.metaKey || event.ctrlKey) ||
          event.altKey ||
          (event.key.toLowerCase() !== "z" &&
            !(event.ctrlKey && event.key.toLowerCase() === "y")) ||
          (event.target instanceof HTMLElement &&
            event.target.closest("input,textarea,select,[contenteditable],[role=alertdialog]"))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        if (event.shiftKey || event.key.toLowerCase() === "y") redo();
        else undo();
      }}
      aria-label={gt`Declarative workflow canvas editor`}
      className="space-y-3 rounded-lg border border-border bg-background p-3 text-xs"
    >
      <VersionPublishBar
        workflowId={model.workflowId}
        activeVersion={activeVersion}
        baseVersion={baseVersion}
        {...(draftRevision !== undefined ? { draftRevision } : {})}
        publishedVersions={publishedVersions}
        dirty={dirty || templateDirty || renamePending}
        templateDirty={templateDirty}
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

      {templateDirty && (
        <p
          role="status"
          className="text-muted-foreground"
        >{gt`Save or discard your edits in Prompt Templates before saving or publishing this workflow.`}</p>
      )}
      {onDryRun ? (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">{gt`Dry run input`}</summary>
          <p className="mt-2">{gt`Enter sample JSON. Use outputs to provide simulated results keyed by node ID.`}</p>
          <textarea
            data-testid="canvas-sample-input"
            aria-label={gt`Dry run input`}
            disabled={!!busyAction}
            className="mt-1 w-full rounded-md border border-border bg-muted/10 p-2 font-mono text-xs text-foreground"
            rows={3}
            placeholder={'{"status":"success","outputs":{"build":{"passed":true}}}'}
            value={sampleInput}
            onChange={(event) => {
              setSampleInput(event.target.value);
              setDryRunReport(null);
              setCanvasNotice(null);
            }}
          />
        </details>
      ) : null}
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
        <div className="flex flex-wrap items-center gap-1.5" role="tablist">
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
            {gt`Visual Canvas · Nodes ${{ nodes: model.nodes.length }} · Routes ${{ routes: model.edges.length }}`}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "pipeline"}
            data-testid="canvas-tab-pipeline"
            onClick={() => setActiveTab("pipeline")}
            className={`rounded border px-2.5 py-1 text-2xs font-medium ${
              activeTab === "pipeline"
                ? "border-info/50 bg-info/15 text-info"
                : "border-border bg-muted/20 text-muted-foreground hover:bg-muted/40"
            }`}
          >
            {gt`Pipeline`}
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
          role="alert"
          data-testid="canvas-notice"
          className="rounded border border-warning/40 bg-warning-surface p-2 text-3xs text-warning-foreground"
        >
          {canvasNotice}
        </div>
      ) : null}

      <Activity mode={activeTab === "templates" ? "visible" : "hidden"}>
        <fieldset disabled={busyAction !== null} className="min-w-0">
          <PromptTemplateEditor
            projectId={model.projectId}
            templates={templates}
            pinnedTemplates={model.pinnedTemplates}
            onDirtyChange={(changed) => {
              setTemplateDirty(changed);
              props.onEdit?.(dirty || changed);
            }}
            {...(onCreateTemplateVersion
              ? {
                  onCreateTemplateVersion: async (input) => {
                    setBusyAction("save_template");
                    try {
                      return (await onCreateTemplateVersion(input)) ?? undefined;
                    } finally {
                      setBusyAction(null);
                    }
                  },
                }
              : {})}
            onPinTemplateVersion={handlePinTemplateVersion}
          />
        </fieldset>
      </Activity>
      {activeTab === "pipeline" ? (
        <fieldset disabled={busyAction !== null} className="min-w-0">
          <PipelineEditor
            model={model}
            onRenamePending={(pending) => {
              setRenamePending(pending);
              props.onEdit?.(dirty || templateDirty || pending);
            }}
            onChange={(next) => {
              setRenamePending(false);
              mutateModel(() => next);
            }}
            onInspect={(id) => {
              setSelectedNodeId(id);
              setActiveTab("canvas");
            }}
          />
        </fieldset>
      ) : activeTab === "templates" ? null : (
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
                disabled={busyAction !== null}
                onClick={() => handleAddPaletteNode(kind)}
                className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50"
              >
                <span aria-hidden="true" className="mr-1 text-muted-foreground">
                  +
                </span>
                {paletteLabels[kind]}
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
                  disabled={busyAction !== null}
                  onClick={handleAddTrustedActionNode}
                  className="rounded border border-warning/40 bg-warning-surface px-2 py-0.5 font-mono text-3xs font-medium text-warning-foreground hover:bg-warning/20"
                >
                  {gt`+ Trusted action`}
                </button>
              </div>
            ) : null}
          </div>

          <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(270px,320px)]">
            <WorkflowCanvasStage
              model={model}
              selectedNodeId={selectedNodeId}
              disabled={busyAction !== null}
              onSelect={setSelectedNodeId}
              onConnect={connect}
              onRemoveEdge={(id) => mutateModel((current) => removeCanvasEdge(current, id))}
              onArrange={(next) => mutateModel(() => next)}
              onMove={(id, position) =>
                mutateModel((current) => updateCanvasNodePosition(current, id, position))
              }
              undo={past.length ? undo : undefined}
              redo={future.length ? redo : undefined}
            />
            <fieldset
              disabled={busyAction !== null}
              className="min-w-0 xl:max-h-[76vh] xl:overflow-y-auto"
            >
              <NodeInspectorDrawer
                key={selectedNodeId ?? "empty"}
                {...(props.environmentId ? { environmentId: props.environmentId } : {})}
                pinnedTemplates={model.pinnedTemplates}
                templates={templates}
                onPinTemplate={handlePinTemplateVersion}
                onSetStepTemplate={(nodeId, templateId, version) =>
                  mutateModel((current) => ({
                    ...updateCanvasNode(current, nodeId, (node) =>
                      node.kind === "step" ? { ...node, templateId } : node,
                    ),
                    pinnedTemplates: {
                      ...current.pinnedTemplates,
                      [templateId]: PositiveInt.make(version),
                    },
                  }))
                }
                outgoingEdges={model.edges.filter((edge) => edge.fromNodeId === selectedNodeId)}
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
                }}
                onSetEntryNode={(nodeId) =>
                  mutateModel((current) => ({ ...current, entryNodeId: nodeId }))
                }
              />
            </fieldset>
          </div>
        </div>
      )}
    </section>
  );
}

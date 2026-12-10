import { RegistryContext } from "@effect/atom-react";
import {
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  WorkflowDefId,
  WorkflowNodeId,
  type EnvironmentId,
  type FactoryProjectRole,
  type FactoryTemplatesCreateVersionInput,
  type ProjectId,
  type WorkflowDefinitionV1,
  type WorkflowDraftConflict,
  type WorkflowExportFormat,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useContext, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import {
  AdminRouteGuard,
  canRemoveApprovalGates,
  isWorkflowAuthoringAdmin,
} from "./AdminRouteGuard";
import {
  createPromptTemplateVersion,
  exportWorkflowDefinition,
  factoryAuthoringEnvironment,
  factoryTemplateEnvironment,
  publishWorkflowDraft,
  rollbackWorkflowVersion,
  runWorkflowDryRun,
  saveWorkflowDraft,
  validateWorkflowDefinition,
} from "./authoringRpc";
import { WorkflowCanvasEditor, type SaveOrPublishOutcome } from "./WorkflowCanvasEditor";

export interface FactoryDPanelsProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
}

function makeStarterDefinition(projectId: ProjectId): WorkflowDefinitionV1 {
  const entryNodeId = WorkflowNodeId.make("step-intake");
  return {
    schemaVersion: 1,
    workflowId: WorkflowDefId.make("new-workflow"),
    version: PositiveInt.make(1),
    projectId,
    name: TrimmedNonEmptyString.make("New Declarative Workflow"),
    entryNodeId,
    pinnedTemplates: {
      refiner: PositiveInt.make(1),
      builder: PositiveInt.make(1),
    },
    nodes: [
      {
        nodeId: entryNodeId,
        kind: "step",
        label: TrimmedNonEmptyString.make("Refine and Build"),
        templateId: "builder",
      },
    ],
    edges: [],
    layout: {
      [entryNodeId]: { x: 80, y: 80 },
    },
  };
}

function extractConflictFromFailure(failure: unknown): WorkflowDraftConflict | undefined {
  if (failure === null || typeof failure !== "object") return undefined;
  const record = failure as Record<string, unknown>;
  if ("conflict" in record && record.conflict !== null && typeof record.conflict === "object") {
    return record.conflict as WorkflowDraftConflict;
  }
  if ("error" in record) {
    return extractConflictFromFailure(record.error);
  }
  if ("cause" in record) {
    return extractConflictFromFailure(record.cause);
  }
  return undefined;
}

interface FactoryDAuthoringConnectedProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen: boolean;
}

function FactoryDAuthoringConnected(props: FactoryDAuthoringConnectedProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, actorRoles, defaultOpen } = props;

  const [open, setOpen] = useState(defaultOpen);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<WorkflowDefId | null>(null);

  const editorRolesQuery = useEnvironmentQuery(
    factoryAuthoringEnvironment.listEditorRoles({
      environmentId,
      input: { projectId },
    }),
  );
  const definitionsQuery = useEnvironmentQuery(
    factoryAuthoringEnvironment.listDefinitions({
      environmentId,
      input: { projectId },
    }),
  );
  const draftsQuery = useEnvironmentQuery(
    factoryAuthoringEnvironment.listDrafts({
      environmentId,
      input: { projectId },
    }),
  );
  const trustedActionsQuery = useEnvironmentQuery(
    factoryAuthoringEnvironment.listTrustedActions({
      environmentId,
      input: { projectId },
    }),
  );
  const templatesQuery = useEnvironmentQuery(
    factoryTemplateEnvironment.listTemplates({
      environmentId,
      input: { projectId },
    }),
  );

  const serverRoles = editorRolesQuery.data?.callerRoles;
  const serverCanViewEditor = editorRolesQuery.data?.callerCanViewEditor;
  const effectiveRoles = actorRoles ?? serverRoles;
  const definitions = definitionsQuery.data?.definitions ?? [];
  const drafts = draftsQuery.data?.drafts ?? [];
  const trustedActions = trustedActionsQuery.data?.actions ?? [];
  const templates = templatesQuery.data?.templates ?? [];

  const activeWorkflowId =
    selectedWorkflowId ??
    definitions[0]?.workflowId ??
    drafts[0]?.workflowId ??
    WorkflowDefId.make("new-workflow");

  const activeSummary = definitions.find((item) => item.workflowId === activeWorkflowId) ?? null;
  const activeDraft = drafts.find((draft) => draft.workflowId === activeWorkflowId) ?? null;

  const definitionQuery = useEnvironmentQuery(
    factoryAuthoringEnvironment.getDefinition({
      environmentId,
      input: {
        projectId,
        workflowId: activeWorkflowId,
        ...(activeSummary?.activeVersion ? { version: activeSummary.activeVersion } : {}),
      },
    }),
  );

  const currentDefinition =
    activeDraft?.definition ??
    definitionQuery.data?.record.definition ??
    makeStarterDefinition(projectId);

  const publishedVersions: ReadonlyArray<number> =
    activeSummary && activeSummary.latestVersion > 0
      ? Array.from({ length: activeSummary.latestVersion }, (_, i) => PositiveInt.make(i + 1))
      : [currentDefinition.version];

  const refreshAuthoring = () => {
    definitionsQuery.refresh();
    draftsQuery.refresh();
    definitionQuery.refresh();
    templatesQuery.refresh();
  };

  const handleSaveDraft = async (
    nextDefinition: WorkflowDefinitionV1,
  ): Promise<SaveOrPublishOutcome> => {
    const result = await saveWorkflowDraft(registry, environmentId, {
      projectId,
      ...(activeDraft ? { draftId: activeDraft.draftId } : {}),
      expectedBaseVersion: NonNegativeInt.make(
        activeDraft?.baseVersion ?? activeSummary?.latestVersion ?? 0,
      ),
      ...(activeDraft
        ? { expectedDraftRevision: NonNegativeInt.make(activeDraft.draftRevision) }
        : {}),
      definition: nextDefinition,
    });
    refreshAuthoring();
    if (AsyncResult.isSuccess(result)) {
      return { draftRevision: result.value.draft.draftRevision };
    }
    const conflict = AsyncResult.isFailure(result)
      ? extractConflictFromFailure(result.cause)
      : undefined;
    return conflict ? { conflict } : {};
  };

  const handleValidate = async (nextDefinition: WorkflowDefinitionV1) => {
    const result = await validateWorkflowDefinition(registry, environmentId, {
      projectId,
      definition: nextDefinition,
      ...(activeSummary ? { baseVersion: activeSummary.latestVersion } : {}),
    });
    return AsyncResult.isSuccess(result) ? result.value.result : undefined;
  };

  const handleDryRun = async (nextDefinition: WorkflowDefinitionV1) => {
    const result = await runWorkflowDryRun(registry, environmentId, {
      projectId,
      workflowId: nextDefinition.workflowId,
      ...(activeDraft ? { draftId: activeDraft.draftId } : { version: nextDefinition.version }),
    });
    return AsyncResult.isSuccess(result) ? result.value.report : undefined;
  };

  const handlePublish = async (
    nextDefinition: WorkflowDefinitionV1,
  ): Promise<SaveOrPublishOutcome> => {
    let draftId = activeDraft?.draftId;
    let baseVer = activeDraft?.baseVersion ?? activeSummary?.latestVersion ?? 0;

    if (!draftId) {
      const saveResult = await saveWorkflowDraft(registry, environmentId, {
        projectId,
        expectedBaseVersion: NonNegativeInt.make(baseVer),
        definition: nextDefinition,
      });
      if (!AsyncResult.isSuccess(saveResult)) {
        const conflict = AsyncResult.isFailure(saveResult)
          ? extractConflictFromFailure(saveResult.cause)
          : undefined;
        return conflict ? { conflict } : {};
      }
      draftId = saveResult.value.draft.draftId;
      baseVer = saveResult.value.draft.baseVersion;
    }

    const publishResult = await publishWorkflowDraft(registry, environmentId, {
      projectId,
      draftId,
      expectedBaseVersion: NonNegativeInt.make(baseVer),
    });
    refreshAuthoring();
    if (AsyncResult.isSuccess(publishResult)) {
      return { activeVersion: publishResult.value.published.definition.version };
    }
    const conflict = AsyncResult.isFailure(publishResult)
      ? extractConflictFromFailure(publishResult.cause)
      : undefined;
    return conflict ? { conflict } : {};
  };

  const handleRollback = async (targetVersion: number, reason: string) => {
    await rollbackWorkflowVersion(registry, environmentId, {
      projectId,
      workflowId: activeWorkflowId,
      targetVersion: PositiveInt.make(targetVersion),
      reason: TrimmedNonEmptyString.make(reason),
    }).finally(refreshAuthoring);
  };

  const handleExport = async (
    nextDefinition: WorkflowDefinitionV1,
    format: WorkflowExportFormat,
  ) => {
    const result = await exportWorkflowDefinition(registry, environmentId, {
      projectId,
      workflowId: nextDefinition.workflowId,
      version: activeSummary?.activeVersion ?? nextDefinition.version,
      format,
    });
    return AsyncResult.isSuccess(result) ? result.value.content : undefined;
  };

  const handleCreateTemplateVersion = async (input: FactoryTemplatesCreateVersionInput) => {
    const result = await createPromptTemplateVersion(registry, environmentId, input);
    templatesQuery.refresh();
    return AsyncResult.isSuccess(result) ? result.value.template : undefined;
  };

  const canRemoveGate = canRemoveApprovalGates(effectiveRoles);

  return (
    <AdminRouteGuard
      {...(effectiveRoles !== undefined ? { actorRoles: effectiveRoles } : {})}
      {...(serverCanViewEditor !== undefined ? { serverCanViewEditor } : {})}
    >
      <div
        data-testid="factory-d-panels"
        aria-label={gt`Admin workflow authoring panels`}
        className="mb-2 space-y-2 rounded-lg border border-border bg-muted/15 p-2 text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">{gt`Admin Workflow Authoring`}</span>
            {definitions.length > 0 ? (
              <select
                data-testid="factory-d-workflow-select"
                value={activeWorkflowId}
                onChange={(event) => setSelectedWorkflowId(WorkflowDefId.make(event.target.value))}
                className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs"
              >
                {definitions.map((def) => (
                  <option key={def.workflowId} value={def.workflowId}>
                    {def.activeVersion ? `${def.workflowId}@v${def.activeVersion}` : def.workflowId}
                  </option>
                ))}
              </select>
            ) : null}
          </div>

          <button
            type="button"
            data-testid="factory-d-toggle-canvas"
            onClick={() => setOpen((prev) => !prev)}
            className="rounded border border-info/40 bg-info/10 px-2 py-0.5 text-2xs font-medium text-info hover:bg-info/20"
          >
            {open ? gt`Hide workflow canvas` : gt`Open workflow canvas`}
          </button>
        </div>

        {open ? (
          <WorkflowCanvasEditor
            key={`${currentDefinition.workflowId}@v${currentDefinition.version}:${activeDraft?.draftRevision ?? 0}`}
            definition={currentDefinition}
            activeVersion={activeSummary?.activeVersion ?? currentDefinition.version}
            baseVersion={activeDraft?.baseVersion ?? activeSummary?.latestVersion ?? 1}
            {...(activeDraft ? { draftRevision: activeDraft.draftRevision } : {})}
            publishedVersions={publishedVersions}
            trustedActions={trustedActions}
            templates={templates}
            canRemoveApprovalGate={canRemoveGate}
            onSaveDraft={handleSaveDraft}
            onValidate={handleValidate}
            onDryRun={handleDryRun}
            onPublish={handlePublish}
            onRollback={handleRollback}
            onExport={handleExport}
            onCreateTemplateVersion={handleCreateTemplateVersion}
            onReloadLatest={refreshAuthoring}
          />
        ) : null}
      </div>
    </AdminRouteGuard>
  );
}

/**
 * Single clean Milestone D Wave 2 drop-in composite matching `FactoryDSlotProps`.
 * Enforces D-10 admin separation immediately so PM / developer / gate_approver views render zero
 * authoring UI and issue zero authoring RPC queries.
 */
export function FactoryDPanels(props: FactoryDPanelsProps) {
  const { environmentId, projectId, actorRoles, defaultOpen = false } = props;

  if (actorRoles !== undefined && !isWorkflowAuthoringAdmin(actorRoles)) {
    return null;
  }

  return (
    <FactoryDAuthoringConnected
      environmentId={environmentId}
      projectId={projectId}
      {...(actorRoles !== undefined ? { actorRoles } : {})}
      defaultOpen={defaultOpen}
    />
  );
}

import type { MessageResolver } from "../../i18n/messages";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import {
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import {
  FactoryAuthoringError,
  WorkflowDefId,
  WorkflowDraftId,
  createIntakeWorkflow,
  type DryRunId,
  type FactoryAuthoringSaveDraftInput,
  type PublishedWorkflowRecord,
  type WorkflowDefinitionV1,
  type WorkflowDefinitionSummary,
  type WorkflowDraftRecord,
  WorkflowDraftConflict,
  type WorkflowExportFormat,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { FactoryTemplatesCreateVersionInput } from "@t3tools/contracts/factoryPromptTemplates";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import * as Cause from "effect/Cause";
import { requestConfirmDialog } from "../../confirmDialog";
import { intakeStarterDraftId } from "@t3tools/shared/factoryWorkflowProposals";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { Activity, useContext, useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { randomUUID } from "../../lib/utils";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import {
  AdminRouteGuard,
  canRemoveApprovalGates,
  isWorkflowAuthoringAdmin,
} from "./AdminRouteGuard";
import {
  createPromptTemplateVersion,
  createAuthoringQueries,
  createTemplateQueries,
  factoryAuthoringEnvironment,
  rollbackWorkflowVersion,
  runWorkflowDryRun,
  saveWorkflowDraft,
  validateWorkflowDefinition,
} from "./authoringRpc";
import { WorkflowLibrary, type NewWorkflowMode } from "./WorkflowLibrary";
import { downloadWorkflow } from "./workflowFiles";
import { factoryRolesEnvironment } from "../fleet/fleetRpc";
import { WorkflowSetup, useSetupConversation } from "./WorkflowSetup";
import { WorkflowHistory } from "./WorkflowHistory";
import { factoryLocation } from "../workspace/factoryLocation";
import { StartFactoryRequestLink } from "../ideation/StartFactoryRequest";
import {
  IntakeStarter,
  PublishedStarterStatus,
  publishReviewedDraft,
  type StarterReview,
} from "./IntakeStarter";
import {
  canonicalizeForSemanticDiff,
  formatDefinitionExport,
  workflowDefinitionDigest,
} from "./GraphSerializer";
import { WorkflowCanvasEditor, type SaveOrPublishOutcome } from "./WorkflowCanvasEditor";

function matchesSavedDraft(
  input: FactoryAuthoringSaveDraftInput,
  draft: WorkflowDraftRecord,
  actorId: string,
) {
  return (
    draft.updatedBy === actorId &&
    draft.projectId === input.projectId &&
    draft.workflowId === input.definition.workflowId &&
    (input.draftId === undefined || draft.draftId === input.draftId) &&
    draft.baseVersion === input.expectedBaseVersion &&
    draft.draftRevision === (input.expectedDraftRevision ?? 0) + 1 &&
    canonicalizeForSemanticDiff(draft.definition) ===
      canonicalizeForSemanticDiff({ ...input.definition, projectId: input.projectId })
  );
}

export interface FactoryDPanelsProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen?: boolean;
}

const isAuthoringError = Schema.is(FactoryAuthoringError);
const isDraftConflict = Schema.is(WorkflowDraftConflict);

const loadWorkflowYaml = () => import("./workflowYaml");

function mutationFailure(
  cause: Cause.Cause<unknown>,
  resolve: MessageResolver,
): SaveOrPublishOutcome {
  const failure = Cause.squash(cause);
  if (
    failure &&
    typeof failure === "object" &&
    "conflict" in failure &&
    isDraftConflict(failure.conflict)
  ) {
    return { conflict: failure.conflict };
  }
  throw new Error(formatEnvironmentQueryError(cause, resolve));
}

interface FactoryDAuthoringConnectedProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly defaultOpen: boolean;
}

function FactoryDAuthoringConnected(props: FactoryDAuthoringConnectedProps) {
  const who = useEnvironmentQuery(
    factoryRolesEnvironment.whoami({ environmentId: props.environmentId, input: {} }),
  );
  const currentActor = who.error ? null : (who.data?.principal.actorId ?? null);
  const [actorId, setActorId] = useState(currentActor);
  if (currentActor && currentActor !== actorId) setActorId(currentActor);
  return (
    <>
      {who.error && <PermissionError retry={who.refresh} />}
      {actorId && (
        <Activity mode={currentActor ? "visible" : "hidden"}>
          <ActorAuthoring
            key={actorId}
            {...props}
            actorId={actorId}
            membership={JSON.stringify([
              who.data?.principal.globalOperator,
              who.data?.principal.rolesByProject?.[props.projectId] ?? [],
            ])}
          />
        </Activity>
      )}
    </>
  );
}

function PermissionError({ retry }: { retry: () => void }) {
  const gt = useGT();
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-xs">
      {gt`Could not verify workflow permissions.`}
      <Button variant="outline" size="compact" onClick={retry}>{gt`Retry`}</Button>
    </div>
  );
}

function ActorAuthoring(
  props: FactoryDAuthoringConnectedProps & { actorId: string; membership: string },
) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, projectId, actorRoles, defaultOpen } = props;
  const fromSetup = useLocation({
    select: (location) => location.hash === "factory-default-workflow",
  });
  const writable = useAtomValue(
    factoryAuthoringEnvironment.publishDraft.permissionAtom(environmentId),
  );

  const panel = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const pendingDraft = useRef<{ workflowId: WorkflowDefId; draftId: WorkflowDraftId } | null>(null);
  const reportDirty = (dirty: boolean) => {
    // A late reply from a previous member must not clear the current navigation guard.
    if (panel.current) props.onDirtyChange?.(dirty);
  };
  const conversation = useSetupConversation(environmentId, projectId, props.actorId);
  const [reloadKey, setReloadKey] = useState(0);
  const [open, setOpen] = useState(defaultOpen);
  const [starterBusy, setStarterBusy] = useState(false);
  const [starterReview, setStarterReview] = useState<StarterReview | "conflict">();
  const [starterError, setStarterError] = useState<string>();
  const [starterAttempt, setStarterAttempt] = useState<{
    expectedCanonicalSha256: Sha256Hex;
    reviewedDryRunId: DryRunId;
  }>();
  const [customizing, setCustomizing] = useState<boolean>();
  const [library, setLibrary] = useState<NewWorkflowMode | "history" | "agent" | null>(null);
  const [publication, setPublication] = useState<PublishedWorkflowRecord | null>(null);
  const [recentDrafts, setRecentDrafts] = useState<WorkflowDraftRecord[]>([]);
  const rememberDraft = (draft: WorkflowDraftRecord) =>
    setRecentDrafts((previous) => [...previous.filter((d) => d.draftId !== draft.draftId), draft]);
  const [selectedDraftId, setSelectedDraftId] = useState<WorkflowDraftId | null | undefined>(
    fromSetup ? null : undefined,
  );
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<WorkflowDefId | null>(null);

  // Query families retain results across unmounts. Keep these reads local to the confirmed member.
  const [queries] = useState(createAuthoringQueries);
  const [templateQueries] = useState(createTemplateQueries);
  const editorRolesQuery = useEnvironmentQuery(
    queries.listEditorRoles({
      environmentId,
      input: { projectId },
    }),
  );
  const checkedMembership = useRef(props.membership);
  const refreshEditorRoles = editorRolesQuery.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Project membership can change while the same operator has Designer open.
  useEffect(() => {
    if (checkedMembership.current !== props.membership) {
      checkedMembership.current = props.membership;
      refreshEditorRoles();
    }
  }, [props.membership, refreshEditorRoles]);
  const definitionsQuery = useEnvironmentQuery(
    queries.listDefinitions({
      environmentId,
      input: { projectId },
    }),
  );
  const draftsQuery = useEnvironmentQuery(
    queries.listDrafts({
      environmentId,
      input: { projectId },
    }),
  );
  const trustedActionsQuery = useEnvironmentQuery(
    queries.listTrustedActions({
      environmentId,
      input: { projectId },
    }),
  );
  const templatesQuery = useEnvironmentQuery(
    templateQueries.listTemplates({
      environmentId,
      input: { projectId },
    }),
  );

  const serverRoles = editorRolesQuery.data?.callerRoles;
  const serverCanViewEditor = editorRolesQuery.data?.callerCanViewEditor;
  const effectiveRoles = serverRoles ?? actorRoles;
  const definitions = (definitionsQuery.data?.definitions ?? []).filter(
    (item) => item.projectId === projectId,
  );
  // Keep the confirmed version available while the list and definition queries catch up.
  // An equal latest version may point at a rollback, so the server wins ties.
  if (publication) {
    const { definition } = publication;
    const index = definitions.findIndex((item) => item.workflowId === definition.workflowId);
    if (index < 0 || definitions[index]!.latestVersion < definition.version) {
      const summary: WorkflowDefinitionSummary = {
        projectId,
        workflowId: definition.workflowId,
        name: definition.name ?? null,
        latestVersion: NonNegativeInt.make(definition.version),
        activeVersion: definition.version,
        canonicalSha256: publication.canonicalSha256,
        updatedAtMs: publication.publishedAtMs,
      };
      if (index < 0) definitions.push(summary);
      else definitions[index] = summary;
    }
  }
  const drafts = (draftsQuery.data?.drafts ?? []).filter(
    (item) =>
      item.projectId === projectId &&
      item.definition.projectId === projectId &&
      item.definition.workflowId === item.workflowId,
  );
  // A successful save may return before the list query has refreshed.
  for (const recentDraft of recentDrafts) {
    if (
      !drafts.some(
        (item) =>
          item.draftId === recentDraft.draftId && item.draftRevision >= recentDraft.draftRevision,
      ) &&
      !definitions.some(
        (item) =>
          item.workflowId === recentDraft.workflowId &&
          item.latestVersion > recentDraft.baseVersion,
      )
    ) {
      const previous = drafts.findIndex((item) => item.draftId === recentDraft.draftId);
      if (previous !== -1) drafts.splice(previous, 1);
      drafts.unshift(recentDraft);
    }
  }
  const workflowIds = new Set([...definitions, ...drafts].map((item) => item.workflowId));
  const trustedActions = trustedActionsQuery.data?.actions ?? [];
  const templates = templatesQuery.data?.templates ?? [];

  // Keep the same source revision while editing. A background refresh must neither remount
  // the canvas nor silently advance the optimistic lock for an unsaved graph.
  const [editing, setEditing] = useState<{
    definition: WorkflowDefinitionV1;
    summary: WorkflowDefinitionSummary | null;
    draft: WorkflowDraftRecord | null;
  } | null>(null);
  const starter = createIntakeWorkflow(projectId);
  const activeWorkflowId =
    editing?.definition.workflowId ??
    selectedWorkflowId ??
    (fromSetup && workflowIds.has(starter.workflowId) ? starter.workflowId : undefined) ??
    definitions[0]?.workflowId ??
    drafts[0]?.workflowId ??
    starter.workflowId;

  const activeSummary = editing
    ? editing.summary
    : (definitions.find((item) => item.workflowId === activeWorkflowId) ?? null);
  const matchingDrafts = drafts.filter((draft) => draft.workflowId === activeWorkflowId);
  const activeDraft = editing
    ? editing.draft
    : selectedDraftId === null && activeSummary?.activeVersion
      ? null
      : (matchingDrafts.find((draft) => draft.draftId === selectedDraftId) ??
        matchingDrafts.find((draft) => draft.baseVersion === (activeSummary?.latestVersion ?? 0)) ??
        null);
  const staleDraft =
    !!activeDraft && !!activeSummary && activeDraft.baseVersion < activeSummary.latestVersion;

  const definitionQuery = useEnvironmentQuery(
    activeSummary?.activeVersion
      ? queries.getDefinition({
          environmentId,
          input: {
            projectId,
            workflowId: activeWorkflowId,
            version: activeSummary.activeVersion,
          },
        })
      : null,
  );

  const record = definitionQuery.data?.record ?? publication;
  const publishedDefinition =
    record?.isActive &&
    record.definition.projectId === projectId &&
    record.definition.workflowId === activeWorkflowId &&
    record.definition.version === activeSummary?.activeVersion &&
    (activeSummary.canonicalSha256 === null ||
      record.canonicalSha256 === activeSummary.canonicalSha256) &&
    record.canonicalSha256 === workflowDefinitionDigest(record.definition)
      ? record.definition
      : undefined;
  const currentDefinition =
    editing?.definition ?? activeDraft?.definition ?? publishedDefinition ?? starter;

  const publishedVersions: ReadonlyArray<number> =
    activeSummary && activeSummary.latestVersion > 0
      ? Array.from({ length: activeSummary.latestVersion }, (_, i) => PositiveInt.make(i + 1))
      : [];

  const refreshAuthoring = () => {
    definitionsQuery.refresh();
    draftsQuery.refresh();
    definitionQuery.refresh();
    templatesQuery.refresh();
  };

  const closeLibrary = () => {
    setLibrary(null);
    reportDirty(false);
  };
  const createDraft = async (definition: WorkflowDefinitionV1) => {
    if (definition.projectId !== projectId || workflowIds.has(definition.workflowId) || editing)
      return gt`Choose a new workflow ID for this project.`;
    const validation = await validateWorkflowDefinition(registry, environmentId, {
      projectId,
      definition,
      baseVersion: NonNegativeInt.make(0),
    });
    if (!panel.current) return gt`Could not verify workflow permissions.`;
    if (!AsyncResult.isSuccess(validation))
      return AsyncResult.isFailure(validation)
        ? formatEnvironmentQueryError(validation.cause, m)
        : gt`Could not validate the workflow.`;
    if (!validation.value.result.valid)
      return (
        validation.value.result.issues.map((issue) => issue.message).join(" ") ||
        gt`This workflow did not pass validation.`
      );
    const input: FactoryAuthoringSaveDraftInput = {
      projectId,
      definition: { ...definition, version: PositiveInt.make(1) },
      draftId: WorkflowDraftId.make(`library-${definition.workflowId}`),
      expectedBaseVersion: NonNegativeInt.make(0),
      expectedDraftRevision: NonNegativeInt.make(0),
    };
    const result = await saveWorkflowDraft(registry, environmentId, input);
    if (!AsyncResult.isSuccess(result))
      return AsyncResult.isFailure(result)
        ? formatEnvironmentQueryError(result.cause, m)
        : gt`Draft creation failed.`;
    if (!matchesSavedDraft(input, result.value.draft, props.actorId))
      return gt`Could not confirm draft creation. Check the library before retrying.`;
    rememberDraft(result.value.draft);
    setSelectedDraftId(result.value.draft.draftId);
    setSelectedWorkflowId(definition.workflowId);
    closeLibrary();
    refreshAuthoring();
    return null;
  };

  const handleSaveDraft = async (
    nextDefinition: WorkflowDefinitionV1,
  ): Promise<SaveOrPublishOutcome> => {
    const destination = staleDraft ? null : activeDraft;
    const baseVersion = destination?.baseVersion ?? activeSummary?.latestVersion ?? 0;
    let draftId = destination?.draftId;
    if (!draftId) {
      const { workflowId } = nextDefinition;
      if (pendingDraft.current?.workflowId !== workflowId) {
        pendingDraft.current = {
          workflowId,
          draftId: WorkflowDraftId.make("canvas-" + randomUUID()),
        };
      }
      draftId = pendingDraft.current.draftId;
    }
    const input: FactoryAuthoringSaveDraftInput = {
      projectId,
      draftId,
      expectedBaseVersion: NonNegativeInt.make(baseVersion),
      expectedDraftRevision: NonNegativeInt.make(destination?.draftRevision ?? 0),
      definition: { ...nextDefinition, version: PositiveInt.make(baseVersion + 1) },
    };
    const source = canvas.current;
    const result = await saveWorkflowDraft(registry, environmentId, input);
    if (AsyncResult.isSuccess(result)) {
      if (!matchesSavedDraft(input, result.value.draft, props.actorId)) return {};
      if (pendingDraft.current?.draftId === draftId) pendingDraft.current = null;
      if (source && canvas.current === source) {
        setEditing(null);
        if (editing) reportDirty(false);
        setSelectedDraftId(result.value.draft.draftId);
        setSelectedWorkflowId(nextDefinition.workflowId);
      }
      rememberDraft(result.value.draft);
      refreshAuthoring();
      return { draftRevision: result.value.draft.draftRevision };
    }
    return AsyncResult.isFailure(result) ? mutationFailure(result.cause, m) : {};
  };

  const handleValidate = async (nextDefinition: WorkflowDefinitionV1) => {
    const result = await validateWorkflowDefinition(registry, environmentId, {
      projectId,
      definition: nextDefinition,
      ...(activeSummary ? { baseVersion: activeSummary.latestVersion } : {}),
    });
    if (AsyncResult.isFailure(result))
      throw new Error(formatEnvironmentQueryError(result.cause, m));
    return AsyncResult.isSuccess(result) ? result.value.result : undefined;
  };

  const handleDryRun = async (nextDefinition: WorkflowDefinitionV1, sampleInput?: Schema.Json) => {
    if (
      canonicalizeForSemanticDiff(nextDefinition) !== canonicalizeForSemanticDiff(currentDefinition)
    ) {
      return undefined;
    }
    const result = await runWorkflowDryRun(registry, environmentId, {
      projectId,
      workflowId: nextDefinition.workflowId,
      ...(sampleInput !== undefined ? { sampleInput } : {}),
      ...(activeDraft
        ? { draftId: activeDraft.draftId, expectedDraftRevision: activeDraft.draftRevision }
        : { version: nextDefinition.version }),
    });
    if (AsyncResult.isFailure(result))
      throw new Error(formatEnvironmentQueryError(result.cause, m));
    if (!AsyncResult.isSuccess(result)) return undefined;
    const { report } = result.value;
    const target = report.draftOrVersion;
    if (
      report.workflowId !== nextDefinition.workflowId ||
      report.canonicalSha256 !== workflowDefinitionDigest(nextDefinition) ||
      (activeDraft
        ? target.kind !== "draft" ||
          target.draftId !== activeDraft.draftId ||
          target.draftRevision !== activeDraft.draftRevision
        : target.kind !== "version" || target.version !== nextDefinition.version)
    ) {
      throw new Error(gt`The dry run did not match this workflow. Reload the draft and try again.`);
    }
    return report;
  };

  const publicationWarning = (error: unknown) => {
    if (!isAuthoringError(error)) return null;
    if (error.reason === "authoring_forbidden" && error.runningFeatures !== undefined)
      return gt`A project owner must confirm this workflow change while features are running.`;
    if (error.reason === "active_version_conflict" && error.runningFeatures?.length)
      return gt`Wait until each of these features finishes or is stopped before changing the second review. ${{ features: error.runningFeatures.map((f) => f.title).join(", ") }}`;
    if (error.pendingReviewRequests?.length)
      return gt`Wait until these builds reach approval or stop them. If a review receipt was lost, settle the turn on the Board. ${{ requests: error.pendingReviewRequests.join(", ") }}`;
    return null;
  };
  const confirmFeatures = async (error: FactoryAuthoringError) => {
    const affected = error.runningFeatures!;
    const features = affected.map((f) => f.title).join("\n");
    const confirmed = await requestConfirmDialog(
      gt`Changing the active workflow will stop the remaining tickets in these features. Continue?\n\n${{ features }}`,
      { variant: "destructive", initialFocus: "cancel" },
    );
    return confirmed ? affected.map((f) => f.key) : null;
  };
  const publishDraft = async (
    target: WorkflowDraftRecord,
    nextDefinition: WorkflowDefinitionV1,
    expectedCanonicalSha256: Sha256Hex,
    reviewedDryRunId: DryRunId,
  ): Promise<SaveOrPublishOutcome> => {
    if (
      expectedCanonicalSha256 !== workflowDefinitionDigest(nextDefinition) ||
      canonicalizeForSemanticDiff(nextDefinition) !== canonicalizeForSemanticDiff(target.definition)
    ) {
      return {};
    }
    const source = canvas.current;
    if (showStarter) {
      // A reconnect can reveal the active version before the publication reply reaches this tab.
      setSelectedDraftId(null);
      setStarterAttempt({ expectedCanonicalSha256, reviewedDryRunId });
    }
    const publish = (confirmedFeatures?: readonly string[]) =>
      publishReviewedDraft(
        registry,
        environmentId,
        props.actorId,
        target,
        expectedCanonicalSha256,
        reviewedDryRunId,
        confirmedFeatures,
      );
    let outcome = await publish();
    if (outcome.status === "failed" && AsyncResult.isFailure(outcome.result)) {
      const error = Cause.squash(outcome.result.cause);
      const warning = publicationWarning(error);
      if (warning) throw new Error(warning);
      if (
        isAuthoringError(error) &&
        error.reason === "running_features" &&
        error.runningFeatures?.length
      ) {
        const confirmed = await confirmFeatures(error);
        if (!confirmed || canvas.current !== source) return {};
        outcome = await publish(confirmed);
      }
    }
    if (outcome.status === "unconfirmed") {
      refreshAuthoring();
      throw new Error(
        gt`Could not confirm the version change. Check the active version before retrying.`,
      );
    }
    if (outcome.status === "published") {
      const { published } = outcome;
      if (source && canvas.current === source) {
        setPublication(published);
        setSelectedWorkflowId(published.definition.workflowId);
        setSelectedDraftId(null);
      }
      setRecentDrafts((previous) => previous.filter((d) => d.draftId !== target.draftId));
      refreshAuthoring();
      return { activeVersion: published.definition.version };
    }
    const publishResult = outcome.result;
    if (
      showStarter &&
      AsyncResult.isFailure(publishResult) &&
      Cause.hasInterruptsOnly(publishResult.cause)
    ) {
      return {};
    }
    return AsyncResult.isFailure(publishResult) ? mutationFailure(publishResult.cause, m) : {};
  };
  const handlePublish = (
    nextDefinition: WorkflowDefinitionV1,
    expectedCanonicalSha256: Sha256Hex,
    reviewedDryRunId: DryRunId,
  ) =>
    activeDraft
      ? publishDraft(activeDraft, nextDefinition, expectedCanonicalSha256, reviewedDryRunId)
      : Promise.resolve({});

  const handleRollback = async (
    targetVersion: number,
    reason: string,
    expectedActiveVersion: number,
    targetDigest: Sha256Hex,
  ) => {
    const rollback = (confirmedFeatures?: readonly string[]) =>
      rollbackWorkflowVersion(registry, environmentId, {
        ...(confirmedFeatures ? { confirmedFeatures } : {}),
        projectId,
        workflowId: activeWorkflowId,
        expectedActiveVersion: PositiveInt.make(expectedActiveVersion),
        targetVersion: PositiveInt.make(targetVersion),
        reason: TrimmedNonEmptyString.make(reason),
      });
    let result = await rollback();
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      const warning = publicationWarning(error);
      if (warning) return warning;
      if (
        isAuthoringError(error) &&
        error.reason === "running_features" &&
        error.runningFeatures?.length
      ) {
        const keys = await confirmFeatures(error);
        if (!keys) return gt`The active version has not changed.`;
        result = await rollback(keys);
      }
    }
    refreshAuthoring();
    if (AsyncResult.isFailure(result)) {
      const failure = Cause.squash(result.cause);

      if (
        failure &&
        typeof failure === "object" &&
        "reason" in failure &&
        failure.reason === "active_version_conflict"
      ) {
        return gt`The active version changed. Compare with the current active version before retrying.`;
      }
      return formatEnvironmentQueryError(result.cause, m);
    }
    if (
      !AsyncResult.isSuccess(result) ||
      result.value.previousVersion !== expectedActiveVersion ||
      !result.value.active.isActive ||
      result.value.active.definition.projectId !== projectId ||
      result.value.active.definition.workflowId !== activeWorkflowId ||
      result.value.active.definition.version !== targetVersion ||
      result.value.active.canonicalSha256 !== targetDigest ||
      workflowDefinitionDigest(result.value.active.definition) !== targetDigest
    ) {
      return gt`Could not confirm the version change. Check the active version before retrying.`;
    }
    return null;
  };

  const handleExport = async (
    nextDefinition: WorkflowDefinitionV1,
    format: WorkflowExportFormat,
  ) => {
    // The export buttons belong to the displayed graph, including unsaved changes.
    const content =
      format === "yaml"
        ? (await loadWorkflowYaml()).encodeYamlWorkflow(nextDefinition)
        : formatDefinitionExport(nextDefinition, format);
    downloadWorkflow(nextDefinition.workflowId, format, content);
    return content;
  };

  const handleCreateTemplateVersion = async (input: FactoryTemplatesCreateVersionInput) => {
    const result = await createPromptTemplateVersion(registry, environmentId, input);
    templatesQuery.refresh();
    if (!AsyncResult.isSuccess(result)) return undefined;
    const { template } = result.value;
    return template.authorId === props.actorId &&
      input.expectedBaseVersion !== undefined &&
      template.version === input.expectedBaseVersion + 1
      ? template
      : undefined;
  };

  const libraryError =
    definitionsQuery.error ??
    draftsQuery.error ??
    definitionQuery.error ??
    (definitionQuery.data && !publishedDefinition && !activeDraft && !editing
      ? gt`The active workflow does not match the saved version. Reload before editing.`
      : null);
  const canStartIntake =
    !activeSummary && !libraryError && !definitionsQuery.isPending && !draftsQuery.isPending;
  const loaded =
    currentDefinition.workflowId === activeWorkflowId &&
    (canStartIntake || !!publishedDefinition || !!activeDraft || !!editing);
  // A permission refresh hides unsaved inputs. A definitive denial unmounts them via AdminRouteGuard.
  const permissionStatus = editorRolesQuery.error ? (
    <PermissionError retry={editorRolesQuery.refresh} />
  ) : editorRolesQuery.isPending ? (
    <p role="status" className="text-xs">{gt`Checking project access…`}</p>
  ) : null;
  if (permissionStatus && !editing && !library) return permissionStatus;
  const canRemoveGate = canRemoveApprovalGates(effectiveRoles);
  const canPrepare =
    (open || customizing) &&
    !editing &&
    !libraryError &&
    !definitionsQuery.isPending &&
    !draftsQuery.isPending &&
    effectiveRoles?.includes("owner") &&
    !definitions.some((item) => item.workflowId === starter.workflowId) &&
    drafts.every(
      (draft) =>
        draft.workflowId !== starter.workflowId ||
        (draft.draftId === intakeStarterDraftId(projectId) &&
          draft.baseVersion === 0 &&
          workflowDefinitionDigest(draft.definition) === workflowDefinitionDigest(starter)),
    );

  const starterDraft = drafts.find((draft) => draft.workflowId === starter.workflowId) ?? null;
  const preferStarter = defaultOpen && (fromSetup || definitions.length === 0);
  const showStarter =
    canPrepare && !library && (customizing === undefined ? preferStarter : !customizing);
  const intakeActive =
    !libraryError &&
    !editing &&
    !activeDraft &&
    publishedDefinition?.workflowId === starter.workflowId;
  const showReceipt =
    intakeActive &&
    !!starterAttempt &&
    record?.canonicalSha256 === starterAttempt.expectedCanonicalSha256 &&
    record.reviewedDryRunId === starterAttempt.reviewedDryRunId &&
    record.publishedBy === props.actorId &&
    record.definition.version === 1 &&
    effectiveRoles?.includes("owner");
  const teamAccess = (
    <Link {...factoryLocation(environmentId, projectId, "team")} hash="factory-submit-access" />
  );
  const activeTitle =
    intakeActive &&
    (showReceipt ? (
      <h2 className="text-lg font-semibold">{gt`Active version · v${publishedDefinition.version}`}</h2>
    ) : (
      <strong>{gt`Active version · v${publishedDefinition.version}`}</strong>
    ));
  const starterStatus =
    intakeActive && effectiveRoles?.includes("owner") ? (
      <PublishedStarterStatus
        environmentId={environmentId}
        projectId={projectId}
        actorId={props.actorId}
        version={publishedDefinition.version}
        onReload={refreshAuthoring}
      >
        {activeTitle}
      </PublishedStarterStatus>
    ) : (
      activeTitle
    );

  return (
    <>
      {permissionStatus}
      <Activity mode={permissionStatus ? "hidden" : "visible"}>
        <AdminRouteGuard
          {...(effectiveRoles !== undefined ? { actorRoles: effectiveRoles } : {})}
          {...(serverCanViewEditor !== undefined ? { serverCanViewEditor } : {})}
        >
          {canPrepare && (
            <Activity mode={open && !library ? "visible" : "hidden"}>
              <IntakeStarter
                writable={writable}
                visible={!!showStarter}
                onCustomize={(customize) => {
                  if (!customize && starterDraft) {
                    setSelectedWorkflowId(starterDraft.workflowId);
                    setSelectedDraftId(starterDraft.draftId);
                  }
                  setCustomizing(customize);
                }}
                projectId={projectId}
                environmentId={environmentId}
                actorId={props.actorId}
                draft={starterDraft}
                review={starterReview}
                setReview={setStarterReview}
                error={starterError}
                setError={setStarterError}
                busy={starterBusy}
                onBusy={setStarterBusy}
                onReload={refreshAuthoring}
                onSaved={(draft) => {
                  rememberDraft(draft);
                  setSelectedDraftId(draft.draftId);
                  setSelectedWorkflowId(draft.workflowId);
                }}
                onPublish={(draft, sha, dryRunId) =>
                  publishDraft(draft, draft.definition, sha, dryRunId)
                }
              />
            </Activity>
          )}
          {showReceipt ? (
            <section
              data-testid="intake-published"
              className="mx-auto mt-6 max-w-2xl space-y-4 rounded-xl border bg-card p-5 text-sm sm:mt-12 sm:p-6"
            >
              {starterStatus}
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">{gt`SHA-256`}</summary>
                <code className="break-all">{record.canonicalSha256}</code>
              </details>
              <div className="flex flex-wrap items-center gap-2">
                <StartFactoryRequestLink startRequestId="factory-new-request" primary />
                <Button
                  size="sm-multiline"
                  variant="outline"
                  className="max-w-full"
                  render={teamAccess}
                >{gt`Review PM submission access`}</Button>
                <Button
                  size="compact"
                  variant="outline"
                  render={
                    <Link
                      {...factoryLocation(environmentId, projectId, "board")}
                      hash="factory-new-request"
                    />
                  }
                >{gt`Factory board`}</Button>
                <Button size="compact" variant="ghost" onClick={() => setStarterAttempt(undefined)}>
                  {gt`Customize workflow`}
                </Button>
              </div>
            </section>
          ) : (
            intakeActive && (
              <div data-testid="intake-published" className="mb-3 space-y-1 text-sm">
                {starterStatus}
                {effectiveRoles?.includes("owner") && (
                  <Link
                    {...factoryLocation(environmentId, projectId, "team")}
                    hash="factory-submit-access"
                    className="text-info underline"
                  >{gt`Review PM submission access`}</Link>
                )}
              </div>
            )
          )}
          <div
            ref={panel}
            hidden={showStarter || showReceipt}
            inert={starterBusy}
            data-testid="factory-d-panels"
            aria-label={gt`Admin workflow authoring panels`}
            className="mb-2 space-y-2 rounded-lg border border-border bg-muted/15 p-2 text-xs"
          >
            {!writable && (
              <p role="status">{gt`This is a read-only connection. Ask the administrator for permission to operate.`}</p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-foreground">{gt`Admin Workflow Authoring`}</span>
                {workflowIds.size > 0 ? (
                  <select
                    data-testid="factory-d-workflow-select"
                    aria-label={gt`Workflow`}
                    disabled={editing !== null || library !== null}
                    value={activeWorkflowId}
                    onChange={(event) => {
                      setSelectedDraftId(undefined);
                      setSelectedWorkflowId(WorkflowDefId.make(event.target.value));
                    }}
                    className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-3xs"
                  >
                    {Array.from(workflowIds, (id) => {
                      const summary = definitions.find((item) => item.workflowId === id);
                      const draft =
                        id === activeWorkflowId
                          ? activeDraft
                          : drafts.find((item) => item.workflowId === id);
                      return (
                        <option key={id} value={id}>
                          {draft?.definition.name ?? summary?.name ?? id}
                          {summary?.activeVersion ? ` · v${summary.activeVersion}` : ""}
                          {draft ? gt` · Draft` : ""}
                        </option>
                      );
                    })}
                  </select>
                ) : null}
                {matchingDrafts.length > 1 ||
                (matchingDrafts.length > 0 && activeSummary?.activeVersion != null) ? (
                  <select
                    aria-label={gt`Workflow draft`}
                    className="max-w-56 rounded border border-border bg-background px-1.5 py-0.5 text-2xs"
                    disabled={editing !== null || library !== null}
                    value={activeDraft?.draftId ?? ""}
                    onChange={(e) =>
                      setSelectedDraftId(
                        e.currentTarget.value ? WorkflowDraftId.make(e.currentTarget.value) : null,
                      )
                    }
                  >
                    {activeSummary?.activeVersion ? (
                      <option value="">{gt`Active version · v${activeSummary.activeVersion}`}</option>
                    ) : null}
                    {matchingDrafts.map((draft) => (
                      <option key={draft.draftId} value={draft.draftId}>
                        {draft.draftId} · {draft.updatedBy} · r{draft.draftRevision} ·{" "}
                        {gt`Base v${draft.baseVersion}`}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>

              <button
                type="button"
                data-testid="factory-d-toggle-canvas"
                disabled={library !== null}
                onClick={() => setOpen((prev) => !prev)}
                className="rounded border border-info/40 bg-info/10 px-2 py-0.5 text-2xs font-medium text-info hover:bg-info/20"
              >
                {open ? gt`Hide workflow canvas` : gt`Open workflow canvas`}
              </button>
            </div>

            {open && !library ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="compact"
                  disabled={
                    !writable ||
                    !!editing ||
                    !!definitionsQuery.error ||
                    !!draftsQuery.error ||
                    definitionsQuery.isPending ||
                    draftsQuery.isPending
                  }
                  onClick={() => setLibrary("agent")}
                >{gt`Design with agent`}</Button>
                {(["new", "duplicate", "import", "history"] as const).map((mode) => (
                  <Button
                    key={mode}
                    size="compact"
                    variant="outline"
                    data-testid={`workflow-library-${mode}`}
                    disabled={
                      (!writable && mode !== "history") ||
                      !!editing ||
                      !!definitionsQuery.error ||
                      !!draftsQuery.error ||
                      definitionsQuery.isPending ||
                      draftsQuery.isPending ||
                      (mode === "duplicate" && !loaded) ||
                      (mode === "history" && !activeSummary?.latestVersion)
                    }
                    onClick={() => {
                      setSelectedWorkflowId(activeWorkflowId);
                      setLibrary(mode);
                      reportDirty(mode !== "history");
                    }}
                  >
                    {mode === "new"
                      ? gt`New workflow`
                      : mode === "duplicate"
                        ? gt`Duplicate`
                        : mode === "import"
                          ? gt`Import`
                          : gt`Version history`}
                  </Button>
                ))}
                {editing ? (
                  <span className="text-muted-foreground">{gt`Save the draft to switch workflows.`}</span>
                ) : null}
              </div>
            ) : null}
            {open && libraryError ? (
              <div role="alert" className="flex flex-wrap items-center gap-2">
                {libraryError}
                <Button
                  size="compact"
                  variant="outline"
                  onClick={refreshAuthoring}
                >{gt`Retry`}</Button>
              </div>
            ) : open && !library && !loaded ? (
              <p role="status">{gt`Loading versions…`}</p>
            ) : null}
            {open && library === "history" && activeSummary ? (
              <WorkflowHistory
                getDefinition={queries.getDefinition}
                onRefresh={() => {
                  definitionsQuery.refresh();
                  draftsQuery.refresh();
                }}
                environmentId={environmentId}
                projectId={projectId}
                summary={activeSummary}
                draft={activeDraft}
                versions={publishedVersions}
                onReasonChange={reportDirty}
                {...(writable ? { onRollback: handleRollback } : {})}
                onClose={closeLibrary}
              />
            ) : null}
            {open && library === "agent" ? (
              <WorkflowSetup
                writable={writable}
                intakeId={starter.workflowId}
                conversation={conversation}
                key={JSON.stringify([environmentId, projectId])}
                environmentId={environmentId}
                projectId={projectId}
                knownIds={workflowIds}
                onCreate={createDraft}
                onCancel={closeLibrary}
                onDirtyChange={reportDirty}
                unavailable={
                  !!definitionsQuery.error ||
                  !!draftsQuery.error ||
                  definitionsQuery.isPending ||
                  draftsQuery.isPending
                }
              />
            ) : null}
            {open && library && library !== "history" && library !== "agent" ? (
              <WorkflowLibrary
                projectId={projectId}
                mode={library}
                source={currentDefinition}
                knownIds={workflowIds}
                {...(writable ? { onCreate: createDraft } : {})}
                onCancel={closeLibrary}
              />
            ) : null}

            {(open || editing) && loaded ? (
              <div
                key={JSON.stringify([
                  reloadKey,
                  currentDefinition.workflowId,
                  currentDefinition.version,
                  activeDraft?.draftId,
                  activeDraft?.draftRevision,
                ])}
                ref={canvas}
                hidden={!open || library !== null}
              >
                {activeDraft?.workflowId === starter.workflowId && !activeSummary && (
                  <p role="status" className="mb-2 text-muted-foreground">
                    {gt`Review this saved draft. Publishing it sets the default workflow for new PM requests.`}
                  </p>
                )}
                {staleDraft ? (
                  <p
                    role="status"
                    className="mb-2 text-muted-foreground"
                  >{gt`This draft is based on an older version. Saving creates a separate draft from this graph. Changes from newer versions are not merged. Compare them in History before publishing.`}</p>
                ) : null}
                <WorkflowCanvasEditor
                  environmentId={environmentId}
                  definition={currentDefinition}
                  activeVersion={activeSummary?.activeVersion ?? null}
                  baseVersion={activeDraft?.baseVersion ?? activeSummary?.latestVersion ?? 0}
                  {...(activeDraft ? { draftRevision: activeDraft.draftRevision } : {})}
                  publishedVersions={publishedVersions}
                  trustedActions={trustedActions}
                  templates={templates}
                  canRemoveApprovalGate={canRemoveGate}
                  onEdit={(dirty) => {
                    reportDirty(dirty);
                    if (!dirty) {
                      setEditing(null);
                      return;
                    }
                    if (!editing)
                      setEditing({
                        definition: currentDefinition,
                        draft: activeDraft,
                        summary: activeSummary,
                      });
                  }}
                  onValidate={handleValidate}
                  {...(writable
                    ? {
                        onSaveDraft: handleSaveDraft,
                        onCreateTemplateVersion: handleCreateTemplateVersion,
                        ...(activeDraft || definitionQuery.data ? { onDryRun: handleDryRun } : {}),
                        ...(activeDraft && !staleDraft ? { onPublish: handlePublish } : {}),
                      }
                    : {})}
                  onExport={handleExport}
                  onReloadLatest={() => {
                    pendingDraft.current = null;
                    setReloadKey((key) => key + 1);
                    setEditing(null);
                    reportDirty(false);
                    refreshAuthoring();
                  }}
                />
              </div>
            ) : null}
          </div>
        </AdminRouteGuard>
      </Activity>
    </>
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
      key={JSON.stringify([environmentId, projectId])}
      {...(props.onDirtyChange ? { onDirtyChange: props.onDirtyChange } : {})}
      environmentId={environmentId}
      projectId={projectId}
      {...(actorRoles !== undefined ? { actorRoles } : {})}
      defaultOpen={defaultOpen}
    />
  );
}

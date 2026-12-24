import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  DryRunId,
  FactoryAuthoringError,
  PublishedWorkflowRecord,
  WorkflowDefId,
  WorkflowDefinitionSummary,
  WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowDraftRecord,
  WorkflowExportFormat,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

export interface SaveDraftCasInput {
  readonly projectId: ProjectId;
  readonly draftId?: WorkflowDraftId;
  readonly expectedBaseVersion: number;
  readonly expectedDraftRevision?: number;
  readonly definition: WorkflowDefinitionV1;
  readonly authorId: SteeringAuthorId;
  readonly nowMs?: number;
}

export interface PublishDraftInput {
  readonly reviewedDryRunId?: DryRunId;
  readonly projectId: ProjectId;
  readonly draftId: WorkflowDraftId;
  readonly expectedBaseVersion: number;
  readonly expectedDraftRevision?: number;
  readonly expectedCanonicalSha256?: Sha256Hex;
  readonly authorId: SteeringAuthorId;
  readonly nowMs?: number;
}

export interface RollbackPointerInput {
  readonly projectId: ProjectId;
  readonly workflowId: WorkflowDefId;
  readonly expectedActiveVersion: number;
  readonly targetVersion: number;
  readonly reason: string;
  readonly authorId: SteeringAuthorId;
  readonly nowMs?: number;
}

export interface RollbackPointerResult {
  readonly active: PublishedWorkflowRecord;
  readonly previousVersion: number;
}

export interface ExportCanonicalInput {
  readonly projectId: ProjectId;
  readonly workflowId: WorkflowDefId;
  readonly version: number;
  readonly format: WorkflowExportFormat;
}

export interface ExportCanonicalResult {
  readonly workflowId: WorkflowDefId;
  readonly version: number;
  readonly format: WorkflowExportFormat;
  readonly content: string;
  readonly canonicalSha256: Sha256Hex;
}

/**
 * D-1 / D-7 / D-9 port: versioned declarative workflow store with immutable published rows,
 * optimistic-concurrency drafts (`baseVersion` + `draftRevision` CAS), active pointer publish &
 * rollback, and canonical lossless export.
 */
export class WorkflowDefinitionStorePort extends Context.Service<
  WorkflowDefinitionStorePort,
  {
    readonly getPublished: (
      projectId: ProjectId,
      workflowId: WorkflowDefId,
    ) => Effect.Effect<Option.Option<PublishedWorkflowRecord>, FactoryAuthoringError>;
    readonly getVersion: (
      projectId: ProjectId,
      workflowId: WorkflowDefId,
      version: number,
    ) => Effect.Effect<Option.Option<PublishedWorkflowRecord>, FactoryAuthoringError>;
    readonly listVersions: (
      projectId: ProjectId,
      workflowId?: WorkflowDefId,
    ) => Effect.Effect<ReadonlyArray<PublishedWorkflowRecord>, FactoryAuthoringError>;
    readonly listDefinitions: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<WorkflowDefinitionSummary>, FactoryAuthoringError>;
    readonly listDrafts: (
      projectId: ProjectId,
      workflowId?: WorkflowDefId,
    ) => Effect.Effect<ReadonlyArray<WorkflowDraftRecord>, FactoryAuthoringError>;
    readonly getDraft: (
      projectId: ProjectId,
      draftId: WorkflowDraftId,
    ) => Effect.Effect<Option.Option<WorkflowDraftRecord>, FactoryAuthoringError>;
    readonly saveDraftCas: (
      input: SaveDraftCasInput,
    ) => Effect.Effect<WorkflowDraftRecord, FactoryAuthoringError>;
    readonly publishDraft: (
      input: PublishDraftInput,
    ) => Effect.Effect<PublishedWorkflowRecord, FactoryAuthoringError>;
    readonly rollbackPointer: (
      input: RollbackPointerInput,
    ) => Effect.Effect<RollbackPointerResult, FactoryAuthoringError>;
    readonly exportCanonical: (
      input: ExportCanonicalInput,
    ) => Effect.Effect<ExportCanonicalResult, FactoryAuthoringError>;
  }
>()("t3/factory/authoring/registry/WorkflowDefinitionStorePort") {}

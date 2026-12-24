import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type {
  FactoryTemplateError,
  ManagedPromptTemplateId,
  PromptRunPin,
  PromptTemplateVersionRecord,
} from "@t3tools/contracts/factoryPromptTemplates";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

export interface CreateTemplateVersionInput {
  readonly projectId: ProjectId;
  readonly templateId: ManagedPromptTemplateId;
  readonly expectedBaseVersion?: number;
  readonly body: string;
  readonly authorId: SteeringAuthorId;
  readonly note?: string;
  readonly nowMs?: number;
}

export interface PinTemplatesForRunInput {
  readonly runId: FactoryRunId;
  readonly projectId: ProjectId;
  readonly templateVersions: ReadonlyArray<{
    readonly templateId: ManagedPromptTemplateId;
    readonly version: number;
  }>;
  readonly nowMs?: number;
}

/**
 * D-2 port: immutable per-project prompt template version store and per-run version pinning.
 * Edits always append `version + 1` and active runs remain pinned to the versions recorded at start.
 */
export class PromptTemplateStorePort extends Context.Service<
  PromptTemplateStorePort,
  {
    readonly listVersions: (
      projectId: ProjectId,
      templateId?: ManagedPromptTemplateId,
    ) => Effect.Effect<ReadonlyArray<PromptTemplateVersionRecord>, FactoryTemplateError>;
    readonly getVersion: (
      projectId: ProjectId,
      templateId: ManagedPromptTemplateId,
      version: number,
    ) => Effect.Effect<Option.Option<PromptTemplateVersionRecord>, FactoryTemplateError>;
    readonly getLatestVersion: (
      projectId: ProjectId,
      templateId: ManagedPromptTemplateId,
    ) => Effect.Effect<Option.Option<PromptTemplateVersionRecord>, FactoryTemplateError>;
    readonly createVersion: (
      input: CreateTemplateVersionInput,
    ) => Effect.Effect<PromptTemplateVersionRecord, FactoryTemplateError>;
    readonly pinForRun: (
      input: PinTemplatesForRunInput,
    ) => Effect.Effect<ReadonlyArray<PromptRunPin>, FactoryTemplateError>;
    readonly getRunPins: (
      runId: FactoryRunId,
    ) => Effect.Effect<ReadonlyArray<PromptRunPin>, FactoryTemplateError>;
  }
>()("t3/factory/authoring/templates/PromptTemplateStorePort") {}

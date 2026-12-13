import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryRunId } from "./factory.ts";
import { Sha256Hex } from "./factoryEvidence.ts";
import { SteeringAuthorId } from "./factorySteering.ts";

/**
 * D-2: Versioned prompt template contracts.
 * Edits to managed B1/B2 prompt templates always create an immutable `version + 1` record,
 * and every run records exact `(templateId, version, contentSha256)` pins at launch so active
 * runs never observe later edits.
 */

export const ManagedPromptTemplateId = Schema.Literals([
  "refiner",
  "builder",
  "steering-classifier",
  "reviewer",
  "verifier",
  "planner",
]);
export type ManagedPromptTemplateId = typeof ManagedPromptTemplateId.Type;

export const PromptTemplateVersionRecord = Schema.Struct({
  projectId: ProjectId,
  templateId: ManagedPromptTemplateId,
  version: PositiveInt,
  body: TrimmedNonEmptyString,
  contentSha256: Sha256Hex,
  authorId: SteeringAuthorId,
  createdAtMs: NonNegativeInt,
  note: Schema.optional(Schema.String),
});
export type PromptTemplateVersionRecord = typeof PromptTemplateVersionRecord.Type;

/** Exact prompt template version pinned when a workflow run launches (`D-2`). */
export const PromptRunPin = Schema.Struct({
  runId: FactoryRunId,
  projectId: ProjectId,
  templateId: ManagedPromptTemplateId,
  version: PositiveInt,
  contentSha256: Sha256Hex,
  pinnedAtMs: NonNegativeInt,
});
export type PromptRunPin = typeof PromptRunPin.Type;

export const FACTORY_TEMPLATE_WS_METHODS = {
  listTemplates: "factory.templates.listTemplates",
  getTemplateVersion: "factory.templates.getTemplateVersion",
  createTemplateVersion: "factory.templates.createTemplateVersion",
} as const;

export const FactoryTemplatesListInput = Schema.Struct({
  projectId: ProjectId,
  templateId: Schema.optional(ManagedPromptTemplateId),
});
export type FactoryTemplatesListInput = typeof FactoryTemplatesListInput.Type;

export const FactoryTemplatesListResult = Schema.Struct({
  templates: Schema.Array(PromptTemplateVersionRecord),
});
export type FactoryTemplatesListResult = typeof FactoryTemplatesListResult.Type;

export const FactoryTemplatesGetVersionInput = Schema.Struct({
  projectId: ProjectId,
  templateId: ManagedPromptTemplateId,
  version: PositiveInt,
});
export type FactoryTemplatesGetVersionInput = typeof FactoryTemplatesGetVersionInput.Type;

export const FactoryTemplatesGetVersionResult = Schema.Struct({
  template: PromptTemplateVersionRecord,
});
export type FactoryTemplatesGetVersionResult = typeof FactoryTemplatesGetVersionResult.Type;

export const FactoryTemplatesCreateVersionInput = Schema.Struct({
  projectId: ProjectId,
  templateId: ManagedPromptTemplateId,
  expectedBaseVersion: Schema.optionalKey(PositiveInt),
  body: TrimmedNonEmptyString,
  note: Schema.optional(Schema.String),
});
export type FactoryTemplatesCreateVersionInput = typeof FactoryTemplatesCreateVersionInput.Type;

export const FactoryTemplatesCreateVersionResult = Schema.Struct({
  template: PromptTemplateVersionRecord,
});
export type FactoryTemplatesCreateVersionResult = typeof FactoryTemplatesCreateVersionResult.Type;

export class FactoryTemplateError extends Schema.TaggedError<FactoryTemplateError>()(
  "FactoryTemplateError",
  {
    reason: Schema.Literals([
      "not_found",
      "authoring_forbidden",
      "not_permitted",
      "version_conflict",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
  },
) {}

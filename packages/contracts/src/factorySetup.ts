import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  FactoryRepositorySetup,
  FactoryVerifierSecretStatus,
  VerifierPlatform,
} from "./factoryPlugins.ts";

/**
 * What `factory_setup` (and `anduril factory`) reads and changes: the same repository binding,
 * verifier presets and recommended workflow the Board's project setup does.
 */
export const FactorySetupAction = Schema.Literals([
  "status",
  "bind_repository",
  "publish_workflow",
  "set_verifier",
  "bind_secret",
  "unbind_secret",
]);
export type FactorySetupAction = typeof FactorySetupAction.Type;

export const FactorySetupVerifier = Schema.Struct({
  platform: VerifierPlatform,
  pluginName: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  /** The saved preset, or null when this project has none for the platform. */
  preset: Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
  updatedAtMs: Schema.NullOr(NonNegativeInt),
  /** Each secret the verifier declares, as this project binds it. */
  secrets: Schema.Array(FactoryVerifierSecretStatus).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type FactorySetupVerifier = typeof FactorySetupVerifier.Type;

export const FactorySetupWorkflow = Schema.Struct({
  workflowId: TrimmedNonEmptyString,
  /** The active published version, or null while none is published. */
  activeVersion: Schema.NullOr(PositiveInt),
  /** Whether the active version is the recommended workflow exactly as Anduril ships it. */
  recommended: Schema.Boolean,
});
export type FactorySetupWorkflow = typeof FactorySetupWorkflow.Type;

export const FactorySetupState = Schema.Struct({
  projectId: ProjectId,
  repository: FactoryRepositorySetup,
  verifiers: Schema.Array(FactorySetupVerifier),
  workflow: FactorySetupWorkflow,
  /** What the action changed, in words; null for `status` or when nothing needed changing. */
  change: Schema.NullOr(Schema.String),
});
export type FactorySetupState = typeof FactorySetupState.Type;

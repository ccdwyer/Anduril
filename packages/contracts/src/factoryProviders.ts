import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { Sha256Hex } from "./factoryEvidence.ts";
import { WorkerOs } from "./factoryFleet.ts";

/**
 * Milestone E (`E-1`, `E-2`, `E-13`, `R22`): Provider family qualification contracts,
 * two-track capability profiles (interactive vs noninteractive), and compatibility matrix views.
 *
 * Qualification reports what each harness can do; unsupported capabilities are recorded
 * explicitly, and a `noninteractive` harness is hard-refused for interactive builder roles.
 */

export const ProviderFamily = Schema.Literals([
  "anthropic_claude_code",
  "openai_codex",
  "xai_grok_build",
  "meta_muse_code",
  "google_gemini",
]);
export type ProviderFamily = typeof ProviderFamily.Type;

export const QualificationTrack = Schema.Literals(["interactive", "noninteractive"]);
export type QualificationTrack = typeof QualificationTrack.Type;

export const FactoryAgentRole = Schema.Literals([
  "refiner",
  "builder",
  "reviewer",
  "verifier",
  "planner",
]);
export type FactoryAgentRole = typeof FactoryAgentRole.Type;

export const NativeSteeringCapability = Schema.Literals([
  "verified",
  "fallback_only",
  "unsupported",
]);
export type NativeSteeringCapability = typeof NativeSteeringCapability.Type;

export const InterruptionCapability = Schema.Literals([
  "verified",
  "bounded_wait_only",
  "unsupported",
]);
export type InterruptionCapability = typeof InterruptionCapability.Type;

export const HarnessCapabilityProfile = Schema.Struct({
  family: ProviderFamily,
  harnessName: TrimmedNonEmptyString,
  os: WorkerOs,
  track: QualificationTrack,
  supportedRoles: Schema.Array(FactoryAgentRole),
  nativeSteering: NativeSteeringCapability,
  safeFallback: Schema.Boolean,
  interruption: InterruptionCapability,
  evidenceAccess: Schema.Boolean,
  recovery: Schema.Boolean,
  modelId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  unsupportedNotes: Schema.Array(Schema.String),
  qualifiedAtMs: NonNegativeInt,
  evidenceDigestSha256: Sha256Hex,
});
export type HarnessCapabilityProfile = typeof HarnessCapabilityProfile.Type;

export const CompatibilityMatrixStatus = Schema.Literals([
  "qualified",
  "partial",
  "untested",
  "failed",
]);
export type CompatibilityMatrixStatus = typeof CompatibilityMatrixStatus.Type;

/** One persisted row per `(family, harnessName, os)` combination; untested pairs stay `untested`. */
export const CompatibilityMatrixRow = Schema.Struct({
  family: ProviderFamily,
  harnessName: TrimmedNonEmptyString,
  os: WorkerOs,
  status: CompatibilityMatrixStatus,
  enabledForDeployment: Schema.Boolean,
  profile: Schema.NullOr(HarnessCapabilityProfile),
  updatedAtMs: NonNegativeInt,
});
export type CompatibilityMatrixRow = typeof CompatibilityMatrixRow.Type;

export const FACTORY_PROVIDERS_WS_METHODS = {
  listCompatibilityMatrix: "factory.providers.listCompatibilityMatrix",
  getHarnessProfile: "factory.providers.getHarnessProfile",
  setDeploymentProviderEnabled: "factory.providers.setDeploymentProviderEnabled",
} as const;

export const FactoryProvidersListMatrixInput = Schema.Struct({
  family: Schema.optional(ProviderFamily),
  os: Schema.optional(WorkerOs),
  enabledOnly: Schema.optional(Schema.Boolean),
});
export type FactoryProvidersListMatrixInput = typeof FactoryProvidersListMatrixInput.Type;

export const FactoryProvidersListMatrixResult = Schema.Struct({
  rows: Schema.Array(CompatibilityMatrixRow),
  generatedAtMs: NonNegativeInt,
});
export type FactoryProvidersListMatrixResult = typeof FactoryProvidersListMatrixResult.Type;

export const FactoryProvidersGetHarnessProfileInput = Schema.Struct({
  family: ProviderFamily,
  os: WorkerOs,
  harnessName: Schema.optional(TrimmedNonEmptyString),
});
export type FactoryProvidersGetHarnessProfileInput =
  typeof FactoryProvidersGetHarnessProfileInput.Type;

export const FactoryProvidersGetHarnessProfileResult = Schema.Struct({
  row: Schema.NullOr(CompatibilityMatrixRow),
});
export type FactoryProvidersGetHarnessProfileResult =
  typeof FactoryProvidersGetHarnessProfileResult.Type;

export const FactoryProvidersSetDeploymentEnabledInput = Schema.Struct({
  family: ProviderFamily,
  os: Schema.optional(WorkerOs),
  projectId: Schema.optional(ProjectId),
  enabled: Schema.Boolean,
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type FactoryProvidersSetDeploymentEnabledInput =
  typeof FactoryProvidersSetDeploymentEnabledInput.Type;

export const FactoryProvidersSetDeploymentEnabledResult = Schema.Struct({
  family: ProviderFamily,
  os: Schema.NullOr(WorkerOs),
  enabled: Schema.Boolean,
  updatedRows: Schema.Array(CompatibilityMatrixRow),
  updatedAtMs: NonNegativeInt,
});
export type FactoryProvidersSetDeploymentEnabledResult =
  typeof FactoryProvidersSetDeploymentEnabledResult.Type;

export class FactoryProvidersError extends Schema.TaggedError<FactoryProvidersError>()(
  "FactoryProvidersError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "noninteractive_builder_forbidden",
      "provider_disabled",
      "qualification_failed",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
    family: Schema.optional(ProviderFamily),
    os: Schema.optional(WorkerOs),
  },
) {}

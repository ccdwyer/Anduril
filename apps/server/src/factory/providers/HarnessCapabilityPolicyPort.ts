import type { WorkerOs } from "@t3tools/contracts/factoryFleet";
import type {
  CompatibilityMatrixRow,
  FactoryAgentRole,
  HarnessCapabilityProfile,
  ProviderFamily,
  QualificationTrack,
} from "@t3tools/contracts/factoryProviders";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class HarnessCapabilityPolicyPortError extends Schema.TaggedError<HarnessCapabilityPolicyPortError>()(
  "HarnessCapabilityPolicyPortError",
  {
    reason: Schema.Literals([
      "not_found",
      "noninteractive_builder_forbidden",
      "provider_disabled",
      "unsupported_role",
      "invalid_input",
      "store",
    ]),
    message: Schema.String,
    family: Schema.optional(Schema.String),
    os: Schema.optional(Schema.String),
  },
) {}

export interface AssertHarnessRoleEligibilityInput {
  readonly family: ProviderFamily;
  readonly os: WorkerOs;
  readonly role: FactoryAgentRole;
  readonly interactiveRequired: boolean;
  readonly harnessName?: string;
}

export interface HarnessRoleEligibilityResult {
  readonly eligible: boolean;
  readonly track: QualificationTrack | null;
  readonly reason: string | null;
}

export interface ListCompatibilityMatrixFilter {
  readonly family?: ProviderFamily;
  readonly os?: WorkerOs;
  readonly enabledOnly?: boolean;
}

export interface SetDeploymentProviderEnabledInput {
  readonly family: ProviderFamily;
  readonly os?: WorkerOs;
  readonly enabled: boolean;
  readonly updatedAtMs?: number;
}

/**
 * E-1 / E-2 / E-13 port: enforces provider qualification capability rules, including the hard ban
 * on assigning `noninteractive` harnesses to interactive builder roles, and serves persisted matrix
 * rows strictly from executed qualification runs.
 */
export class HarnessCapabilityPolicyPort extends Context.Service<
  HarnessCapabilityPolicyPort,
  {
    readonly assertEligibleForRole: (
      input: AssertHarnessRoleEligibilityInput,
    ) => Effect.Effect<HarnessRoleEligibilityResult, HarnessCapabilityPolicyPortError>;
    readonly recordQualificationResult: (
      profile: HarnessCapabilityProfile,
      options?: {
        readonly enabledForDeployment?: boolean;
        readonly updatedAtMs?: number;
        readonly executionMode?: "loopback_mock" | "live_external";
      },
    ) => Effect.Effect<CompatibilityMatrixRow, HarnessCapabilityPolicyPortError>;
    readonly listMatrixRows: (
      filter?: ListCompatibilityMatrixFilter,
    ) => Effect.Effect<ReadonlyArray<CompatibilityMatrixRow>, HarnessCapabilityPolicyPortError>;
    readonly getHarnessProfile: (input: {
      readonly family: ProviderFamily;
      readonly os: WorkerOs;
      readonly harnessName?: string;
    }) => Effect.Effect<Option.Option<CompatibilityMatrixRow>, HarnessCapabilityPolicyPortError>;
    readonly setDeploymentProviderEnabled: (
      input: SetDeploymentProviderEnabledInput,
    ) => Effect.Effect<ReadonlyArray<CompatibilityMatrixRow>, HarnessCapabilityPolicyPortError>;
  }
>()("t3/factory/providers/HarnessCapabilityPolicyPort") {}

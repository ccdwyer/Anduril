import type {
  FactoryAuthoringError,
  TrustedActionDescriptor,
  TrustedActionId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface RegisterTrustedActionInput {
  readonly actionId: TrustedActionId;
  readonly version: number;
  readonly scriptRelPath: string;
  readonly contentSha256: Sha256Hex;
  readonly displayLabel: string;
  readonly description?: string;
  readonly nowMs?: number;
  /** Verify the bytes in this checkout instead of the configured workspace. */
  readonly workspaceDir?: string;
}

/**
 * N13 / D-4 port: registry of operator-approved trusted scripts keyed by
 * `(actionId, contentSha256)`. Refuses unverified or hash-mismatched script references.
 */
export class TrustedActionRegistryPort extends Context.Service<
  TrustedActionRegistryPort,
  {
    readonly register: (
      input: RegisterTrustedActionInput,
    ) => Effect.Effect<TrustedActionDescriptor, FactoryAuthoringError>;
    readonly resolveVerified: (
      actionId: TrustedActionId,
      contentSha256: Sha256Hex,
    ) => Effect.Effect<TrustedActionDescriptor, FactoryAuthoringError>;
    readonly list: () => Effect.Effect<
      ReadonlyArray<TrustedActionDescriptor>,
      FactoryAuthoringError
    >;
  }
>()("t3/factory/authoring/registry/TrustedActionRegistryPort") {}

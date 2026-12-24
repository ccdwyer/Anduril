import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  DecisionRetrievalResult,
  FactoryMemoryError,
  MemoryProtectionLevel,
  ScopedDecisionItem,
} from "@t3tools/contracts/factoryMemory";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

export interface RetrieveDecisionContextInput {
  readonly projectId: ProjectId;
  readonly actorId: SteeringAuthorId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
  readonly query?: string;
  readonly scopeKeys?: ReadonlyArray<string>;
  readonly limit?: number;
}

export interface SetProjectMemoryEnabledResult {
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  readonly updatedAtMs: number;
}

export interface SetDecisionProtectionInput {
  readonly projectId: ProjectId;
  readonly decisionId: SteeringDecisionId;
  readonly level: MemoryProtectionLevel;
  readonly actorId: SteeringAuthorId;
  readonly actorRoles?: ReadonlyArray<FactoryProjectRole>;
}

/**
 * F-1/F-2/F-3 port: project-scoped decision retrieval enforcing `(projectId, actorRoles)` filtering,
 * superseded exclusion, dual-conflict surfacing, per-project toggle without deletion, and restricted protection.
 */
export class DecisionRetrievalPort extends Context.Service<
  DecisionRetrievalPort,
  {
    readonly retrieveForContext: (
      input: RetrieveDecisionContextInput,
    ) => Effect.Effect<DecisionRetrievalResult, FactoryMemoryError>;
    readonly indexDecision: (
      record: ScopedDecisionItem,
    ) => Effect.Effect<ScopedDecisionItem, FactoryMemoryError>;
    readonly setProjectEnabled: (
      projectId: ProjectId,
      enabled: boolean,
      actorId?: SteeringAuthorId,
    ) => Effect.Effect<SetProjectMemoryEnabledResult, FactoryMemoryError>;
    readonly setProtection: (
      input: SetDecisionProtectionInput,
    ) => Effect.Effect<ScopedDecisionItem, FactoryMemoryError>;
    readonly getDecision: (
      projectId: ProjectId,
      decisionId: SteeringDecisionId,
    ) => Effect.Effect<Option.Option<ScopedDecisionItem>, FactoryMemoryError>;
  }
>()("t3/factory/memory/DecisionRetrievalPort") {}

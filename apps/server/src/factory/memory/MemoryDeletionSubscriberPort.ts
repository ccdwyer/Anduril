import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import type { FactoryMemoryError } from "@t3tools/contracts/factoryMemory";
import type { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface MemoryPurgeDecisionInput {
  readonly decisionId: SteeringDecisionId;
  readonly projectId: ProjectId | null;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly deletedAtMs: number;
}

export interface MemoryPurgeArtifactInput {
  readonly artifactId: ArtifactId;
  readonly projectId: ProjectId | null;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly deletedAtMs: number;
}

export interface MemoryPurgeResult {
  readonly purged: boolean;
  readonly purgedCount: number;
  readonly purgedAtMs: number;
}

/**
 * F-2 port: synchronous cascading purge subscriber invoked by E-11 `CascadingDeleter` so deleting
 * a decision or artifact atomically purges Milestone F's retrieval store, derived FTS5 index, and
 * in-memory caches.
 */
export class MemoryDeletionSubscriberPort extends Context.Service<
  MemoryDeletionSubscriberPort,
  {
    readonly purgeDecision: (
      input: MemoryPurgeDecisionInput,
    ) => Effect.Effect<MemoryPurgeResult, FactoryMemoryError>;
    readonly purgeArtifact: (
      input: MemoryPurgeArtifactInput,
    ) => Effect.Effect<MemoryPurgeResult, FactoryMemoryError>;
  }
>()("t3/factory/memory/MemoryDeletionSubscriberPort") {}

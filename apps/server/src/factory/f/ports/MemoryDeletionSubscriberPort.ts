import type {
  ArtifactId,
  FactoryMemoryError,
  ProjectId,
  SteeringAuthorId,
  SteeringDecisionId,
} from "@t3tools/contracts";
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
>()("t3/factory/f/ports/MemoryDeletionSubscriberPort") {}

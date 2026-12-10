import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { FactoryIntentRevision } from "./factory.ts";
import { SteeringAuthorId, SteeringDecisionId } from "./factorySteering.ts";

/**
 * Milestone F (`F-1`, `F-2`, `F-3`): Project-scoped long-term decision memory, conflict
 * preservation (never silently merged), supersession exclusion, per-project retrieval toggle,
 * cascading index purge, and role-based memory protection.
 */

export const MemoryProtectionLevel = Schema.Literals(["project_standard", "project_restricted"]);
export type MemoryProtectionLevel = typeof MemoryProtectionLevel.Type;

export const ScopedDecisionState = Schema.Literals(["current", "superseded"]);
export type ScopedDecisionState = typeof ScopedDecisionState.Type;

/**
 * F-1 / F-2: Persisted project-scoped decision item.
 * Superseded decisions are NEVER returned as current; conflicting current decisions sharing a
 * `conflictGroupKey` are surfaced side-by-side in `DecisionConflictPair`.
 */
export const ScopedDecisionItem = Schema.Struct({
  decisionId: SteeringDecisionId,
  projectId: ProjectId,
  ownerId: SteeringAuthorId,
  rationale: TrimmedNonEmptyString,
  alternativesConsidered: Schema.Array(Schema.String),
  scopeKeys: Schema.Array(Schema.String),
  sourceThreadId: ThreadId,
  intentRevision: FactoryIntentRevision,
  protectionLevel: MemoryProtectionLevel,
  state: ScopedDecisionState,
  supersededBy: Schema.NullOr(SteeringDecisionId),
  conflictGroupKey: Schema.NullOr(TrimmedNonEmptyString),
  decidedAtMs: NonNegativeInt,
});
export type ScopedDecisionItem = typeof ScopedDecisionItem.Type;

/**
 * F-1: Competing current decisions with overlapping scope returned side-by-side so conflicting
 * decisions are never silently resolved.
 */
export const DecisionConflictPair = Schema.Struct({
  conflictGroupKey: TrimmedNonEmptyString,
  scopeSummary: Schema.String,
  competingDecisions: Schema.Array(ScopedDecisionItem),
});
export type DecisionConflictPair = typeof DecisionConflictPair.Type;

/** F-1: Scoped decision retrieval response for a single project. */
export const DecisionRetrievalResult = Schema.Struct({
  projectId: ProjectId,
  currentDecisions: Schema.Array(ScopedDecisionItem),
  conflicts: Schema.Array(DecisionConflictPair),
  retrievalEnabled: Schema.Boolean,
});
export type DecisionRetrievalResult = typeof DecisionRetrievalResult.Type;

export const FACTORY_MEMORY_WS_METHODS = {
  retrieveDecisions: "factory.memory.retrieveDecisions",
  setProjectRetrievalEnabled: "factory.memory.setProjectRetrievalEnabled",
  deleteDecisionFromMemory: "factory.memory.deleteDecisionFromMemory",
  setDecisionProtection: "factory.memory.setDecisionProtection",
} as const;

export const FactoryMemoryRetrieveDecisionsInput = Schema.Struct({
  projectId: ProjectId,
  query: Schema.optional(Schema.String),
  scopeKeys: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  limit: Schema.optional(PositiveInt),
});
export type FactoryMemoryRetrieveDecisionsInput = typeof FactoryMemoryRetrieveDecisionsInput.Type;

export const FactoryMemoryRetrieveDecisionsResult = DecisionRetrievalResult;
export type FactoryMemoryRetrieveDecisionsResult = typeof FactoryMemoryRetrieveDecisionsResult.Type;

export const FactoryMemorySetProjectRetrievalEnabledInput = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
});
export type FactoryMemorySetProjectRetrievalEnabledInput =
  typeof FactoryMemorySetProjectRetrievalEnabledInput.Type;

export const FactoryMemorySetProjectRetrievalEnabledResult = Schema.Struct({
  projectId: ProjectId,
  enabled: Schema.Boolean,
  updatedAtMs: NonNegativeInt,
});
export type FactoryMemorySetProjectRetrievalEnabledResult =
  typeof FactoryMemorySetProjectRetrievalEnabledResult.Type;

export const FactoryMemoryDeleteDecisionInput = Schema.Struct({
  projectId: ProjectId,
  decisionId: SteeringDecisionId,
  reason: TrimmedNonEmptyString,
});
export type FactoryMemoryDeleteDecisionInput = typeof FactoryMemoryDeleteDecisionInput.Type;

export const FactoryMemoryDeleteDecisionResult = Schema.Struct({
  projectId: ProjectId,
  decisionId: SteeringDecisionId,
  purged: Schema.Boolean,
  purgedIndexCount: NonNegativeInt,
  purgedAtMs: NonNegativeInt,
});
export type FactoryMemoryDeleteDecisionResult = typeof FactoryMemoryDeleteDecisionResult.Type;

export const FactoryMemorySetDecisionProtectionInput = Schema.Struct({
  projectId: ProjectId,
  decisionId: SteeringDecisionId,
  protectionLevel: MemoryProtectionLevel,
});
export type FactoryMemorySetDecisionProtectionInput =
  typeof FactoryMemorySetDecisionProtectionInput.Type;

export const FactoryMemorySetDecisionProtectionResult = Schema.Struct({
  decision: ScopedDecisionItem,
});
export type FactoryMemorySetDecisionProtectionResult =
  typeof FactoryMemorySetDecisionProtectionResult.Type;

export class FactoryMemoryError extends Schema.TaggedError<FactoryMemoryError>()(
  "FactoryMemoryError",
  {
    reason: Schema.Literals([
      "not_found",
      "not_permitted",
      "restricted_memory",
      "project_boundary_violation",
      "legal_hold_active",
      "invalid_input",
      "store",
      "unimplemented",
    ]),
    message: Schema.String,
    projectId: Schema.optional(ProjectId),
  },
) {}

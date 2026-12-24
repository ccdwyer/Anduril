// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic SHA-256 digests for fake manifests and sanitization checks.
import * as NodeCrypto from "node:crypto";

import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryRunId } from "@t3tools/contracts/factory";
import type { ArtifactId, Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  CanaryRolloutId,
  type CanaryRolloutState,
  type DataSplitRole,
  FactoryImprovementError,
  FailureClusterId,
  type FailureClusterView,
  type ImprovementProposal,
  OfflineEvalId,
  type OfflineEvalCaseDiff,
  type OfflineEvalReport,
  type OfflineEvalVerdict,
  OutcomeReportId,
  type OwnerDecisionRecord,
  type PromotionOutcomeReport,
  ProposalId,
  type ProposalTargetKind,
  type SplitEntityKind,
  SplitManifestId,
  type SplitManifestView,
  type SplitMemberEntry,
} from "@t3tools/contracts/factoryImprovement";
import {
  type DecisionConflictPair,
  type DecisionRetrievalResult,
  FactoryMemoryError,
  type ScopedDecisionItem,
} from "@t3tools/contracts/factoryMemory";
import type { AttributableRunOutcome } from "@t3tools/contracts/factoryOrg";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId, SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import {
  type CanaryOverrideResolution,
  CanaryVersionOverridePort,
  type RecordCanaryVerdictInput,
  type RecordOwnerDecisionInput,
  type StartCanaryInput,
} from "../canary/CanaryVersionOverridePort.ts";
import { type CreateDisjointSplitInput, DataSplitPort } from "../splits/DataSplitPort.ts";
import {
  DecisionRetrievalPort,
  type RetrieveDecisionContextInput,
  type SetDecisionProtectionInput,
} from "../../memory/DecisionRetrievalPort.ts";
import { FailureMiningPort, type ListFailureClustersInput } from "../mining/FailureMiningPort.ts";
import {
  MemoryDeletionSubscriberPort,
  type MemoryPurgeArtifactInput,
  type MemoryPurgeDecisionInput,
} from "../../memory/MemoryDeletionSubscriberPort.ts";
import { type EvaluateProposalInput, OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import {
  type GenerateOutcomeReportInput,
  OutcomeReportPort,
} from "../outcomes/OutcomeReportPort.ts";
import { type CreateProposalInput, ProposalStorePort } from "../proposals/ProposalStorePort.ts";

const sha256Hex = (input: string): Sha256Hex =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

const tokenizeForFts = (text: string): ReadonlyArray<string> =>
  text
    .toLowerCase()
    .split(/[^a-z0-9._-]+/)
    .filter((token) => token.length >= 2);

const RESTRICTED_MEMORY_ROLES: ReadonlySet<FactoryProjectRole> = new Set([
  "owner",
  "operator",
  "workflow_admin",
]);

const canReadRestrictedMemory = (roles?: ReadonlyArray<FactoryProjectRole>): boolean =>
  roles !== undefined && roles.some((role) => RESTRICTED_MEMORY_ROLES.has(role));

const serializeJsonDeterministic = (value: Schema.Json): string => {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeJsonDeterministic(item)).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${k}:${serializeJsonDeterministic(v)}`).join(",")}}`;
};

const UNSANITIZED_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\bghp_[A-Za-z0-9]{8,}\b/,
  /BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY/,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
];

const SELF_BLESSING_EVALUATOR_PATTERN =
  /(?:verifier[._/-]?evaluator|eval[._/-]?grader|judg(?:e|ing)[._/-]?fixture|held[._/-]?out)/i;

const computeMedian = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

const computeMean = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
};

export interface FakeMemoryPurgeLogEntry {
  readonly kind: "decision" | "artifact";
  readonly targetId: string;
  readonly projectId: ProjectId | null;
  readonly actorId: SteeringAuthorId;
  readonly reason: string;
  readonly purgedCount: number;
  readonly purgedAtMs: number;
}

export interface FakeMemoryBundle {
  readonly decisionRetrieval: DecisionRetrievalPort["Service"];
  readonly deletionSubscriber: MemoryDeletionSubscriberPort["Service"];
  readonly linkArtifactToDecision: (artifactId: ArtifactId, decisionId: SteeringDecisionId) => void;
  readonly getFtsTokens: (decisionId: SteeringDecisionId) => ReadonlySet<string> | undefined;
  readonly getPurgeLog: () => ReadonlyArray<FakeMemoryPurgeLogEntry>;
  readonly getStoredDecisionCount: (projectId: ProjectId) => number;
}

/**
 * Deterministic in-memory `DecisionRetrievalPort` + `MemoryDeletionSubscriberPort` fake (`F-1`..`F-3`).
 */
export const makeFakeMemoryPorts = (): FakeMemoryBundle => {
  const decisions = new Map<SteeringDecisionId, ScopedDecisionItem>();
  const ftsIndex = new Map<SteeringDecisionId, Set<string>>();
  const artifactLinks = new Map<ArtifactId, Set<SteeringDecisionId>>();
  const projectEnabled = new Map<ProjectId, boolean>();
  const queryCache = new Map<string, DecisionRetrievalResult>();
  const purgeLog: Array<FakeMemoryPurgeLogEntry> = [];

  const indexTokens = (item: ScopedDecisionItem): void => {
    const tokens = new Set<string>([
      ...tokenizeForFts(item.rationale),
      ...item.alternativesConsidered.flatMap(tokenizeForFts),
      ...item.scopeKeys.flatMap(tokenizeForFts),
      ...(item.conflictGroupKey !== null ? tokenizeForFts(item.conflictGroupKey) : []),
    ]);
    ftsIndex.set(item.decisionId, tokens);
  };

  const removeDecisionInternal = (decisionId: SteeringDecisionId): number => {
    let purgedCount = 0;
    if (decisions.delete(decisionId)) purgedCount += 1;
    if (ftsIndex.delete(decisionId)) purgedCount += 1;
    for (const linked of artifactLinks.values()) {
      linked.delete(decisionId);
    }
    queryCache.clear();
    return purgedCount;
  };

  const decisionRetrieval = DecisionRetrievalPort.of({
    indexDecision: Effect.fn("FakeDecisionRetrieval.indexDecision")((record) =>
      Effect.sync(() => {
        decisions.set(record.decisionId, record);
        indexTokens(record);
        queryCache.clear();
        return record;
      }),
    ),

    setProjectEnabled: Effect.fn("FakeDecisionRetrieval.setProjectEnabled")(
      function* (projectId, enabled) {
        const updatedAtMs = yield* Clock.currentTimeMillis;
        projectEnabled.set(projectId, enabled);
        queryCache.clear();
        return { projectId, enabled, updatedAtMs };
      },
    ),

    setProtection: Effect.fn("FakeDecisionRetrieval.setProtection")(function* (
      input: SetDecisionProtectionInput,
    ) {
      const existing = decisions.get(input.decisionId);
      if (existing === undefined || existing.projectId !== input.projectId) {
        return yield* new FactoryMemoryError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Decision ${input.decisionId} not found in project ${input.projectId}.`,
        });
      }
      if (
        input.level === "project_restricted" &&
        input.actorRoles !== undefined &&
        !canReadRestrictedMemory(input.actorRoles)
      ) {
        return yield* new FactoryMemoryError({
          reason: "not_permitted",
          projectId: input.projectId,
          message: `Actor ${input.actorId} lacks permission to restrict memory protection.`,
        });
      }
      const updated: ScopedDecisionItem = {
        ...existing,
        protectionLevel: input.level,
      };
      decisions.set(updated.decisionId, updated);
      queryCache.clear();
      return updated;
    }),

    getDecision: Effect.fn("FakeDecisionRetrieval.getDecision")((projectId, decisionId) =>
      Effect.sync(() => {
        const item = decisions.get(decisionId);
        if (item === undefined || item.projectId !== projectId) {
          return Option.none();
        }
        return Option.some(item);
      }),
    ),

    retrieveForContext: Effect.fn("FakeDecisionRetrieval.retrieveForContext")(
      (input: RetrieveDecisionContextInput) =>
        Effect.sync(() => {
          const enabled = projectEnabled.get(input.projectId) ?? true;
          if (!enabled) {
            return {
              projectId: input.projectId,
              currentDecisions: [],
              conflicts: [],
              retrievalEnabled: false,
            } satisfies DecisionRetrievalResult;
          }

          const allowRestricted = canReadRestrictedMemory(input.actorRoles);
          const queryTokens =
            input.query !== undefined && input.query.trim().length > 0
              ? tokenizeForFts(input.query)
              : [];
          const scopeFilter =
            input.scopeKeys !== undefined && input.scopeKeys.length > 0
              ? new Set(input.scopeKeys)
              : undefined;

          const matched: Array<ScopedDecisionItem> = [];
          for (const item of decisions.values()) {
            // Strict single-project boundary (never cross-project, even under prompt injection queries).
            if (item.projectId !== input.projectId) continue;
            // Superseded decisions are NEVER returned as current.
            if (item.state !== "current" || item.supersededBy !== null) continue;
            // Restricted decisions require authorized role.
            if (item.protectionLevel === "project_restricted" && !allowRestricted) continue;
            if (scopeFilter !== undefined && !item.scopeKeys.some((key) => scopeFilter.has(key))) {
              continue;
            }
            if (queryTokens.length > 0) {
              const itemTokens = ftsIndex.get(item.decisionId);
              if (itemTokens === undefined || !queryTokens.some((tok) => itemTokens.has(tok))) {
                continue;
              }
            }
            matched.push(item);
          }

          matched.sort(
            (a, b) => a.decidedAtMs - b.decidedAtMs || a.decisionId.localeCompare(b.decisionId),
          );
          const limited = input.limit !== undefined ? matched.slice(0, input.limit) : matched;

          const byConflictGroup = new Map<string, Array<ScopedDecisionItem>>();
          for (const item of limited) {
            if (item.conflictGroupKey !== null) {
              const group = byConflictGroup.get(item.conflictGroupKey) ?? [];
              group.push(item);
              byConflictGroup.set(item.conflictGroupKey, group);
            }
          }

          const conflicts: Array<DecisionConflictPair> = [];
          for (const [groupKey, competingDecisions] of byConflictGroup.entries()) {
            if (competingDecisions.length >= 2) {
              const scopeUnion = [
                ...new Set(competingDecisions.flatMap((decision) => decision.scopeKeys)),
              ].toSorted();
              conflicts.push({
                conflictGroupKey: TrimmedNonEmptyString.make(groupKey),
                scopeSummary: scopeUnion.join(", "),
                competingDecisions,
              });
            }
          }

          const result: DecisionRetrievalResult = {
            projectId: input.projectId,
            currentDecisions: limited,
            conflicts,
            retrievalEnabled: true,
          };
          queryCache.set(`${input.projectId}:${input.actorId}:${input.query ?? ""}`, result);
          return result;
        }),
    ),
  });

  const deletionSubscriber = MemoryDeletionSubscriberPort.of({
    purgeDecision: Effect.fn("FakeMemoryDeletionSubscriber.purgeDecision")(function* (
      input: MemoryPurgeDecisionInput,
    ) {
      const existing = decisions.get(input.decisionId);
      if (
        existing !== undefined &&
        input.projectId !== null &&
        existing.projectId !== input.projectId
      ) {
        return yield* new FactoryMemoryError({
          reason: "project_boundary_violation",
          projectId: input.projectId,
          message: `Decision ${input.decisionId} does not belong to project ${input.projectId}.`,
        });
      }
      const purgedCount = removeDecisionInternal(input.decisionId);
      purgeLog.push({
        kind: "decision",
        targetId: input.decisionId,
        projectId: input.projectId,
        actorId: input.actorId,
        reason: input.reason,
        purgedCount,
        purgedAtMs: input.deletedAtMs,
      });
      return {
        purged: purgedCount > 0,
        purgedCount,
        purgedAtMs: input.deletedAtMs,
      };
    }),

    purgeArtifact: Effect.fn("FakeMemoryDeletionSubscriber.purgeArtifact")(
      (input: MemoryPurgeArtifactInput) =>
        Effect.sync(() => {
          const linked = artifactLinks.get(input.artifactId);
          let purgedCount = 0;
          if (linked !== undefined) {
            const linkedIds = Array.from(linked);
            for (const decisionId of linkedIds) {
              const item = decisions.get(decisionId);
              if (
                item !== undefined &&
                input.projectId !== null &&
                item.projectId !== input.projectId
              ) {
                continue;
              }
              purgedCount += removeDecisionInternal(decisionId);
            }
            artifactLinks.delete(input.artifactId);
          }
          purgeLog.push({
            kind: "artifact",
            targetId: input.artifactId,
            projectId: input.projectId,
            actorId: input.actorId,
            reason: input.reason,
            purgedCount,
            purgedAtMs: input.deletedAtMs,
          });
          return {
            purged: purgedCount > 0,
            purgedCount,
            purgedAtMs: input.deletedAtMs,
          };
        }),
    ),
  });

  return {
    decisionRetrieval,
    deletionSubscriber,
    linkArtifactToDecision: (artifactId, decisionId) => {
      const set = artifactLinks.get(artifactId) ?? new Set<SteeringDecisionId>();
      set.add(decisionId);
      artifactLinks.set(artifactId, set);
    },
    getFtsTokens: (decisionId) => ftsIndex.get(decisionId),
    getPurgeLog: () => [...purgeLog],
    getStoredDecisionCount: (projectId) =>
      [...decisions.values()].filter((item) => item.projectId === projectId).length,
  };
};

export interface FakeOfflineEvalFixtureCase {
  readonly caseId: string;
  readonly baselinePassed: boolean;
  readonly candidatePassed: boolean;
  readonly groundTruthPassed: boolean;
  readonly baselineCostUsd: number;
  readonly candidateCostUsd: number;
  readonly notes?: string;
}

export interface FakeCanaryRunTelemetry {
  readonly runId: FactoryRunId;
  readonly isFalsePass: boolean;
  readonly isFalseFailure: boolean;
  readonly costUsd: number;
  readonly failureSignatureRecurred: boolean;
}

export interface FakeFPortsBundle {
  readonly memory: FakeMemoryBundle;
  readonly failureMining: FailureMiningPort["Service"];
  readonly dataSplit: DataSplitPort["Service"];
  readonly proposalStore: ProposalStorePort["Service"];
  readonly offlineEval: OfflineEvalPort["Service"];
  readonly canaryOverride: CanaryVersionOverridePort["Service"];
  readonly outcomeReport: OutcomeReportPort["Service"];
  readonly seedRunOutcomes: (outcomes: ReadonlyArray<AttributableRunOutcome>) => void;
  readonly registerHeldOutCases: (
    proposalId: ProposalId,
    cases: ReadonlyArray<FakeOfflineEvalFixtureCase>,
  ) => void;
  readonly layer: Layer.Layer<
    | DecisionRetrievalPort
    | MemoryDeletionSubscriberPort
    | FailureMiningPort
    | DataSplitPort
    | ProposalStorePort
    | OfflineEvalPort
    | CanaryVersionOverridePort
    | OutcomeReportPort
  >;
}

/**
 * Complete deterministic in-memory fake suite for all 8 Milestone F ports (`F-1`..`F-10`).
 * Enforces every Milestone F safety invariant so Wave 1 builders can test against realistic port
 * contracts in isolation without SQLite.
 */
export const makeFakeFPorts = (): FakeFPortsBundle => {
  const memory = makeFakeMemoryPorts();

  const runOutcomes: Array<AttributableRunOutcome> = [];
  const clustersById = new Map<FailureClusterId, FailureClusterView>();
  const clusterRunsById = new Map<FailureClusterId, Array<AttributableRunOutcome>>();
  const splitsById = new Map<SplitManifestId, SplitManifestView>();
  const proposalsById = new Map<ProposalId, ImprovementProposal>();
  const heldOutCasesByProposal = new Map<ProposalId, ReadonlyArray<FakeOfflineEvalFixtureCase>>();
  const evalReportsById = new Map<OfflineEvalId, OfflineEvalReport>();
  const latestEvalByProposal = new Map<ProposalId, OfflineEvalReport>();
  const ownerDecisionsByProposal = new Map<ProposalId, OwnerDecisionRecord>();
  const rolloutsById = new Map<CanaryRolloutId, CanaryRolloutState>();
  const canaryTelemetryByRollout = new Map<CanaryRolloutId, Array<FakeCanaryRunTelemetry>>();
  const overrideIndex = new Map<string, CanaryOverrideResolution>();
  const outcomeReportsById = new Map<OutcomeReportId, PromotionOutcomeReport>();
  const outcomeReportsByKey = new Map<string, PromotionOutcomeReport>();

  let splitSeq = 0;
  let proposalSeq = 0;
  let evalSeq = 0;
  let rolloutSeq = 0;
  let reportSeq = 0;

  const overrideKey = (projectId: ProjectId, targetKind: ProposalTargetKind, targetRef: string) =>
    `${projectId}::${targetKind}::${targetRef}`;

  const failureMining = FailureMiningPort.of({
    clusterFailures: Effect.fn("FakeFailureMining.clusterFailures")((projectId, sinceMs) =>
      Effect.sync(() => {
        const grouped = new Map<string, Array<AttributableRunOutcome>>();
        for (const outcome of runOutcomes) {
          if (outcome.projectId !== projectId) continue;
          if (sinceMs !== undefined && outcome.completedAtMs < sinceMs) continue;
          for (const sig of outcome.failureSignatures) {
            const list = grouped.get(sig) ?? [];
            list.push(outcome);
            grouped.set(sig, list);
          }
        }

        const views: Array<FailureClusterView> = [];
        for (const [signature, outcomes] of [...grouped.entries()].toSorted(([a], [b]) =>
          a.localeCompare(b),
        )) {
          const sorted = [...outcomes].toSorted((a, b) => a.completedAtMs - b.completedAtMs);
          const clusterId = FailureClusterId.make(
            `cluster:${sha256Hex(`${projectId}:${signature}`).slice(0, 12)}`,
          );
          const parts = signature.split(".");
          const normalizedCategory =
            parts.length >= 2 ? `${parts[0]}.${parts[1]}` : (parts[0] ?? "general");
          const firstSeenAtMs = sorted[0]?.completedAtMs ?? 0;
          const lastSeenAtMs = sorted[sorted.length - 1]?.completedAtMs ?? 0;
          const sourceRunIds = [...new Set(sorted.map((item) => item.runId))];
          const view: FailureClusterView = {
            clusterId,
            projectId,
            signature: TrimmedNonEmptyString.make(signature),
            normalizedCategory: TrimmedNonEmptyString.make(normalizedCategory),
            runCount: sourceRunIds.length,
            sourceRunIds,
            sampleSummary: `Recurring signature ${signature} across ${sourceRunIds.length} run(s).`,
            firstSeenAtMs,
            lastSeenAtMs,
          };
          clustersById.set(clusterId, view);
          clusterRunsById.set(clusterId, sorted);
          views.push(view);
        }
        return views;
      }),
    ),

    listClusters: Effect.fn("FakeFailureMining.listClusters")((input: ListFailureClustersInput) =>
      Effect.sync(() => {
        const matches = [...clustersById.values()]
          .filter(
            (cluster) =>
              cluster.projectId === input.projectId &&
              (input.sinceMs === undefined || cluster.lastSeenAtMs >= input.sinceMs),
          )
          .toSorted((a, b) => b.runCount - a.runCount || a.signature.localeCompare(b.signature));
        return input.limit !== undefined ? matches.slice(0, input.limit) : matches;
      }),
    ),

    getClusterRuns: Effect.fn("FakeFailureMining.getClusterRuns")(function* (projectId, clusterId) {
      const cluster = clustersById.get(clusterId);
      if (cluster === undefined || cluster.projectId !== projectId) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId,
          message: `Failure cluster ${clusterId} not found in project ${projectId}.`,
        });
      }
      return {
        cluster,
        runs: clusterRunsById.get(clusterId) ?? [],
      };
    }),
  });

  const dataSplit = DataSplitPort.of({
    createDisjointSplit: Effect.fn("FakeDataSplit.createDisjointSplit")(function* (
      input: CreateDisjointSplitInput,
    ) {
      const createdAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const formationFixtures = input.proposalFormationFixtureIds ?? [];
      const heldOutFixtures = input.heldOutEvalFixtureIds ?? [];

      const seenRoleByEntity = new Map<string, DataSplitRole>();
      const members: Array<SplitMemberEntry> = [];

      const registerMember = (
        entityKind: SplitEntityKind,
        entityId: string,
        role: DataSplitRole,
      ): string | null => {
        const trimmed = entityId.trim();
        if (trimmed.length === 0) {
          return `Empty ${entityKind} identifier in ${role}.`;
        }
        const key = `${entityKind}:${trimmed}`;
        const existingRole = seenRoleByEntity.get(key);
        if (existingRole !== undefined) {
          return `Entity ${key} appears in both ${existingRole} and ${role} (3-way splits must be strictly disjoint).`;
        }
        seenRoleByEntity.set(key, role);
        members.push({
          entityKind,
          entityId: TrimmedNonEmptyString.make(trimmed),
          role,
        });
        return null;
      };

      const entries: ReadonlyArray<readonly [SplitEntityKind, string, DataSplitRole]> = [
        ...input.proposalFormationRunIds.map((id) => ["run", id, "proposal_formation"] as const),
        ...formationFixtures.map((id) => ["fixture", id, "proposal_formation"] as const),
        ...input.heldOutEvalRunIds.map((id) => ["run", id, "held_out_eval"] as const),
        ...heldOutFixtures.map((id) => ["fixture", id, "held_out_eval"] as const),
        ...input.canaryProjectIds.map((id) => ["project", id, "canary_project"] as const),
      ];

      for (const [kind, entityId, role] of entries) {
        const conflict = registerMember(kind, entityId, role);
        if (conflict !== null) {
          return yield* new FactoryImprovementError({
            reason: "split_overlap_rejected",
            projectId: input.projectId,
            message: conflict,
          });
        }
      }

      if (input.canaryProjectIds.length === 0) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message: "Data split must designate at least one canary project.",
        });
      }

      splitSeq += 1;
      const splitManifestId = SplitManifestId.make(`split:${splitSeq}`);
      const canonicalMembers = [...members]
        .toSorted((a, b) =>
          `${a.entityKind}:${a.entityId}:${a.role}`.localeCompare(
            `${b.entityKind}:${b.entityId}:${b.role}`,
          ),
        )
        .map((m) => `${m.entityKind}:${m.entityId}:${m.role}`)
        .join("|");
      const manifestSha256 = sha256Hex(`${input.projectId}|${canonicalMembers}`);

      const manifest: SplitManifestView = {
        splitManifestId,
        projectId: input.projectId,
        proposalFormationRunIds: [...input.proposalFormationRunIds],
        proposalFormationFixtureIds: formationFixtures.map((id) => TrimmedNonEmptyString.make(id)),
        heldOutEvalRunIds: [...input.heldOutEvalRunIds],
        heldOutEvalFixtureIds: heldOutFixtures.map((id) => TrimmedNonEmptyString.make(id)),
        canaryProjectIds: [...input.canaryProjectIds],
        members,
        manifestSha256,
        createdAtMs,
      };
      splitsById.set(splitManifestId, manifest);
      return manifest;
    }),

    getSplit: Effect.fn("FakeDataSplit.getSplit")((manifestId) =>
      Effect.sync(() => {
        const found = splitsById.get(manifestId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    assertEntityInRole: Effect.fn("FakeDataSplit.assertEntityInRole")(
      function* (manifestId, entityKind, entityId, expectedRole) {
        const manifest = splitsById.get(manifestId);
        if (manifest === undefined) {
          return yield* new FactoryImprovementError({
            reason: "not_found",
            message: `Split manifest ${manifestId} not found.`,
          });
        }
        const member = manifest.members.find(
          (entry) => entry.entityKind === entityKind && entry.entityId === entityId,
        );
        if (member === undefined || member.role !== expectedRole) {
          return yield* new FactoryImprovementError({
            reason: "split_role_mismatch",
            projectId: manifest.projectId,
            message: `Entity ${entityKind}:${entityId} is not assigned to ${expectedRole} in split ${manifestId} (found: ${member?.role ?? "unassigned"}).`,
          });
        }
      },
    ),
  });

  const proposalStore = ProposalStorePort.of({
    createProposal: Effect.fn("FakeProposalStore.createProposal")(function* (
      input: CreateProposalInput,
    ) {
      const createdAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const manifest = splitsById.get(input.splitManifestId);
      if (manifest === undefined) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Split manifest ${input.splitManifestId} not found.`,
        });
      }

      const targetRef = input.targetRef.trim();
      if (targetRef.length === 0) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message: "Proposal targetRef must be non-empty.",
        });
      }

      // Anti-self-blessing guard (F-6): a proposal cannot edit its own held-out judging fixtures
      // or verifier evaluator logic.
      const isHeldOutFixture = manifest.members.some(
        (member) =>
          member.role === "held_out_eval" &&
          (member.entityKind === "fixture" || member.entityKind === "run") &&
          member.entityId === targetRef,
      );
      if (isHeldOutFixture || SELF_BLESSING_EVALUATOR_PATTERN.test(targetRef)) {
        return yield* new FactoryImprovementError({
          reason: "self_blessing_refused",
          projectId: input.projectId,
          message: `Anti-self-blessing guard refused proposal targeting ${input.targetKind}:${targetRef} (held-out fixture or evaluator logic cannot be modified).`,
        });
      }

      // Every sourceRunId cited by the proposal must come strictly from `proposal_formation`.
      for (const runId of input.sourceRunIds) {
        yield* dataSplit.assertEntityInRole(
          input.splitManifestId,
          "run",
          runId,
          "proposal_formation",
        );
      }

      // Sanitization verification (F-6): reject raw secrets/PII and raw project IDs on cross-project proposals.
      const serializedPatch = serializeJsonDeterministic(input.candidatePatchJson);
      for (const pattern of UNSANITIZED_SECRET_PATTERNS) {
        if (
          pattern.test(serializedPatch) ||
          (input.rationale !== undefined && pattern.test(input.rationale))
        ) {
          return yield* new FactoryImprovementError({
            reason: "sanitization_failed",
            projectId: input.projectId,
            message: "Proposal payload failed mandatory secret/PII sanitization check.",
          });
        }
      }
      if (
        input.requestedScope === "cross_project_sanitized" &&
        serializedPatch.includes(input.projectId)
      ) {
        return yield* new FactoryImprovementError({
          reason: "sanitization_failed",
          projectId: input.projectId,
          message: `Cross-project proposal still contains raw project identifier ${input.projectId}.`,
        });
      }

      proposalSeq += 1;
      const proposalId = ProposalId.make(`prop:${proposalSeq}`);
      const proposal: ImprovementProposal = {
        proposalId,
        projectId: input.projectId,
        clusterId: input.clusterId,
        splitManifestId: input.splitManifestId,
        targetKind: input.targetKind,
        targetRef: TrimmedNonEmptyString.make(targetRef),
        ...(input.title !== undefined && input.title.trim().length > 0
          ? { title: TrimmedNonEmptyString.make(input.title.trim()) }
          : {}),
        ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
        candidatePatchJson: input.candidatePatchJson,
        sourceRunIds: [...input.sourceRunIds],
        requestedScope: input.requestedScope,
        sanitizationVerified: true,
        sanitizationDigestSha256: sha256Hex(serializedPatch),
        createdBy: input.createdBy,
        createdAtMs,
      };
      proposalsById.set(proposalId, proposal);
      return proposal;
    }),

    getProposal: Effect.fn("FakeProposalStore.getProposal")((proposalId) =>
      Effect.sync(() => {
        const found = proposalsById.get(proposalId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    listProposals: Effect.fn("FakeProposalStore.listProposals")((projectId, clusterId) =>
      Effect.sync(() => {
        return [...proposalsById.values()].filter(
          (proposal) =>
            proposal.projectId === projectId &&
            (clusterId === undefined || proposal.clusterId === clusterId),
        );
      }),
    ),
  });

  const offlineEval = OfflineEvalPort.of({
    evaluateProposal: Effect.fn("FakeOfflineEval.evaluateProposal")(function* (
      input: EvaluateProposalInput,
    ) {
      const completedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const proposal = proposalsById.get(input.proposalId);
      if (proposal === undefined) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          message: `Proposal ${input.proposalId} not found.`,
        });
      }
      const manifest = splitsById.get(proposal.splitManifestId);
      if (manifest === undefined) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: proposal.projectId,
          message: `Split manifest ${proposal.splitManifestId} not found.`,
        });
      }

      const rawCases = heldOutCasesByProposal.get(proposal.proposalId) ?? [];
      const minRequiredCases = input.minRequiredCases ?? 5;

      // Every evaluated case MUST belong strictly to `held_out_eval` (as fixture or run).
      const caseDiffs: Array<OfflineEvalCaseDiff> = [];
      for (const evalCase of rawCases) {
        const isHeldOut = manifest.members.some(
          (member) =>
            member.role === "held_out_eval" &&
            (member.entityKind === "fixture" || member.entityKind === "run") &&
            member.entityId === evalCase.caseId,
        );
        if (!isHeldOut) {
          return yield* new FactoryImprovementError({
            reason: "split_role_mismatch",
            projectId: proposal.projectId,
            message: `Evaluation case ${evalCase.caseId} is not in held_out_eval for split ${manifest.splitManifestId}.`,
          });
        }
        caseDiffs.push({
          caseId: TrimmedNonEmptyString.make(evalCase.caseId),
          baselinePassed: evalCase.baselinePassed,
          candidatePassed: evalCase.candidatePassed,
          groundTruthPassed: evalCase.groundTruthPassed,
          baselineFalsePass: evalCase.baselinePassed && !evalCase.groundTruthPassed,
          candidateFalsePass: evalCase.candidatePassed && !evalCase.groundTruthPassed,
          baselineFalseFailure: !evalCase.baselinePassed && evalCase.groundTruthPassed,
          candidateFalseFailure: !evalCase.candidatePassed && evalCase.groundTruthPassed,
          baselineCostUsd: evalCase.baselineCostUsd,
          candidateCostUsd: evalCase.candidateCostUsd,
          ...(evalCase.notes !== undefined ? { notes: evalCase.notes } : {}),
        });
      }

      const matchedCaseCount = caseDiffs.length;
      const baselineFalsePasses = caseDiffs.filter((c) => c.baselineFalsePass).length;
      const candidateFalsePasses = caseDiffs.filter((c) => c.candidateFalsePass).length;
      const baselineFalseFailures = caseDiffs.filter((c) => c.baselineFalseFailure).length;
      const candidateFalseFailures = caseDiffs.filter((c) => c.candidateFalseFailure).length;
      const baselineMedianCostUsd = computeMedian(caseDiffs.map((c) => c.baselineCostUsd));
      const candidateMedianCostUsd = computeMedian(caseDiffs.map((c) => c.candidateCostUsd));

      // Non-negotiable F-7 rules:
      // 1. Any false-pass increase ALWAYS fails unconditionally (even if cost drops).
      // 2. Sparse matched cases (< minRequiredCases) ALWAYS yields `inconclusive` (never `pass`).
      let verdict: OfflineEvalVerdict;
      if (candidateFalsePasses > baselineFalsePasses) {
        verdict = "fail_false_pass_increase";
      } else if (matchedCaseCount < minRequiredCases) {
        verdict = "inconclusive";
      } else if (candidateFalseFailures > baselineFalseFailures) {
        verdict = "fail_regression";
      } else {
        verdict = "pass";
      }

      evalSeq += 1;
      const evalId = OfflineEvalId.make(`eval:${evalSeq}`);
      const report: OfflineEvalReport = {
        evalId,
        proposalId: proposal.proposalId,
        splitManifestId: proposal.splitManifestId,
        matchedCaseCount,
        minRequiredCases,
        baselineFalsePasses,
        candidateFalsePasses,
        baselineFalseFailures,
        candidateFalseFailures,
        baselineMedianCostUsd,
        candidateMedianCostUsd,
        verdict,
        caseDiffs,
        completedAtMs,
      };
      evalReportsById.set(evalId, report);
      latestEvalByProposal.set(proposal.proposalId, report);
      return report;
    }),

    getReport: Effect.fn("FakeOfflineEval.getReport")((evalId) =>
      Effect.sync(() => {
        const found = evalReportsById.get(evalId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    getLatestReportForProposal: Effect.fn("FakeOfflineEval.getLatestReportForProposal")(
      (proposalId) =>
        Effect.sync(() => {
          const found = latestEvalByProposal.get(proposalId);
          return found === undefined ? Option.none() : Option.some(found);
        }),
    ),
  });

  const canaryOverride = CanaryVersionOverridePort.of({
    resolveOverride: Effect.fn("FakeCanaryOverride.resolveOverride")(
      (projectId, targetKind, targetRef) =>
        Effect.sync(() => {
          const found = overrideIndex.get(overrideKey(projectId, targetKind, targetRef));
          return found === undefined ? Option.none() : Option.some(found);
        }),
    ),

    recordOwnerDecision: Effect.fn("FakeCanaryOverride.recordOwnerDecision")(function* (
      input: RecordOwnerDecisionInput,
    ) {
      const decidedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const proposal = proposalsById.get(input.proposalId);
      if (proposal === undefined || proposal.projectId !== input.projectId) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
        });
      }
      const evalReport = evalReportsById.get(input.evalId);
      if (evalReport === undefined || evalReport.proposalId !== input.proposalId) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Offline evaluation ${input.evalId} not found for proposal ${input.proposalId}.`,
        });
      }
      if (input.decision === "approve" && evalReport.verdict !== "pass") {
        return yield* new FactoryImprovementError({
          reason: "eval_not_passed",
          projectId: input.projectId,
          message: `Cannot approve proposal ${input.proposalId}: offline evaluation verdict is ${evalReport.verdict}.`,
        });
      }
      const decision: OwnerDecisionRecord = {
        proposalId: input.proposalId,
        evalId: input.evalId,
        ownerId: input.ownerId,
        decision: input.decision,
        allowedScope: input.allowedScope,
        rationale: TrimmedNonEmptyString.make(input.rationale.trim()),
        decidedAtMs,
      };
      ownerDecisionsByProposal.set(input.proposalId, decision);
      return decision;
    }),

    getOwnerDecision: Effect.fn("FakeCanaryOverride.getOwnerDecision")((proposalId) =>
      Effect.sync(() => {
        const found = ownerDecisionsByProposal.get(proposalId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    startCanary: Effect.fn("FakeCanaryOverride.startCanary")(function* (input: StartCanaryInput) {
      const startedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const proposal = proposalsById.get(input.proposalId);
      if (proposal === undefined || proposal.projectId !== input.projectId) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          projectId: input.projectId,
          message: `Proposal ${input.proposalId} not found in project ${input.projectId}.`,
        });
      }

      const ownerDecision = ownerDecisionsByProposal.get(input.proposalId);
      if (ownerDecision === undefined || ownerDecision.decision !== "approve") {
        return yield* new FactoryImprovementError({
          reason: "owner_decision_required",
          projectId: input.projectId,
          message: `Proposal ${input.proposalId} cannot start canary without an explicit owner approval decision.`,
        });
      }

      const evalReport = evalReportsById.get(ownerDecision.evalId);
      if (evalReport === undefined || evalReport.verdict !== "pass") {
        return yield* new FactoryImprovementError({
          reason: "eval_not_passed",
          projectId: input.projectId,
          message: `Proposal ${input.proposalId} does not have a passing offline evaluation.`,
        });
      }

      // Canary project MUST come from the proposal's immutable `canary_project` split set.
      yield* dataSplit
        .assertEntityInRole(
          proposal.splitManifestId,
          "project",
          input.canaryProjectId,
          "canary_project",
        )
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("factory.improvement.canary-project-not-in-split", { cause }),
          ),
          Effect.mapError(
            () =>
              new FactoryImprovementError({
                reason: "canary_project_not_in_split",
                projectId: input.projectId,
                message: `Canary project ${input.canaryProjectId} is not in canary_project set of split ${proposal.splitManifestId}.`,
              }),
          ),
        );

      rolloutSeq += 1;
      const rolloutId = CanaryRolloutId.make(`canary:${rolloutSeq}`);
      const state: CanaryRolloutState = {
        rolloutId,
        proposalId: input.proposalId,
        canaryProjectId: input.canaryProjectId,
        status: "active",
        rollbackPointer: input.rollbackPointer,
        candidateVersion: input.candidateVersion,
        candidateContentSha256: input.candidateContentSha256,
        falsePassCount: 0,
        runCount: 0,
        rollbackReason: null,
        startedAtMs,
        endedAtMs: null,
      };
      rolloutsById.set(rolloutId, state);
      canaryTelemetryByRollout.set(rolloutId, []);

      overrideIndex.set(
        overrideKey(
          input.canaryProjectId,
          input.rollbackPointer.targetKind,
          input.rollbackPointer.targetRef,
        ),
        {
          rolloutId,
          proposalId: input.proposalId,
          canaryProjectId: input.canaryProjectId,
          targetKind: input.rollbackPointer.targetKind,
          targetRef: input.rollbackPointer.targetRef,
          status: "active",
          version: input.candidateVersion,
          contentSha256: input.candidateContentSha256,
        },
      );
      return state;
    }),

    recordCanaryVerdict: Effect.fn("FakeCanaryOverride.recordCanaryVerdict")(function* (
      input: RecordCanaryVerdictInput,
    ) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const current = rolloutsById.get(input.rolloutId);
      if (current === undefined) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          message: `Canary rollout ${input.rolloutId} not found.`,
        });
      }
      if (current.status !== "active") {
        return yield* new FactoryImprovementError({
          reason: "canary_already_closed",
          projectId: current.canaryProjectId,
          message: `Canary rollout ${input.rolloutId} is already ${current.status}.`,
        });
      }

      const telemetry = canaryTelemetryByRollout.get(input.rolloutId) ?? [];
      telemetry.push({
        runId: input.runId,
        isFalsePass: input.isFalsePass,
        isFalseFailure: input.isFalseFailure ?? false,
        costUsd: input.costUsd ?? 0,
        failureSignatureRecurred: input.failureSignatureRecurred ?? false,
      });
      canaryTelemetryByRollout.set(input.rolloutId, telemetry);

      const nextFalsePasses = current.falsePassCount + (input.isFalsePass ? 1 : 0);
      const nextRunCount = current.runCount + 1;

      // Non-negotiable F-9 invariant: automatic rollback on the VERY FIRST false pass.
      if (nextFalsePasses >= 1) {
        const autoRolledBack: CanaryRolloutState = {
          ...current,
          status: "auto_rolled_back",
          falsePassCount: nextFalsePasses,
          runCount: nextRunCount,
          rollbackReason: `Automatic rollback triggered by false pass on run ${input.runId}.`,
          endedAtMs: nowMs,
        };
        rolloutsById.set(input.rolloutId, autoRolledBack);
        overrideIndex.set(
          overrideKey(
            current.canaryProjectId,
            current.rollbackPointer.targetKind,
            current.rollbackPointer.targetRef,
          ),
          {
            rolloutId: current.rolloutId,
            proposalId: current.proposalId,
            canaryProjectId: current.canaryProjectId,
            targetKind: current.rollbackPointer.targetKind,
            targetRef: current.rollbackPointer.targetRef,
            status: "rolled_back",
            version: current.rollbackPointer.previousVersion,
            contentSha256: current.rollbackPointer.previousContentSha256,
          },
        );
        return autoRolledBack;
      }

      const updated: CanaryRolloutState = {
        ...current,
        falsePassCount: nextFalsePasses,
        runCount: nextRunCount,
      };
      rolloutsById.set(input.rolloutId, updated);
      return updated;
    }),

    rollback: Effect.fn("FakeCanaryOverride.rollback")(
      function* (rolloutId, reason, _actorId, nowMsOverride) {
        const nowMs = nowMsOverride ?? (yield* Clock.currentTimeMillis);
        const current = rolloutsById.get(rolloutId);
        if (current === undefined) {
          return yield* new FactoryImprovementError({
            reason: "not_found",
            message: `Canary rollout ${rolloutId} not found.`,
          });
        }
        if (current.status !== "active") {
          return yield* new FactoryImprovementError({
            reason: "canary_already_closed",
            projectId: current.canaryProjectId,
            message: `Canary rollout ${rolloutId} is already ${current.status}.`,
          });
        }

        const rolledBack: CanaryRolloutState = {
          ...current,
          status: "manual_rolled_back",
          rollbackReason: reason,
          endedAtMs: nowMs,
        };
        rolloutsById.set(rolloutId, rolledBack);
        overrideIndex.set(
          overrideKey(
            current.canaryProjectId,
            current.rollbackPointer.targetKind,
            current.rollbackPointer.targetRef,
          ),
          {
            rolloutId: current.rolloutId,
            proposalId: current.proposalId,
            canaryProjectId: current.canaryProjectId,
            targetKind: current.rollbackPointer.targetKind,
            targetRef: current.rollbackPointer.targetRef,
            status: "rolled_back",
            version: current.rollbackPointer.previousVersion,
            contentSha256: current.rollbackPointer.previousContentSha256,
          },
        );
        return rolledBack;
      },
    ),

    getRollout: Effect.fn("FakeCanaryOverride.getRollout")((rolloutId) =>
      Effect.sync(() => {
        const found = rolloutsById.get(rolloutId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),
  });

  const outcomeReport = OutcomeReportPort.of({
    generateReport: Effect.fn("FakeOutcomeReport.generateReport")(function* (
      input: GenerateOutcomeReportInput,
    ) {
      const generatedAtMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const proposal = proposalsById.get(input.proposalId);
      const rollout = rolloutsById.get(input.rolloutId);
      if (
        proposal === undefined ||
        rollout === undefined ||
        rollout.proposalId !== proposal.proposalId
      ) {
        return yield* new FactoryImprovementError({
          reason: "not_found",
          message: `Proposal ${input.proposalId} or rollout ${input.rolloutId} not found.`,
        });
      }

      const cluster = clustersById.get(proposal.clusterId);
      const baselineRuns = runOutcomes.filter(
        (outcome) => outcome.projectId === proposal.projectId,
      );
      const baselineRunCount = baselineRuns.length;
      const baselineRecurredCount =
        cluster === undefined
          ? 0
          : baselineRuns.filter((run) => run.failureSignatures.includes(cluster.signature)).length;
      const baselineRecurrenceRate =
        baselineRunCount > 0 ? baselineRecurredCount / baselineRunCount : 0;
      const latestEval = latestEvalByProposal.get(proposal.proposalId);
      const baselineFalsePasses = latestEval?.baselineFalsePasses ?? 0;
      const baselineFalseFailures = latestEval?.baselineFalseFailures ?? 0;
      const baselineMeanCostUsd = computeMean(baselineRuns.map((run) => run.totalCostUsd));

      const promotedTelemetry = canaryTelemetryByRollout.get(rollout.rolloutId) ?? [];
      const promotedRunCount = promotedTelemetry.length;
      const promotedRecurredCount = promotedTelemetry.filter(
        (entry) => entry.failureSignatureRecurred,
      ).length;
      const promotedRecurrenceRate =
        promotedRunCount > 0 ? promotedRecurredCount / promotedRunCount : 0;
      const promotedFalsePasses = promotedTelemetry.filter((entry) => entry.isFalsePass).length;
      const promotedFalseFailures = promotedTelemetry.filter(
        (entry) => entry.isFalseFailure,
      ).length;
      const promotedMeanCostUsd = computeMean(promotedTelemetry.map((entry) => entry.costUsd));

      reportSeq += 1;
      const reportId = OutcomeReportId.make(`outcome:${reportSeq}`);
      const report: PromotionOutcomeReport = {
        reportId,
        proposalId: proposal.proposalId,
        rolloutId: rollout.rolloutId,
        baselineRunCount,
        promotedRunCount,
        baselineRecurrenceRate,
        promotedRecurrenceRate,
        baselineFalsePasses,
        promotedFalsePasses,
        baselineFalseFailures,
        promotedFalseFailures,
        baselineMeanCostUsd,
        promotedMeanCostUsd,
        generatedAtMs,
      };
      outcomeReportsById.set(reportId, report);
      outcomeReportsByKey.set(`${proposal.proposalId}:${rollout.rolloutId}`, report);
      return report;
    }),

    getReport: Effect.fn("FakeOutcomeReport.getReport")((reportId) =>
      Effect.sync(() => {
        const found = outcomeReportsById.get(reportId);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),

    getReportByRollout: Effect.fn("FakeOutcomeReport.getReportByRollout")((proposalId, rolloutId) =>
      Effect.sync(() => {
        const found = outcomeReportsByKey.get(`${proposalId}:${rolloutId}`);
        return found === undefined ? Option.none() : Option.some(found);
      }),
    ),
  });

  const layer = Layer.mergeAll(
    Layer.succeed(DecisionRetrievalPort, memory.decisionRetrieval),
    Layer.succeed(MemoryDeletionSubscriberPort, memory.deletionSubscriber),
    Layer.succeed(FailureMiningPort, failureMining),
    Layer.succeed(DataSplitPort, dataSplit),
    Layer.succeed(ProposalStorePort, proposalStore),
    Layer.succeed(OfflineEvalPort, offlineEval),
    Layer.succeed(CanaryVersionOverridePort, canaryOverride),
    Layer.succeed(OutcomeReportPort, outcomeReport),
  );

  return {
    memory,
    failureMining,
    dataSplit,
    proposalStore,
    offlineEval,
    canaryOverride,
    outcomeReport,
    seedRunOutcomes: (outcomes) => {
      runOutcomes.push(...outcomes);
    },
    registerHeldOutCases: (proposalId, cases) => {
      heldOutCasesByProposal.set(proposalId, cases);
    },
    layer,
  };
};

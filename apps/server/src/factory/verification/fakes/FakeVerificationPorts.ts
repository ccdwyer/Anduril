// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic in-memory SHA-256 digest for tests.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  type FactoryRequestId,
  type FactoryRunId,
} from "@t3tools/contracts/factory";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import {
  ArtifactBinding,
  ArtifactId,
  ExceptionWaiverId,
  VerdictId,
  type BlockedCause,
  type CriterionSpec,
  type ExceptionWaiver,
  type SuiteAccounting,
  type VerdictRecord,
  type VerificationArtifact,
} from "@t3tools/contracts/factoryEvidence";
import type { PluginManifest, PluginProjectBinding } from "@t3tools/contracts/factoryPlugins";
import type { PreviewCard, PreviewCardId } from "@t3tools/contracts/factoryPreview";
import {
  DEFAULT_SNAPSHOT_BOUNDS,
  SnapshotId,
  type AmbientSnapshot,
  type SnapshotPauseReason,
  type SnapshotProjectConfig,
  type SnapshotRunUsage,
} from "@t3tools/contracts/factorySnapshots";
import {
  SteeringAuthorId,
  SteeringDecide,
  type SteeringDecisionCard,
  type SteeringDecisionId,
} from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OutboundSendError } from "../../steering/OutboundEffectSender.ts";
import {
  ArtifactStoreError,
  ArtifactStorePort,
} from "../../evidence/artifacts/ArtifactStorePort.ts";
import {
  DecisionReadPort,
  DecisionReadPortError,
} from "../../evidence/decisions/DecisionReadPort.ts";
import {
  OutboundSenderRegistryPort,
  type RegisteredOutboundEffectHandler,
} from "../../steering/OutboundSenderRegistryPort.ts";
import { PluginHostError, PluginHostPort } from "../../plugins/host/PluginHostPort.ts";
import { PreviewStoreError, PreviewStorePort } from "../../preview/PreviewStorePort.ts";
import {
  SnapshotStoreError,
  SnapshotStorePort,
  type RecordSnapshotFrameOutcome,
} from "../../evidence/snapshots/SnapshotStorePort.ts";
import { VerdictPort, VerdictPortError } from "../../evidence/verdicts/VerdictPort.ts";

const DEFAULT_PROJECT_OWNER = SteeringAuthorId.make("environment-owner");
const DAY_MS = 86_400_000;

const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const decodeArtifactBinding = Schema.decodeUnknownSync(ArtifactBinding);
const isArtifactStoreError = Schema.is(ArtifactStoreError);
const encodeDecideJson = Schema.encodeSync(Schema.fromJsonString(SteeringDecide));

export interface FakeArtifactStoreHandle {
  readonly service: ArtifactStorePort["Service"];
  readonly hasValidArtifact: (artifactId: string) => boolean;
  readonly snapshot: () => ReadonlyArray<VerificationArtifact>;
}

export function makeFakeArtifactStore(options?: {
  readonly now?: () => number;
}): FakeArtifactStoreHandle {
  let seq = 0;
  const now = options?.now ?? (() => 1_700_000_000_000 + seq * 1_000);
  const records = new Map<string, { artifact: VerificationArtifact; readonly bytes: Uint8Array }>();

  const service: ArtifactStorePort["Service"] = {
    record: (input) =>
      Effect.try({
        try: () => {
          let binding: ArtifactBinding;
          try {
            binding = decodeArtifactBinding(input.binding);
          } catch (cause) {
            const rawSha = (input.binding as { readonly contentSha256?: unknown }).contentSha256;
            const reason =
              typeof rawSha === "string" && rawSha.length > 0 && !/^[a-f0-9]{64}$/.test(rawSha)
                ? ("invalid_sha256" as const)
                : ("missing_binding" as const);
            throw new ArtifactStoreError({
              reason,
              message: `Verification artifact rejected (${reason}): ${String(cause)}`,
            });
          }
          const actualSha = sha256Hex(input.bytes);
          if (actualSha !== binding.contentSha256) {
            throw new ArtifactStoreError({
              reason: "sha256_mismatch",
              message: `Content SHA-256 mismatch: expected ${binding.contentSha256}, computed ${actualSha}.`,
            });
          }
          seq += 1;
          const artifactId = input.artifactId ?? ArtifactId.make(`art:${seq}`);
          const artifact: VerificationArtifact = {
            artifactId,
            requestId: input.requestId,
            runId: input.runId,
            stepId: input.stepId,
            store: "verification",
            kind: input.kind,
            mimeType: TrimmedNonEmptyString.make(input.mimeType),
            bytes: input.bytes.byteLength,
            binding,
            recordedAtMs: input.recordedAtMs ?? now(),
            invalidatedAtMs: null,
            invalidatedByCommandId: null,
            valid: true,
          };
          records.set(artifactId, { artifact, bytes: new Uint8Array(input.bytes) });
          return artifact;
        },
        catch: (error) =>
          isArtifactStoreError(error)
            ? error
            : new ArtifactStoreError({ reason: "store", message: String(error) }),
      }),

    get: (artifactId, viewer) =>
      Effect.suspend(() => {
        const entry = records.get(artifactId);
        if (entry === undefined) return Effect.succeedNone;
        if (!entry.artifact.binding.viewers.includes(viewer)) {
          return Effect.fail(
            new ArtifactStoreError({
              reason: "not_permitted",
              artifactId,
              message: `Viewer ${viewer} is not permitted to access artifact ${artifactId}.`,
            }),
          );
        }
        return Effect.succeedSome(entry.artifact);
      }),

    listByRequest: (requestId, viewer, opts) =>
      Effect.sync(() =>
        [...records.values()]
          .map((entry) => entry.artifact)
          .filter(
            (artifact) =>
              artifact.requestId === requestId &&
              (opts?.runId === undefined || artifact.runId === opts.runId) &&
              artifact.binding.viewers.includes(viewer),
          ),
      ),

    readBytes: (artifactId, viewer) =>
      Effect.suspend(() => {
        const entry = records.get(artifactId);
        if (entry === undefined) {
          return Effect.fail(
            new ArtifactStoreError({
              reason: "not_found",
              artifactId,
              message: `Verification artifact ${artifactId} not found.`,
            }),
          );
        }
        if (!entry.artifact.binding.viewers.includes(viewer)) {
          return Effect.fail(
            new ArtifactStoreError({
              reason: "not_permitted",
              artifactId,
              message: `Viewer ${viewer} is not permitted to read artifact ${artifactId}.`,
            }),
          );
        }
        return Effect.succeed({
          artifact: entry.artifact,
          bytes: new Uint8Array(entry.bytes),
        });
      }),

    invalidateForSteps: ({ requestId, stepIds, commandId, invalidatedAtMs }) =>
      Effect.sync(() => {
        const affected = new Set<string>(stepIds);
        const at = invalidatedAtMs ?? now();
        let count = 0;
        for (const [id, entry] of records.entries()) {
          if (
            entry.artifact.requestId === requestId &&
            affected.has(entry.artifact.stepId) &&
            entry.artifact.valid
          ) {
            records.set(id, {
              ...entry,
              artifact: {
                ...entry.artifact,
                invalidatedAtMs: at,
                invalidatedByCommandId: commandId,
                valid: false,
              },
            });
            count += 1;
          }
        }
        return count;
      }),
  };

  return {
    service,
    hasValidArtifact: (artifactId) => records.get(artifactId)?.artifact.valid === true,
    snapshot: () => [...records.values()].map((entry) => entry.artifact),
  };
}

export function makeFakeVerdictPort(options?: {
  readonly artifacts?: FakeArtifactStoreHandle;
  readonly projectOwner?: SteeringAuthorId;
  readonly now?: () => number;
}): VerdictPort["Service"] {
  let seq = 0;
  const now = options?.now ?? (() => 1_700_000_000_000 + seq * 1_000);
  const projectOwner = options?.projectOwner ?? DEFAULT_PROJECT_OWNER;
  const frozenSets = new Map<string, ReadonlyArray<CriterionSpec>>();
  const criteriaById = new Map<string, CriterionSpec>();
  const verdictsByKey = new Map<string, VerdictRecord>();
  const verdictMetaByKey = new Map<
    string,
    { readonly headRevision: string | null; readonly buildId: string | null }
  >();

  const setKey = (requestId: FactoryRequestId, intentRevision: FactoryIntentRevision) =>
    `${requestId}#${intentRevision}`;
  const verdictKey = (criterionId: string, runId: FactoryRunId) => `${criterionId}#${runId}`;

  return {
    freezeCriteria: ({ requestId, intentRevision, criteria }) =>
      Effect.suspend(() => {
        const key = setKey(requestId, intentRevision);
        const existing = frozenSets.get(key);
        if (existing !== undefined) {
          const same =
            existing.length === criteria.length &&
            existing.every(
              (item, idx) =>
                item.criterionId === criteria[idx]?.criterionId &&
                item.textSha256 === criteria[idx]?.textSha256,
            );
          if (!same) {
            return Effect.fail(
              new VerdictPortError({
                reason: "criteria_already_frozen",
                message: `Criteria already frozen for ${requestId} at revision ${intentRevision}.`,
              }),
            );
          }
          return Effect.succeed(existing);
        }
        const copy = [...criteria];
        frozenSets.set(key, copy);
        for (const item of copy) {
          criteriaById.set(item.criterionId, item);
        }
        return Effect.succeed(copy);
      }),

    listCriteria: (requestId, intentRevision) =>
      Effect.sync(() => {
        if (intentRevision !== undefined) {
          return frozenSets.get(setKey(requestId, intentRevision)) ?? [];
        }
        return [...criteriaById.values()].filter((item) => item.requestId === requestId);
      }),

    submit: (input) =>
      Effect.suspend(() => {
        const criterion = criteriaById.get(input.criterionId);
        if (criterion === undefined) {
          return Effect.fail(
            new VerdictPortError({
              reason: "criterion_not_found",
              message: `Unknown criterion ${input.criterionId}.`,
            }),
          );
        }
        let resolvedHeadRevision: string | null = input.headRevision ?? null;
        let resolvedBuildId: string | null = input.buildId ?? null;
        if (options?.artifacts !== undefined) {
          const allArtifacts = new Map(
            options.artifacts.snapshot().map((a) => [a.artifactId, a] as const),
          );
          for (const artifactId of input.artifactIds) {
            if (!options.artifacts.hasValidArtifact(artifactId)) {
              return Effect.fail(
                new VerdictPortError({
                  reason: "artifact_not_found_in_verification_store",
                  message: `Artifact ${artifactId} is not a valid verification artifact.`,
                }),
              );
            }
            const art = allArtifacts.get(artifactId);
            if (art !== undefined) {
              if (resolvedHeadRevision === null) resolvedHeadRevision = art.binding.headRevision;
              if (resolvedBuildId === null) resolvedBuildId = art.binding.buildId;
            }
          }
        }
        seq += 1;
        // N7 zero-execution rule: a verifier that executes no check produces `blocked`.
        const effectiveVerdict = !input.executed ? ("blocked" as const) : input.verdict;
        const effectiveBlockedCause: BlockedCause | null =
          effectiveVerdict === "blocked"
            ? (input.blockedCause ?? (!input.executed ? "no_check_executed" : "other"))
            : null;
        const record: VerdictRecord = {
          verdictId: input.verdictId ?? VerdictId.make(`verdict:${seq}`),
          criterionId: input.criterionId,
          requestId: input.requestId,
          runId: input.runId,
          attemptId: input.attemptId,
          intentRevision: input.intentRevision,
          pluginName: TrimmedNonEmptyString.make(input.pluginName),
          pluginVersion: TrimmedNonEmptyString.make(input.pluginVersion),
          verdict: effectiveVerdict,
          executed: input.executed,
          expectedSummary: input.expectedSummary,
          observedSummary: input.observedSummary,
          blockedCause: effectiveBlockedCause,
          waiver: null,
          artifactIds: [...input.artifactIds],
          recordedAtMs: input.recordedAtMs ?? now(),
          invalidatedAtMs: null,
          invalidatedByCommandId: null,
          valid: true,
        };
        const key = verdictKey(input.criterionId, input.runId);
        verdictsByKey.set(key, record);
        verdictMetaByKey.set(key, {
          headRevision: resolvedHeadRevision,
          buildId: resolvedBuildId,
        });
        return Effect.succeed(record);
      }),

    grantException: (input) =>
      Effect.suspend(() => {
        if (input.actor !== projectOwner) {
          return Effect.fail(
            new VerdictPortError({
              reason: "owner_required",
              message: `Only projectOwner (${projectOwner}) may grant an exception waiver.`,
            }),
          );
        }
        const criterion = criteriaById.get(input.criterionId);
        if (criterion === undefined) {
          return Effect.fail(
            new VerdictPortError({
              reason: "criterion_not_found",
              message: `Unknown criterion ${input.criterionId}.`,
            }),
          );
        }
        seq += 1;
        const at = input.grantedAtMs ?? now();
        const waiver: ExceptionWaiver = {
          waiverId: ExceptionWaiverId.make(`waiver:${seq}`),
          decisionId: input.decisionId,
          intentRevision: criterion.intentRevision,
          grantedBy: input.actor,
          rationale: TrimmedNonEmptyString.make(input.rationale),
          alternativesConsidered: [...input.alternativesConsidered],
          grantedAtMs: at,
        };
        const existing = verdictsByKey.get(verdictKey(input.criterionId, input.runId));
        const verdict: VerdictRecord = {
          verdictId: existing?.verdictId ?? VerdictId.make(`verdict:${seq}`),
          criterionId: input.criterionId,
          requestId: input.requestId,
          runId: input.runId,
          attemptId:
            input.attemptId ??
            existing?.attemptId ??
            (TrimmedNonEmptyString.make("attempt:waiver") as VerdictRecord["attemptId"]),
          intentRevision: criterion.intentRevision,
          pluginName: existing?.pluginName ?? TrimmedNonEmptyString.make("factory.exception"),
          pluginVersion: existing?.pluginVersion ?? TrimmedNonEmptyString.make("1.0.0"),
          verdict: "exception",
          executed: existing?.executed ?? false,
          expectedSummary: existing?.expectedSummary ?? criterion.expectationText,
          observedSummary: existing?.observedSummary ?? `Exception waived: ${input.rationale}`,
          blockedCause: null,
          waiver,
          artifactIds: existing?.artifactIds ?? [],
          recordedAtMs: at,
          invalidatedAtMs: null,
          invalidatedByCommandId: null,
          valid: true,
        };
        verdictsByKey.set(verdictKey(input.criterionId, input.runId), verdict);
        return Effect.succeed({ verdict, waiver });
      }),

    evaluateRun: ({
      requestId,
      runId,
      intentRevision,
      expectedIntentRevision,
      expectedHeadRevision,
      expectedBuildId,
      disabledPlatforms,
      disallowExceptions,
    }) =>
      Effect.sync(() => {
        const disabled = new Set(disabledPlatforms ?? []);
        let targetRevision = intentRevision;
        if (targetRevision === undefined) {
          let maxRev = -1;
          for (const c of criteriaById.values()) {
            if (c.requestId === requestId && c.intentRevision > maxRev) {
              maxRev = c.intentRevision;
            }
          }
          targetRevision = FactoryIntentRevision.make(maxRev < 0 ? 0 : maxRev);
        }
        const criteria = frozenSets.get(setKey(requestId, targetRevision)) ?? [];
        const verdicts: Array<VerdictRecord> = [];
        const blockingReasons: Array<string> = [];
        let executed = 0;
        let passed = 0;
        let failed = 0;
        let blocked = 0;
        let excepted = 0;

        if (expectedIntentRevision !== undefined && targetRevision !== expectedIntentRevision) {
          blockingReasons.push(
            `Intent revision mismatch: expected revision ${expectedIntentRevision}, evaluated revision ${targetRevision}.`,
          );
        }

        if (criteria.length === 0) {
          blockingReasons.push("No frozen criteria defined for request/revision.");
        }

        for (const criterion of criteria) {
          if (disabled.has(criterion.platform)) {
            blocked += 1;
            blockingReasons.push(
              `Criterion ${criterion.criterionId} blocked: verifier plugin disabled for ${criterion.platform}.`,
            );
            continue;
          }
          const key = verdictKey(criterion.criterionId, runId);
          const recorded = verdictsByKey.get(key);
          const meta = verdictMetaByKey.get(key);
          if (recorded === undefined) {
            blocked += 1;
            blockingReasons.push(
              `Criterion ${criterion.criterionId} blocked: no verdict recorded.`,
            );
            continue;
          }
          verdicts.push(recorded);
          if (!recorded.valid) {
            blocked += 1;
            blockingReasons.push(
              `Criterion ${criterion.criterionId} blocked: verdict invalidated.`,
            );
            continue;
          }
          if (recorded.executed) executed += 1;
          switch (recorded.verdict) {
            case "pass": {
              if (
                expectedHeadRevision !== undefined &&
                meta?.headRevision !== expectedHeadRevision
              ) {
                blocked += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked (head_mismatch): expected head ${expectedHeadRevision}, verdict bound to ${meta?.headRevision ?? "none"}.`,
                );
                break;
              }
              if (expectedBuildId !== undefined && meta?.buildId !== expectedBuildId) {
                blocked += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked (build_mismatch): expected build ${expectedBuildId}, verdict bound to ${meta?.buildId ?? "none"}.`,
                );
                break;
              }
              const hasValidProof =
                recorded.executed &&
                recorded.artifactIds.length > 0 &&
                (options?.artifacts === undefined ||
                  recorded.artifactIds.every((id) => options.artifacts!.hasValidArtifact(id)));
              if (!hasValidProof) {
                blocked += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked: pass verdict lacks executed check or valid verification artifact.`,
                );
              } else {
                passed += 1;
              }
              break;
            }
            case "fail":
              failed += 1;
              blockingReasons.push(`Criterion ${criterion.criterionId} failed.`);
              break;
            case "blocked":
              blocked += 1;
              blockingReasons.push(
                `Criterion ${criterion.criterionId} blocked (${recorded.blockedCause ?? "other"}).`,
              );
              break;
            case "exception": {
              const waiverValid =
                recorded.waiver !== null &&
                recorded.waiver.intentRevision === criterion.intentRevision &&
                recorded.waiver.grantedBy === projectOwner;
              if (disallowExceptions === true) {
                excepted += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} exception is disallowed in scored runs.`,
                );
              } else if (!waiverValid) {
                blocked += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked: invalid or stale exception waiver.`,
                );
              } else {
                excepted += 1;
              }
              break;
            }
          }
        }

        const accounting: SuiteAccounting = {
          total: criteria.length,
          executed,
          passed,
          failed,
          blocked,
          excepted,
        };
        const accepted =
          criteria.length > 0 && failed === 0 && blocked === 0 && blockingReasons.length === 0;
        return {
          criteria,
          verdicts,
          accounting,
          acceptance: {
            requestId,
            runId,
            intentRevision: targetRevision,
            accepted,
            accounting,
            blockingReasons,
          },
        };
      }),

    invalidateForSteps: ({ requestId, stepIds, commandId, invalidatedAtMs }) =>
      Effect.sync(() => {
        const affected = new Set<string>(stepIds);
        const at = invalidatedAtMs ?? now();
        let count = 0;
        for (const [key, record] of verdictsByKey.entries()) {
          if (record.requestId !== requestId || !record.valid) continue;
          const criterion = criteriaById.get(record.criterionId);
          if (
            criterion !== undefined &&
            criterion.scopeStepIds.some((stepId) => affected.has(stepId))
          ) {
            verdictsByKey.set(key, {
              ...record,
              invalidatedAtMs: at,
              invalidatedByCommandId: commandId,
              valid: false,
            });
            count += 1;
          }
        }
        return count;
      }),
  };
}

export function makeFakeSnapshotStore(options?: {
  readonly now?: () => number;
}): SnapshotStorePort["Service"] {
  let seq = 0;
  const now = options?.now ?? (() => 1_700_000_000_000 + seq * 1_000);
  const snapshots = new Map<
    string,
    { readonly snapshot: AmbientSnapshot; readonly bytes: Uint8Array }
  >();
  const runProject = new Map<string, ProjectId>();
  const runUsage = new Map<string, SnapshotRunUsage>();
  const runLastSha = new Map<string, string>();
  const projectConfigs = new Map<string, SnapshotProjectConfig>();

  const defaultConfig = (projectId: ProjectId): SnapshotProjectConfig => ({
    projectId,
    enabled: true,
    bounds: { ...DEFAULT_SNAPSHOT_BOUNDS },
    sensitivePatterns: ["Keychain", "1Password", "OAuth", ".env"],
    updatedAtMs: now(),
  });

  const configOf = (projectId: ProjectId): SnapshotProjectConfig => {
    const existing = projectConfigs.get(projectId);
    if (existing !== undefined) return existing;
    const created = defaultConfig(projectId);
    projectConfigs.set(projectId, created);
    return created;
  };

  const usageOf = (runId: FactoryRunId): SnapshotRunUsage => {
    const existing = runUsage.get(runId);
    if (existing !== undefined) return existing;
    const created: SnapshotRunUsage = {
      runId,
      frames: 0,
      bytes: 0,
      pausedReason: null,
      updatedAtMs: now(),
    };
    runUsage.set(runId, created);
    return created;
  };

  return {
    recordFrame: (input) =>
      Effect.sync((): RecordSnapshotFrameOutcome => {
        runProject.set(input.runId, input.projectId);
        const config = configOf(input.projectId);
        const usage = usageOf(input.runId);
        const at = input.capturedAtMs ?? now();

        if (!config.enabled) {
          runUsage.set(input.runId, {
            ...usage,
            pausedReason: "capture_disabled",
            updatedAtMs: at,
          });
          return { _tag: "Skipped", reason: "capture_disabled" };
        }
        if (input.sourceIdentity.trim().length === 0) {
          runUsage.set(input.runId, { ...usage, pausedReason: "unknown_source", updatedAtMs: at });
          return { _tag: "Skipped", reason: "unknown_source" };
        }
        const lowerSource = input.sourceIdentity.toLowerCase();
        if (
          config.sensitivePatterns.some((pattern) => lowerSource.includes(pattern.toLowerCase()))
        ) {
          runUsage.set(input.runId, {
            ...usage,
            pausedReason: "sensitive_surface",
            updatedAtMs: at,
          });
          return { _tag: "Skipped", reason: "sensitive_surface" };
        }

        const frameSha256 = sha256Hex(input.bytes);
        if (runLastSha.get(input.runId) === frameSha256) {
          return { _tag: "Duplicate", frameSha256 };
        }

        if (
          usage.frames + 1 > config.bounds.maxFrames ||
          usage.bytes + input.bytes.byteLength > config.bounds.maxBytes
        ) {
          runUsage.set(input.runId, { ...usage, pausedReason: "bounds_reached", updatedAtMs: at });
          return { _tag: "Skipped", reason: "bounds_reached" };
        }

        seq += 1;
        const snapshotId = input.snapshotId ?? SnapshotId.make(`snap:${seq}`);
        const snapshot: AmbientSnapshot = {
          snapshotId,
          requestId: input.requestId,
          runId: input.runId,
          projectId: input.projectId,
          store: "ambient",
          capturedAtMs: at,
          trigger: input.trigger,
          sourceIdentity: TrimmedNonEmptyString.make(input.sourceIdentity),
          frameSha256,
          bytes: input.bytes.byteLength,
          mimeType: TrimmedNonEmptyString.make(input.mimeType),
          expiresAtMs: at + config.bounds.retentionDays * DAY_MS,
          contentPath: TrimmedNonEmptyString.make(`/api/factory/snapshots/${snapshotId}/content`),
        };
        snapshots.set(snapshotId, { snapshot, bytes: new Uint8Array(input.bytes) });
        runLastSha.set(input.runId, frameSha256);
        runUsage.set(input.runId, {
          runId: input.runId,
          frames: usage.frames + 1,
          bytes: usage.bytes + input.bytes.byteLength,
          pausedReason: null,
          updatedAtMs: at,
        });
        return { _tag: "Recorded", snapshot };
      }),

    listByRun: (runId, opts) =>
      Effect.sync(() => {
        const items = [...snapshots.values()]
          .map((entry) => entry.snapshot)
          .filter((item) => item.runId === runId)
          .sort((a, b) => a.capturedAtMs - b.capturedAtMs);
        const limited = opts?.limit !== undefined ? items.slice(-opts.limit) : items;
        const projectId = runProject.get(runId) ?? ProjectId.make("project:default");
        return {
          snapshots: limited,
          usage: usageOf(runId),
          config: configOf(projectId),
        };
      }),

    readBytes: (snapshotId) =>
      Effect.suspend(() => {
        const entry = snapshots.get(snapshotId);
        if (entry === undefined) {
          return Effect.fail(
            new SnapshotStoreError({
              reason: "not_found",
              message: `Ambient snapshot ${snapshotId} not found.`,
            }),
          );
        }
        return Effect.succeed({ snapshot: entry.snapshot, bytes: new Uint8Array(entry.bytes) });
      }),

    getStatus: (runId, projectId) =>
      Effect.sync(() => {
        const resolvedProject =
          projectId ?? runProject.get(runId) ?? ProjectId.make("project:default");
        const config = configOf(resolvedProject);
        const usage = usageOf(runId);
        return {
          runId,
          usage,
          config,
          active: config.enabled && usage.pausedReason === null,
        };
      }),

    setProjectCaptureEnabled: (input) =>
      Effect.sync(() => {
        const prev = configOf(input.projectId);
        const next: SnapshotProjectConfig = {
          projectId: input.projectId,
          enabled: input.enabled,
          bounds: {
            maxFrames: input.maxFrames ?? prev.bounds.maxFrames,
            maxBytes: input.maxBytes ?? prev.bounds.maxBytes,
            retentionDays: input.retentionDays ?? prev.bounds.retentionDays,
            samplerIntervalMs: input.samplerIntervalMs ?? prev.bounds.samplerIntervalMs,
          },
          sensitivePatterns:
            input.sensitivePatterns !== undefined
              ? input.sensitivePatterns.map((pattern) => TrimmedNonEmptyString.make(pattern))
              : prev.sensitivePatterns,
          updatedAtMs: now(),
        };
        projectConfigs.set(input.projectId, next);
        return next;
      }),

    pauseForSensitiveSurface: (runId, reason: SnapshotPauseReason) =>
      Effect.sync(() => {
        const next: SnapshotRunUsage = {
          ...usageOf(runId),
          pausedReason: reason,
          updatedAtMs: now(),
        };
        runUsage.set(runId, next);
        return next;
      }),

    resumeCapture: (runId) =>
      Effect.sync(() => {
        const next: SnapshotRunUsage = {
          ...usageOf(runId),
          pausedReason: null,
          updatedAtMs: now(),
        };
        runUsage.set(runId, next);
        return next;
      }),

    sweepExpired: (nowMs) =>
      Effect.sync(() => {
        let deletedSnapshots = 0;
        let freedBytes = 0;
        for (const [id, entry] of snapshots.entries()) {
          if (entry.snapshot.expiresAtMs <= nowMs) {
            snapshots.delete(id);
            deletedSnapshots += 1;
            freedBytes += entry.snapshot.bytes;
          }
        }
        return { deletedSnapshots, freedBytes };
      }),
  };
}

export function makeFakePluginHost(options?: {
  readonly now?: () => number;
}): PluginHostPort["Service"] {
  let seq = 0;
  const now = options?.now ?? (() => 1_700_000_000_000 + seq * 1_000);
  const manifests = new Map<string, PluginManifest>();
  const bindings = new Map<string, PluginProjectBinding>();

  const bindingKey = (projectId: ProjectId, pluginName: string) => `${projectId}#${pluginName}`;

  return {
    registerPlugin: (manifest) =>
      Effect.sync(() => {
        manifests.set(manifest.name, manifest);
        return manifest;
      }),

    listPlugins: (opts) =>
      Effect.sync(() =>
        [...manifests.values()].filter(
          (manifest) => opts?.kind === undefined || manifest.kind === opts.kind,
        ),
      ),

    bindProject: (input) =>
      Effect.suspend(() => {
        if (!manifests.has(input.pluginName)) {
          return Effect.fail(
            new PluginHostError({
              reason: "not_found",
              message: `Plugin ${input.pluginName} is not registered.`,
            }),
          );
        }
        seq += 1;
        const binding: PluginProjectBinding = {
          projectId: input.projectId,
          pluginName: TrimmedNonEmptyString.make(input.pluginName),
          enabled: input.enabled ?? true,
          config: { ...input.config },
          secretBindings: Object.fromEntries(
            Object.entries(input.secretBindings ?? {}).map(([k, v]) => [
              k,
              TrimmedNonEmptyString.make(v),
            ]),
          ),
          updatedAtMs: input.updatedAtMs ?? now(),
        };
        bindings.set(bindingKey(input.projectId, input.pluginName), binding);
        return Effect.succeed(binding);
      }),

    getBinding: (projectId, pluginName) =>
      Effect.sync(() => Option.fromNullishOr(bindings.get(bindingKey(projectId, pluginName)))),

    listBindings: (projectId) =>
      Effect.sync(() =>
        [...bindings.values()].filter(
          (binding) => projectId === undefined || binding.projectId === projectId,
        ),
      ),

    setEnabled: (projectId, pluginName, enabled) =>
      Effect.suspend(() => {
        const key = bindingKey(projectId, pluginName);
        const existing = bindings.get(key);
        if (existing === undefined) {
          return Effect.fail(
            new PluginHostError({
              reason: "not_found",
              message: `No binding for plugin ${pluginName} on project ${projectId}.`,
            }),
          );
        }
        seq += 1;
        const updated: PluginProjectBinding = {
          ...existing,
          enabled,
          updatedAtMs: now(),
        };
        bindings.set(key, updated);
        return Effect.succeed(updated);
      }),

    isEnabled: (projectId, pluginName) =>
      Effect.sync(() => bindings.get(bindingKey(projectId, pluginName))?.enabled === true),
  };
}

export function makeFakePreviewStore(options?: {
  readonly now?: () => number;
}): PreviewStorePort["Service"] {
  let seq = 0;
  const now = options?.now ?? (() => 1_700_000_000_000 + seq * 1_000);
  const cards = new Map<string, PreviewCard>();

  return {
    upsertCard: (card) =>
      Effect.sync(() => {
        cards.set(card.cardId, card);
        return card;
      }),

    listByRequest: (requestId) =>
      Effect.sync(() =>
        [...cards.values()]
          .filter((card) => card.requestId === requestId)
          .sort((a, b) => a.createdAtMs - b.createdAtMs),
      ),

    getCard: (cardId: PreviewCardId) => Effect.sync(() => Option.fromNullishOr(cards.get(cardId))),

    markEdgeState: (input) =>
      Effect.suspend(() => {
        const existing = cards.get(input.cardId);
        if (existing === undefined) {
          return Effect.fail(
            new PreviewStoreError({
              reason: "not_found",
              message: `Preview card ${input.cardId} not found.`,
            }),
          );
        }
        seq += 1;
        const updated: PreviewCard = {
          ...existing,
          state: input.state,
          edgeDetail: input.detail,
          remoteRef:
            input.remoteRef === undefined
              ? existing.remoteRef
              : input.remoteRef === null
                ? null
                : TrimmedNonEmptyString.make(input.remoteRef),
          previewUrl:
            input.previewUrl === undefined
              ? existing.previewUrl
              : input.previewUrl === null
                ? null
                : TrimmedNonEmptyString.make(input.previewUrl),
          expiresAtMs: input.expiresAtMs === undefined ? existing.expiresAtMs : input.expiresAtMs,
          updatedAtMs: input.updatedAtMs ?? now(),
        };
        cards.set(input.cardId, updated);
        return Effect.succeed(updated);
      }),
  };
}

export interface FakeDecisionReadHandle {
  readonly service: DecisionReadPort["Service"];
  readonly seedCard: (card: SteeringDecisionCard, openedAtMs?: number) => DecisionRecordView;
}

export function makeFakeDecisionReadPort(options?: {
  readonly now?: () => number;
}): FakeDecisionReadHandle {
  let seq = 0;
  const now = options?.now ?? (() => 1_700_000_000_000 + seq * 1_000);
  const records = new Map<string, DecisionRecordView>();
  const usedCommands = new Map<
    string,
    { readonly decisionId: SteeringDecisionId; readonly payload: string }
  >();

  const seedCard = (card: SteeringDecisionCard, openedAtMs?: number): DecisionRecordView => {
    seq += 1;
    if (card.supersedes !== null) {
      const older = records.get(card.supersedes);
      if (older !== undefined && older.supersededBy === null) {
        records.set(card.supersedes, {
          ...older,
          supersededBy: card.decisionId,
          state: "closed",
          action: older.state === "open" ? "superseded" : older.action,
          approvalValid: false,
        });
      }
    }
    const view: DecisionRecordView = {
      decisionId: card.decisionId,
      requestId: card.requestId,
      project: card.projectId,
      stepId: card.stepId,
      title: card.title,
      owner: card.owner,
      permittedActions: card.permittedActions,
      rationale: null,
      alternativesConsidered: [],
      scopeStepIds: card.scopeStepIds,
      sourceThreadId: card.sourceThreadId,
      intentRevision: card.binding.intentRevision,
      headRevision: card.binding.headRevision,
      build: card.binding.build,
      supersedes: card.supersedes,
      supersededBy: null,
      state: "open",
      action: null,
      openedAtMs: openedAtMs ?? now(),
      decidedAt: null,
      approvalValid: false,
    };
    records.set(card.decisionId, view);
    return view;
  };

  const service: DecisionReadPort["Service"] = {
    listForRequest: (requestId) =>
      Effect.sync(() =>
        [...records.values()]
          .filter((record) => record.requestId === requestId)
          .sort((a, b) => a.openedAtMs - b.openedAtMs),
      ),

    getDecision: (decisionId) => Effect.sync(() => Option.fromNullishOr(records.get(decisionId))),

    decide: (command) =>
      Effect.suspend(
        (): Effect.Effect<
          { readonly duplicate: boolean; readonly decision: DecisionRecordView },
          DecisionReadPortError
        > => {
          const serialized = encodeDecideJson(command);
          const existingCommand = usedCommands.get(command.commandId);
          if (existingCommand !== undefined) {
            if (existingCommand.payload !== serialized) {
              return Effect.fail(
                new DecisionReadPortError({
                  decisionId: command.decisionId,
                  reason: "command_id_reused",
                  message: `Command ${command.commandId} was already used with a different payload.`,
                }),
              );
            }
            const existingRecord = records.get(existingCommand.decisionId);
            if (existingRecord === undefined) {
              return Effect.fail(
                new DecisionReadPortError({
                  decisionId: command.decisionId,
                  reason: "not_found",
                  message: `Decision ${command.decisionId} not found.`,
                }),
              );
            }
            return Effect.succeed({ duplicate: true, decision: existingRecord });
          }
          const record = records.get(command.decisionId);
          if (record === undefined) {
            return Effect.fail(
              new DecisionReadPortError({
                decisionId: command.decisionId,
                reason: "not_found",
                message: `Decision ${command.decisionId} not found.`,
              }),
            );
          }
          if (record.state !== "open") {
            return Effect.fail(
              new DecisionReadPortError({
                decisionId: command.decisionId,
                reason: "not_open",
                message: `Decision ${command.decisionId} is already closed.`,
              }),
            );
          }
          if (command.actor !== record.owner) {
            return Effect.fail(
              new DecisionReadPortError({
                decisionId: command.decisionId,
                reason: "not_permitted",
                message: `Actor ${command.actor} is not the owner of ${command.decisionId}.`,
              }),
            );
          }
          if (!record.permittedActions.includes(command.action)) {
            return Effect.fail(
              new DecisionReadPortError({
                decisionId: command.decisionId,
                reason: "action_not_permitted",
                message: `Action ${command.action} is not permitted on ${command.decisionId}.`,
              }),
            );
          }
          if (!command.rationale.trim()) {
            return Effect.fail(
              new DecisionReadPortError({
                decisionId: command.decisionId,
                reason: "rationale_required",
                message: "Explain your decision before submitting it.",
              }),
            );
          }
          if (
            command.seenBinding.intentRevision !== record.intentRevision ||
            command.seenBinding.headRevision !== record.headRevision ||
            command.seenBinding.build !== record.build
          ) {
            return Effect.fail(
              new DecisionReadPortError({
                decisionId: command.decisionId,
                reason: "stale_binding",
                message: `Seen binding does not match decision ${command.decisionId}.`,
              }),
            );
          }
          seq += 1;
          const updated: DecisionRecordView = {
            ...record,
            state: "closed",
            action: command.action,
            rationale: command.rationale,
            alternativesConsidered: [...command.alternativesConsidered],
            decidedAt: now(),
            approvalValid: command.action === "approve" && record.supersededBy === null,
          };
          records.set(command.decisionId, updated);
          usedCommands.set(command.commandId, {
            decisionId: command.decisionId,
            payload: serialized,
          });
          return Effect.succeed({ duplicate: false, decision: updated });
        },
      ),
  };

  return { service, seedCard };
}

export function makeFakeOutboundSenderRegistry(): OutboundSenderRegistryPort["Service"] {
  const handlers = new Map<string, RegisteredOutboundEffectHandler>();

  const sender: OutboundSenderRegistryPort["Service"]["sender"] = {
    capabilities: (effectType) => handlers.get(effectType)?.capabilities ?? null,
    send: (effect) => {
      const handler = handlers.get(effect.effectType);
      if (handler === undefined) {
        return Effect.fail(
          new OutboundSendError({
            operation: `unregistered_effect_type:${effect.effectType}`,
          }),
        );
      }
      return handler.send(effect);
    },
    readback: (effect) => {
      const handler = handlers.get(effect.effectType);
      if (handler === undefined) {
        return Effect.fail(
          new OutboundSendError({
            operation: `unregistered_effect_type:${effect.effectType}`,
          }),
        );
      }
      return handler.readback(effect);
    },
  };

  return {
    register: (handler) =>
      Effect.sync(() => {
        handlers.set(handler.effectType, handler);
      }),
    unregister: (effectType) =>
      Effect.sync(() => {
        handlers.delete(effectType);
      }),
    get: (effectType) => Effect.sync(() => Option.fromNullishOr(handlers.get(effectType))),
    listEffectTypes: () => Effect.sync(() => [...handlers.keys()].sort()),
    sender,
  };
}

/** Provides all 7 deterministic in-memory B2 ports wired together for Wave 1 tests. */
export function makeFakeB2Layer(options?: {
  readonly projectOwner?: SteeringAuthorId;
  readonly now?: () => number;
}) {
  const nowOpt = options?.now ? { now: options.now } : {};
  const artifacts = makeFakeArtifactStore(nowOpt);
  const verdicts = makeFakeVerdictPort({
    artifacts,
    ...(options?.projectOwner ? { projectOwner: options.projectOwner } : {}),
    ...nowOpt,
  });
  const snapshots = makeFakeSnapshotStore(nowOpt);
  const plugins = makeFakePluginHost(nowOpt);
  const previews = makeFakePreviewStore(nowOpt);
  const decisions = makeFakeDecisionReadPort(nowOpt);
  const outboundRegistry = makeFakeOutboundSenderRegistry();

  const layer = Layer.mergeAll(
    Layer.succeed(ArtifactStorePort, artifacts.service),
    Layer.succeed(VerdictPort, verdicts),
    Layer.succeed(SnapshotStorePort, snapshots),
    Layer.succeed(PluginHostPort, plugins),
    Layer.succeed(PreviewStorePort, previews),
    Layer.succeed(DecisionReadPort, decisions.service),
    Layer.succeed(OutboundSenderRegistryPort, outboundRegistry),
  );

  return {
    layer,
    handles: {
      artifacts,
      decisions,
    },
  };
}

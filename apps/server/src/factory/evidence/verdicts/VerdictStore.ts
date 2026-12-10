// @effect-diagnostics-next-line nodeBuiltinImport:off -- UUIDs for verdict & waiver IDs.
import * as NodeCrypto from "node:crypto";

import {
  ArtifactId,
  BlockedCause,
  CanaryRolloutId,
  CommandId,
  CriterionId,
  type CriterionPlatform,
  type CriterionSpec,
  type CriterionVerdict,
  type ExceptionWaiver,
  ExceptionWaiverId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  type ProjectId,
  SteeringAuthorId,
  SteeringDecisionId,
  type SuiteAccounting,
  TrimmedNonEmptyString,
  VerdictId,
  type VerdictRecord,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { VerdictPort, VerdictPortError } from "../../b2/ports/VerdictPort.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { CanaryVersionOverridePort } from "../../f/ports/CanaryVersionOverridePort.ts";
import * as SteeringDecisions from "../../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { isAmbientSnapshotId } from "../artifacts/ArtifactStore.ts";

const stepIdsJsonSchema = Schema.fromJsonString(Schema.NonEmptyArray(FactoryStepId));
const encodeStepIdsJson = Schema.encodeSync(stepIdsJsonSchema);
const decodeStepIdsJson = Schema.decodeSync(stepIdsJsonSchema);

const artifactIdsJsonSchema = Schema.fromJsonString(Schema.Array(ArtifactId));
const encodeArtifactIdsJson = Schema.encodeSync(artifactIdsJsonSchema);
const decodeArtifactIdsJson = Schema.decodeSync(artifactIdsJsonSchema);

const stringsJsonSchema = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeStringsJson = Schema.encodeSync(stringsJsonSchema);
const decodeStringsJson = Schema.decodeSync(stringsJsonSchema);

const decodeBlockedCause = Schema.decodeUnknownSync(BlockedCause);
const isVerdictPortError = Schema.is(VerdictPortError);

interface CriterionRow {
  readonly criterion_id: string;
  readonly request_id: string;
  readonly intent_revision: number;
  readonly platform: CriterionPlatform;
  readonly title: string;
  readonly expectation_text: string;
  readonly text_sha256: string;
  readonly scope_step_ids_json: string;
  readonly created_at_ms: number;
}

interface VerdictRow {
  readonly verdict_id: string;
  readonly criterion_id: string;
  readonly request_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly intent_revision: number;
  readonly head_revision: string | null;
  readonly build_id: string | null;
  readonly generation: number;
  readonly plugin_name: string;
  readonly plugin_version: string;
  readonly verdict: CriterionVerdict;
  readonly executed: number;
  readonly expected_summary: string;
  readonly observed_summary: string;
  readonly blocked_cause: string | null;
  readonly waiver_id: string | null;
  readonly waiver_decision_id: string | null;
  readonly waiver_intent_revision: number | null;
  readonly waiver_granted_by: string | null;
  readonly waiver_rationale: string | null;
  readonly waiver_alternatives_json: string | null;
  readonly waiver_granted_at_ms: number | null;
  readonly artifact_ids_json: string;
  readonly recorded_at_ms: number;
  readonly invalidated_at_ms: number | null;
  readonly invalidated_by_command_id: string | null;
}

const criterionOfRow = (row: CriterionRow): CriterionSpec => ({
  criterionId: CriterionId.make(row.criterion_id),
  requestId: FactoryRequestId.make(row.request_id),
  intentRevision: FactoryIntentRevision.make(row.intent_revision),
  platform: row.platform,
  title: TrimmedNonEmptyString.make(row.title),
  expectationText: TrimmedNonEmptyString.make(row.expectation_text),
  textSha256: row.text_sha256,
  scopeStepIds: decodeStepIdsJson(row.scope_step_ids_json),
  createdAtMs: row.created_at_ms,
});

const waiverOfRow = (row: VerdictRow): ExceptionWaiver | null => {
  if (
    row.waiver_id === null ||
    row.waiver_decision_id === null ||
    row.waiver_intent_revision === null ||
    row.waiver_granted_by === null ||
    row.waiver_rationale === null ||
    row.waiver_granted_at_ms === null
  ) {
    return null;
  }
  return {
    waiverId: ExceptionWaiverId.make(row.waiver_id),
    decisionId: SteeringDecisionId.make(row.waiver_decision_id),
    intentRevision: FactoryIntentRevision.make(row.waiver_intent_revision),
    grantedBy: SteeringAuthorId.make(row.waiver_granted_by),
    rationale: TrimmedNonEmptyString.make(row.waiver_rationale),
    alternativesConsidered:
      row.waiver_alternatives_json === null ? [] : decodeStringsJson(row.waiver_alternatives_json),
    grantedAtMs: row.waiver_granted_at_ms,
  };
};

const verdictOfRow = (row: VerdictRow): VerdictRecord => ({
  verdictId: VerdictId.make(row.verdict_id),
  criterionId: CriterionId.make(row.criterion_id),
  requestId: FactoryRequestId.make(row.request_id),
  runId: FactoryRunId.make(row.run_id),
  attemptId: FactoryAttemptId.make(row.attempt_id),
  intentRevision: FactoryIntentRevision.make(row.intent_revision),
  pluginName: TrimmedNonEmptyString.make(row.plugin_name),
  pluginVersion: TrimmedNonEmptyString.make(row.plugin_version),
  verdict: row.verdict,
  executed: row.executed === 1,
  expectedSummary: row.expected_summary,
  observedSummary: row.observed_summary,
  blockedCause: row.blocked_cause === null ? null : decodeBlockedCause(row.blocked_cause),
  waiver: waiverOfRow(row),
  artifactIds: decodeArtifactIdsJson(row.artifact_ids_json),
  recordedAtMs: row.recorded_at_ms,
  invalidatedAtMs: row.invalidated_at_ms,
  invalidatedByCommandId:
    row.invalidated_by_command_id === null ? null : CommandId.make(row.invalidated_by_command_id),
  valid: row.invalidated_at_ms === null,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const decisions = yield* Effect.serviceOption(SteeringDecisions.SteeringDecisions);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedCanaryOverride = yield* Effect.serviceOption(CanaryVersionOverridePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  const resolveCanaryOverride = () =>
    Effect.serviceOption(CanaryVersionOverridePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedCanaryOverride)),
    );

  // R2-S4-03: Automatically feed server-computed verification outcomes into active F-9 canaries
  // so the first false pass triggers automatic rollback in production.
  const reportCanaryVerdictIfActive = Effect.fn("VerdictStore.reportCanaryVerdictIfActive")(
    function* (input: {
      readonly requestId: FactoryRequestId;
      readonly runId: FactoryRunId;
      readonly isFalsePass: boolean;
      readonly isFalseFailure: boolean;
      readonly failureSignatureRecurred: boolean;
    }) {
      const canaryOverrideOpt = yield* resolveCanaryOverride();
      if (Option.isNone(canaryOverrideOpt)) return;

      const projectRolesOpt = yield* resolveProjectRoles();
      let projectId: ProjectId | null = null;
      if (Option.isSome(projectRolesOpt)) {
        const bound = yield* projectRolesOpt.value
          .getProjectForRequest(input.requestId)
          .pipe(Effect.orElseSucceed(() => Option.none<ProjectId>()));
        if (Option.isSome(bound)) {
          projectId = bound.value;
        }
      }
      if (projectId === null) {
        const hasWorkItems = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_work_items'
        `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
        if (hasWorkItems.length > 0) {
          const [row] = yield* sql<{ readonly project_id: string }>`
            SELECT project_id FROM factory_work_items WHERE request_id = ${input.requestId} LIMIT 1
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly project_id: string }>));
          if (row !== undefined && row.project_id.trim().length > 0) {
            projectId = row.project_id.trim() as ProjectId;
          }
        }
      }
      if (projectId === null) return;

      const hasCanaryTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN ('factory_canary_rollouts', 'factory_canary_verdicts')
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
      if (hasCanaryTables.length < 2) return;

      const activeRollouts = yield* sql<{ readonly rollout_id: string }>`
        SELECT rollout_id
        FROM factory_canary_rollouts
        WHERE canary_project_id = ${projectId}
          AND status = 'active'
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly rollout_id: string }>));
      if (activeRollouts.length === 0) return;

      for (const rollout of activeRollouts) {
        const existingVerdicts = yield* sql<{ readonly max_false_pass: number | null }>`
          SELECT MAX(is_false_pass) AS max_false_pass
          FROM factory_canary_verdicts
          WHERE rollout_id = ${rollout.rollout_id}
            AND run_id = ${input.runId}
        `.pipe(
          Effect.orElseSucceed(
            () => [] as ReadonlyArray<{ readonly max_false_pass: number | null }>,
          ),
        );
        const alreadyRecorded = existingVerdicts[0]?.max_false_pass ?? null;
        if (alreadyRecorded !== null && (!input.isFalsePass || alreadyRecorded >= 1)) {
          continue;
        }
        yield* canaryOverrideOpt.value
          .recordCanaryVerdict({
            rolloutId: CanaryRolloutId.make(rollout.rollout_id),
            runId: input.runId,
            isFalsePass: input.isFalsePass,
            isFalseFailure: input.isFalseFailure,
            failureSignatureRecurred: input.failureSignatureRecurred,
          })
          .pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning("VerdictStore failed to report canary verdict", {
                rolloutId: rollout.rollout_id,
                projectId,
                requestId: input.requestId,
                runId: input.runId,
                cause,
              }),
            ),
          );
      }
    },
  );

  const storeError = (cause: unknown): VerdictPortError =>
    isVerdictPortError(cause)
      ? cause
      : new VerdictPortError({
          reason: "store",
          message: `Verdict store failed: ${String(cause)}`,
        });

  const canApproveRequest = Effect.fn("VerdictStore.canApproveRequest")(function* (
    actor: SteeringAuthorId,
    requestId: FactoryRequestId,
  ) {
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      return yield* projectRoles.value
        .canAccessRequest(actor, requestId, "approve")
        .pipe(Effect.mapError(storeError));
    }
    const owner = identity.projectOwner(requestId);
    return owner !== null && actor === owner;
  });

  const readCriterion = (criterionId: string) =>
    sql<CriterionRow>`
      SELECT criterion_id, request_id, intent_revision, platform, title, expectation_text,
             text_sha256, scope_step_ids_json, created_at_ms
      FROM factory_evidence_criteria
      WHERE criterion_id = ${criterionId}
    `.pipe(Effect.map(([row]) => row));

  const verifyWaiverDecision = Effect.fn("VerdictStore.verifyWaiverDecision")(function* (input: {
    readonly requestId: FactoryRequestId;
    readonly decisionId: SteeringDecisionId;
    readonly expectedIntentRevision: FactoryIntentRevision;
  }) {
    // S1-09: fail closed when SteeringDecisions is absent.
    if (Option.isNone(decisions)) return false;
    const recordOpt = yield* decisions.value.get(input.decisionId);
    if (Option.isNone(recordOpt)) return false;
    const record = recordOpt.value;
    if (
      record.card.requestId !== input.requestId ||
      record.action !== "approve" ||
      record.supersededBy !== null ||
      record.card.binding.intentRevision !== input.expectedIntentRevision
    ) {
      return false;
    }
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      if (record.decide === null) return false;
      const approverAllowed = yield* projectRoles.value
        .canAccessRequest(record.decide.actor, input.requestId, "approve")
        .pipe(Effect.mapError(storeError));
      if (!approverAllowed) return false;
    } else {
      const owner = identity.projectOwner(input.requestId);
      if (owner === null || record.card.owner !== owner) {
        return false;
      }
    }
    return yield* decisions.value.approvalValid({
      decisionId: input.decisionId,
      headRevision: record.card.binding.headRevision,
      build: record.card.binding.build,
    });
  }, Effect.mapError(storeError));

  const freezeCriteria: VerdictPort["Service"]["freezeCriteria"] = Effect.fn(
    "VerdictStore.freezeCriteria",
  )(function* ({ requestId, intentRevision, criteria }) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRows = yield* sql<CriterionRow>`
            SELECT criterion_id, request_id, intent_revision, platform, title, expectation_text,
                   text_sha256, scope_step_ids_json, created_at_ms
            FROM factory_evidence_criteria
            WHERE request_id = ${requestId} AND intent_revision = ${intentRevision}
            ORDER BY created_at_ms ASC, criterion_id ASC
          `;
          if (existingRows.length > 0) {
            const existing = existingRows.map(criterionOfRow);
            const existingById = new Map(existing.map((c) => [c.criterionId, c.textSha256]));
            const same =
              existing.length === criteria.length &&
              criteria.every((c) => existingById.get(c.criterionId) === c.textSha256);
            if (!same) {
              return yield* new VerdictPortError({
                reason: "criteria_already_frozen",
                message: `Criteria already frozen for ${requestId} at intent revision ${intentRevision}.`,
              });
            }
            return existing;
          }

          for (const item of criteria) {
            if (item.requestId !== requestId || item.intentRevision !== intentRevision) {
              return yield* new VerdictPortError({
                reason: "invalid_state",
                message: `Criterion ${item.criterionId} request/revision does not match (${requestId}, ${intentRevision}).`,
              });
            }
            yield* sql`
              INSERT INTO factory_evidence_criteria (
                criterion_id, request_id, intent_revision, platform, title, expectation_text,
                text_sha256, scope_step_ids_json, created_at_ms
              ) VALUES (
                ${item.criterionId}, ${requestId}, ${intentRevision}, ${item.platform},
                ${item.title}, ${item.expectationText}, ${item.textSha256},
                ${encodeStepIdsJson(item.scopeStepIds)}, ${item.createdAtMs}
              )
            `;
          }
          return [...criteria];
        }),
      )
      .pipe(Effect.mapError(storeError));
  });

  const listCriteria: VerdictPort["Service"]["listCriteria"] = Effect.fn(
    "VerdictStore.listCriteria",
  )(function* (requestId, intentRevision) {
    const rows =
      intentRevision === undefined
        ? yield* sql<CriterionRow>`
              SELECT criterion_id, request_id, intent_revision, platform, title, expectation_text,
                     text_sha256, scope_step_ids_json, created_at_ms
              FROM factory_evidence_criteria
              WHERE request_id = ${requestId}
              ORDER BY intent_revision ASC, created_at_ms ASC, criterion_id ASC
            `
        : yield* sql<CriterionRow>`
              SELECT criterion_id, request_id, intent_revision, platform, title, expectation_text,
                     text_sha256, scope_step_ids_json, created_at_ms
              FROM factory_evidence_criteria
              WHERE request_id = ${requestId} AND intent_revision = ${intentRevision}
              ORDER BY created_at_ms ASC, criterion_id ASC
            `;
    return rows.map(criterionOfRow);
  }, Effect.mapError(storeError));

  const submit: VerdictPort["Service"]["submit"] = Effect.fn("VerdictStore.submit")(
    function* (input) {
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const criterionRow = yield* readCriterion(input.criterionId);
            if (criterionRow === undefined) {
              return yield* new VerdictPortError({
                reason: "criterion_not_found",
                message: `Unknown criterion ${input.criterionId}.`,
              });
            }
            if (criterionRow.request_id !== input.requestId) {
              return yield* new VerdictPortError({
                reason: "invalid_state",
                message: `Criterion ${input.criterionId} belongs to ${criterionRow.request_id}, not ${input.requestId}.`,
              });
            }

            // Every referenced proof artifact MUST exist in the verification store (never ambient)
            // and match request, criterion, intentRevision, attemptId, headRevision, and buildId.
            let resolvedHeadRevision: string | null =
              input.headRevision !== undefined &&
              input.headRevision !== null &&
              input.headRevision.trim().length > 0
                ? input.headRevision.trim()
                : null;
            let resolvedBuildId: string | null =
              input.buildId !== undefined &&
              input.buildId !== null &&
              input.buildId.trim().length > 0
                ? input.buildId.trim()
                : null;

            for (const artifactId of input.artifactIds) {
              if (isAmbientSnapshotId(artifactId)) {
                return yield* new VerdictPortError({
                  reason: "artifact_not_found_in_verification_store",
                  message: `Ambient snapshot ${artifactId} cannot be attached to verdict for ${input.criterionId}.`,
                });
              }
              const [art] = yield* sql<{
                readonly artifact_id: string;
                readonly request_id: string;
                readonly criterion_id: string;
                readonly attempt_id: string;
                readonly head_revision: string;
                readonly build_id: string;
                readonly intent_revision: number;
                readonly invalidated_at_ms: number | null;
              }>`
                SELECT artifact_id, request_id, criterion_id, attempt_id, head_revision,
                       build_id, intent_revision, invalidated_at_ms
                FROM factory_evidence_artifacts
                WHERE artifact_id = ${artifactId}
              `;
              if (art === undefined || art.invalidated_at_ms !== null) {
                return yield* new VerdictPortError({
                  reason: "artifact_not_found_in_verification_store",
                  message: `Artifact ${artifactId} is not a valid verification artifact.`,
                });
              }
              if (
                art.request_id !== input.requestId ||
                art.criterion_id !== input.criterionId ||
                art.intent_revision !== input.intentRevision ||
                art.attempt_id !== input.attemptId
              ) {
                return yield* new VerdictPortError({
                  reason: "invalid_artifact_binding",
                  message: `Artifact ${artifactId} binding does not match (${input.requestId}, ${input.criterionId}, ${input.attemptId}, r${input.intentRevision}).`,
                });
              }
              if (resolvedHeadRevision === null) {
                resolvedHeadRevision = art.head_revision;
              } else if (art.head_revision !== resolvedHeadRevision) {
                return yield* new VerdictPortError({
                  reason: "invalid_artifact_binding",
                  message: `Artifact ${artifactId} headRevision (${art.head_revision}) does not match verdict headRevision (${resolvedHeadRevision}).`,
                });
              }
              if (resolvedBuildId === null) {
                resolvedBuildId = art.build_id;
              } else if (art.build_id !== resolvedBuildId) {
                return yield* new VerdictPortError({
                  reason: "invalid_artifact_binding",
                  message: `Artifact ${artifactId} buildId (${art.build_id}) does not match verdict buildId (${resolvedBuildId}).`,
                });
              }
            }

            // N7 zero-execution rule: a verifier executing 0 checks yields `blocked`.
            const effectiveVerdict: CriterionVerdict = !input.executed ? "blocked" : input.verdict;
            const effectiveBlockedCause =
              effectiveVerdict === "blocked"
                ? (input.blockedCause ?? (!input.executed ? "no_check_executed" : "other"))
                : null;
            const verdictId =
              input.verdictId ?? VerdictId.make(`verdict:${NodeCrypto.randomUUID()}`);
            const recordedAtMs = input.recordedAtMs ?? (yield* Clock.currentTimeMillis);
            const pluginName = TrimmedNonEmptyString.make(input.pluginName.trim());
            const pluginVersion = TrimmedNonEmptyString.make(input.pluginVersion.trim());
            const artifactIds = [...input.artifactIds];

            // S1-06: Monotonic generations; never silently clear invalidation on same revision/attempt.
            const [latestRow] = yield* sql<VerdictRow>`
              SELECT verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
                     head_revision, build_id, generation,
                     plugin_name, plugin_version, verdict, executed, expected_summary,
                     observed_summary, blocked_cause, waiver_id, waiver_decision_id,
                     waiver_intent_revision, waiver_granted_by, waiver_rationale,
                     waiver_alternatives_json, waiver_granted_at_ms, artifact_ids_json,
                     recorded_at_ms, invalidated_at_ms, invalidated_by_command_id
              FROM factory_evidence_verdicts
              WHERE criterion_id = ${input.criterionId} AND run_id = ${input.runId}
              ORDER BY generation DESC
              LIMIT 1
            `;

            const nextGeneration = (latestRow?.generation ?? 0) + 1;
            const isExplicitNewEvaluation =
              latestRow === undefined ||
              input.intentRevision > latestRow.intent_revision ||
              input.attemptId !== latestRow.attempt_id ||
              (resolvedHeadRevision !== null &&
                latestRow.head_revision !== null &&
                resolvedHeadRevision !== latestRow.head_revision) ||
              (resolvedBuildId !== null &&
                latestRow.build_id !== null &&
                resolvedBuildId !== latestRow.build_id);

            const preservedInvalidatedAtMs =
              latestRow !== undefined &&
              latestRow.invalidated_at_ms !== null &&
              !isExplicitNewEvaluation
                ? latestRow.invalidated_at_ms
                : null;
            const preservedInvalidatedByCommandId =
              preservedInvalidatedAtMs !== null
                ? (latestRow?.invalidated_by_command_id ?? null)
                : null;

            yield* sql`
              INSERT INTO factory_evidence_verdicts (
                verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
                head_revision, build_id, generation,
                plugin_name, plugin_version, verdict, executed, expected_summary, observed_summary,
                blocked_cause, waiver_id, waiver_decision_id, waiver_intent_revision,
                waiver_granted_by, waiver_rationale, waiver_alternatives_json, waiver_granted_at_ms,
                artifact_ids_json, recorded_at_ms, invalidated_at_ms, invalidated_by_command_id
              ) VALUES (
                ${verdictId}, ${input.criterionId}, ${input.requestId}, ${input.runId},
                ${input.attemptId}, ${input.intentRevision},
                ${resolvedHeadRevision}, ${resolvedBuildId}, ${nextGeneration},
                ${pluginName}, ${pluginVersion},
                ${effectiveVerdict}, ${input.executed ? 1 : 0}, ${input.expectedSummary},
                ${input.observedSummary}, ${effectiveBlockedCause}, NULL, NULL, NULL, NULL, NULL,
                NULL, NULL, ${encodeArtifactIdsJson(artifactIds)}, ${recordedAtMs},
                ${preservedInvalidatedAtMs}, ${preservedInvalidatedByCommandId}
              )
            `;

            return {
              verdictId,
              criterionId: input.criterionId,
              requestId: input.requestId,
              runId: input.runId,
              attemptId: input.attemptId,
              intentRevision: input.intentRevision,
              pluginName,
              pluginVersion,
              verdict: effectiveVerdict,
              executed: input.executed,
              expectedSummary: input.expectedSummary,
              observedSummary: input.observedSummary,
              blockedCause: effectiveBlockedCause,
              waiver: null,
              artifactIds,
              recordedAtMs,
              invalidatedAtMs: preservedInvalidatedAtMs,
              invalidatedByCommandId:
                preservedInvalidatedByCommandId === null
                  ? null
                  : CommandId.make(preservedInvalidatedByCommandId),
              valid: preservedInvalidatedAtMs === null,
            } satisfies VerdictRecord;
          }),
        )
        .pipe(Effect.mapError(storeError));
    },
  );

  const grantException: VerdictPort["Service"]["grantException"] = Effect.fn(
    "VerdictStore.grantException",
  )(function* (input) {
    const allowed = yield* canApproveRequest(input.actor, input.requestId);
    if (!allowed) {
      return yield* new VerdictPortError({
        reason: "owner_required",
        message: `Actor ${input.actor} is not permitted to grant an exception waiver for request ${input.requestId}.`,
      });
    }
    if (input.rationale.trim().length === 0) {
      return yield* new VerdictPortError({
        reason: "invalid_state",
        message: "Exception waiver requires a non-empty rationale.",
      });
    }

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const criterionRow = yield* readCriterion(input.criterionId);
          if (criterionRow === undefined) {
            return yield* new VerdictPortError({
              reason: "criterion_not_found",
              message: `Unknown criterion ${input.criterionId}.`,
            });
          }
          const criterion = criterionOfRow(criterionRow);
          if (criterion.requestId !== input.requestId) {
            return yield* new VerdictPortError({
              reason: "invalid_state",
              message: `Criterion ${input.criterionId} belongs to ${criterion.requestId}, not ${input.requestId}.`,
            });
          }

          const decisionOk = yield* verifyWaiverDecision({
            requestId: input.requestId,
            decisionId: input.decisionId,
            expectedIntentRevision: criterion.intentRevision,
          });
          if (!decisionOk) {
            return yield* new VerdictPortError({
              reason: "invalid_state",
              message: `Waiver decision ${input.decisionId} is missing, superseded, stale, or not an owner approval for revision ${criterion.intentRevision}.`,
            });
          }

          const [existingRow] = yield* sql<VerdictRow>`
            SELECT verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
                   head_revision, build_id, generation,
                   plugin_name, plugin_version, verdict, executed, expected_summary,
                   observed_summary, blocked_cause, waiver_id, waiver_decision_id,
                   waiver_intent_revision, waiver_granted_by, waiver_rationale,
                   waiver_alternatives_json, waiver_granted_at_ms, artifact_ids_json,
                   recorded_at_ms, invalidated_at_ms, invalidated_by_command_id
            FROM factory_evidence_verdicts
            WHERE criterion_id = ${input.criterionId} AND run_id = ${input.runId}
            ORDER BY generation DESC
            LIMIT 1
          `;
          const existing = existingRow === undefined ? undefined : verdictOfRow(existingRow);
          const at = input.grantedAtMs ?? (yield* Clock.currentTimeMillis);
          const waiver: ExceptionWaiver = {
            waiverId: ExceptionWaiverId.make(`waiver:${NodeCrypto.randomUUID()}`),
            decisionId: input.decisionId,
            intentRevision: criterion.intentRevision,
            grantedBy: input.actor,
            rationale: TrimmedNonEmptyString.make(input.rationale.trim()),
            alternativesConsidered: [...input.alternativesConsidered],
            grantedAtMs: at,
          };

          const nextGeneration = (existingRow?.generation ?? 0) + 1;
          const verdictId = VerdictId.make(`verdict:${NodeCrypto.randomUUID()}`);
          const attemptId =
            input.attemptId ?? existing?.attemptId ?? FactoryAttemptId.make("attempt:waiver");
          const headRevision = input.headRevision ?? existingRow?.head_revision ?? null;
          const buildId = input.buildId ?? existingRow?.build_id ?? null;
          const pluginName =
            existing?.pluginName ?? TrimmedNonEmptyString.make("factory.exception");
          const pluginVersion = existing?.pluginVersion ?? TrimmedNonEmptyString.make("1.0.0");
          const executed = existing?.executed ?? false;
          const expectedSummary = existing?.expectedSummary ?? criterion.expectationText;
          const observedSummary =
            existing?.observedSummary ?? `Exception waived: ${waiver.rationale}`;
          const artifactIds = existing?.artifactIds ?? [];

          yield* sql`
            INSERT INTO factory_evidence_verdicts (
              verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
              head_revision, build_id, generation,
              plugin_name, plugin_version, verdict, executed, expected_summary, observed_summary,
              blocked_cause, waiver_id, waiver_decision_id, waiver_intent_revision,
              waiver_granted_by, waiver_rationale, waiver_alternatives_json, waiver_granted_at_ms,
              artifact_ids_json, recorded_at_ms, invalidated_at_ms, invalidated_by_command_id
            ) VALUES (
              ${verdictId}, ${input.criterionId}, ${input.requestId}, ${input.runId},
              ${attemptId}, ${criterion.intentRevision},
              ${headRevision}, ${buildId}, ${nextGeneration},
              ${pluginName}, ${pluginVersion},
              'exception', ${executed ? 1 : 0}, ${expectedSummary}, ${observedSummary},
              NULL, ${waiver.waiverId}, ${waiver.decisionId}, ${waiver.intentRevision},
              ${waiver.grantedBy}, ${waiver.rationale},
              ${encodeStringsJson(waiver.alternativesConsidered)}, ${waiver.grantedAtMs},
              ${encodeArtifactIdsJson(artifactIds)}, ${at}, NULL, NULL
            )
          `;

          const verdict: VerdictRecord = {
            verdictId,
            criterionId: input.criterionId,
            requestId: input.requestId,
            runId: input.runId,
            attemptId,
            intentRevision: criterion.intentRevision,
            pluginName,
            pluginVersion,
            verdict: "exception",
            executed,
            expectedSummary,
            observedSummary,
            blockedCause: null,
            waiver,
            artifactIds,
            recordedAtMs: at,
            invalidatedAtMs: null,
            invalidatedByCommandId: null,
            valid: true,
          };

          return { verdict, waiver };
        }),
      )
      .pipe(Effect.mapError(storeError));
  });

  const evaluateRun: VerdictPort["Service"]["evaluateRun"] = Effect.fn("VerdictStore.evaluateRun")(
    function* ({
      requestId,
      runId,
      intentRevision,
      expectedIntentRevision,
      expectedHeadRevision,
      expectedBuildId,
      disabledPlatforms,
      disallowExceptions,
    }) {
      return yield* Effect.gen(function* () {
        const disabled = new Set(disabledPlatforms ?? []);
        let targetRevision = intentRevision;
        if (targetRevision === undefined) {
          const [maxRow] = yield* sql<{ readonly rev: number | null }>`
            SELECT MAX(intent_revision) AS rev
            FROM factory_evidence_criteria
            WHERE request_id = ${requestId}
          `;
          targetRevision = FactoryIntentRevision.make(maxRow?.rev ?? 0);
        }

        const criterionRows = yield* sql<CriterionRow>`
          SELECT criterion_id, request_id, intent_revision, platform, title, expectation_text,
                 text_sha256, scope_step_ids_json, created_at_ms
          FROM factory_evidence_criteria
          WHERE request_id = ${requestId} AND intent_revision = ${targetRevision}
          ORDER BY created_at_ms ASC, criterion_id ASC
        `;
        const criteria = criterionRows.map(criterionOfRow);

        const verdictRows = yield* sql<VerdictRow>`
          SELECT verdict_id, criterion_id, request_id, run_id, attempt_id, intent_revision,
                 head_revision, build_id, generation,
                 plugin_name, plugin_version, verdict, executed, expected_summary,
                 observed_summary, blocked_cause, waiver_id, waiver_decision_id,
                 waiver_intent_revision, waiver_granted_by, waiver_rationale,
                 waiver_alternatives_json, waiver_granted_at_ms, artifact_ids_json,
                 recorded_at_ms, invalidated_at_ms, invalidated_by_command_id
          FROM factory_evidence_verdicts
          WHERE request_id = ${requestId} AND run_id = ${runId}
          ORDER BY generation ASC
        `;
        const verdictsByCriterion = new Map<string, VerdictRecord>();
        const verdictRowByCriterion = new Map<string, VerdictRow>();
        for (const row of verdictRows) {
          verdictsByCriterion.set(row.criterion_id, verdictOfRow(row));
          verdictRowByCriterion.set(row.criterion_id, row);
        }

        const verdicts: Array<VerdictRecord> = [];
        const blockingReasons: Array<string> = [];
        let executed = 0;
        let passed = 0;
        let failed = 0;
        let blocked = 0;
        let blockedPassCount = 0;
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
          const recorded = verdictsByCriterion.get(criterion.criterionId);
          const recordedRow = verdictRowByCriterion.get(criterion.criterionId);
          if (disabled.has(criterion.platform)) {
            blocked += 1;
            blockingReasons.push(
              `Criterion ${criterion.criterionId} blocked (plugin_disabled): verifier plugin disabled for ${criterion.platform}.`,
            );
            if (recorded !== undefined) {
              verdicts.push({
                ...recorded,
                verdict: "blocked",
                blockedCause: "plugin_disabled",
              });
            }
            continue;
          }

          if (recorded === undefined) {
            blocked += 1;
            blockingReasons.push(
              `Criterion ${criterion.criterionId} blocked (no_verdict_recorded): no verdict recorded.`,
            );
            continue;
          }

          verdicts.push(recorded);
          if (!recorded.valid) {
            blocked += 1;
            blockingReasons.push(
              `Criterion ${criterion.criterionId} blocked (invalidated): verdict invalidated.`,
            );
            continue;
          }

          if (recorded.executed) executed += 1;

          switch (recorded.verdict) {
            case "pass": {
              if (
                recorded.intentRevision !== criterion.intentRevision ||
                (expectedIntentRevision !== undefined &&
                  recorded.intentRevision !== expectedIntentRevision)
              ) {
                blocked += 1;
                blockedPassCount += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked (intent_revision_mismatch): verdict recorded at revision ${recorded.intentRevision}, expected revision ${expectedIntentRevision ?? criterion.intentRevision}.`,
                );
                break;
              }
              if (
                expectedHeadRevision !== undefined &&
                recordedRow?.head_revision !== expectedHeadRevision
              ) {
                blocked += 1;
                blockedPassCount += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked (head_mismatch): expected head ${expectedHeadRevision}, verdict bound to ${recordedRow?.head_revision ?? "none"}.`,
                );
                break;
              }
              if (expectedBuildId !== undefined && recordedRow?.build_id !== expectedBuildId) {
                blocked += 1;
                blockedPassCount += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked (build_mismatch): expected build ${expectedBuildId}, verdict bound to ${recordedRow?.build_id ?? "none"}.`,
                );
                break;
              }

              let artifactsValid = recorded.executed && recorded.artifactIds.length > 0;
              if (artifactsValid) {
                for (const artifactId of recorded.artifactIds) {
                  if (isAmbientSnapshotId(artifactId)) {
                    artifactsValid = false;
                    break;
                  }
                  const [art] = yield* sql<{
                    readonly invalidated_at_ms: number | null;
                    readonly head_revision: string;
                    readonly build_id: string;
                    readonly attempt_id: string;
                  }>`
                    SELECT invalidated_at_ms, head_revision, build_id, attempt_id
                    FROM factory_evidence_artifacts
                    WHERE artifact_id = ${artifactId}
                  `;
                  if (
                    art === undefined ||
                    art.invalidated_at_ms !== null ||
                    art.attempt_id !== recorded.attemptId ||
                    (recordedRow?.head_revision !== null &&
                      recordedRow?.head_revision !== undefined &&
                      art.head_revision !== recordedRow.head_revision) ||
                    (recordedRow?.build_id !== null &&
                      recordedRow?.build_id !== undefined &&
                      art.build_id !== recordedRow.build_id) ||
                    (expectedHeadRevision !== undefined &&
                      art.head_revision !== expectedHeadRevision) ||
                    (expectedBuildId !== undefined && art.build_id !== expectedBuildId)
                  ) {
                    artifactsValid = false;
                    break;
                  }
                }
              }
              if (!artifactsValid) {
                blocked += 1;
                blockedPassCount += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked (missing_artifact): pass verdict lacks executed check or valid bound verification artifact.`,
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
              const waiver = recorded.waiver;
              const grantorAllowed =
                waiver !== null ? yield* canApproveRequest(waiver.grantedBy, requestId) : false;
              const baseValid =
                waiver !== null &&
                grantorAllowed &&
                waiver.intentRevision === criterion.intentRevision &&
                (expectedHeadRevision === undefined ||
                  recordedRow?.head_revision === null ||
                  recordedRow?.head_revision === undefined ||
                  recordedRow.head_revision === expectedHeadRevision) &&
                (expectedBuildId === undefined ||
                  recordedRow?.build_id === null ||
                  recordedRow?.build_id === undefined ||
                  recordedRow.build_id === expectedBuildId);
              const decisionStillValid = baseValid
                ? yield* verifyWaiverDecision({
                    requestId,
                    decisionId: waiver.decisionId,
                    expectedIntentRevision: criterion.intentRevision,
                  })
                : false;

              if (disallowExceptions === true) {
                excepted += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} exception is disallowed in scored runs.`,
                );
              } else if (!decisionStillValid) {
                blocked += 1;
                blockingReasons.push(
                  `Criterion ${criterion.criterionId} blocked: invalid, superseded, or stale exception waiver.`,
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

        if (criteria.length > 0 && verdicts.length > 0) {
          yield* reportCanaryVerdictIfActive({
            requestId,
            runId,
            isFalsePass: blockedPassCount > 0,
            isFalseFailure: blocked > 0 && failed === 0 && blockedPassCount === 0,
            failureSignatureRecurred: failed > 0,
          });
        }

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
      }).pipe(Effect.mapError(storeError));
    },
  );

  const invalidateForSteps: VerdictPort["Service"]["invalidateForSteps"] = Effect.fn(
    "VerdictStore.invalidateForSteps",
  )(function* ({ requestId, stepIds, commandId, invalidatedAtMs }) {
    if (stepIds.length === 0) return 0;
    const affected = new Set<string>(stepIds);
    const at = invalidatedAtMs ?? (yield* Clock.currentTimeMillis);

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const criteriaRows = yield* sql<{
            readonly criterion_id: string;
            readonly scope_step_ids_json: string;
          }>`
            SELECT criterion_id, scope_step_ids_json
            FROM factory_evidence_criteria
            WHERE request_id = ${requestId}
          `;
          const affectedCriteria = criteriaRows
            .filter((row) =>
              decodeStepIdsJson(row.scope_step_ids_json).some((stepId) => affected.has(stepId)),
            )
            .map((row) => row.criterion_id);
          if (affectedCriteria.length === 0) return 0;

          const updated = yield* sql<{ readonly criterion_id: string }>`
            UPDATE factory_evidence_verdicts
            SET invalidated_at_ms = ${at}, invalidated_by_command_id = ${commandId}
            WHERE request_id = ${requestId}
              AND criterion_id IN ${sql.in(affectedCriteria)}
              AND invalidated_at_ms IS NULL
            RETURNING criterion_id
          `;
          return updated.length;
        }),
      )
      .pipe(Effect.mapError(storeError));
  });

  return VerdictPort.of({
    freezeCriteria,
    listCriteria,
    submit,
    grantException,
    evaluateRun,
    invalidateForSteps,
  });
});

export const layer = Layer.effect(VerdictPort, make);

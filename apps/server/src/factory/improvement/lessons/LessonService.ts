// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic observation ids and audit digests.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  BuilderLessonEvidence,
  FactoryImprovementError,
} from "@t3tools/contracts/factoryImprovement";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import {
  makeOwnerReviewGateService,
  type OwnerReviewGateOptions,
} from "../canary/OwnerReviewGate.ts";
import { normalizeFailureSignature } from "../mining/FailureSignatureClusterer.ts";
import { verifyProposalSanitization } from "../proposals/ProposalSanitizer.ts";
import {
  deterministicLessonClassifier,
  type DroppedObservation,
  type LessonClassifier,
  type LessonGroup,
  type LessonObservation,
  type LessonSourceKind,
  MIN_INDEPENDENT_RUNS,
  screenLessonObservations,
} from "./LessonCandidates.ts";

export type LessonStatus = "proposed" | "approved" | "rejected" | "flagged" | "withdrawn";

export interface StoredLesson {
  readonly lessonId: string;
  readonly projectId: ProjectId;
  readonly signature: string;
  readonly text: string;
  readonly status: LessonStatus;
  readonly proposalId: string;
  readonly createdBy: string;
  readonly createdAtMs: number;
  readonly decidedBy: string | null;
  readonly decidedAtMs: number | null;
  readonly decisionNote: string | null;
  readonly flaggedReason: string | null;
  readonly evidence?: ReadonlyArray<BuilderLessonEvidence>;
}

export interface LessonReportGroup extends LessonGroup {
  /** Stored status once proposed; `candidate` before that. */
  readonly status: LessonStatus | "candidate";
}

export interface LessonReport {
  readonly projectId: ProjectId;
  readonly groups: ReadonlyArray<LessonReportGroup>;
  readonly dropped: ReadonlyArray<DroppedObservation>;
  readonly lessons: ReadonlyArray<StoredLesson>;
}

export interface RecordObservationInput {
  readonly projectId: ProjectId;
  readonly sourceKind: LessonSourceKind;
  /** Raw failure text or signature; normalized like the failure clusterer does. */
  readonly signature: string;
  readonly text: string;
  readonly requestId: string;
  readonly failingRunId: FactoryRunId;
  readonly failingHeadSha: string;
  readonly correctiveHeadSha: string;
  readonly passingRunId: FactoryRunId;
  readonly observedAtMs?: number;
}

export interface ProposeLessonsInput {
  readonly projectId: ProjectId;
  readonly createdBy: SteeringAuthorId;
}

/** How the owner was identified: a signed-in session, or an id typed at the local CLI. */
export type OwnerDecisionSource = "session" | "local_cli";

export interface ProposeLessonsResult {
  readonly proposed: ReadonlyArray<StoredLesson>;
  readonly skipped: ReadonlyArray<{ readonly lessonKey: string; readonly reason: string }>;
}

export interface DecideLessonInput {
  readonly projectId: ProjectId;
  readonly lessonId: string;
  readonly ownerId: SteeringAuthorId;
  readonly decision: "approve" | "reject";
  readonly note: string;
  readonly source?: OwnerDecisionSource;
}

export interface WithdrawLessonInput {
  readonly projectId: ProjectId;
  readonly lessonId: string;
  readonly ownerId: SteeringAuthorId;
  readonly note: string;
  readonly source?: OwnerDecisionSource;
}

/**
 * Builder lessons: candidates from corrected failures, proposed lessons, and owner decisions.
 * Nothing here writes to a prompt; builders read approved and flagged rows only.
 */
export class BuilderLessons extends Context.Service<
  BuilderLessons,
  {
    readonly recordObservation: (
      input: RecordObservationInput,
    ) => Effect.Effect<LessonObservation, FactoryImprovementError>;
    readonly report: (projectId: ProjectId) => Effect.Effect<LessonReport, FactoryImprovementError>;
    /** Every stored lesson, flagged ones included, for a project owner. */
    readonly list: (input: {
      readonly projectId: ProjectId;
      readonly ownerId: SteeringAuthorId;
    }) => Effect.Effect<ReadonlyArray<StoredLesson>, FactoryImprovementError>;
    readonly proposeReady: (
      input: ProposeLessonsInput,
    ) => Effect.Effect<ProposeLessonsResult, FactoryImprovementError>;
    readonly decide: (
      input: DecideLessonInput,
    ) => Effect.Effect<StoredLesson, FactoryImprovementError>;
    readonly withdraw: (
      input: WithdrawLessonInput,
    ) => Effect.Effect<StoredLesson, FactoryImprovementError>;
    readonly flagRegressions: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<StoredLesson>, FactoryImprovementError>;
  }
>()("t3/factory/improvement/lessons/LessonService/BuilderLessons") {}

interface BuilderLessonsOptions extends OwnerReviewGateOptions {
  readonly classify?: LessonClassifier;
}

const isImprovementError = Schema.is(FactoryImprovementError);
const encodeEvidenceJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEvidenceJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(BuilderLessonEvidence)),
);
const mapStoreError =
  (operation: string, projectId?: ProjectId) =>
  (cause: unknown): FactoryImprovementError =>
    isImprovementError(cause)
      ? cause
      : new FactoryImprovementError({
          reason: "store",
          ...(projectId !== undefined ? { projectId } : {}),
          message: `${operation} failed: ${String(cause)}`,
        });

const sha256Hex = (input: string): string =>
  NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");

interface ObservationRow {
  readonly observation_id: string;
  readonly project_id: string;
  readonly source_kind: LessonSourceKind;
  readonly signature: string;
  readonly text: string;
  readonly request_id: string;
  readonly failing_run_id: string;
  readonly failing_head_sha: string;
  readonly corrective_head_sha: string;
  readonly passing_run_id: string;
  readonly observed_at_ms: number;
}

interface LessonRow {
  readonly lesson_id: string;
  readonly project_id: string;
  readonly signature: string;
  readonly text: string;
  readonly status: LessonStatus;
  readonly proposal_id: string;
  readonly created_by: string;
  readonly created_at_ms: number;
  readonly decided_by: string | null;
  readonly decided_at_ms: number | null;
  readonly decision_note: string | null;
  readonly flagged_reason: string | null;
  readonly evidence_json: string;
}

interface VerifierFixRow {
  readonly request_id: string;
  readonly criterion_id: string;
  readonly failing_run_id: string;
  readonly failing_head_sha: string;
  readonly passing_run_id: string;
  readonly passing_head_sha: string;
  readonly plugin_name: string;
  readonly expected_summary: string;
  readonly observed_summary: string;
  readonly passed_at_ms: number;
}

const rowToLesson = (row: LessonRow): StoredLesson => ({
  lessonId: row.lesson_id,
  projectId: row.project_id as ProjectId,
  signature: row.signature,
  text: row.text,
  status: row.status,
  proposalId: row.proposal_id,
  createdBy: row.created_by,
  createdAtMs: row.created_at_ms,
  decidedBy: row.decided_by,
  decidedAtMs: row.decided_at_ms,
  decisionNote: row.decision_note,
  flaggedReason: row.flagged_reason,
  evidence: Option.getOrElse(decodeEvidenceJson(row.evidence_json), () => []),
});

const rowToObservation = (row: ObservationRow): LessonObservation => ({
  observationId: row.observation_id,
  projectId: row.project_id as ProjectId,
  sourceKind: row.source_kind,
  signature: row.signature,
  text: row.text,
  requestId: row.request_id,
  failingRunId: FactoryRunId.make(row.failing_run_id),
  failingHeadSha: row.failing_head_sha,
  correctiveHeadSha: row.corrective_head_sha,
  passingRunId: FactoryRunId.make(row.passing_run_id),
  observedAtMs: row.observed_at_ms,
});

const observationIdFor = (input: Omit<LessonObservation, "observationId">): string =>
  `obs:${sha256Hex(
    [
      input.projectId,
      input.sourceKind,
      input.signature,
      input.text,
      input.failingRunId,
      input.passingRunId,
    ].join("\n"),
  ).slice(0, 20)}`;

const tableExists = (sql: SqlClient.SqlClient, name: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}
  `.pipe(Effect.map((rows) => rows.length > 0));

const readHeldOutRunIds = Effect.fn("Lessons.readHeldOutRunIds")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  if (
    !(yield* tableExists(sql, "factory_eval_split_members")) ||
    !(yield* tableExists(sql, "factory_eval_split_manifests"))
  ) {
    return new Set<string>();
  }
  const rows = yield* sql<{ readonly entity_id: string }>`
    SELECT DISTINCT sm.entity_id FROM factory_eval_split_members sm
    JOIN factory_eval_split_manifests m ON m.manifest_id = sm.manifest_id
    WHERE m.project_id = ${projectId} AND sm.role = 'held_out_eval'
  `;
  return new Set(rows.map((row) => row.entity_id));
});

/** The failure signature every review correction is recorded under. */
export const REVIEW_CORRECTION_SIGNATURE = normalizeFailureSignature("review: changes requested");

interface ReturnedFailure {
  readonly lessonId: string;
  readonly requestId: string;
  readonly deliveredAtMs: number;
  readonly signature: string;
}

/**
 * Failures in runs that were shown a lesson: a failed verifier verdict, under its signature, and
 * reviewers asking for changes on the run's head, under the review-correction signature.
 */
const readReturnedFailures = Effect.fn("Lessons.readReturnedFailures")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  if (!(yield* tableExists(sql, "factory_lesson_deliveries"))) {
    return [] as ReadonlyArray<ReturnedFailure>;
  }
  const out: Array<ReturnedFailure> = [];
  if (yield* tableExists(sql, "factory_evidence_verdicts")) {
    const rows = yield* sql<{
      readonly lesson_id: string;
      readonly request_id: string;
      readonly delivered_at_ms: number;
      readonly observed_summary: string;
      readonly plugin_name: string;
    }>`
      SELECT d.lesson_id, d.request_id, d.delivered_at_ms, v.observed_summary, v.plugin_name
      FROM factory_lesson_deliveries d
      JOIN factory_evidence_verdicts v ON v.run_id = d.run_id
      WHERE d.project_id = ${projectId} AND v.verdict = 'fail' AND v.invalidated_at_ms IS NULL
    `;
    for (const row of rows) {
      const observed = row.observed_summary.trim();
      out.push({
        lessonId: row.lesson_id,
        requestId: row.request_id,
        deliveredAtMs: row.delivered_at_ms,
        signature: normalizeFailureSignature(observed.length > 0 ? observed : row.plugin_name),
      });
    }
  }
  if (
    (yield* tableExists(sql, "factory_candidate_manifests")) &&
    (yield* tableExists(sql, "factory_repair_findings"))
  ) {
    const rows = yield* sql<{
      readonly lesson_id: string;
      readonly request_id: string;
      readonly delivered_at_ms: number;
    }>`
      SELECT DISTINCT d.lesson_id, d.request_id, d.delivered_at_ms
      FROM factory_lesson_deliveries d
      JOIN factory_candidate_manifests m ON m.run_id = d.run_id
      JOIN factory_repair_findings f
        ON f.correlation_id = m.correlation_id AND f.head_sha = m.head_sha
       AND f.source = 'changes_requested'
      WHERE d.project_id = ${projectId}
    `;
    for (const row of rows) {
      out.push({
        lessonId: row.lesson_id,
        requestId: row.request_id,
        deliveredAtMs: row.delivered_at_ms,
        signature: REVIEW_CORRECTION_SIGNATURE,
      });
    }
  }
  return out;
});

// A verifier failure counts only when a later run of the same request passed the same
// criterion on a different head: that is the failing head, the fix and the passing rerun.
const deriveVerifierObservations = Effect.fn("Lessons.deriveVerifierObservations")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  if (
    !(yield* tableExists(sql, "factory_evidence_verdicts")) ||
    !(yield* tableExists(sql, "factory_candidate_manifests"))
  ) {
    return [] as ReadonlyArray<LessonObservation>;
  }
  const rows = yield* sql<VerifierFixRow>`
      SELECT f.request_id, f.criterion_id, f.run_id AS failing_run_id,
             fm.head_sha AS failing_head_sha, p.run_id AS passing_run_id,
             pm.head_sha AS passing_head_sha, f.plugin_name, f.expected_summary,
             f.observed_summary, p.recorded_at_ms AS passed_at_ms
      FROM factory_evidence_verdicts f
      JOIN factory_candidate_manifests fm
        ON fm.run_id = f.run_id AND fm.request_id = f.request_id
      JOIN factory_evidence_verdicts p
        ON p.criterion_id = f.criterion_id AND p.request_id = f.request_id
       AND p.verdict = 'pass' AND p.executed = 1 AND p.invalidated_at_ms IS NULL
       AND p.recorded_at_ms > f.recorded_at_ms
      JOIN factory_candidate_manifests pm
        ON pm.run_id = p.run_id AND pm.request_id = p.request_id
      WHERE f.verdict = 'fail' AND f.invalidated_at_ms IS NULL
        AND fm.project_id = ${projectId} AND pm.project_id = ${projectId}
        AND pm.head_sha <> fm.head_sha
      ORDER BY p.recorded_at_ms ASC, f.run_id ASC
    `;
  const seen = new Set<string>();
  const out: Array<LessonObservation> = [];
  for (const row of rows) {
    const key = `${row.failing_run_id}\n${row.criterion_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const observed = row.observed_summary.trim();
    const base = {
      projectId,
      sourceKind: "verifier_failure" as const,
      signature: normalizeFailureSignature(observed.length > 0 ? observed : row.plugin_name),
      text: `Before handing back, confirm: ${row.expected_summary.trim()}`,
      requestId: row.request_id,
      failingRunId: FactoryRunId.make(row.failing_run_id),
      failingHeadSha: row.failing_head_sha,
      correctiveHeadSha: row.passing_head_sha,
      passingRunId: FactoryRunId.make(row.passing_run_id),
      observedAtMs: row.passed_at_ms,
    };
    out.push({ ...base, observationId: observationIdFor(base) });
  }
  return out;
});

const loadObservations = Effect.fn("Lessons.loadObservations")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const recorded = (yield* tableExists(sql, "factory_lesson_observations"))
    ? yield* sql<ObservationRow>`
        SELECT * FROM factory_lesson_observations WHERE project_id = ${projectId}
      `
    : [];
  const byId = new Map<string, LessonObservation>();
  for (const observation of [
    ...recorded.map(rowToObservation),
    ...(yield* deriveVerifierObservations(sql, projectId)),
  ]) {
    byId.set(observation.observationId, observation);
  }
  return [...byId.values()];
});

const loadLessons = (sql: SqlClient.SqlClient, projectId: ProjectId) =>
  sql<LessonRow>`
    SELECT lesson_id, project_id, signature, text, status, proposal_id, created_by,
           created_at_ms, decided_by, decided_at_ms, decision_note, flagged_reason,
           evidence_json
    FROM factory_lessons WHERE project_id = ${projectId}
    ORDER BY created_at_ms ASC, lesson_id ASC
  `.pipe(Effect.map((rows) => rows.map(rowToLesson)));

/**
 * The owner's dry-run view: every candidate with its evidence and readiness, every dropped
 * observation with the reason, and stored lessons. Reads only, so it can run on a read-only copy.
 */
export const readLessonReport = Effect.fn("Lessons.readLessonReport")(function* (
  projectId: ProjectId,
  classify: LessonClassifier = deterministicLessonClassifier,
) {
  const sql = yield* SqlClient.SqlClient;
  const screened = yield* screenLessonObservations(
    projectId,
    yield* loadObservations(sql, projectId),
    classify,
  );
  const lessons = (yield* tableExists(sql, "factory_lessons"))
    ? yield* loadLessons(sql, projectId)
    : [];
  const statusById = new Map(lessons.map((lesson) => [lesson.lessonId, lesson.status]));
  return {
    projectId,
    groups: screened.groups.map((group) => ({
      ...group,
      status: statusById.get(group.lessonKey) ?? "candidate",
    })),
    dropped: screened.dropped,
    lessons,
  } satisfies LessonReport;
});

/**
 * Stores one corrected failure: the failing run and head, a different corrective head and a
 * separate passing rerun. Filters run later, when candidates are screened, so nothing here decides
 * whether it becomes a lesson. Repeats of one observation are stored once.
 */
export const recordLessonObservation = Effect.fn("Lessons.recordObservation")(function* (
  input: RecordObservationInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const text = input.text.trim().replace(/\s+/g, " ");
  const fields = [
    input.requestId,
    input.failingRunId,
    input.failingHeadSha,
    input.correctiveHeadSha,
    input.passingRunId,
    text,
  ];
  if (
    fields.some((field) => field.trim().length === 0) ||
    input.failingHeadSha.trim() === input.correctiveHeadSha.trim() ||
    input.failingRunId === input.passingRunId
  ) {
    return yield* new FactoryImprovementError({
      reason: "invalid_input",
      projectId: input.projectId,
      message:
        "A lesson observation needs the failing run and head, a different corrective head, and a separate passing rerun.",
    });
  }
  const base = {
    projectId: input.projectId,
    sourceKind: input.sourceKind,
    signature: normalizeFailureSignature(input.signature),
    text,
    requestId: input.requestId.trim(),
    failingRunId: input.failingRunId,
    failingHeadSha: input.failingHeadSha.trim(),
    correctiveHeadSha: input.correctiveHeadSha.trim(),
    passingRunId: input.passingRunId,
    observedAtMs: input.observedAtMs ?? (yield* Clock.currentTimeMillis),
  };
  const observation: LessonObservation = { ...base, observationId: observationIdFor(base) };
  yield* sql`
    INSERT INTO factory_lesson_observations (
      observation_id, project_id, source_kind, signature, text, request_id, failing_run_id,
      failing_head_sha, corrective_head_sha, passing_run_id, observed_at_ms
    ) VALUES (
      ${observation.observationId}, ${observation.projectId}, ${observation.sourceKind},
      ${observation.signature}, ${observation.text}, ${observation.requestId},
      ${observation.failingRunId}, ${observation.failingHeadSha},
      ${observation.correctiveHeadSha}, ${observation.passingRunId}, ${observation.observedAtMs}
    )
    ON CONFLICT (observation_id) DO NOTHING
  `.pipe(Effect.mapError(mapStoreError("Record lesson observation", input.projectId)));
  return observation;
});

const make = Effect.fn("BuilderLessons.make")(function* (options: BuilderLessonsOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const ownerGate = yield* makeOwnerReviewGateService(options);
  const auditLog = yield* Effect.serviceOption(AuditLogPort);
  const classify = options.classify ?? deterministicLessonClassifier;

  const loadLesson = Effect.fn("BuilderLessons.loadLesson")(function* (
    projectId: ProjectId,
    lessonId: string,
  ) {
    const [row] = yield* sql<LessonRow>`
      SELECT lesson_id, project_id, signature, text, status, proposal_id, created_by,
             created_at_ms, decided_by, decided_at_ms, decision_note, flagged_reason,
             evidence_json
      FROM factory_lessons WHERE project_id = ${projectId} AND lesson_id = ${lessonId}
    `;
    if (row === undefined) {
      return yield* new FactoryImprovementError({
        reason: "not_found",
        projectId,
        message: `Lesson ${lessonId} not found in project ${projectId}.`,
      });
    }
    return rowToLesson(row);
  });

  const audit = (
    actorId: SteeringAuthorId,
    projectId: ProjectId,
    lessonId: string,
    action: string,
    source: OwnerDecisionSource = "session",
  ) => {
    const summary =
      source === "local_cli" ? `${action} (owner self-declared via local CLI)` : action;
    return Option.isNone(auditLog)
      ? Effect.void
      : Clock.currentTimeMillis.pipe(
          Effect.flatMap((createdAtMs) =>
            auditLog.value.append({
              actorId,
              projectId,
              category: "approval",
              entityId: lessonId,
              summary,
              payloadSha256: sha256Hex(`${lessonId}|${summary}`),
              createdAtMs,
            }),
          ),
          Effect.ignore,
        );
  };

  const screen = Effect.fn("BuilderLessons.screen")(function* (projectId: ProjectId) {
    const observations = yield* loadObservations(sql, projectId);
    return yield* screenLessonObservations(projectId, observations, classify);
  });

  const recordObservation: BuilderLessons["Service"]["recordObservation"] = (input) =>
    recordLessonObservation(input).pipe(Effect.provideService(SqlClient.SqlClient, sql));

  const report: BuilderLessons["Service"]["report"] = (projectId) =>
    readLessonReport(projectId, classify).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(mapStoreError("Lesson report", projectId)),
    );

  const list: BuilderLessons["Service"]["list"] = Effect.fn("BuilderLessons.list")(
    function* (input) {
      yield* ownerGate.assertOwnerAuthority(input.projectId, input.ownerId);
      return (yield* tableExists(sql, "factory_lessons"))
        ? yield* loadLessons(sql, input.projectId)
        : [];
    },
    (effect, input) => effect.pipe(Effect.mapError(mapStoreError("List lessons", input.projectId))),
  );

  const proposeReady: BuilderLessons["Service"]["proposeReady"] = Effect.fn(
    "BuilderLessons.proposeReady",
  )(
    function* (input) {
      const screened = yield* screen(input.projectId);
      const existing = new Set(
        (yield* loadLessons(sql, input.projectId)).map((row) => row.lessonId),
      );
      const heldOut = yield* readHeldOutRunIds(sql, input.projectId);
      const proposed: Array<StoredLesson> = [];
      const skipped: Array<{ lessonKey: string; reason: string }> = [];
      for (const group of screened.groups) {
        const skip = (reason: string) => skipped.push({ lessonKey: group.lessonKey, reason });
        if (!group.ready) {
          skip(`needs ${MIN_INDEPENDENT_RUNS} independent runs, has ${group.independentRuns}`);
          continue;
        }
        if (existing.has(group.lessonKey)) {
          skip("already proposed");
          continue;
        }
        const evidence = group.observations.map((observation) => ({
          sourceKind: observation.sourceKind,
          requestId: observation.requestId,
          failingRunId: observation.failingRunId,
          failingHeadSha: observation.failingHeadSha,
          correctiveHeadSha: observation.correctiveHeadSha,
          passingRunId: observation.passingRunId,
        }));
        // A lesson learned from a held-out run would leak that case into every later builder prompt.
        if (
          evidence.some((item) => heldOut.has(item.failingRunId) || heldOut.has(item.passingRunId))
        ) {
          skip("cites a held-out evaluation run");
          continue;
        }
        const sanitized = yield* verifyProposalSanitization({
          projectId: input.projectId,
          requestedScope: "single_project",
          targetRef: `builder-lessons/${group.lessonKey}`,
          title: "Builder lesson",
          candidatePatchJson: {
            kind: "builder_lesson",
            signature: group.signature,
            text: group.text,
          },
        }).pipe(
          Effect.as(true),
          Effect.catchTags({
            FactoryImprovementError: (error) => Effect.sync(() => (skip(error.message), false)),
          }),
        );
        if (!sanitized) continue;
        const nowMs = yield* Clock.currentTimeMillis;
        const evidenceJson = yield* encodeEvidenceJson(evidence);
        yield* sql`
          INSERT INTO factory_lessons (
            lesson_id, project_id, signature, text, status, proposal_id, evidence_json,
            created_by, created_at_ms
          ) VALUES (
            ${group.lessonKey}, ${input.projectId}, ${group.signature}, ${group.text}, 'proposed',
            ${`lesson:${group.lessonKey}`}, ${evidenceJson}, ${input.createdBy}, ${nowMs}
          )
          ON CONFLICT (lesson_id) DO NOTHING
        `;
        proposed.push(yield* loadLesson(input.projectId, group.lessonKey));
      }
      return { proposed, skipped } satisfies ProposeLessonsResult;
    },
    (effect, input) =>
      effect.pipe(Effect.mapError(mapStoreError("Propose lessons", input.projectId))),
  );

  const decide: BuilderLessons["Service"]["decide"] = Effect.fn("BuilderLessons.decide")(
    function* (input) {
      yield* ownerGate.assertOwnerAuthority(input.projectId, input.ownerId);
      const note = input.note.trim();
      if (note.length === 0) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message: "Say why you approve or reject this lesson.",
        });
      }
      const lesson = yield* loadLesson(input.projectId, input.lessonId);
      if (input.decision === "approve" && lesson.status === "approved") return lesson;
      if (input.decision === "reject" && lesson.status !== "proposed") {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message: `Only a proposed lesson can be rejected; this one is ${lesson.status}. Withdraw it instead.`,
        });
      }
      if (
        input.decision === "approve" &&
        options.allowSelfApproval !== true &&
        lesson.createdBy === input.ownerId
      ) {
        return yield* new FactoryImprovementError({
          reason: "not_permitted",
          projectId: input.projectId,
          message: `${input.ownerId} proposed this lesson and cannot approve it. Another owner must decide.`,
        });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const status: LessonStatus = input.decision === "approve" ? "approved" : "rejected";
      yield* sql`
        UPDATE factory_lessons
        SET status = ${status}, decided_by = ${input.ownerId}, decided_at_ms = ${nowMs},
            decision_note = ${note}, flagged_reason = NULL, flagged_at_ms = NULL
        WHERE project_id = ${input.projectId} AND lesson_id = ${input.lessonId}
      `;
      yield* audit(
        input.ownerId,
        input.projectId,
        input.lessonId,
        `Owner ${status} lesson`,
        input.source,
      );
      return yield* loadLesson(input.projectId, input.lessonId);
    },
    (effect, input) =>
      effect.pipe(Effect.mapError(mapStoreError("Decide lesson", input.projectId))),
  );

  const withdraw: BuilderLessons["Service"]["withdraw"] = Effect.fn("BuilderLessons.withdraw")(
    function* (input) {
      yield* ownerGate.assertOwnerAuthority(input.projectId, input.ownerId);
      const note = input.note.trim();
      const lesson = yield* loadLesson(input.projectId, input.lessonId);
      if (note.length === 0 || (lesson.status !== "approved" && lesson.status !== "flagged")) {
        return yield* new FactoryImprovementError({
          reason: "invalid_input",
          projectId: input.projectId,
          message:
            note.length === 0
              ? "Say why you withdraw this lesson."
              : `Only an approved or flagged lesson can be withdrawn; this one is ${lesson.status}.`,
        });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      yield* sql`
        UPDATE factory_lessons
        SET status = 'withdrawn', decided_by = ${input.ownerId}, decided_at_ms = ${nowMs},
            decision_note = ${note}
        WHERE project_id = ${input.projectId} AND lesson_id = ${input.lessonId}
      `;
      yield* audit(
        input.ownerId,
        input.projectId,
        input.lessonId,
        "Owner withdrew lesson",
        input.source,
      );
      return yield* loadLesson(input.projectId, input.lessonId);
    },
    (effect, input) =>
      effect.pipe(Effect.mapError(mapStoreError("Withdraw lesson", input.projectId))),
  );

  // An approved lesson whose failure keeps coming back in independent runs that were shown it is
  // not helping. Flagging only tells the owner: the lesson keeps reaching builders, because a
  // builder could otherwise reproduce a failure on purpose to switch off a lesson that constrains it.
  const flagRegressions: BuilderLessons["Service"]["flagRegressions"] = Effect.fn(
    "BuilderLessons.flagRegressions",
  )(
    function* (projectId) {
      const approved = (yield* loadLessons(sql, projectId)).filter(
        (lesson) => lesson.status === "approved" && lesson.decidedAtMs !== null,
      );
      if (approved.length === 0) return [];
      const returned = yield* readReturnedFailures(sql, projectId);
      const flagged: Array<StoredLesson> = [];
      for (const lesson of approved) {
        const independent = new Set(
          returned
            .filter(
              (item) =>
                item.lessonId === lesson.lessonId &&
                item.deliveredAtMs >= (lesson.decidedAtMs ?? 0) &&
                item.signature === lesson.signature,
            )
            .map((item) => item.requestId),
        ).size;
        if (independent < MIN_INDEPENDENT_RUNS) continue;
        const nowMs = yield* Clock.currentTimeMillis;
        const reason = `The failure this lesson targets came back in ${independent} independent runs that were shown it.`;
        yield* sql`
          UPDATE factory_lessons
          SET status = 'flagged', flagged_reason = ${reason}, flagged_at_ms = ${nowMs}
          WHERE project_id = ${projectId} AND lesson_id = ${lesson.lessonId} AND status = 'approved'
        `;
        flagged.push(yield* loadLesson(projectId, lesson.lessonId));
      }
      return flagged;
    },
    (effect, projectId) =>
      effect.pipe(Effect.mapError(mapStoreError("Flag lesson regressions", projectId))),
  );

  return BuilderLessons.of({
    recordObservation,
    report,
    list,
    proposeReady,
    decide,
    withdraw,
    flagRegressions,
  });
});

export const layer = Layer.effect(BuilderLessons, make());

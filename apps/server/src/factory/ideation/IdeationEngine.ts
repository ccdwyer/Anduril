// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for deterministic ideation session/artifact identifiers and hashes.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  CriterionId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
  Sha256Hex,
  TrimmedNonEmptyString,
  type CriterionSpec,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { VerdictPort } from "../b2/ports/VerdictPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";

import {
  FACTORY_YEET_ACTOR,
  normQuestionId,
  type AnsweredByMode,
  type IdeationStage,
  type QuestionAudience,
  type QuestionStatus,
  type YoloClearedEntry,
} from "./YoloYeetModeService.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class IdeationError extends Schema.TaggedError<IdeationError>()("IdeationError", {
  reason: Schema.Literals([
    "not_found",
    "not_permitted",
    "invalid_state",
    "invalid_input",
    "noop_revision",
    "stale_version",
    "short_path_unavailable",
    "store",
  ]),
  message: Schema.String,
}) {}

export interface IdeationQuestionInput {
  readonly questionId: string;
  readonly text: string;
  readonly audience: QuestionAudience;
  readonly ownerDecides?: boolean;
  readonly isSetup?: boolean;
  readonly recommended?: string | null;
  readonly options?: ReadonlyArray<string>;
  readonly whyItMatters?: string | null;
}

export interface IdeationQuestionRecord {
  readonly questionId: string;
  readonly sessionId: string;
  readonly stage: IdeationStage;
  readonly text: string;
  readonly audience: QuestionAudience;
  readonly ownerDecides: boolean;
  readonly isSetup: boolean;
  readonly recommended: string | null;
  readonly options: ReadonlyArray<string>;
  readonly whyItMatters: string | null;
  readonly status: QuestionStatus;
  readonly answerText: string | null;
  readonly answeredBy: string | null;
  readonly answeredRole: string | null;
  readonly answeredByMode: AnsweredByMode | null;
  readonly answerSeq: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface IdeationVersionRecord {
  readonly versionId: string;
  readonly sessionId: string;
  readonly stage: IdeationStage;
  readonly versionNumber: number;
  readonly content: unknown;
  readonly contentSha256: string;
  readonly acceptedBy: string | null;
  readonly acceptedAtMs: number | null;
  readonly revisionReason: string | null;
  readonly createdAtMs: number;
}

export interface EngineerNoteRecord {
  readonly noteId: string;
  readonly sessionId: string;
  readonly text: string;
  readonly status: "open" | "accepted";
  readonly acceptedBy: string | null;
  readonly acceptedByMode: string | null;
  readonly createdAtMs: number;
  readonly acceptedAtMs: number | null;
}

export interface ScenarioCriterion {
  readonly criterionId: string;
  readonly title: string;
  readonly setup: string;
  readonly steps: ReadonlyArray<string>;
  readonly expectedObservations: ReadonlyArray<string>;
}

export type MarkDispositionResult = "changed" | "unchanged" | "unchecked";

export interface ScreenshotMark {
  readonly n: number;
  readonly kind: "pin" | "box";
  readonly x: number;
  readonly y: number;
  readonly w?: number;
  readonly h?: number;
  readonly comment: string;
}

export interface ScreenshotMarkDisposition {
  readonly markNumber: number;
  readonly result: MarkDispositionResult;
  readonly reason: string;
}

export interface ScreenshotAnnotationRecord {
  readonly annotationId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly artifactId: string;
  readonly artifactSha256: string;
  readonly headSha: string;
  readonly buildId: string;
  readonly criterionId: string;
  readonly intentRevision: number;
  readonly authorId: string;
  readonly submissionId: string;
  readonly marks: ReadonlyArray<ScreenshotMark>;
  readonly dispositions: ReadonlyArray<ScreenshotMarkDisposition>;
  readonly note: string;
  readonly historical: boolean;
  readonly createdAtMs: number;
}

export interface IdeationSessionSnapshot {
  readonly sessionId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly ownerActorId: string;
  readonly stage: IdeationStage;
  readonly currentVersion: number;
  readonly intentRevision: number;
  readonly shortPathOfferedVersion: number | null;
  readonly shortPathReason: string | null;
  readonly shortPathSelected: boolean;
  readonly yoloEnabled: boolean;
  readonly yeetEnabled: boolean;
  readonly yoloBuilt: boolean;
  readonly yeetBuilt: boolean;
  readonly yoloSensitive: ReadonlyArray<YoloClearedEntry>;
  readonly ownerWaitStartedAtMs: number | null;
  readonly updateWaitStartedAtMs: number | null;
  readonly approvedDraftIds: ReadonlyArray<string>;
  readonly frozenCriteria: ReadonlyArray<ScenarioCriterion> | null;
  readonly frozenCriteriaSha256: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly questions: ReadonlyArray<IdeationQuestionRecord>;
  readonly versions: ReadonlyArray<IdeationVersionRecord>;
  readonly engineerNotes: ReadonlyArray<EngineerNoteRecord>;
  readonly annotations: ReadonlyArray<ScreenshotAnnotationRecord>;
}

export interface StartSessionInput {
  readonly sessionId?: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly ownerActorId: string;
  readonly nowMs?: number;
}

export interface RecordRoundOutputInput {
  readonly sessionId: string;
  readonly stage: IdeationStage;
  readonly content?: Record<string, unknown> | null;
  readonly questions?: ReadonlyArray<IdeationQuestionInput>;
  readonly engineerNotes?: ReadonlyArray<{ readonly noteId?: string; readonly text: string }>;
  readonly shortPathOffer?: { readonly offer: boolean; readonly reason?: string };
  readonly needsPlan?: { readonly needed: boolean; readonly reason?: string };
  readonly revisionReason?: string;
  readonly nowMs?: number;
}

export interface RecordRoundOutputResult {
  readonly session: IdeationSessionSnapshot;
  readonly versionNumber: number | null;
  readonly contentSha256: string | null;
  readonly shortPathOffered: boolean;
  readonly escalatedToPlan: boolean;
  readonly escalationReason: string | null;
}

export interface SubmitHumanAnswersInput {
  readonly sessionId: string;
  readonly answers: ReadonlyArray<{ readonly questionId: string; readonly answerText: string }>;
  readonly actorId: string;
  readonly actorRole: "owner" | "pm" | "engineer";
  readonly nowMs?: number;
}

export interface AcceptVersionInput {
  readonly sessionId: string;
  readonly stage: IdeationStage;
  readonly versionNumber: number;
  readonly actorId: string;
  readonly nextStage?: IdeationStage;
  readonly carryRecommended?: boolean;
  readonly nowMs?: number;
}

export interface SelectShortPathInput {
  readonly sessionId: string;
  readonly offeredVersion: number;
  readonly actorId: string;
  readonly nowMs?: number;
}

export interface ApproveDraftsInput {
  readonly sessionId: string;
  readonly versionNumber: number;
  readonly selectedDraftIds: ReadonlyArray<string>;
  readonly actorId: string;
  readonly carryRecommended?: boolean;
  readonly nowMs?: number;
}

export interface RecordSpecReviewInput {
  readonly sessionId: string;
  readonly reviewQuestions?: ReadonlyArray<IdeationQuestionInput>;
  readonly criteriaEdits?: ReadonlyArray<{
    readonly editId: string;
    readonly line: string;
    readonly problem: string;
  }>;
  readonly ready?: boolean;
  readonly nowMs?: number;
}

export interface ReviseSpecInput {
  readonly sessionId: string;
  readonly content: Record<string, unknown>;
  readonly revisionReason: string;
  readonly actorId: string;
  readonly nowMs?: number;
}

export interface FreezeScenarioCriteriaInput {
  readonly sessionId: string;
  readonly criteria: ReadonlyArray<ScenarioCriterion>;
  readonly actorId: string;
  readonly nowMs?: number;
}

export interface SubmitScreenshotAnnotationsInput {
  readonly projectId: string;
  readonly requestId: string;
  readonly artifactId: string;
  readonly artifactSha256: string;
  readonly headSha: string;
  readonly buildId: string;
  readonly criterionId: string;
  readonly intentRevision: number;
  readonly authorId: string;
  readonly submissionId: string;
  readonly marks: ReadonlyArray<ScreenshotMark>;
  readonly note?: string;
  readonly nowMs?: number;
}

export interface RecordAnnotationDispositionsInput {
  readonly annotationId: string;
  readonly dispositions: ReadonlyArray<ScreenshotMarkDisposition>;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

/** Deterministic canonical JSON serialization with sorted keys for SHA-256 comparisons. */
const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
};

const canonicalSha256 = (value: unknown): string =>
  NodeCrypto.createHash("sha256").update(canonicalJson(value)).digest("hex");

interface SessionRow {
  readonly session_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly owner_actor_id: string;
  readonly stage: IdeationStage;
  readonly current_version: number;
  readonly intent_revision: number;
  readonly short_path_offered_version: number | null;
  readonly short_path_reason: string | null;
  readonly short_path_selected: number;
  readonly yolo_enabled: number;
  readonly yeet_enabled: number;
  readonly yolo_built: number;
  readonly yeet_built: number;
  readonly yolo_sensitive_json: string;
  readonly owner_wait_started_at_ms: number | null;
  readonly update_wait_started_at_ms: number | null;
  readonly approved_draft_ids_json: string;
  readonly frozen_criteria_json: string | null;
  readonly frozen_criteria_sha256: string | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface QuestionRow {
  readonly question_id: string;
  readonly session_id: string;
  readonly stage: IdeationStage;
  readonly text: string;
  readonly audience: QuestionAudience;
  readonly owner_decides: number;
  readonly is_setup: number;
  readonly recommended: string | null;
  readonly options_json: string;
  readonly why_it_matters: string | null;
  readonly status: QuestionStatus;
  readonly answer_text: string | null;
  readonly answered_by: string | null;
  readonly answered_role: string | null;
  readonly answered_by_mode: AnsweredByMode | null;
  readonly answer_seq: number;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface VersionRow {
  readonly version_id: string;
  readonly session_id: string;
  readonly stage: IdeationStage;
  readonly version_number: number;
  readonly content_json: string;
  readonly content_sha256: string;
  readonly accepted_by: string | null;
  readonly accepted_at_ms: number | null;
  readonly revision_reason: string | null;
  readonly created_at_ms: number;
}

interface EngineerNoteRow {
  readonly note_id: string;
  readonly session_id: string;
  readonly text: string;
  readonly status: "open" | "accepted";
  readonly accepted_by: string | null;
  readonly accepted_by_mode: string | null;
  readonly created_at_ms: number;
  readonly accepted_at_ms: number | null;
}

interface AnnotationRow {
  readonly annotation_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly artifact_id: string;
  readonly artifact_sha256: string;
  readonly head_sha: string;
  readonly build_id: string;
  readonly criterion_id: string;
  readonly intent_revision: number;
  readonly author_id: string;
  readonly submission_id: string;
  readonly marks_json: string;
  readonly dispositions_json: string;
  readonly note: string;
  readonly historical: number;
  readonly created_at_ms: number;
}

const parseJsonSafe = <T>(raw: string | null, fallback: T): T => {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

const toAnnotationRecord = (row: AnnotationRow): ScreenshotAnnotationRecord => ({
  annotationId: row.annotation_id,
  projectId: row.project_id,
  requestId: row.request_id,
  artifactId: row.artifact_id,
  artifactSha256: row.artifact_sha256,
  headSha: row.head_sha,
  buildId: row.build_id,
  criterionId: row.criterion_id,
  intentRevision: row.intent_revision,
  authorId: row.author_id,
  submissionId: row.submission_id,
  marks: parseJsonSafe<ReadonlyArray<ScreenshotMark>>(row.marks_json, []),
  dispositions: parseJsonSafe<ReadonlyArray<ScreenshotMarkDisposition>>(row.dispositions_json, []),
  note: row.note,
  historical: row.historical === 1,
  createdAtMs: row.created_at_ms,
});

const ALLOWED_NEXT_STAGES: Readonly<Record<IdeationStage, ReadonlyArray<IdeationStage>>> = {
  discuss: ["feasibility", "plan"],
  feasibility: ["plan"],
  plan: ["draft"],
  draft: ["spec_review"],
  spec_review: ["ready_for_build"],
  revise: ["spec_review", "ready_for_build"],
  ready_for_build: [],
};

export class IdeationEngine extends Context.Service<
  IdeationEngine,
  {
    readonly startSession: (
      input: StartSessionInput,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly getSession: (
      sessionId: string,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly getSessionByRequest: (
      requestId: string,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly recordRoundOutput: (
      input: RecordRoundOutputInput,
    ) => Effect.Effect<RecordRoundOutputResult, IdeationError>;
    readonly submitHumanAnswers: (
      input: SubmitHumanAnswersInput,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly acceptVersion: (
      input: AcceptVersionInput,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly selectShortPath: (
      input: SelectShortPathInput,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly approveDrafts: (
      input: ApproveDraftsInput,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly recordSpecReview: (
      input: RecordSpecReviewInput,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly reviseSpec: (
      input: ReviseSpecInput,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly freezeScenarioCriteria: (
      input: FreezeScenarioCriteriaInput,
    ) => Effect.Effect<IdeationSessionSnapshot, IdeationError>;
    readonly submitScreenshotAnnotations: (
      input: SubmitScreenshotAnnotationsInput,
    ) => Effect.Effect<ScreenshotAnnotationRecord, IdeationError>;
    readonly recordAnnotationDispositions: (
      input: RecordAnnotationDispositionsInput,
    ) => Effect.Effect<ScreenshotAnnotationRecord, IdeationError>;
    readonly listScreenshotAnnotations: (input: {
      readonly projectId: string;
      readonly requestId: string;
      readonly includeHistorical?: boolean;
    }) => Effect.Effect<ReadonlyArray<ScreenshotAnnotationRecord>, IdeationError>;
  }
>()("t3/factory/ideation/IdeationEngine") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledgerOpt = yield* Effect.serviceOption(ExecutionLedgerStore);
  const verdictsOpt = yield* Effect.serviceOption(VerdictPort);
  const coordinatorOpt = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);

  const syncIntentRevisionAdvance = Effect.fn("IdeationEngine.syncIntentRevisionAdvance")(
    function* (requestId: string, targetRevision: number, nowMs: number) {
      const typedRequestId = FactoryRequestId.make(requestId);
      let effectiveRevision = targetRevision;
      if (Option.isSome(coordinatorOpt)) {
        const current = yield* coordinatorOpt.value
          .currentIntentRevision(typedRequestId)
          .pipe(Effect.orElseSucceed(() => null));
        if (current !== null) {
          const advanced = yield* coordinatorOpt.value
            .advanceIntentRevision({
              requestId: typedRequestId,
              expected: current,
              commandId: CommandId.make(`cmd:ideation-revise:${NodeCrypto.randomUUID()}`),
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (advanced !== null) {
            effectiveRevision = Math.max(effectiveRevision, advanced);
          }
        }
      }
      if (Option.isSome(ledgerOpt)) {
        const corrOpt = yield* ledgerOpt.value
          .getCorrelationByRequest(requestId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(corrOpt)) {
          const nextRev = Math.max(corrOpt.value.intentRevision + 1, effectiveRevision);
          yield* ledgerOpt.value
            .updateCorrelation(corrOpt.value.correlationId, {
              intentRevision: nextRev,
              criteriaHash: null,
              nowMs,
            })
            .pipe(Effect.ignore);
        }
      }
    },
  );

  const mapSqlError = (err: unknown): IdeationError =>
    new IdeationError({
      reason: "store",
      message: err instanceof Error ? err.message : String(err),
    });

  const hydrateSession = Effect.fn("IdeationEngine.hydrateSession")(function* (row: SessionRow) {
    const [questionRows, versionRows, noteRows, annotationRows] = yield* Effect.all([
      sql<QuestionRow>`
        SELECT
          question_id, session_id, stage, text, audience, owner_decides, is_setup,
          recommended, options_json, why_it_matters, status, answer_text, answered_by,
          answered_role, answered_by_mode, answer_seq, created_at_ms, updated_at_ms
        FROM factory_ideation_questions
        WHERE session_id = ${row.session_id}
        ORDER BY created_at_ms ASC, question_id ASC
      `.pipe(Effect.mapError(mapSqlError)),
      sql<VersionRow>`
        SELECT
          version_id, session_id, stage, version_number, content_json, content_sha256,
          accepted_by, accepted_at_ms, revision_reason, created_at_ms
        FROM factory_ideation_versions
        WHERE session_id = ${row.session_id}
        ORDER BY created_at_ms ASC, version_number ASC
      `.pipe(Effect.mapError(mapSqlError)),
      sql<EngineerNoteRow>`
        SELECT
          note_id, session_id, text, status, accepted_by, accepted_by_mode,
          created_at_ms, accepted_at_ms
        FROM factory_ideation_engineer_notes
        WHERE session_id = ${row.session_id}
        ORDER BY created_at_ms ASC, note_id ASC
      `.pipe(Effect.mapError(mapSqlError)),
      sql<AnnotationRow>`
        SELECT
          annotation_id, project_id, request_id, artifact_id, artifact_sha256,
          head_sha, build_id, criterion_id, intent_revision, author_id, submission_id,
          marks_json, dispositions_json, note, historical, created_at_ms
        FROM factory_screenshot_annotations
        WHERE project_id = ${row.project_id} AND request_id = ${row.request_id}
        ORDER BY created_at_ms DESC, annotation_id DESC
      `.pipe(Effect.mapError(mapSqlError)),
    ]);

    return {
      sessionId: row.session_id,
      projectId: row.project_id,
      requestId: row.request_id,
      ownerActorId: row.owner_actor_id,
      stage: row.stage,
      currentVersion: row.current_version,
      intentRevision: row.intent_revision,
      shortPathOfferedVersion: row.short_path_offered_version,
      shortPathReason: row.short_path_reason,
      shortPathSelected: row.short_path_selected === 1,
      yoloEnabled: row.yolo_enabled === 1,
      yeetEnabled: row.yeet_enabled === 1,
      yoloBuilt: row.yolo_built === 1,
      yeetBuilt: row.yeet_built === 1,
      yoloSensitive: parseJsonSafe<ReadonlyArray<YoloClearedEntry>>(row.yolo_sensitive_json, []),
      ownerWaitStartedAtMs: row.owner_wait_started_at_ms,
      updateWaitStartedAtMs: row.update_wait_started_at_ms,
      approvedDraftIds: parseJsonSafe<ReadonlyArray<string>>(row.approved_draft_ids_json, []),
      frozenCriteria:
        row.frozen_criteria_json === null
          ? null
          : parseJsonSafe<ReadonlyArray<ScenarioCriterion>>(row.frozen_criteria_json, []),
      frozenCriteriaSha256: row.frozen_criteria_sha256,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
      questions: questionRows.map((q) => ({
        questionId: q.question_id,
        sessionId: q.session_id,
        stage: q.stage,
        text: q.text,
        audience: q.audience,
        ownerDecides: q.owner_decides === 1,
        isSetup: q.is_setup === 1,
        recommended: q.recommended,
        options: parseJsonSafe<ReadonlyArray<string>>(q.options_json, []),
        whyItMatters: q.why_it_matters,
        status: q.status,
        answerText: q.answer_text,
        answeredBy: q.answered_by,
        answeredRole: q.answered_role,
        answeredByMode: q.answered_by_mode,
        answerSeq: q.answer_seq,
        createdAtMs: q.created_at_ms,
        updatedAtMs: q.updated_at_ms,
      })),
      versions: versionRows.map((v) => ({
        versionId: v.version_id,
        sessionId: v.session_id,
        stage: v.stage,
        versionNumber: v.version_number,
        content: parseJsonSafe<unknown>(v.content_json, null),
        contentSha256: v.content_sha256,
        acceptedBy: v.accepted_by,
        acceptedAtMs: v.accepted_at_ms,
        revisionReason: v.revision_reason,
        createdAtMs: v.created_at_ms,
      })),
      engineerNotes: noteRows.map((n) => ({
        noteId: n.note_id,
        sessionId: n.session_id,
        text: n.text,
        status: n.status,
        acceptedBy: n.accepted_by,
        acceptedByMode: n.accepted_by_mode,
        createdAtMs: n.created_at_ms,
        acceptedAtMs: n.accepted_at_ms,
      })),
      annotations: annotationRows.map(toAnnotationRecord),
    } satisfies IdeationSessionSnapshot;
  });

  const loadSessionRow = Effect.fn("IdeationEngine.loadSessionRow")(function* (sessionId: string) {
    const rows = yield* sql<SessionRow>`
      SELECT * FROM factory_ideation_sessions WHERE session_id = ${sessionId}
    `.pipe(Effect.mapError(mapSqlError));
    const row = rows[0];
    if (row === undefined) {
      return yield* new IdeationError({
        reason: "not_found",
        message: `Ideation session "${sessionId}" not found.`,
      });
    }
    return row;
  });

  const loadSessionByRequestRow = Effect.fn("IdeationEngine.loadSessionByRequestRow")(function* (
    requestId: string,
  ) {
    const rows = yield* sql<SessionRow>`
      SELECT * FROM factory_ideation_sessions WHERE request_id = ${requestId}
    `.pipe(Effect.mapError(mapSqlError));
    const row = rows[0];
    if (row === undefined) {
      return yield* new IdeationError({
        reason: "not_found",
        message: `No ideation session found for request "${requestId}".`,
      });
    }
    return row;
  });

  const countOpenQuestions = (sessionId: string) =>
    sql<{ readonly cnt: number }>`
      SELECT COUNT(*) AS cnt FROM factory_ideation_questions
      WHERE session_id = ${sessionId} AND status = 'open'
    `.pipe(
      Effect.map((rows) => Number(rows[0]?.cnt ?? 0)),
      Effect.mapError(mapSqlError),
    );

  const upsertQuestions = Effect.fn("IdeationEngine.upsertQuestions")(function* (
    sessionId: string,
    stage: IdeationStage,
    questions: ReadonlyArray<IdeationQuestionInput>,
    nowMs: number,
  ) {
    for (const q of questions) {
      const qid = normQuestionId(q.questionId);
      const text = q.text.trim();
      if (qid.length === 0 || text.length === 0) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message: "Each question must have a non-empty questionId and text.",
        });
      }
      const existing = yield* sql<{ readonly status: QuestionStatus }>`
        SELECT status FROM factory_ideation_questions
        WHERE session_id = ${sessionId} AND question_id = ${qid}
      `.pipe(Effect.mapError(mapSqlError));
      if (existing.length > 0 && existing[0]!.status !== "open") {
        // Never overwrite an already answered/overridden question ID!
        continue;
      }
      const ownerDecides = q.ownerDecides === false ? 0 : 1;
      const isSetup = q.isSetup === true ? 1 : 0;
      const recommended = q.recommended?.trim() ? q.recommended.trim() : null;
      const optionsJson = encodeUnknownJson(q.options ?? []);
      const whyItMatters = q.whyItMatters?.trim() ? q.whyItMatters.trim() : null;

      if (existing.length === 0) {
        yield* sql`
          INSERT INTO factory_ideation_questions (
            question_id, session_id, stage, text, audience, owner_decides, is_setup,
            recommended, options_json, why_it_matters, status, created_at_ms, updated_at_ms
          ) VALUES (
            ${qid}, ${sessionId}, ${stage}, ${text}, ${q.audience}, ${ownerDecides}, ${isSetup},
            ${recommended}, ${optionsJson}, ${whyItMatters}, 'open', ${nowMs}, ${nowMs}
          )
        `.pipe(Effect.mapError(mapSqlError));
      } else {
        yield* sql`
          UPDATE factory_ideation_questions
          SET
            text = ${text},
            audience = ${q.audience},
            owner_decides = ${ownerDecides},
            is_setup = ${isSetup},
            recommended = ${recommended},
            options_json = ${optionsJson},
            why_it_matters = ${whyItMatters},
            updated_at_ms = ${nowMs}
          WHERE session_id = ${sessionId} AND question_id = ${qid}
        `.pipe(Effect.mapError(mapSqlError));
      }
    }
  });

  const carryOpenRecommendedProductQuestions = Effect.fn(
    "IdeationEngine.carryOpenRecommendedProductQuestions",
  )(function* (sessionId: string, carryRecommended: boolean, nowMs: number) {
    const openRows = yield* sql<QuestionRow>`
      SELECT * FROM factory_ideation_questions
      WHERE session_id = ${sessionId} AND status = 'open'
    `.pipe(Effect.mapError(mapSqlError));

    if (openRows.length === 0) return;

    if (carryRecommended) {
      for (const q of openRows) {
        const rec = (q.recommended ?? "").trim();
        if (q.audience === "product" && rec.length > 0) {
          yield* sql`
            UPDATE factory_ideation_questions
            SET
              status = 'answered',
              answer_text = ${rec},
              answered_by = ${FACTORY_YEET_ACTOR},
              answered_role = 'pm',
              answered_by_mode = 'carry',
              answer_seq = answer_seq + 1,
              updated_at_ms = ${nowMs}
            WHERE session_id = ${sessionId} AND question_id = ${q.question_id} AND status = 'open'
          `.pipe(Effect.mapError(mapSqlError));
        }
      }
    }

    const remainingOpen = yield* countOpenQuestions(sessionId);
    if (remainingOpen > 0) {
      return yield* new IdeationError({
        reason: "invalid_state",
        message: `Cannot accept/approve while ${remainingOpen} open question(s) remain unanswered.`,
      });
    }
  });

  const startSession: IdeationEngine["Service"]["startSession"] = Effect.fn(
    "IdeationEngine.startSession",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const sessionId = input.sessionId?.trim() || `ideation:${NodeCrypto.randomUUID()}`;
    if (
      input.projectId.trim().length === 0 ||
      input.requestId.trim().length === 0 ||
      input.ownerActorId.trim().length === 0
    ) {
      return yield* new IdeationError({
        reason: "invalid_input",
        message: "projectId, requestId, and ownerActorId must be non-empty.",
      });
    }

    const existing = yield* sql<SessionRow>`
      SELECT * FROM factory_ideation_sessions WHERE request_id = ${input.requestId}
    `.pipe(Effect.mapError(mapSqlError));
    if (existing.length > 0) {
      return yield* hydrateSession(existing[0]!);
    }

    yield* sql`
      INSERT INTO factory_ideation_sessions (
        session_id, project_id, request_id, owner_actor_id, stage, current_version,
        intent_revision, created_at_ms, updated_at_ms
      ) VALUES (
        ${sessionId}, ${input.projectId.trim()}, ${input.requestId.trim()},
        ${input.ownerActorId.trim()}, 'discuss', 0, 0, ${nowMs}, ${nowMs}
      )
    `.pipe(Effect.mapError(mapSqlError));

    return yield* hydrateSession(yield* loadSessionRow(sessionId));
  });

  const getSession: IdeationEngine["Service"]["getSession"] = Effect.fn(
    "IdeationEngine.getSession",
  )(function* (sessionId) {
    return yield* hydrateSession(yield* loadSessionRow(sessionId));
  });

  const getSessionByRequest: IdeationEngine["Service"]["getSessionByRequest"] = Effect.fn(
    "IdeationEngine.getSessionByRequest",
  )(function* (requestId) {
    return yield* hydrateSession(yield* loadSessionByRequestRow(requestId));
  });

  const recordRoundOutput: IdeationEngine["Service"]["recordRoundOutput"] = Effect.fn(
    "IdeationEngine.recordRoundOutput",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSessionRow(input.sessionId);

    if (session.stage !== input.stage) {
      return yield* new IdeationError({
        reason: "invalid_state",
        message: `Round output stage "${input.stage}" does not match current session stage "${session.stage}".`,
      });
    }

    const hasContent =
      input.content !== undefined &&
      input.content !== null &&
      Object.keys(input.content).length > 0;

    // Handle short-path `needs_plan` escalation cleanly on `draft` stage
    if (input.needsPlan?.needed === true) {
      if (input.stage !== "draft" || session.short_path_selected !== 1) {
        return yield* new IdeationError({
          reason: "invalid_state",
          message: "needs_plan is only allowed on the short path during the draft stage.",
        });
      }
      const reason = (input.needsPlan.reason ?? "").trim();
      if (reason.length === 0) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message: "needs_plan requires a non-empty reason.",
        });
      }
      const openNow = yield* countOpenQuestions(input.sessionId);
      if (
        hasContent ||
        (input.questions?.length ?? 0) > 0 ||
        (input.engineerNotes?.length ?? 0) > 0 ||
        openNow > 0
      ) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message:
            "When needs_plan is true, drafts, engineer notes, and open/new questions must all be empty.",
        });
      }

      yield* sql`
        UPDATE factory_ideation_sessions
        SET
          stage = 'plan',
          current_version = 0,
          short_path_selected = 0,
          short_path_offered_version = NULL,
          short_path_reason = ${reason},
          updated_at_ms = ${nowMs}
        WHERE session_id = ${input.sessionId}
      `.pipe(Effect.mapError(mapSqlError));

      const hydrated = yield* hydrateSession(yield* loadSessionRow(input.sessionId));
      return {
        session: hydrated,
        versionNumber: null,
        contentSha256: null,
        shortPathOffered: false,
        escalatedToPlan: true,
        escalationReason: reason,
      };
    }

    // Validate short-path draft constraint (exactly 1 draft and 0 engineer notes)
    if (input.stage === "draft" && session.short_path_selected === 1 && hasContent) {
      const drafts = Array.isArray(input.content?.drafts) ? input.content.drafts : [];
      if (drafts.length !== 1 || (input.engineerNotes?.length ?? 0) > 0) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message:
            "Short path draft stage must produce exactly one draft and zero engineer notes; otherwise return needsPlan.needed = true.",
        });
      }
    }

    if (input.questions && input.questions.length > 0) {
      yield* upsertQuestions(input.sessionId, input.stage, input.questions, nowMs);
    }

    if (input.engineerNotes && input.engineerNotes.length > 0) {
      for (const note of input.engineerNotes) {
        const text = note.text.trim();
        if (text.length === 0) continue;
        const noteId = note.noteId?.trim() || `note:${NodeCrypto.randomUUID()}`;
        yield* sql`
          INSERT OR IGNORE INTO factory_ideation_engineer_notes (
            note_id, session_id, text, status, created_at_ms
          ) VALUES (${noteId}, ${input.sessionId}, ${text}, 'open', ${nowMs})
        `.pipe(Effect.mapError(mapSqlError));
      }
    }

    const openAfter = yield* countOpenQuestions(input.sessionId);
    if (!hasContent && openAfter === 0) {
      return yield* new IdeationError({
        reason: "invalid_input",
        message: "Round output cannot have both empty content and zero open questions.",
      });
    }

    let versionNumber: number | null = null;
    let contentSha256: string | null = null;

    if (hasContent) {
      const [maxRow] = yield* sql<{ readonly max_v: number | null }>`
        SELECT MAX(version_number) AS max_v
        FROM factory_ideation_versions
        WHERE session_id = ${input.sessionId} AND stage = ${input.stage}
      `.pipe(Effect.mapError(mapSqlError));

      versionNumber = (maxRow?.max_v ?? 0) + 1;
      const serialized = canonicalJson(input.content);
      contentSha256 = canonicalSha256(input.content);
      const versionId = `ver:${input.sessionId}:${input.stage}:v${versionNumber}`;

      yield* sql`
        INSERT INTO factory_ideation_versions (
          version_id, session_id, stage, version_number, content_json, content_sha256,
          revision_reason, created_at_ms
        ) VALUES (
          ${versionId}, ${input.sessionId}, ${input.stage}, ${versionNumber},
          ${serialized}, ${contentSha256}, ${input.revisionReason ?? null}, ${nowMs}
        )
      `.pipe(Effect.mapError(mapSqlError));
    }

    // Short Path offer rule: ONLY when discuss stage produces a valid version AND openQuestions === 0!
    let shortPathOfferedVersion: number | null = null;
    let shortPathReason: string | null = null;
    if (
      input.stage === "discuss" &&
      input.shortPathOffer?.offer === true &&
      versionNumber !== null &&
      openAfter === 0
    ) {
      const reason = (input.shortPathOffer.reason ?? "").trim();
      if (reason.length === 0) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message: "Short path offer requires a non-empty reason.",
        });
      }
      shortPathOfferedVersion = versionNumber;
      shortPathReason = reason;
    }

    const nextCurrentVersion = versionNumber ?? session.current_version;
    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        current_version = ${nextCurrentVersion},
        short_path_offered_version = ${shortPathOfferedVersion},
        short_path_reason = ${shortPathReason},
        updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    const hydrated = yield* hydrateSession(yield* loadSessionRow(input.sessionId));
    return {
      session: hydrated,
      versionNumber,
      contentSha256,
      shortPathOffered: shortPathOfferedVersion !== null,
      escalatedToPlan: false,
      escalationReason: null,
    };
  });

  const submitHumanAnswers: IdeationEngine["Service"]["submitHumanAnswers"] = Effect.fn(
    "IdeationEngine.submitHumanAnswers",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSessionRow(input.sessionId);

    if (input.answers.length === 0) {
      return yield* new IdeationError({
        reason: "invalid_input",
        message: "At least one answer must be provided.",
      });
    }

    const isOwner =
      input.actorId === session.owner_actor_id ||
      input.actorRole === "owner" ||
      input.actorRole === "pm";

    for (const ans of input.answers) {
      const qid = normQuestionId(ans.questionId);
      const answerText = ans.answerText.trim();
      if (answerText.length === 0) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message: `Answer for question "${ans.questionId}" must be non-empty.`,
        });
      }
      const rows = yield* sql<QuestionRow>`
        SELECT * FROM factory_ideation_questions
        WHERE session_id = ${input.sessionId} AND question_id = ${qid}
      `.pipe(Effect.mapError(mapSqlError));
      const q = rows[0];
      if (q === undefined) {
        return yield* new IdeationError({
          reason: "not_found",
          message: `Question "${ans.questionId}" not found in session "${input.sessionId}".`,
        });
      }
      if (q.audience === "product" && !isOwner) {
        return yield* new IdeationError({
          reason: "not_permitted",
          message: `Only the owning PM can answer product question "${qid}".`,
        });
      }

      yield* sql`
        UPDATE factory_ideation_questions
        SET
          status = 'answered',
          answer_text = ${answerText},
          answered_by = ${input.actorId},
          answered_role = ${input.actorRole},
          answered_by_mode = NULL,
          answer_seq = answer_seq + 1,
          updated_at_ms = ${nowMs}
        WHERE session_id = ${input.sessionId} AND question_id = ${qid}
      `.pipe(Effect.mapError(mapSqlError));
    }

    // Human reply restarts update_wait timer
    yield* sql`
      UPDATE factory_ideation_sessions
      SET update_wait_started_at_ms = NULL, updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    return yield* hydrateSession(yield* loadSessionRow(input.sessionId));
  });

  const acceptVersion: IdeationEngine["Service"]["acceptVersion"] = Effect.fn(
    "IdeationEngine.acceptVersion",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSessionRow(input.sessionId);

    if (input.actorId !== session.owner_actor_id) {
      return yield* new IdeationError({
        reason: "not_permitted",
        message: "Only the owning PM can accept a version.",
      });
    }
    if (session.stage !== input.stage) {
      return yield* new IdeationError({
        reason: "invalid_state",
        message: `Cannot accept stage "${input.stage}" while session is in stage "${session.stage}".`,
      });
    }
    if (session.current_version === 0 || input.versionNumber !== session.current_version) {
      return yield* new IdeationError({
        reason: "stale_version",
        message: `Version ${input.versionNumber} is not the current version (${session.current_version}).`,
      });
    }

    const allowedNext = ALLOWED_NEXT_STAGES[input.stage];
    if (allowedNext.length === 0) {
      return yield* new IdeationError({
        reason: "invalid_state",
        message: `Stage "${input.stage}" has no forward acceptance transition.`,
      });
    }
    const targetStage = input.nextStage ?? allowedNext[0]!;
    if (!allowedNext.includes(targetStage)) {
      return yield* new IdeationError({
        reason: "invalid_state",
        message: `Cannot transition from "${input.stage}" to "${targetStage}". Allowed: ${allowedNext.join(", ")}.`,
      });
    }

    yield* carryOpenRecommendedProductQuestions(
      input.sessionId,
      input.carryRecommended === true,
      nowMs,
    );

    yield* sql`
      UPDATE factory_ideation_versions
      SET accepted_by = ${input.actorId}, accepted_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
        AND stage = ${input.stage}
        AND version_number = ${input.versionNumber}
    `.pipe(Effect.mapError(mapSqlError));

    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        stage = ${targetStage},
        current_version = 0,
        short_path_offered_version = NULL,
        short_path_reason = NULL,
        owner_wait_started_at_ms = NULL,
        update_wait_started_at_ms = NULL,
        updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    return yield* hydrateSession(yield* loadSessionRow(input.sessionId));
  });

  const selectShortPath: IdeationEngine["Service"]["selectShortPath"] = Effect.fn(
    "IdeationEngine.selectShortPath",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSessionRow(input.sessionId);

    // Strict Short Path rule: ONLY owning PM may select the exact offered version with 0 open questions!
    if (input.actorId !== session.owner_actor_id) {
      return yield* new IdeationError({
        reason: "not_permitted",
        message: "Only the owning PM can choose the short path.",
      });
    }
    if (session.stage !== "discuss") {
      return yield* new IdeationError({
        reason: "short_path_unavailable",
        message: `Short path can only be selected during discuss (current stage: ${session.stage}).`,
      });
    }
    if (
      session.short_path_offered_version === null ||
      session.short_path_offered_version !== input.offeredVersion ||
      session.current_version !== input.offeredVersion
    ) {
      return yield* new IdeationError({
        reason: "short_path_unavailable",
        message: `Short path is not offered for understanding version ${input.offeredVersion} (offered: ${String(session.short_path_offered_version)}).`,
      });
    }
    const openCount = yield* countOpenQuestions(input.sessionId);
    if (openCount > 0) {
      return yield* new IdeationError({
        reason: "short_path_unavailable",
        message: `Short path requires zero open questions (${openCount} still open).`,
      });
    }

    yield* sql`
      UPDATE factory_ideation_versions
      SET accepted_by = ${input.actorId}, accepted_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
        AND stage = 'discuss'
        AND version_number = ${input.offeredVersion}
    `.pipe(Effect.mapError(mapSqlError));

    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        stage = 'draft',
        current_version = 0,
        short_path_offered_version = NULL,
        short_path_selected = 1,
        yolo_built = CASE WHEN yolo_enabled = 1 THEN 1 ELSE yolo_built END,
        yeet_built = CASE WHEN yeet_enabled = 1 THEN 1 ELSE yeet_built END,
        updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    return yield* hydrateSession(yield* loadSessionRow(input.sessionId));
  });

  const approveDrafts: IdeationEngine["Service"]["approveDrafts"] = Effect.fn(
    "IdeationEngine.approveDrafts",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSessionRow(input.sessionId);

    if (input.actorId !== session.owner_actor_id) {
      return yield* new IdeationError({
        reason: "not_permitted",
        message: "Only the owning PM can approve drafts.",
      });
    }
    if (session.stage !== "draft") {
      return yield* new IdeationError({
        reason: "invalid_state",
        message: `Drafts can only be approved in stage "draft" (current: "${session.stage}").`,
      });
    }
    if (session.current_version === 0 || input.versionNumber !== session.current_version) {
      return yield* new IdeationError({
        reason: "stale_version",
        message: `Draft version ${input.versionNumber} is stale (current: ${session.current_version}).`,
      });
    }

    yield* carryOpenRecommendedProductQuestions(
      input.sessionId,
      input.carryRecommended === true,
      nowMs,
    );

    const versionRows = yield* sql<VersionRow>`
      SELECT * FROM factory_ideation_versions
      WHERE session_id = ${input.sessionId}
        AND stage = 'draft'
        AND version_number = ${input.versionNumber}
    `.pipe(Effect.mapError(mapSqlError));
    const ver = versionRows[0];
    if (ver === undefined) {
      return yield* new IdeationError({
        reason: "not_found",
        message: `Draft version ${input.versionNumber} not found.`,
      });
    }
    const body = parseJsonSafe<Record<string, unknown>>(ver.content_json, {});
    const draftIds = Array.isArray(body.drafts)
      ? body.drafts
          .map((d) =>
            d !== null &&
            typeof d === "object" &&
            typeof (d as Record<string, unknown>).id === "string"
              ? ((d as Record<string, unknown>).id as string)
              : null,
          )
          .filter((id): id is string => id !== null)
      : [];

    if (draftIds.length > 0 && input.selectedDraftIds.length === 0) {
      return yield* new IdeationError({
        reason: "invalid_input",
        message: "At least one draft must be selected when drafts exist.",
      });
    }
    const validSet = new Set(draftIds);
    for (const id of input.selectedDraftIds) {
      if (!validSet.has(id)) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message: `Selected draft "${id}" does not exist in draft version ${input.versionNumber}.`,
        });
      }
    }

    yield* sql`
      UPDATE factory_ideation_versions
      SET accepted_by = ${input.actorId}, accepted_at_ms = ${nowMs}
      WHERE version_id = ${ver.version_id}
    `.pipe(Effect.mapError(mapSqlError));

    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        stage = 'spec_review',
        current_version = 0,
        approved_draft_ids_json = ${encodeUnknownJson(Array.from(new Set(input.selectedDraftIds)))},
        yolo_built = CASE WHEN yolo_enabled = 1 THEN 1 ELSE yolo_built END,
        yeet_built = CASE WHEN yeet_enabled = 1 THEN 1 ELSE yeet_built END,
        updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    return yield* hydrateSession(yield* loadSessionRow(input.sessionId));
  });

  const recordSpecReview: IdeationEngine["Service"]["recordSpecReview"] = Effect.fn(
    "IdeationEngine.recordSpecReview",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSessionRow(input.sessionId);

    if (session.stage !== "spec_review") {
      return yield* new IdeationError({
        reason: "invalid_state",
        message: `Spec review can only be recorded in stage "spec_review" (current: "${session.stage}").`,
      });
    }

    const questionsToRecord: Array<IdeationQuestionInput> = [...(input.reviewQuestions ?? [])];
    for (const edit of input.criteriaEdits ?? []) {
      const normalizedEditId = edit.editId.startsWith("edit-")
        ? edit.editId
        : `edit-${edit.editId}`;
      questionsToRecord.push({
        questionId: normalizedEditId,
        text: edit.line,
        audience: "product",
        ownerDecides: true,
        isSetup: false,
        whyItMatters: edit.problem,
      });
    }

    if (questionsToRecord.length > 0) {
      yield* upsertQuestions(input.sessionId, "spec_review", questionsToRecord, nowMs);
    }

    const openNow = yield* countOpenQuestions(input.sessionId);
    const nextStage: IdeationStage =
      input.ready === true && openNow === 0 ? "ready_for_build" : "spec_review";

    yield* sql`
      UPDATE factory_ideation_sessions
      SET stage = ${nextStage}, updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    return yield* hydrateSession(yield* loadSessionRow(input.sessionId));
  });

  const reviseSpec: IdeationEngine["Service"]["reviseSpec"] = Effect.fn(
    "IdeationEngine.reviseSpec",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSessionRow(input.sessionId);
    const reason = input.revisionReason.trim();
    if (reason.length === 0) {
      return yield* new IdeationError({
        reason: "invalid_input",
        message: "revisionReason must be non-empty.",
      });
    }

    const newSha = canonicalSha256(input.content);

    // Reject no-op SHA-256 revision against the most recent spec/draft version!
    const priorVersions = yield* sql<{ readonly content_sha256: string }>`
      SELECT content_sha256 FROM factory_ideation_versions
      WHERE session_id = ${input.sessionId}
        AND stage IN ('draft', 'spec_review', 'revise')
      ORDER BY created_at_ms DESC, version_number DESC
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));

    if (priorVersions[0] !== undefined && priorVersions[0].content_sha256 === newSha) {
      return yield* new IdeationError({
        reason: "noop_revision",
        message: "Revised spec matches the previous content SHA-256 (no-op revision rejected).",
      });
    }

    const [maxRevise] = yield* sql<{ readonly max_v: number | null }>`
      SELECT MAX(version_number) AS max_v
      FROM factory_ideation_versions
      WHERE session_id = ${input.sessionId} AND stage = 'revise'
    `.pipe(Effect.mapError(mapSqlError));

    const nextVersion = (maxRevise?.max_v ?? 0) + 1;
    const versionId = `ver:${input.sessionId}:revise:v${nextVersion}`;
    const nextIntentRevision = session.intent_revision + 1;

    yield* sql`
      INSERT INTO factory_ideation_versions (
        version_id, session_id, stage, version_number, content_json, content_sha256,
        revision_reason, created_at_ms
      ) VALUES (
        ${versionId}, ${input.sessionId}, 'revise', ${nextVersion},
        ${canonicalJson(input.content)}, ${newSha}, ${reason}, ${nowMs}
      )
    `.pipe(Effect.mapError(mapSqlError));

    // Material revision invalidation: advance intent_revision, mark prior annotations historical,
    // and clear previously frozen criteria so they must be re-frozen for the revised spec!
    yield* sql`
      UPDATE factory_screenshot_annotations
      SET historical = 1
      WHERE project_id = ${session.project_id} AND request_id = ${session.request_id}
    `.pipe(Effect.mapError(mapSqlError));

    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        stage = 'revise',
        current_version = ${nextVersion},
        intent_revision = ${nextIntentRevision},
        frozen_criteria_json = NULL,
        frozen_criteria_sha256 = NULL,
        update_wait_started_at_ms = NULL,
        updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    // H-7: Advance FactoryCoordinator & ExecutionLedgerStore intentRevision on material spec revision.
    yield* syncIntentRevisionAdvance(session.request_id, nextIntentRevision, nowMs);

    return yield* hydrateSession(yield* loadSessionRow(input.sessionId));
  });

  const freezeScenarioCriteria: IdeationEngine["Service"]["freezeScenarioCriteria"] = Effect.fn(
    "IdeationEngine.freezeScenarioCriteria",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSessionRow(input.sessionId);

    if (input.criteria.length === 0) {
      return yield* new IdeationError({
        reason: "invalid_input",
        message: "At least one scenario criterion is required to freeze criteria.",
      });
    }
    const seenIds = new Set<string>();
    for (const c of input.criteria) {
      if (
        c.criterionId.trim().length === 0 ||
        c.title.trim().length === 0 ||
        c.steps.length === 0 ||
        c.expectedObservations.length === 0
      ) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message: `Criterion "${c.criterionId}" must have non-empty id, title, steps, and expectedObservations.`,
        });
      }
      if (seenIds.has(c.criterionId)) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message: `Duplicate criterionId "${c.criterionId}".`,
        });
      }
      seenIds.add(c.criterionId);
    }

    const openNow = yield* countOpenQuestions(input.sessionId);
    if (openNow > 0) {
      return yield* new IdeationError({
        reason: "invalid_state",
        message: `Cannot freeze scenario criteria while ${openNow} open question(s) remain.`,
      });
    }

    const criteriaJson = canonicalJson(input.criteria);
    const criteriaSha = canonicalSha256(input.criteria);
    const nextStage: IdeationStage =
      session.stage === "spec_review" || session.stage === "revise"
        ? "ready_for_build"
        : session.stage;

    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        stage = ${nextStage},
        frozen_criteria_json = ${criteriaJson},
        frozen_criteria_sha256 = ${criteriaSha},
        yolo_built = CASE WHEN yolo_enabled = 1 THEN 1 ELSE yolo_built END,
        yeet_built = CASE WHEN yeet_enabled = 1 THEN 1 ELSE yeet_built END,
        updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    const refreshed = yield* loadSessionRow(input.sessionId);

    // Glue 3 (H-7): Reconcile intentRevision across session, coordinator, and correlation so
    // frozen criteria land under the exact active intent revision read by live verification.
    let alignedIntentRevision = refreshed.intent_revision;
    const typedRequestId = FactoryRequestId.make(refreshed.request_id);
    if (Option.isSome(coordinatorOpt)) {
      const coordRev = yield* coordinatorOpt.value
        .currentIntentRevision(typedRequestId)
        .pipe(Effect.orElseSucceed(() => null));
      if (coordRev !== null) {
        alignedIntentRevision = Math.max(alignedIntentRevision, coordRev);
      }
    }
    if (Option.isSome(ledgerOpt)) {
      const corrOpt = yield* ledgerOpt.value
        .getCorrelationByRequest(refreshed.request_id)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(corrOpt)) {
        alignedIntentRevision = Math.max(alignedIntentRevision, corrOpt.value.intentRevision);
      }
    }
    if (alignedIntentRevision !== refreshed.intent_revision) {
      yield* sql`
        UPDATE factory_ideation_sessions
        SET intent_revision = ${alignedIntentRevision},
            updated_at_ms = ${nowMs}
        WHERE session_id = ${input.sessionId}
      `.pipe(Effect.mapError(mapSqlError));
    }

    // H-7: Freeze scenario criteria into VerdictPort so live verifiers execute real criteria.
    if (Option.isSome(verdictsOpt)) {
      const typedRev = FactoryIntentRevision.make(alignedIntentRevision);
      const specs: ReadonlyArray<CriterionSpec> = input.criteria.map((c) => {
        const expectation = `${c.title.trim()}: ${c.expectedObservations.join("; ")}`;
        return {
          criterionId: CriterionId.make(c.criterionId.trim()),
          requestId: typedRequestId,
          intentRevision: typedRev,
          platform: "web",
          title: TrimmedNonEmptyString.make(c.title.trim()),
          expectationText: TrimmedNonEmptyString.make(expectation),
          textSha256: Sha256Hex.make(
            NodeCrypto.createHash("sha256").update(expectation).digest("hex"),
          ),
          scopeStepIds: [FactoryStepId.make(`step:${c.criterionId.trim()}`)],
          createdAtMs: nowMs,
        };
      });
      yield* verdictsOpt.value
        .freezeCriteria({
          requestId: typedRequestId,
          intentRevision: typedRev,
          criteria: specs,
        })
        .pipe(Effect.ignore);
    }

    // H-6 & H-7: Bind specId, criteriaHash, aligned intentRevision, and sticky YOLO/YEET provenance on ExecutionLedgerStore.
    if (Option.isSome(ledgerOpt)) {
      const corrOpt = yield* ledgerOpt.value
        .getCorrelationByRequest(refreshed.request_id)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(corrOpt)) {
        yield* ledgerOpt.value
          .updateCorrelation(corrOpt.value.correlationId, {
            specId: refreshed.session_id,
            criteriaHash: criteriaSha,
            intentRevision: alignedIntentRevision,
            nowMs,
          })
          .pipe(Effect.ignore);
        if (
          refreshed.yolo_enabled === 1 ||
          refreshed.yeet_enabled === 1 ||
          refreshed.yolo_built === 1 ||
          refreshed.yeet_built === 1
        ) {
          yield* ledgerOpt.value
            .markBuiltModes({
              correlationId: corrOpt.value.correlationId,
              yoloEnabled: refreshed.yolo_enabled === 1,
              yeetEnabled: refreshed.yeet_enabled === 1,
              yoloBuilt: refreshed.yolo_built === 1,
              yeetBuilt: refreshed.yeet_built === 1,
              nowMs,
            })
            .pipe(Effect.ignore);
        }
      }
    }

    return yield* hydrateSession(yield* loadSessionRow(input.sessionId));
  });

  const submitScreenshotAnnotations: IdeationEngine["Service"]["submitScreenshotAnnotations"] =
    Effect.fn("IdeationEngine.submitScreenshotAnnotations")(function* (input) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      if (
        input.projectId.trim().length === 0 ||
        input.requestId.trim().length === 0 ||
        input.artifactId.trim().length === 0 ||
        !SHA256_RE.test(input.artifactSha256) ||
        input.headSha.trim().length === 0 ||
        input.buildId.trim().length === 0 ||
        input.criterionId.trim().length === 0 ||
        input.authorId.trim().length === 0 ||
        input.submissionId.trim().length === 0 ||
        !Number.isInteger(input.intentRevision) ||
        input.intentRevision < 0
      ) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message:
            "Screenshot annotations require valid non-empty projectId, requestId, artifactId, 64-hex artifactSha256, headSha, buildId, criterionId, non-negative intentRevision, authorId, and submissionId.",
        });
      }

      if (input.marks.length === 0) {
        return yield* new IdeationError({
          reason: "invalid_input",
          message: "At least one screenshot mark is required.",
        });
      }
      for (const m of input.marks) {
        if (
          !Number.isFinite(m.x) ||
          !Number.isFinite(m.y) ||
          m.x < 0 ||
          m.x > 1 ||
          m.y < 0 ||
          m.y > 1 ||
          m.comment.trim().length === 0
        ) {
          return yield* new IdeationError({
            reason: "invalid_input",
            message: `Mark #${m.n} must have normalized coordinates in [0, 1] and a non-empty comment.`,
          });
        }
        if (m.kind === "box") {
          const w = m.w ?? 0;
          const h = m.h ?? 0;
          if (
            !Number.isFinite(w) ||
            !Number.isFinite(h) ||
            w <= 0 ||
            h <= 0 ||
            m.x + w > 1.0001 ||
            m.y + h > 1.0001
          ) {
            return yield* new IdeationError({
              reason: "invalid_input",
              message: `Box mark #${m.n} must have positive width/height within normalized image bounds.`,
            });
          }
        }
      }

      // Idempotent submission lookup
      const existingSub = yield* sql<AnnotationRow>`
        SELECT * FROM factory_screenshot_annotations WHERE submission_id = ${input.submissionId}
      `.pipe(Effect.mapError(mapSqlError));
      if (existingSub[0] !== undefined) {
        const prev = existingSub[0];
        if (
          prev.project_id === input.projectId &&
          prev.request_id === input.requestId &&
          prev.artifact_id === input.artifactId &&
          prev.artifact_sha256 === input.artifactSha256 &&
          prev.head_sha === input.headSha &&
          prev.build_id === input.buildId &&
          prev.criterion_id === input.criterionId &&
          prev.intent_revision === input.intentRevision
        ) {
          return toAnnotationRecord(prev);
        }
        return yield* new IdeationError({
          reason: "invalid_input",
          message: `submissionId "${input.submissionId}" is already bound to a different artifact or revision.`,
        });
      }

      // If an ideation session exists for this request, enforce strict intentRevision match
      // (prevent stale annotations from touching a newer build) and perform material revision invalidation!
      const sessionRows = yield* sql<SessionRow>`
        SELECT * FROM factory_ideation_sessions WHERE request_id = ${input.requestId}
      `.pipe(Effect.mapError(mapSqlError));
      const session = sessionRows[0];
      if (session !== undefined) {
        if (session.project_id !== input.projectId) {
          return yield* new IdeationError({
            reason: "not_permitted",
            message: `Request "${input.requestId}" does not belong to project "${input.projectId}".`,
          });
        }
        if (input.intentRevision !== session.intent_revision) {
          return yield* new IdeationError({
            reason: "stale_version",
            message: `Annotation intentRevision ${input.intentRevision} does not match current session intentRevision ${session.intent_revision}.`,
          });
        }
      }

      // Mark prior annotations for this request as historical
      yield* sql`
        UPDATE factory_screenshot_annotations
        SET historical = 1
        WHERE project_id = ${input.projectId} AND request_id = ${input.requestId}
      `.pipe(Effect.mapError(mapSqlError));

      const annotationId = `ann:${NodeCrypto.randomUUID()}`;
      const normalizedMarks: ReadonlyArray<ScreenshotMark> = input.marks.map((m, idx) =>
        m.kind === "box"
          ? {
              n: m.n || idx + 1,
              kind: "box",
              x: m.x,
              y: m.y,
              w: m.w!,
              h: m.h!,
              comment: m.comment.trim(),
            }
          : {
              n: m.n || idx + 1,
              kind: "pin",
              x: m.x,
              y: m.y,
              comment: m.comment.trim(),
            },
      );

      yield* sql`
        INSERT INTO factory_screenshot_annotations (
          annotation_id, project_id, request_id, artifact_id, artifact_sha256,
          head_sha, build_id, criterion_id, intent_revision, author_id, submission_id,
          marks_json, dispositions_json, note, historical, created_at_ms
        ) VALUES (
          ${annotationId}, ${input.projectId}, ${input.requestId}, ${input.artifactId},
          ${input.artifactSha256}, ${input.headSha}, ${input.buildId}, ${input.criterionId},
          ${input.intentRevision}, ${input.authorId}, ${input.submissionId},
          ${encodeUnknownJson(normalizedMarks)}, '[]', ${(input.note ?? "").trim()}, 0, ${nowMs}
        )
      `.pipe(Effect.mapError(mapSqlError));

      // Material revision invalidation: submitting screenshot feedback advances intentRevision and
      // moves the session into revise so a new verified build is required before approval!
      if (session !== undefined) {
        const nextIntentRevision = session.intent_revision + 1;
        yield* sql`
          UPDATE factory_ideation_sessions
          SET
            intent_revision = ${nextIntentRevision},
            stage = 'revise',
            frozen_criteria_json = NULL,
            frozen_criteria_sha256 = NULL,
            update_wait_started_at_ms = NULL,
            updated_at_ms = ${nowMs}
          WHERE session_id = ${session.session_id}
        `.pipe(Effect.mapError(mapSqlError));
        // H-7: Propagate intentRevision bump to FactoryCoordinator & ExecutionLedgerStore.
        yield* syncIntentRevisionAdvance(input.requestId, nextIntentRevision, nowMs);
      } else {
        yield* syncIntentRevisionAdvance(input.requestId, input.intentRevision + 1, nowMs);
      }

      const [inserted] = yield* sql<AnnotationRow>`
        SELECT * FROM factory_screenshot_annotations WHERE annotation_id = ${annotationId}
      `.pipe(Effect.mapError(mapSqlError));
      return toAnnotationRecord(inserted!);
    });

  const recordAnnotationDispositions: IdeationEngine["Service"]["recordAnnotationDispositions"] =
    Effect.fn("IdeationEngine.recordAnnotationDispositions")(function* (input) {
      const rows = yield* sql<AnnotationRow>`
        SELECT * FROM factory_screenshot_annotations WHERE annotation_id = ${input.annotationId}
      `.pipe(Effect.mapError(mapSqlError));
      const row = rows[0];
      if (row === undefined) {
        return yield* new IdeationError({
          reason: "not_found",
          message: `Annotation "${input.annotationId}" not found.`,
        });
      }

      const marks = parseJsonSafe<ReadonlyArray<ScreenshotMark>>(row.marks_json, []);
      const validMarkNumbers = new Set(marks.map((m) => m.n));
      const validResults = new Set<MarkDispositionResult>(["changed", "unchanged", "unchecked"]);

      for (const disp of input.dispositions) {
        if (!validMarkNumbers.has(disp.markNumber)) {
          return yield* new IdeationError({
            reason: "invalid_input",
            message: `Disposition references unknown mark #${disp.markNumber}.`,
          });
        }
        if (!validResults.has(disp.result)) {
          return yield* new IdeationError({
            reason: "invalid_input",
            message: `Invalid disposition result "${String(disp.result)}".`,
          });
        }
        if (disp.reason.trim().length === 0) {
          return yield* new IdeationError({
            reason: "invalid_input",
            message: `Disposition for mark #${disp.markNumber} requires a non-empty reason.`,
          });
        }
      }

      yield* sql`
        UPDATE factory_screenshot_annotations
        SET dispositions_json = ${encodeUnknownJson(input.dispositions)}
        WHERE annotation_id = ${input.annotationId}
      `.pipe(Effect.mapError(mapSqlError));

      const [updated] = yield* sql<AnnotationRow>`
        SELECT * FROM factory_screenshot_annotations WHERE annotation_id = ${input.annotationId}
      `.pipe(Effect.mapError(mapSqlError));
      return toAnnotationRecord(updated!);
    });

  const listScreenshotAnnotations: IdeationEngine["Service"]["listScreenshotAnnotations"] =
    Effect.fn("IdeationEngine.listScreenshotAnnotations")(function* (input) {
      const includeHistorical = input.includeHistorical ?? true;
      const rows = includeHistorical
        ? yield* sql<AnnotationRow>`
            SELECT * FROM factory_screenshot_annotations
            WHERE project_id = ${input.projectId} AND request_id = ${input.requestId}
            ORDER BY created_at_ms DESC, annotation_id DESC
          `
        : yield* sql<AnnotationRow>`
            SELECT * FROM factory_screenshot_annotations
            WHERE project_id = ${input.projectId} AND request_id = ${input.requestId} AND historical = 0
            ORDER BY created_at_ms DESC, annotation_id DESC
          `;
      return rows.map(toAnnotationRecord);
    }, Effect.mapError(mapSqlError));

  return IdeationEngine.of({
    startSession,
    getSession,
    getSessionByRequest,
    recordRoundOutput,
    submitHumanAnswers,
    acceptVersion,
    selectShortPath,
    approveDrafts,
    recordSpecReview,
    reviseSpec,
    freezeScenarioCriteria,
    submitScreenshotAnnotations,
    recordAnnotationDispositions,
    listScreenshotAnnotations,
  });
});

export const layer: Layer.Layer<IdeationEngine, never, SqlClient.SqlClient> = Layer.effect(
  IdeationEngine,
  make,
);

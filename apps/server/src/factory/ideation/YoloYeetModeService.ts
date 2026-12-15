// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto for deterministic intent-revision advancement command IDs.
import * as NodeCrypto from "node:crypto";

import { CommandId, FactoryRequestId, SteeringAuthorId, ProjectId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import {
  checkYoloSafeGitDiff,
  evaluateYoloSafeDiff,
  type BaseFileEntry,
  type YoloSafeDecision,
} from "./YoloSafePaths.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Exact actor & copy constants ported from `damage-control/factory/yolo.py`, `answers.py`, and `open_pr.py`. */
export const FACTORY_YOLO_ACTOR = "factory-yolo";
export const FACTORY_YEET_ACTOR = "factory-yeet";

export const OTHER_FALLBACK =
  "Factory decides. It uses the choice that agrees best with the ticket and the current code, and records the choice.";

const OWNER_WAIT_S = 3600;
export const OWNER_WAIT_MS = OWNER_WAIT_S * 1000;
const UPDATE_WAIT_S = 300;
export const UPDATE_WAIT_MS = UPDATE_WAIT_S * 1000;

export const PR_BUILT_IN_YOLO = "Built in YOLO mode: Factory answered technical questions itself.";
export const PR_BUILT_IN_YEET = "Built in YEET mode: Factory answered product questions itself.";
export const PR_YOLO_SENSITIVE_LINE =
  "YOLO mode let this change touch sensitive code without an engineer's clearance:";

export type IdeationStage =
  | "discuss"
  | "feasibility"
  | "plan"
  | "draft"
  | "spec_review"
  | "revise"
  | "ready_for_build";

export type QuestionAudience = "product" | "engineer";
export type QuestionStatus = "open" | "answered" | "overridden";
export type AnsweredByMode = "yolo" | "yeet" | "routine" | "wait" | "carry";
export type OverrideActorRole = "owner" | "pm" | "engineer";

export interface YoloClearedEntry {
  readonly sha: string;
  readonly diffHash: string;
  readonly paths: ReadonlyArray<string>;
  readonly by: "YOLO mode";
}

export interface YoloYeetSessionState {
  readonly sessionId: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly ownerActorId: string;
  readonly stage: IdeationStage;
  readonly currentVersion: number;
  readonly intentRevision: number;
  readonly yoloEnabled: boolean;
  readonly yeetEnabled: boolean;
  readonly yoloBuilt: boolean;
  readonly yeetBuilt: boolean;
  readonly yoloSensitive: ReadonlyArray<YoloClearedEntry>;
  readonly ownerWaitStartedAtMs: number | null;
  readonly updateWaitStartedAtMs: number | null;
}

export interface AutoAnswerApplied {
  readonly questionId: string;
  readonly answerText: string;
  readonly answeredBy: string;
  readonly answeredRole: "engineer" | "pm";
  readonly answeredByMode: AnsweredByMode;
}

export interface ApplyYoloYeetResult {
  readonly answeredQuestions: ReadonlyArray<AutoAnswerApplied>;
  readonly acceptedNoteIds: ReadonlyArray<string>;
  readonly autoAcceptedRevisedVersion: number | null;
  readonly ownerWaitStartedAtMs: number | null;
  readonly updateWaitStartedAtMs: number | null;
}

export interface OverrideAnswerInput {
  readonly sessionId: string;
  readonly questionId: string;
  readonly answerText: string;
  readonly actorId: string;
  readonly actorRole: OverrideActorRole;
  readonly nowMs?: number;
}

export interface OverrideAnswerResult {
  readonly questionId: string;
  readonly answerText: string;
  readonly answerSeq: number;
  readonly revisionTriggered: boolean;
  readonly newStage: IdeationStage;
  readonly intentRevision: number;
}

export interface EvaluatePartialYoloInput {
  readonly sessionId: string;
  readonly headSha: string;
  readonly diffHash: string;
  readonly changedPaths: ReadonlyArray<string>;
  readonly linkPaths: ReadonlyArray<string>;
  readonly safePaths: ReadonlyArray<string>;
  readonly baseFiles: ReadonlyArray<BaseFileEntry>;
  readonly nowMs?: number;
}

export interface EvaluatePartialYoloResult {
  readonly cleared: boolean;
  readonly decision: YoloSafeDecision;
  readonly recordedEntry: YoloClearedEntry | null;
}

export class YoloYeetError extends Schema.TaggedError<YoloYeetError>()("YoloYeetError", {
  reason: Schema.Literals([
    "not_found",
    "not_permitted",
    "invalid_input",
    "not_overridable",
    "store",
  ]),
  message: Schema.String,
}) {}

const BUILD_PROVENANCE_STAGES = new Set<IdeationStage>([
  "draft",
  "spec_review",
  "revise",
  "ready_for_build",
]);

const ID_RE = /^([A-Za-z]{0,2})(\d{1,9})$/;
const IDEATION_LINE_RE = /^\s*#?(i\d{1,9})\s*(?:[:)]|\.(?!\d))\s?(.*)$/i;
const BUILD_LINE_RE =
  /^\s*#?([A-Za-z]{0,2}\d{1,9}|edit-[0-9A-Fa-f]{6,64})\s*(?:[:)]|\.(?!\d))\s?(.*)$/i;

/** Normalizes question IDs identically to `damage-control/factory/answers.py:norm_id`. */
export const normQuestionId = (qid: string): string => {
  const trimmed = String(qid ?? "").trim();
  const m = ID_RE.exec(trimmed);
  if (m !== null) {
    return `${(m[1] ?? "").toLowerCase()}${Number.parseInt(m[2] ?? "0", 10)}`;
  }
  return trimmed.toLowerCase();
};

/**
 * Parses `<questionId>: <answer>` / `<questionId>) <answer>` / `<questionId>. <answer>` lines
 * identically to `damage-control/factory/answers.py:segments`.
 */
export const parseAnswerSegments = (
  text: string,
  options?: { readonly build?: boolean },
): Record<string, string> => {
  const rx = options?.build ? BUILD_LINE_RE : IDEATION_LINE_RE;
  const out: Record<string, string> = {};
  let currentId: string | null = null;
  let lines: Array<string> = [];

  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = rx.exec(line);
    if (m !== null) {
      if (currentId !== null) {
        out[currentId] = lines.join("\n").trim();
      }
      currentId = normQuestionId(m[1] ?? "");
      lines = [m[2] ?? ""];
    } else if (currentId !== null) {
      lines.push(line);
    }
  }
  if (currentId !== null) {
    out[currentId] = lines.join("\n").trim();
  }
  return out;
};

/** Safe GitHub Markdown code span escaping ported from `damage-control/factory/open_pr.py:_code`. */
const formatPrCodeSpan = (raw: string): string => {
  const oneLine = String(raw).replace(/\r\n?/g, "\n").replace(/\n/g, "\\n");
  let maxRun = 0;
  for (const match of oneLine.matchAll(/`+/g)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  const fence = "`".repeat(maxRun + 1);
  return `${fence} ${oneLine} ${fence}`;
};

/**
 * Orders cleared sensitive paths with the current head/diff first and deduplicates,
 * ported from `damage-control/factory/yolo.py:cleared_paths`.
 */
const collectClearedPaths = (
  entries: ReadonlyArray<YoloClearedEntry>,
  options?: { readonly currentDiffHash?: string; readonly currentHeadSha?: string },
): ReadonlyArray<string> => {
  const firstDiff = options?.currentDiffHash;
  const firstSha = options?.currentHeadSha;
  const rank = (entry: YoloClearedEntry): number => {
    if (firstDiff !== undefined && entry.diffHash === firstDiff) {
      return firstSha !== undefined && entry.sha === firstSha ? 0 : 1;
    }
    return 2;
  };
  const indexed = entries.map((entry, idx) => ({ entry, idx }));
  indexed.sort((a, b) => rank(a.entry) - rank(b.entry) || a.idx - b.idx);
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const { entry } of indexed) {
    for (const p of entry.paths) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
};

/**
 * Formats exact PR body provenance lines listing YOLO/YEET usage & cleared sensitive paths,
 * matching `damage-control/factory/open_pr.py:_yolo_lines`.
 */
export const formatPrModeProvenance = (
  session: Pick<YoloYeetSessionState, "yoloBuilt" | "yeetBuilt" | "yoloSensitive">,
  options?: { readonly currentDiffHash?: string; readonly currentHeadSha?: string },
): ReadonlyArray<string> => {
  const paths = collectClearedPaths(session.yoloSensitive, options);
  const modes: Array<"yolo" | "yeet"> = [];
  if (session.yoloBuilt) modes.push("yolo");
  if (session.yeetBuilt) modes.push("yeet");

  if (modes.length === 0 && paths.length === 0) {
    return [];
  }

  const headingModes: Array<"yolo" | "yeet"> = [];
  if (session.yoloBuilt || paths.length > 0) headingModes.push("yolo");
  if (session.yeetBuilt) headingModes.push("yeet");

  const lines: Array<string> = [
    `## ${headingModes.map((m) => `${m.toUpperCase()} mode`).join(" and ")}`,
    "",
  ];
  if (session.yoloBuilt) {
    lines.push(`- ${PR_BUILT_IN_YOLO}`);
  }
  if (session.yeetBuilt) {
    lines.push(`- ${PR_BUILT_IN_YEET}`);
  }
  if (paths.length > 0) {
    lines.push(`- ${PR_YOLO_SENSITIVE_LINE}`);
    for (const p of paths) {
      lines.push(`  - ${formatPrCodeSpan(p)}`);
    }
  }
  lines.push("");
  return lines;
};

interface SessionRow {
  readonly updated_at_ms: number;
  readonly session_id: string;
  readonly project_id: string;
  readonly request_id: string;
  readonly owner_actor_id: string;
  readonly stage: IdeationStage;
  readonly current_version: number;
  readonly intent_revision: number;
  readonly yolo_enabled: number;
  readonly yeet_enabled: number;
  readonly yolo_built: number;
  readonly yeet_built: number;
  readonly yolo_sensitive_json: string;
  readonly owner_wait_started_at_ms: number | null;
  readonly update_wait_started_at_ms: number | null;
}

interface QuestionRow {
  readonly updated_at_ms: number;
  readonly question_id: string;
  readonly session_id: string;
  readonly stage: IdeationStage;
  readonly text: string;
  readonly audience: QuestionAudience;
  readonly owner_decides: number;
  readonly is_setup: number;
  readonly recommended: string | null;
  readonly status: QuestionStatus;
  readonly answer_text: string | null;
  readonly answered_by: string | null;
  readonly answered_role: string | null;
  readonly answered_by_mode: AnsweredByMode | null;
  readonly answer_seq: number;
}

interface VersionRow {
  readonly created_at_ms: number;
  readonly version_id: string;
  readonly version_number: number;
  readonly accepted_at_ms: number | null;
}

interface EngineerNoteRow {
  readonly note_id: string;
  readonly text: string;
  readonly status: "open" | "accepted";
}

const parseSensitiveJson = (raw: string): ReadonlyArray<YoloClearedEntry> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: Array<YoloClearedEntry> = [];
    for (const item of parsed) {
      if (item !== null && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const sha = typeof rec.sha === "string" ? rec.sha : "";
        const diffHash = typeof rec.diffHash === "string" ? rec.diffHash : "";
        const paths = Array.isArray(rec.paths)
          ? rec.paths.filter((p): p is string => typeof p === "string")
          : [];
        out.push({ sha, diffHash, paths, by: "YOLO mode" });
      }
    }
    return out;
  } catch {
    return [];
  }
};

const toSessionState = (row: SessionRow): YoloYeetSessionState => ({
  sessionId: row.session_id,
  projectId: row.project_id,
  requestId: row.request_id,
  ownerActorId: row.owner_actor_id,
  stage: row.stage,
  currentVersion: row.current_version,
  intentRevision: row.intent_revision,
  yoloEnabled: row.yolo_enabled === 1,
  yeetEnabled: row.yeet_enabled === 1,
  yoloBuilt: row.yolo_built === 1,
  yeetBuilt: row.yeet_built === 1,
  yoloSensitive: parseSensitiveJson(row.yolo_sensitive_json),
  ownerWaitStartedAtMs: row.owner_wait_started_at_ms,
  updateWaitStartedAtMs: row.update_wait_started_at_ms,
});

export interface EvaluatePartialYoloFromGitInput {
  readonly sessionId: string;
  readonly repoPath: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly safePaths: ReadonlyArray<string>;
  readonly nowMs?: number;
}

export class YoloYeetModeService extends Context.Service<
  YoloYeetModeService,
  {
    readonly getModeState: (
      sessionId: string,
    ) => Effect.Effect<YoloYeetSessionState, YoloYeetError>;
    readonly getModeStateByRequest: (
      requestId: string,
    ) => Effect.Effect<Option.Option<YoloYeetSessionState>, YoloYeetError>;
    readonly setYolo: (
      sessionId: string,
      on: boolean,
      actorId: string,
      nowMs?: number,
    ) => Effect.Effect<YoloYeetSessionState, YoloYeetError>;
    readonly setYeet: (
      sessionId: string,
      on: boolean,
      actorId: string,
      nowMs?: number,
    ) => Effect.Effect<YoloYeetSessionState, YoloYeetError>;
    readonly markBuildProvenance: (
      sessionId: string,
      nowMs?: number,
    ) => Effect.Effect<YoloYeetSessionState, YoloYeetError>;
    readonly applyYoloYeetAutoAnswers: (
      sessionId: string,
      nowMs: number,
    ) => Effect.Effect<ApplyYoloYeetResult, YoloYeetError>;
    readonly applyCarryAnswers: (
      sessionId: string,
      actorId: string,
      nowMs?: number,
    ) => Effect.Effect<ReadonlyArray<AutoAnswerApplied>, YoloYeetError>;
    readonly overrideAnswer: (
      input: OverrideAnswerInput,
    ) => Effect.Effect<OverrideAnswerResult, YoloYeetError>;
    readonly overrideAnswersFromMessage: (input: {
      readonly sessionId: string;
      readonly message: string;
      readonly actorId: string;
      readonly actorRole: OverrideActorRole;
      readonly build?: boolean;
      readonly nowMs?: number;
    }) => Effect.Effect<ReadonlyArray<OverrideAnswerResult>, YoloYeetError>;
    readonly evaluatePartialYoloClearance: (
      input: EvaluatePartialYoloInput,
    ) => Effect.Effect<EvaluatePartialYoloResult, YoloYeetError>;
    readonly evaluatePartialYoloClearanceFromGit: (
      input: EvaluatePartialYoloFromGitInput,
    ) => Effect.Effect<EvaluatePartialYoloResult, YoloYeetError>;
  }
>()("t3/factory/ideation/YoloYeetModeService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rolePort = yield* Effect.serviceOption(ProjectRolePort);
  const ledgerOpt = yield* Effect.serviceOption(ExecutionLedgerStore);
  const coordinatorOpt = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);

  const syncExecutionLedgerModes = Effect.fn("YoloYeetModeService.syncExecutionLedgerModes")(
    function* (state: YoloYeetSessionState, nowMs: number) {
      if (Option.isNone(ledgerOpt)) return;
      const corrOpt = yield* ledgerOpt.value
        .getCorrelationByRequest(state.requestId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(corrOpt) || corrOpt.value.projectId !== state.projectId) return;
      yield* ledgerOpt.value
        .markBuiltModes({
          correlationId: corrOpt.value.correlationId,
          yoloEnabled: state.yoloEnabled,
          yeetEnabled: state.yeetEnabled,
          yoloBuilt: state.yoloBuilt,
          yeetBuilt: state.yeetBuilt,
          nowMs,
        })
        .pipe(Effect.ignore);
    },
  );

  const syncIntentRevisionAdvance = Effect.fn("YoloYeetModeService.syncIntentRevisionAdvance")(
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
              commandId: CommandId.make(`cmd:ideation-override:${NodeCrypto.randomUUID()}`),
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

  const mapSqlError = (err: unknown): YoloYeetError =>
    new YoloYeetError({
      reason: "store",
      message: err instanceof Error ? err.message : String(err),
    });

  const atomic = <A>(effect: Effect.Effect<A, YoloYeetError>) =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.mapError((error) => (error._tag === "YoloYeetError" ? error : mapSqlError(error))),
      );

  const loadSession = Effect.fn("YoloYeetModeService.loadSession")(function* (sessionId: string) {
    const rows = yield* sql<SessionRow>`
      SELECT
        session_id, project_id, request_id, owner_actor_id, stage, current_version,
        intent_revision, yolo_enabled, yeet_enabled, yolo_built, yeet_built,
        yolo_sensitive_json, owner_wait_started_at_ms, update_wait_started_at_ms, updated_at_ms
      FROM factory_ideation_sessions
      WHERE session_id = ${sessionId}
    `.pipe(Effect.mapError(mapSqlError));
    const row = rows[0];
    if (row === undefined) {
      return yield* new YoloYeetError({
        reason: "not_found",
        message: `Ideation session "${sessionId}" not found.`,
      });
    }
    return row;
  });

  const getModeState: YoloYeetModeService["Service"]["getModeState"] = Effect.fn(
    "YoloYeetModeService.getModeState",
  )(function* (sessionId) {
    const row = yield* loadSession(sessionId);
    return toSessionState(row);
  });

  const getModeStateByRequest: YoloYeetModeService["Service"]["getModeStateByRequest"] = Effect.fn(
    "YoloYeetModeService.getModeStateByRequest",
  )(function* (requestId) {
    const rows = yield* sql<SessionRow>`
      SELECT
        session_id, project_id, request_id, owner_actor_id, stage, current_version,
        intent_revision, yolo_enabled, yeet_enabled, yolo_built, yeet_built,
        yolo_sensitive_json, owner_wait_started_at_ms, update_wait_started_at_ms, updated_at_ms
      FROM factory_ideation_sessions
      WHERE request_id = ${requestId}
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError));
    return rows[0] ? Option.some(toSessionState(rows[0])) : Option.none();
  });

  const requireSteering = Effect.fn("YoloYeetModeService.requireSteering")(function* (
    row: SessionRow,
    actorId: string,
    engineerOnly = false,
  ) {
    const denied = new YoloYeetError({
      reason: "not_permitted",
      message: "You no longer have permission to change this request. Refresh the session.",
    });
    const port = Option.isSome(rolePort) ? rolePort : yield* Effect.serviceOption(ProjectRolePort);
    if (Option.isNone(port)) return yield* denied;
    const actor = SteeringAuthorId.make(actorId);
    const request = FactoryRequestId.make(row.request_id);
    const project = yield* port.value
      .getProjectForRequest(request)
      .pipe(Effect.mapError(mapSqlError));
    if (
      Option.isNone(project) ||
      project.value !== row.project_id ||
      !(yield* port.value
        .canAccessRequest(actor, request, "steer")
        .pipe(Effect.mapError(mapSqlError)))
    )
      return yield* denied;
    if (engineerOnly && actorId !== row.owner_actor_id) {
      if (!port.value.principalByActorId) return yield* denied;
      const principal = yield* port.value
        .principalByActorId(actor)
        .pipe(Effect.mapError(mapSqlError));
      if (Option.isNone(principal)) return yield* denied;
      const roles = principal.value.rolesByProject[ProjectId.make(row.project_id)] ?? [];
      if (
        !principal.value.globalOperator &&
        !roles.includes("developer") &&
        !roles.includes("operator")
      )
        return yield* denied;
    }
  });

  const setYolo: YoloYeetModeService["Service"]["setYolo"] = Effect.fn(
    "YoloYeetModeService.setYolo",
  )(function* (sessionId, on, actorId, nowMs) {
    const resolvedNowMs = nowMs ?? (yield* Clock.currentTimeMillis);
    if (actorId.trim().length === 0 || typeof on !== "boolean") {
      return yield* new YoloYeetError({
        reason: "invalid_input",
        message: "Provide an actor and an explicit on or off value.",
      });
    }
    const row = yield* loadSession(sessionId);
    yield* requireSteering(row, actorId);
    const nextEnabled = on ? 1 : 0;
    // Sticky yolo_built: turning YOLO on during a build stage permanently records provenance;
    // turning YOLO off NEVER erases yolo_built!
    const nextBuilt = on && BUILD_PROVENANCE_STAGES.has(row.stage) ? 1 : row.yolo_built;
    const nextOwnerWait = on && row.yolo_enabled === 1 ? row.owner_wait_started_at_ms : null;
    const nextUpdateWait = on && row.yolo_enabled === 1 ? row.update_wait_started_at_ms : null;

    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        yolo_enabled = ${nextEnabled},
        yolo_built = ${nextBuilt},
        owner_wait_started_at_ms = ${nextOwnerWait},
        update_wait_started_at_ms = ${nextUpdateWait},
        updated_at_ms = MAX(updated_at_ms + 1, ${resolvedNowMs})
      WHERE session_id = ${sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    const updatedState = toSessionState(yield* loadSession(sessionId));
    yield* syncExecutionLedgerModes(updatedState, resolvedNowMs);
    return updatedState;
  }, atomic);

  const setYeet: YoloYeetModeService["Service"]["setYeet"] = Effect.fn(
    "YoloYeetModeService.setYeet",
  )(function* (sessionId, on, actorId, nowMs) {
    const resolvedNowMs = nowMs ?? (yield* Clock.currentTimeMillis);
    if (actorId.trim().length === 0 || typeof on !== "boolean") {
      return yield* new YoloYeetError({
        reason: "invalid_input",
        message: "Provide an actor and an explicit on or off value.",
      });
    }
    const row = yield* loadSession(sessionId);
    yield* requireSteering(row, actorId);
    const nextEnabled = on ? 1 : 0;
    // Sticky yeet_built: turning YEET on during a build stage permanently records provenance;
    // turning YEET off NEVER erases yeet_built!
    if (actorId !== row.owner_actor_id) {
      return yield* new YoloYeetError({
        reason: "not_permitted",
        message: "Only the session owner can change YEET.",
      });
    }
    const nextBuilt = on && BUILD_PROVENANCE_STAGES.has(row.stage) ? 1 : row.yeet_built;

    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        yeet_enabled = ${nextEnabled},
        yeet_built = ${nextBuilt},
        updated_at_ms = MAX(updated_at_ms + 1, ${resolvedNowMs})
      WHERE session_id = ${sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    const updatedState = toSessionState(yield* loadSession(sessionId));
    yield* syncExecutionLedgerModes(updatedState, resolvedNowMs);
    return updatedState;
  }, atomic);

  const markBuildProvenance: YoloYeetModeService["Service"]["markBuildProvenance"] = Effect.fn(
    "YoloYeetModeService.markBuildProvenance",
  )(function* (sessionId, nowMs) {
    const resolvedNowMs = nowMs ?? (yield* Clock.currentTimeMillis);
    const row = yield* loadSession(sessionId);
    const nextYoloBuilt = row.yolo_enabled === 1 ? 1 : row.yolo_built;
    const nextYeetBuilt = row.yeet_enabled === 1 ? 1 : row.yeet_built;
    if (nextYoloBuilt !== row.yolo_built || nextYeetBuilt !== row.yeet_built) {
      yield* sql`
        UPDATE factory_ideation_sessions
        SET
          yolo_built = ${nextYoloBuilt},
          yeet_built = ${nextYeetBuilt},
          updated_at_ms = ${resolvedNowMs}
        WHERE session_id = ${sessionId}
      `.pipe(Effect.mapError(mapSqlError));
    }
    const updatedState = toSessionState(yield* loadSession(sessionId));
    yield* syncExecutionLedgerModes(updatedState, resolvedNowMs);
    return updatedState;
  }, atomic);

  const applyYoloYeetAutoAnswers: YoloYeetModeService["Service"]["applyYoloYeetAutoAnswers"] =
    Effect.fn("YoloYeetModeService.applyYoloYeetAutoAnswers")(function* (sessionId, nowMs) {
      const session = yield* loadSession(sessionId);
      const answeredQuestions: Array<AutoAnswerApplied> = [];
      const acceptedNoteIds: Array<string> = [];
      let autoAcceptedRevisedVersion: number | null = null;
      let nextOwnerWait = session.owner_wait_started_at_ms;
      let nextUpdateWait = session.update_wait_started_at_ms;

      const yoloOn = session.yolo_enabled === 1;
      const yeetOn = session.yeet_enabled === 1;

      if (!yoloOn && !yeetOn) {
        return {
          answeredQuestions,
          acceptedNoteIds,
          autoAcceptedRevisedVersion,
          ownerWaitStartedAtMs: nextOwnerWait,
          updateWaitStartedAtMs: nextUpdateWait,
        };
      }

      const openQuestions = yield* sql<QuestionRow>`
        SELECT
          question_id, session_id, stage, text, audience, owner_decides, is_setup,
          recommended, status, answer_text, answered_by, answered_role, answered_by_mode,
          answer_seq, updated_at_ms
        FROM factory_ideation_questions
        WHERE session_id = ${sessionId} AND status = 'open'
          AND lower(question_id) NOT GLOB 'edit-*'
          AND lower(question_id) NOT GLOB 'visible-web-[0-9]*'
          AND lower(question_id) NOT GLOB 'visible-ios-[0-9]*'
          AND lower(question_id) NOT GLOB 'visible-android-[0-9]*'
        ORDER BY created_at_ms ASC, question_id ASC
      `.pipe(Effect.mapError(mapSqlError));

      const answeredInThisPass = new Set<string>();

      const persistAutoAnswer = Effect.fn("YoloYeetModeService.persistAutoAnswer")(function* (
        q: QuestionRow,
        answerText: string,
        answeredBy: string,
        answeredRole: "engineer" | "pm",
        answeredByMode: AnsweredByMode,
      ) {
        yield* sql`
          UPDATE factory_ideation_questions
          SET
            status = 'answered',
            answer_text = ${answerText},
            answered_by = ${answeredBy},
            answered_role = ${answeredRole},
            answered_by_mode = ${answeredByMode},
            answer_seq = answer_seq + 1,
            updated_at_ms = ${nowMs}
          WHERE session_id = ${sessionId} AND question_id = ${q.question_id} AND status = 'open'
        `.pipe(Effect.mapError(mapSqlError));
        answeredInThisPass.add(q.question_id);
        answeredQuestions.push({
          questionId: q.question_id,
          answerText,
          answeredBy,
          answeredRole,
          answeredByMode,
        });
      });

      // 1. YEET mode: answers open product questions with non-empty recommended as Factory (YEET mode).
      // Presses NO other cards!
      if (yeetOn) {
        for (const q of openQuestions) {
          if (q.audience !== "product") continue;
          const rec = (q.recommended ?? "").trim();
          if (rec.length === 0) continue;
          yield* persistAutoAnswer(q, rec, FACTORY_YEET_ACTOR, "pm", "yeet");
        }
      }

      // 2. YOLO mode: technical questions, routine product questions, owner-wait product questions,
      // open engineer notes, and revised build drafts after UPDATE_WAIT_MS.
      if (yoloOn) {
        for (const q of openQuestions) {
          if (answeredInThisPass.has(q.question_id)) continue;
          if (q.audience !== "engineer" || q.owner_decides === 1) continue;

          const rec = (q.recommended ?? "").trim();
          if (rec.length > 0) {
            yield* persistAutoAnswer(q, rec, FACTORY_YOLO_ACTOR, "engineer", "yolo");
          } else if (q.is_setup === 0) {
            // Non-setup engineer question without recommendation gets OTHER_FALLBACK.
            // Setup questions with no recommendation are NEVER auto-answered!
            yield* persistAutoAnswer(q, OTHER_FALLBACK, FACTORY_YOLO_ACTOR, "engineer", "yolo");
          }
        }

        // 2b. Routine product questions (owner_decides === 0 + non-empty recommended)
        for (const q of openQuestions) {
          if (answeredInThisPass.has(q.question_id)) continue;
          if (q.audience !== "product") continue;
          if (q.owner_decides !== 0) continue;
          const rec = (q.recommended ?? "").trim();
          if (rec.length === 0) continue;
          yield* persistAutoAnswer(q, rec, FACTORY_YEET_ACTOR, "pm", "routine");
        }

        // 2c. Owner-decides product questions with non-empty recommended wait OWNER_WAIT_MS (3600s)
        const waitingOwnerQuestions = openQuestions.filter(
          (q) =>
            !answeredInThisPass.has(q.question_id) &&
            q.audience === "product" &&
            q.owner_decides === 1 &&
            (q.recommended ?? "").trim().length > 0,
        );
        const waitStart = nextOwnerWait ?? nowMs;
        nextOwnerWait = null;
        for (const q of waitingOwnerQuestions) {
          const eligibleFrom = Math.max(waitStart, q.updated_at_ms);
          if (nowMs - eligibleFrom < OWNER_WAIT_MS) {
            nextOwnerWait = Math.min(nextOwnerWait ?? eligibleFrom, eligibleFrom);
            continue;
          }
          yield* persistAutoAnswer(
            q,
            (q.recommended ?? "").trim(),
            FACTORY_YEET_ACTOR,
            "pm",
            "wait",
          );
        }

        const openNotes = yield* sql<EngineerNoteRow>`
          SELECT note_id, text, status
          FROM factory_ideation_engineer_notes
          WHERE session_id = ${sessionId} AND status = 'open'
          ORDER BY created_at_ms ASC, note_id ASC
        `.pipe(Effect.mapError(mapSqlError));

        for (const note of openNotes) {
          yield* sql`
            UPDATE factory_ideation_engineer_notes
            SET
              status = 'accepted',
              accepted_by = ${FACTORY_YOLO_ACTOR},
              accepted_by_mode = 'yolo',
              accepted_at_ms = ${nowMs}
            WHERE session_id = ${sessionId} AND note_id = ${note.note_id} AND status = 'open'
          `.pipe(Effect.mapError(mapSqlError));
          acceptedNoteIds.push(note.note_id);
        }

        // 2e. Auto-accept revised build drafts after UPDATE_WAIT_MS (300s) in `revise` stage
        if (session.stage === "revise") {
          const latestRevised = yield* sql<VersionRow>`
            SELECT version_id, version_number, accepted_at_ms, created_at_ms
            FROM factory_ideation_versions
            WHERE session_id = ${sessionId} AND stage = 'revise' AND version_number = ${session.current_version}
          `.pipe(Effect.mapError(mapSqlError));
          const draft = latestRevised[0];
          if (draft !== undefined && draft.accepted_at_ms === null) {
            nextUpdateWait = Math.max(nextUpdateWait ?? nowMs, draft.created_at_ms);
            if (nowMs - nextUpdateWait >= UPDATE_WAIT_MS) {
              yield* sql`
                UPDATE factory_ideation_versions
                SET
                  accepted_by = ${FACTORY_YOLO_ACTOR},
                  accepted_at_ms = ${nowMs}
                WHERE version_id = ${draft.version_id}
              `.pipe(Effect.mapError(mapSqlError));
              yield* sql`
                UPDATE factory_ideation_sessions
                SET
                  stage = 'spec_review',
                  current_version = 0,
                  yolo_built = 1,
                  update_wait_started_at_ms = NULL,
                  updated_at_ms = ${nowMs}
                WHERE session_id = ${sessionId}
              `.pipe(Effect.mapError(mapSqlError));
              autoAcceptedRevisedVersion = draft.version_number;
              nextUpdateWait = null;
            }
          } else {
            nextUpdateWait = null;
          }
        } else {
          nextUpdateWait = null;
        }
      }

      // Persist updated wait timers & sticky provenance
      const nextYoloBuilt =
        yoloOn && BUILD_PROVENANCE_STAGES.has(session.stage) ? 1 : session.yolo_built;
      const nextYeetBuilt =
        yeetOn && BUILD_PROVENANCE_STAGES.has(session.stage) ? 1 : session.yeet_built;

      if (
        nextOwnerWait !== session.owner_wait_started_at_ms ||
        nextUpdateWait !== session.update_wait_started_at_ms ||
        nextYoloBuilt !== session.yolo_built ||
        nextYeetBuilt !== session.yeet_built
      ) {
        yield* sql`
          UPDATE factory_ideation_sessions
          SET
            owner_wait_started_at_ms = ${nextOwnerWait},
            update_wait_started_at_ms = ${nextUpdateWait},
            yolo_built = ${nextYoloBuilt},
            yeet_built = ${nextYeetBuilt},
            updated_at_ms = ${nowMs}
          WHERE session_id = ${sessionId}
        `.pipe(Effect.mapError(mapSqlError));
      }

      if (nextYoloBuilt === 1 || nextYeetBuilt === 1) {
        yield* syncExecutionLedgerModes(toSessionState(yield* loadSession(sessionId)), nowMs);
      }

      return {
        answeredQuestions,
        acceptedNoteIds,
        autoAcceptedRevisedVersion,
        ownerWaitStartedAtMs: nextOwnerWait,
        updateWaitStartedAtMs: nextUpdateWait,
      };
    }, atomic);

  const applyCarryAnswers: YoloYeetModeService["Service"]["applyCarryAnswers"] = Effect.fn(
    "YoloYeetModeService.applyCarryAnswers",
  )(function* (sessionId, actorId, nowMs) {
    const resolvedNowMs = nowMs ?? (yield* Clock.currentTimeMillis);
    const session = yield* loadSession(sessionId);
    if (actorId !== session.owner_actor_id) {
      return yield* new YoloYeetError({
        reason: "not_permitted",
        message: "Only the owning PM can carry recommended product answers on Accept/Approve.",
      });
    }

    yield* requireSteering(session, actorId);
    const openProductQuestions = yield* sql<QuestionRow>`
      SELECT
        question_id, session_id, stage, text, audience, owner_decides, is_setup,
        recommended, status, answer_text, answered_by, answered_role, answered_by_mode,
        answer_seq, updated_at_ms
      FROM factory_ideation_questions
      WHERE session_id = ${sessionId} AND status = 'open' AND audience = 'product'
      ORDER BY created_at_ms ASC, question_id ASC
    `.pipe(Effect.mapError(mapSqlError));

    const carried: Array<AutoAnswerApplied> = [];
    for (const q of openProductQuestions) {
      const rec = (q.recommended ?? "").trim();
      if (rec.length === 0) continue;
      yield* sql`
        UPDATE factory_ideation_questions
        SET
          status = 'answered',
          answer_text = ${rec},
          answered_by = ${FACTORY_YEET_ACTOR},
          answered_role = 'pm',
          answered_by_mode = 'carry',
          answer_seq = answer_seq + 1,
          updated_at_ms = ${resolvedNowMs}
        WHERE session_id = ${sessionId} AND question_id = ${q.question_id} AND status = 'open'
      `.pipe(Effect.mapError(mapSqlError));
      carried.push({
        questionId: q.question_id,
        answerText: rec,
        answeredBy: FACTORY_YEET_ACTOR,
        answeredRole: "pm",
        answeredByMode: "carry",
      });
    }

    if (carried.length > 0) {
      yield* sql`
        UPDATE factory_ideation_sessions
        SET owner_wait_started_at_ms = NULL, updated_at_ms = ${resolvedNowMs}
        WHERE session_id = ${sessionId}
      `.pipe(Effect.mapError(mapSqlError));
    }

    return carried;
  }, atomic);

  const overrideAnswer: YoloYeetModeService["Service"]["overrideAnswer"] = Effect.fn(
    "YoloYeetModeService.overrideAnswer",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const trimmedAnswer = input.answerText.trim();
    if (trimmedAnswer.length === 0) {
      return yield* new YoloYeetError({
        reason: "invalid_input",
        message: "Override answer text must be non-empty.",
      });
    }
    const session = yield* loadSession(input.sessionId);
    const normalizedId = normQuestionId(input.questionId);

    const rows = yield* sql<QuestionRow>`
      SELECT
        question_id, session_id, stage, text, audience, owner_decides, is_setup,
        recommended, status, answer_text, answered_by, answered_role, answered_by_mode,
        answer_seq, updated_at_ms
      FROM factory_ideation_questions
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    const question = rows.find((r) => normQuestionId(r.question_id) === normalizedId);
    if (question === undefined) {
      return yield* new YoloYeetError({
        reason: "not_found",
        message: `Question "${input.questionId}" not found in session "${input.sessionId}".`,
      });
    }

    if (question.status !== "answered" || question.answered_by_mode === null) {
      return yield* new YoloYeetError({
        reason: "not_overridable",
        message: "Only automated answers can be overridden. Refresh the questions.",
      });
    }
    const isOwner = input.actorId === session.owner_actor_id;
    const isEngineerOrOwner =
      isOwner || (input.actorRole === "engineer" && input.actorId.trim().length > 0);

    const ownerOnly =
      question.owner_decides === 1 ||
      question.audience === "product" ||
      question.answered_by_mode === "yeet" ||
      question.answered_by_mode === "routine" ||
      question.answered_by_mode === "wait" ||
      question.answered_by_mode === "carry";

    if (ownerOnly) {
      if (!isOwner) {
        return yield* new YoloYeetError({
          reason: "not_permitted",
          message: `Only the request owner can override question "${question.question_id}".`,
        });
      }
    } else if (!isEngineerOrOwner) {
      return yield* new YoloYeetError({
        reason: "not_permitted",
        message: `Actor "${input.actorId}" is not permitted to override technical question "${question.question_id}".`,
      });
    }

    yield* requireSteering(session, input.actorId, true);
    const nextSeq = question.answer_seq + 1;
    yield* sql`
      UPDATE factory_ideation_questions
      SET
        status = 'overridden',
        answer_text = ${trimmedAnswer},
        answered_by = ${input.actorId},
        answered_role = ${input.actorRole},
        answered_by_mode = NULL,
        answer_seq = ${nextSeq},
        updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId} AND question_id = ${question.question_id}
    `.pipe(Effect.mapError(mapSqlError));

    const nextStage: IdeationStage =
      session.stage === "ready_for_build" || session.stage === "spec_review"
        ? "revise"
        : session.stage;
    const nextIntentRevision = session.intent_revision + 1;

    yield* sql`
      UPDATE factory_ideation_sessions
      SET
        stage = ${nextStage},
        current_version = CASE WHEN ${nextStage} = 'revise' THEN 0 ELSE current_version END,
        owner_wait_started_at_ms = NULL,
        intent_revision = ${nextIntentRevision},
        update_wait_started_at_ms = NULL,
        updated_at_ms = ${nowMs}
      WHERE session_id = ${input.sessionId}
    `.pipe(Effect.mapError(mapSqlError));

    // H-7: Advance FactoryCoordinator & ExecutionLedgerStore intentRevision so human override
    // genuinely invalidates prior approvals & evidence!
    yield* syncIntentRevisionAdvance(session.request_id, nextIntentRevision, nowMs);

    return {
      questionId: question.question_id,
      answerText: trimmedAnswer,
      answerSeq: nextSeq,
      revisionTriggered: true,
      newStage: nextStage,
      intentRevision: nextIntentRevision,
    };
  }, atomic);

  const overrideAnswersFromMessage: YoloYeetModeService["Service"]["overrideAnswersFromMessage"] =
    Effect.fn("YoloYeetModeService.overrideAnswersFromMessage")(function* (input) {
      const segments = parseAnswerSegments(input.message, { build: input.build ?? true });
      const entries = Object.entries(segments).filter(([, text]) => text.trim().length > 0);
      const results: Array<OverrideAnswerResult> = [];
      for (const [questionId, answerText] of entries) {
        const res = yield* overrideAnswer({
          sessionId: input.sessionId,
          questionId,
          answerText,
          actorId: input.actorId,
          actorRole: input.actorRole,
          ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
        });
        results.push(res);
      }
      return results;
    }, atomic);

  // Git inspection runs outside the transaction. Recheck consent and revision before recording.
  const recordClearance = Effect.fn("YoloYeetModeService.recordClearance")(function* (
    original: SessionRow,
    headSha: string,
    diffHash: string,
    decision: YoloSafeDecision,
    nowMs: number,
  ) {
    const session = yield* loadSession(original.session_id);
    if (
      session.yolo_enabled !== 1 ||
      session.updated_at_ms !== original.updated_at_ms ||
      session.stage !== original.stage ||
      session.intent_revision !== original.intent_revision ||
      session.request_id !== original.request_id ||
      session.project_id !== original.project_id ||
      session.current_version !== original.current_version ||
      !headSha.trim() ||
      !diffHash.trim()
    ) {
      return {
        cleared: false,
        decision: {
          ok: false,
          note: "Clearance could not be confirmed. Request engineer review.",
          paths: decision.paths,
        },
        recordedEntry: null,
      };
    }
    const existing = parseSensitiveJson(session.yolo_sensitive_json);
    const alreadyRecorded = existing.find((e) => e.sha === headSha && e.diffHash === diffHash);
    if (alreadyRecorded) {
      const recordedPaths = new Set(alreadyRecorded.paths);
      if (
        recordedPaths.size !== decision.paths.length ||
        decision.paths.some((path) => !recordedPaths.has(path))
      ) {
        return {
          cleared: false,
          decision: {
            ok: false,
            note: "The recorded paths differ. Request engineer review.",
            paths: decision.paths,
          },
          recordedEntry: null,
        };
      }
      return { cleared: true, decision, recordedEntry: alreadyRecorded };
    }
    const entry: YoloClearedEntry = {
      sha: headSha,
      diffHash: diffHash,
      paths: [...decision.paths],
      by: "YOLO mode",
    };
    const updated = [...existing, entry];

    yield* sql`
        UPDATE factory_ideation_sessions
        SET
          yolo_built = 1,
          yolo_sensitive_json = ${encodeUnknownJson(updated)},
          updated_at_ms = ${nowMs}
        WHERE session_id = ${session.session_id}
      `.pipe(Effect.mapError(mapSqlError));

    yield* syncExecutionLedgerModes(toSessionState(yield* loadSession(session.session_id)), nowMs);

    return {
      cleared: true,
      decision,
      recordedEntry: entry,
    };
  }, atomic);

  const evaluatePartialYoloClearance: YoloYeetModeService["Service"]["evaluatePartialYoloClearance"] =
    Effect.fn("YoloYeetModeService.evaluatePartialYoloClearance")(function* (input) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const session = yield* loadSession(input.sessionId);

      if (session.yolo_enabled !== 1) {
        return {
          cleared: false,
          decision: {
            ok: false,
            note: "YOLO mode is off. An engineer must examine sensitive code.",
            paths: [...input.changedPaths],
          },
          recordedEntry: null,
        };
      }

      const decision = evaluateYoloSafeDiff(
        input.changedPaths,
        input.linkPaths,
        input.safePaths,
        input.baseFiles,
      );

      if (!decision.ok) {
        return {
          cleared: false,
          decision,
          recordedEntry: null,
        };
      }

      return yield* recordClearance(session, input.headSha, input.diffHash, decision, nowMs);
    });

  const evaluatePartialYoloClearanceFromGit: YoloYeetModeService["Service"]["evaluatePartialYoloClearanceFromGit"] =
    Effect.fn("YoloYeetModeService.evaluatePartialYoloClearanceFromGit")(function* (input) {
      const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
      const session = yield* loadSession(input.sessionId);

      if (session.yolo_enabled !== 1) {
        return {
          cleared: false,
          decision: {
            ok: false,
            note: "YOLO mode is off. An engineer must examine sensitive code.",
            paths: [],
          },
          recordedEntry: null,
        };
      }

      const gitCheck = checkYoloSafeGitDiff(
        input.repoPath,
        input.baseSha,
        input.headSha,
        input.safePaths,
      );

      if (!gitCheck.decision.ok) {
        return {
          cleared: false,
          decision: gitCheck.decision,
          recordedEntry: null,
        };
      }

      return yield* recordClearance(
        session,
        input.headSha,
        gitCheck.diffHash,
        gitCheck.decision,
        nowMs,
      );
    });

  return YoloYeetModeService.of({
    getModeState,
    getModeStateByRequest,
    setYolo,
    setYeet,
    markBuildProvenance,
    applyYoloYeetAutoAnswers,
    applyCarryAnswers,
    overrideAnswer,
    overrideAnswersFromMessage,
    evaluatePartialYoloClearance,
    evaluatePartialYoloClearanceFromGit,
  });
});

export const layer: Layer.Layer<YoloYeetModeService, never, SqlClient.SqlClient> = Layer.effect(
  YoloYeetModeService,
  make,
);

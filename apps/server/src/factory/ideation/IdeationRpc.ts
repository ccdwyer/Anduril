import { isProjectRoot } from "../roles/RequestRoot.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { ArtifactId } from "@t3tools/contracts/factoryEvidence";
import { FactoryIdeationStoppedChat } from "@t3tools/contracts/factoryIdeation";
import type {
  FactoryProjectRole,
  ProjectAccessAction,
  ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import {
  ProjectRolePort,
  type ProjectRoleError,
  type ProjectRoleSession,
} from "../roles/ProjectRolePort.ts";
import { clientSession, readableAnnotations } from "./IdeationClientSession.ts";
import {
  IdeationEngine,
  type AcceptVersionInput,
  type IdeationError,
  type IdeationSessionSnapshot,
  type ScreenshotAnnotationRecord,
  type ScreenshotMark,
} from "./IdeationEngine.ts";
import {
  normQuestionId,
  YoloYeetModeService,
  type IdeationStage,
  type OverrideActorRole,
  type OverrideAnswerResult,
  type YoloYeetError,
  type YoloYeetSessionState,
} from "./YoloYeetModeService.ts";

export const FACTORY_IDEATION_WS_METHODS = {
  getSession: "factory.ideation.getSession",
  startSession: "factory.ideation.startSession",
  submitAnswers: "factory.ideation.submitAnswers",
  overrideAnswer: "factory.ideation.overrideAnswer",
  acceptVersion: "factory.ideation.acceptVersion",
  selectShortPath: "factory.ideation.selectShortPath",
  approveDrafts: "factory.ideation.approveDrafts",
  setYolo: "factory.ideation.setYolo",
  setYeet: "factory.ideation.setYeet",
  submitScreenshotAnnotations: "factory.ideation.submitScreenshotAnnotations",
  listScreenshotAnnotations: "factory.ideation.listScreenshotAnnotations",
} as const;

export class FactoryIdeationRpcError extends Schema.TaggedError<FactoryIdeationRpcError>()(
  "FactoryIdeationRpcError",
  {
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
    stoppedChat: Schema.optionalKey(FactoryIdeationStoppedChat),
  },
) {}

export interface IdeationRpcGetSessionInput {
  readonly sessionId?: string;
  readonly requestId?: string;
}

export interface IdeationRpcStartSessionInput {
  readonly brief?: string;
  readonly platform?: "web" | "ios" | "android";
  readonly reviseFrom?: string;
  readonly sessionId?: string;
  readonly projectId: string;
  readonly requestId: string;
  readonly nowMs?: number;
}

export interface IdeationRpcSubmitAnswersInput {
  readonly sessionId: string;
  readonly answers: ReadonlyArray<{ readonly questionId: string; readonly answerText: string }>;
  readonly nowMs?: number;
}

export interface IdeationRpcOverrideAnswerInput {
  readonly sessionId: string;
  readonly questionId: string;
  readonly answerText: string;
  readonly nowMs?: number;
}

export interface IdeationRpcAcceptVersionInput {
  readonly tickets?: NonNullable<AcceptVersionInput["tickets"]>;
  readonly wholeFeatureCheck?: string;
  readonly sessionId: string;
  readonly stage: IdeationStage;
  readonly versionNumber: number;
  readonly nextStage?: IdeationStage;
  readonly carryRecommended?: boolean;
  readonly nowMs?: number;
  readonly shownCriterion?: AcceptVersionInput["shownCriterion"];
}

export interface IdeationRpcSelectShortPathInput {
  readonly sessionId: string;
  readonly offeredVersion: number;
  readonly nowMs?: number;
}

export interface IdeationRpcApproveDraftsInput {
  readonly sessionId: string;
  readonly versionNumber: number;
  readonly selectedDraftIds: ReadonlyArray<string>;
  readonly carryRecommended?: boolean;
  readonly nowMs?: number;
}

export interface IdeationRpcToggleModeInput {
  readonly sessionId: string;
  readonly enabled: boolean;
  readonly nowMs?: number;
}

export interface IdeationRpcSubmitScreenshotAnnotationsInput {
  readonly projectId: string;
  readonly requestId: string;
  readonly artifactId: string;
  readonly artifactSha256: string;
  readonly headSha: string;
  readonly buildId: string;
  readonly criterionId: string;
  readonly intentRevision: number;
  readonly submissionId: string;
  readonly marks: ReadonlyArray<ScreenshotMark>;
  readonly note?: string;
  readonly nowMs?: number;
}

export interface IdeationRpcListScreenshotAnnotationsInput {
  readonly projectId: string;
  readonly requestId: string;
  readonly includeHistorical?: boolean;
}

export class IdeationRpc extends Context.Service<
  IdeationRpc,
  {
    readonly getSession: (
      input: IdeationRpcGetSessionInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly session: IdeationSessionSnapshot }, FactoryIdeationRpcError>;
    readonly startSession: (
      input: IdeationRpcStartSessionInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly session: IdeationSessionSnapshot }, FactoryIdeationRpcError>;
    readonly submitAnswers: (
      input: IdeationRpcSubmitAnswersInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly session: IdeationSessionSnapshot }, FactoryIdeationRpcError>;
    readonly overrideAnswer: (
      input: IdeationRpcOverrideAnswerInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly override: OverrideAnswerResult }, FactoryIdeationRpcError>;
    readonly acceptVersion: (
      input: IdeationRpcAcceptVersionInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly session: IdeationSessionSnapshot }, FactoryIdeationRpcError>;
    readonly selectShortPath: (
      input: IdeationRpcSelectShortPathInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly session: IdeationSessionSnapshot }, FactoryIdeationRpcError>;
    readonly approveDrafts: (
      input: IdeationRpcApproveDraftsInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly session: IdeationSessionSnapshot }, FactoryIdeationRpcError>;
    readonly setYolo: (
      input: IdeationRpcToggleModeInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly mode: YoloYeetSessionState }, FactoryIdeationRpcError>;
    readonly setYeet: (
      input: IdeationRpcToggleModeInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<{ readonly mode: YoloYeetSessionState }, FactoryIdeationRpcError>;
    readonly submitScreenshotAnnotations: (
      input: IdeationRpcSubmitScreenshotAnnotationsInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<
      { readonly annotation: ScreenshotAnnotationRecord },
      FactoryIdeationRpcError
    >;
    readonly listScreenshotAnnotations: (
      input: IdeationRpcListScreenshotAnnotationsInput,
      session: ProjectRoleSession,
    ) => Effect.Effect<
      { readonly annotations: ReadonlyArray<ScreenshotAnnotationRecord> },
      FactoryIdeationRpcError
    >;
  }
>()("t3/factory/ideation/IdeationRpc") {}

const mapRoleError = (error: ProjectRoleError): FactoryIdeationRpcError =>
  new FactoryIdeationRpcError({
    reason: error.reason === "owner_required" ? "not_permitted" : error.reason,
    message: error.message,
  });

const mapIdeationError = (error: IdeationError): FactoryIdeationRpcError =>
  new FactoryIdeationRpcError({
    reason: error.reason,
    message: error.message,
  });

const mapYoloError = (error: YoloYeetError): FactoryIdeationRpcError =>
  new FactoryIdeationRpcError({
    reason: error.reason === "not_overridable" ? "invalid_state" : error.reason,
    message: error.message,
  });

const resolveActorOverrideRole = (
  principal: ProjectPrincipal,
  projectId: string,
  ownerActorId: string,
): OverrideActorRole => {
  if (principal.actorId === ownerActorId) return "owner";
  const roles: ReadonlyArray<FactoryProjectRole> =
    principal.rolesByProject[ProjectId.make(projectId)] ?? [];

  if (roles.includes("developer") || roles.includes("operator") || principal.globalOperator) {
    return "engineer";
  }
  return "pm";
};

const canToggleYoloYeet = (
  principal: ProjectPrincipal,
  projectId: string,
  ownerActorId: string,
): boolean => {
  if (principal.globalOperator || principal.actorId === ownerActorId) return true;
  const roles = principal.rolesByProject[ProjectId.make(projectId)] ?? [];
  return (
    roles.includes("owner") ||
    roles.includes("developer") ||
    roles.includes("operator") ||
    roles.includes("pm")
  );
};

const decodeArtifactId = Schema.decodeEffect(ArtifactId);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const storeError = () =>
    new FactoryIdeationRpcError({
      reason: "store",
      message: "Could not verify the request. Refresh and try again.",
    });
  const atomic = <A>(effect: Effect.Effect<A, FactoryIdeationRpcError>) =>
    sql
      .withTransaction(effect)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "FactoryIdeationRpcError" ? error : storeError(),
        ),
      );
  const denied = () =>
    new FactoryIdeationRpcError({
      reason: "not_permitted",
      message: "Open the active root chat with the account that started this request.",
    });
  const roles = yield* ProjectRolePort;
  const engine = yield* IdeationEngine;
  const artifacts = yield* Effect.serviceOption(ArtifactStorePort);
  const ledger = yield* Effect.serviceOption(ExecutionLedgerStore);
  const yoloYeet = yield* YoloYeetModeService;

  const requirePrincipal = Effect.fn("IdeationRpc.requirePrincipal")(function* (
    session: ProjectRoleSession,
  ) {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new FactoryIdeationRpcError({
        reason: "not_permitted",
        message: "MCP client tokens cannot access Factory ideation RPCs.",
      });
    }
    const principalOpt = yield* roles.resolveActor(session).pipe(Effect.mapError(mapRoleError));
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryIdeationRpcError({
        reason: "not_permitted",
        message: `Authenticated subject "${session.subject}" is not bound to a project principal.`,
      });
    }
    return principalOpt.value;
  });

  const assertProjectAccess = Effect.fn("IdeationRpc.assertProjectAccess")(function* (
    session: ProjectRoleSession,
    projectIdRaw: string,
    action: ProjectAccessAction,
  ) {
    const principal = yield* requirePrincipal(session);
    const projectId = ProjectId.make(projectIdRaw);
    const allowed = yield* roles
      .canAccessProject({
        actorId: principal.actorId,
        projectId,
        action,
      })
      .pipe(Effect.mapError(mapRoleError));
    if (!allowed) {
      return yield* new FactoryIdeationRpcError({
        reason: "not_permitted",
        message: `Principal "${principal.actorId}" is not permitted to perform "${action}" on project "${projectIdRaw}".`,
      });
    }
    return principal;
  });

  const assertRequestAccess = Effect.fn("IdeationRpc.assertRequestAccess")(function* (
    session: ProjectRoleSession,
    requestIdRaw: string,
    projectIdRaw: string,
    action: ProjectAccessAction,
  ) {
    const principal = yield* requirePrincipal(session);
    const requestId = FactoryRequestId.make(requestIdRaw);
    const boundProjectOpt = yield* roles
      .getProjectForRequest(requestId)
      .pipe(Effect.mapError(mapRoleError));
    if (Option.isNone(boundProjectOpt) || boundProjectOpt.value !== projectIdRaw)
      return yield* denied();
    const allowed = yield* roles
      .canAccessRequest(principal.actorId, requestId, action)
      .pipe(Effect.mapError(mapRoleError));
    if (!allowed) return yield* denied();

    // Guided briefs are private to their author, including while revising a previous round.
    const [guided] = yield* sql<{ owner_actor_id: string }>`
      SELECT s.owner_actor_id FROM factory_ideation_sessions s
      JOIN factory_ideation_questions q ON q.session_id = s.session_id
      WHERE s.request_id = ${requestId} AND s.project_id = ${projectIdRaw}
        AND (q.question_id GLOB 'visible-web-[0-9]*' OR q.question_id GLOB 'visible-ios-[0-9]*'
          OR q.question_id GLOB 'visible-android-[0-9]*') LIMIT 1
    `.pipe(Effect.mapError(storeError));
    if (
      guided &&
      (guided.owner_actor_id !== principal.actorId ||
        !(yield* isProjectRoot(sql, requestId, projectIdRaw).pipe(Effect.mapError(storeError))))
    ) {
      return yield* denied();
    }
    return principal;
  });

  /**
   * A chat created while Factory was stopped is excluded for good (c2/ChatExecutionAccess.ts), so
   * say so before any brief is written. Read-only: the steering and ingest code own these tables.
   */
  const stoppedChat = Effect.fn("IdeationRpc.stoppedChat")(function* (requestId: string) {
    const tables = new Set(
      (yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type='table'
        AND name IN ('factory_stock_threads','factory_steering_control_changes')`).map(
        (row) => row.name,
      ),
    );
    if (!tables.has("factory_stock_threads")) return null;
    const [control] = tables.has("factory_steering_control_changes")
      ? yield* sql<{ readonly mode: "open" | "drain" | "freeze"; readonly setBy: string }>`
          SELECT c.mode, COALESCE(p.display_name, c.set_by) AS setBy
          FROM factory_steering_control_changes c
          LEFT JOIN factory_project_principals p ON p.actor_id = c.set_by
          ORDER BY c.seq DESC LIMIT 1`
      : [];
    const mode = control?.mode ?? "open";
    const [stock] = yield* sql`SELECT 1 FROM factory_stock_threads WHERE thread_id = ${requestId}`;
    if (!stock) {
      if (mode === "open") return null;
      // The ingestor may not have seen a brand-new chat yet; while stopped it refuses any request
      // it has no record of (FactoryIngestor.admitsRequest).
      const [known] = yield* sql`
        SELECT 1 FROM factory_requests WHERE request_id = ${requestId}
        UNION ALL SELECT 1 FROM factory_threads WHERE request_id = ${requestId}
        UNION ALL SELECT 1 FROM factory_attempts WHERE request_id = ${requestId}
        LIMIT 1`;
      if (known) return null;
    }
    return { mode, setBy: mode === "open" ? null : (control?.setBy ?? null) };
  });
  const stoppedChatRefusal = (stopped: FactoryIdeationStoppedChat) =>
    new FactoryIdeationRpcError({
      reason: "invalid_state",
      message:
        stopped.mode === "open"
          ? "This chat was created while Factory was stopped, so it can never be queued. Start a new request."
          : "Factory is stopped, so this chat can never be queued. A global operator can lift the stop; then start a new request.",
      stoppedChat: stopped,
    });

  /** Only a member of the chat's project learns why it has no brief. */
  const explainStoppedChat = Effect.fn("IdeationRpc.explainStoppedChat")(function* (
    session: ProjectRoleSession,
    requestId: string,
    notFound: FactoryIdeationRpcError,
  ) {
    const [root] = yield* sql<{ readonly projectId: string }>`
      SELECT project_id AS projectId FROM orchestration_v2_projection_threads
      WHERE thread_id = ${requestId} AND deleted_at IS NULL`.pipe(Effect.orElseSucceed(() => []));
    if (!root) return yield* notFound;
    const member = yield* assertProjectAccess(session, root.projectId, "read_request").pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const stopped = member ? yield* stoppedChat(requestId).pipe(Effect.mapError(storeError)) : null;
    return yield* stopped ? stoppedChatRefusal(stopped) : notFound;
  });

  const sessionFor = (principal: ProjectPrincipal, session: IdeationSessionSnapshot) =>
    clientSession(artifacts, principal.actorId, session).pipe(
      Effect.map((visible) => ({ session: visible })),
      Effect.mapError(storeError),
    );

  const getSession: IdeationRpc["Service"]["getSession"] = Effect.fn("IdeationRpc.getSession")(
    function* (input, session) {
      if (!input.sessionId && !input.requestId) {
        return yield* new FactoryIdeationRpcError({
          reason: "invalid_input",
          message: "Either sessionId or requestId must be supplied.",
        });
      }
      const loaded = input.sessionId
        ? yield* engine.getSession(input.sessionId).pipe(Effect.mapError(mapIdeationError))
        : yield* engine.getSessionByRequest(input.requestId!).pipe(
            Effect.mapError(mapIdeationError),
            Effect.catchIf(
              (error) => error.reason === "not_found",
              (error) => explainStoppedChat(session, input.requestId!, error),
            ),
          );

      if (input.requestId !== undefined && loaded.requestId !== input.requestId)
        return yield* denied();
      const principal = yield* assertRequestAccess(
        session,
        loaded.requestId,
        loaded.projectId,
        "read_request",
      );
      return yield* sessionFor(principal, loaded);
    },
  );

  const startSession: IdeationRpc["Service"]["startSession"] = Effect.fn(
    "IdeationRpc.startSession",
  )(function* (input, session) {
    const principal = yield* assertProjectAccess(session, input.projectId, "steer");
    yield* assertProjectAccess(session, input.projectId, "approve");
    if (
      input.requestId !== input.requestId.trim() ||
      input.projectId !== input.projectId.trim() ||
      !(yield* isProjectRoot(sql, input.requestId, input.projectId).pipe(
        Effect.mapError(storeError),
      ))
    ) {
      return yield* denied();
    }
    const stopped = yield* stoppedChat(input.requestId).pipe(Effect.mapError(storeError));
    if (stopped) return yield* stoppedChatRefusal(stopped);
    const started = yield* engine
      .startSession({
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        projectId: input.projectId,
        requestId: input.requestId,
        ownerActorId: principal.actorId,
        ...(input.brief !== undefined ? { brief: input.brief } : {}),
        ...(input.platform !== undefined ? { platform: input.platform } : {}),
        ...(input.reviseFrom !== undefined ? { reviseFrom: input.reviseFrom } : {}),
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    yield* roles
      .bindRequestProject(FactoryRequestId.make(input.requestId), ProjectId.make(input.projectId))
      .pipe(Effect.mapError(mapRoleError));
    return yield* sessionFor(principal, started);
  }, atomic);

  const submitAnswers: IdeationRpc["Service"]["submitAnswers"] = Effect.fn(
    "IdeationRpc.submitAnswers",
  )(function* (input, session) {
    const current = yield* engine
      .getSession(input.sessionId)
      .pipe(Effect.mapError(mapIdeationError));
    const principal = yield* assertRequestAccess(
      session,
      current.requestId,
      current.projectId,
      "steer",
    );
    const actorRole = resolveActorOverrideRole(principal, current.projectId, current.ownerActorId);
    const questions = new Map(current.questions.map((q) => [q.questionId, q]));
    const seen = new Set<string>();
    for (const answer of input.answers) {
      const id = normQuestionId(answer.questionId);
      const question = questions.get(id);
      const retry =
        question?.status === "answered" &&
        question.stage === current.stage &&
        question.answeredBy === principal.actorId &&
        question.answeredByMode === null &&
        question.answerText === answer.answerText.trim();
      if (!question || seen.has(id) || (question.status !== "open" && !retry)) {
        return yield* new FactoryIdeationRpcError({
          reason: "stale_version",
          message: "The questions changed. Refresh to see which answers are still needed.",
        });
      }
      if (
        (question.ownerDecides || question.audience === "product") &&
        current.ownerActorId !== principal.actorId
      )
        return yield* denied();
      seen.add(id);
    }
    const updated = yield* engine
      .submitHumanAnswers({
        sessionId: input.sessionId,
        answers: input.answers,
        actorId: principal.actorId,
        actorRole,
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    return yield* sessionFor(principal, updated);
  }, atomic);

  const overrideAnswer: IdeationRpc["Service"]["overrideAnswer"] = Effect.fn(
    "IdeationRpc.overrideAnswer",
  )(function* (input, session) {
    const current = yield* engine
      .getSession(input.sessionId)
      .pipe(Effect.mapError(mapIdeationError));
    const principal = yield* assertRequestAccess(
      session,
      current.requestId,
      current.projectId,
      "steer",
    );
    const actorRole = resolveActorOverrideRole(principal, current.projectId, current.ownerActorId);
    const question = current.questions.find(
      (q) => q.questionId === normQuestionId(input.questionId),
    );
    if (!question || question.status !== "answered" || question.answeredByMode === null) {
      return yield* new FactoryIdeationRpcError({
        reason: "invalid_state",
        message: "Only an automated answer can be overridden. Refresh the questions.",
      });
    }
    const override = yield* yoloYeet
      .overrideAnswer({
        sessionId: input.sessionId,
        questionId: input.questionId,
        answerText: input.answerText,
        actorId: principal.actorId,
        actorRole,
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
      })
      .pipe(Effect.mapError(mapYoloError));
    return { override };
  }, atomic);

  const acceptVersion: IdeationRpc["Service"]["acceptVersion"] = Effect.fn(
    "IdeationRpc.acceptVersion",
  )(function* (input, session) {
    const current = yield* engine
      .getSession(input.sessionId)
      .pipe(Effect.mapError(mapIdeationError));
    const principal = yield* assertRequestAccess(
      session,
      current.requestId,
      current.projectId,
      "approve",
    );
    const updated = yield* engine
      .acceptVersion({
        sessionId: input.sessionId,
        stage: input.stage,
        versionNumber: input.versionNumber,
        actorId: principal.actorId,
        ...(input.nextStage === undefined ? {} : { nextStage: input.nextStage }),
        ...(input.carryRecommended === undefined
          ? {}
          : { carryRecommended: input.carryRecommended }),
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
        ...(input.tickets ? { tickets: input.tickets } : {}),
        ...(input.wholeFeatureCheck !== undefined
          ? { wholeFeatureCheck: input.wholeFeatureCheck }
          : {}),
        ...(input.shownCriterion === undefined ? {} : { shownCriterion: input.shownCriterion }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    return yield* sessionFor(principal, updated);
  });

  const selectShortPath: IdeationRpc["Service"]["selectShortPath"] = Effect.fn(
    "IdeationRpc.selectShortPath",
  )(function* (input, session) {
    const current = yield* engine
      .getSession(input.sessionId)
      .pipe(Effect.mapError(mapIdeationError));
    const principal = yield* assertRequestAccess(
      session,
      current.requestId,
      current.projectId,
      "approve",
    );
    const updated = yield* engine
      .selectShortPath({
        sessionId: input.sessionId,
        offeredVersion: input.offeredVersion,
        actorId: principal.actorId,
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    return yield* sessionFor(principal, updated);
  });

  const approveDrafts: IdeationRpc["Service"]["approveDrafts"] = Effect.fn(
    "IdeationRpc.approveDrafts",
  )(function* (input, session) {
    const current = yield* engine
      .getSession(input.sessionId)
      .pipe(Effect.mapError(mapIdeationError));
    const principal = yield* assertRequestAccess(
      session,
      current.requestId,
      current.projectId,
      "approve",
    );
    const updated = yield* engine
      .approveDrafts({
        sessionId: input.sessionId,
        versionNumber: input.versionNumber,
        selectedDraftIds: input.selectedDraftIds,
        actorId: principal.actorId,
        ...(input.carryRecommended === undefined
          ? {}
          : { carryRecommended: input.carryRecommended }),
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    return yield* sessionFor(principal, updated);
  });

  const setYolo: IdeationRpc["Service"]["setYolo"] = Effect.fn("IdeationRpc.setYolo")(
    function* (input, session) {
      const current = yield* engine
        .getSession(input.sessionId)
        .pipe(Effect.mapError(mapIdeationError));
      const principal = yield* assertRequestAccess(
        session,
        current.requestId,
        current.projectId,
        "steer",
      );
      if (!canToggleYoloYeet(principal, current.projectId, current.ownerActorId)) {
        return yield* new FactoryIdeationRpcError({
          reason: "not_permitted",
          message: `Principal "${principal.actorId}" cannot toggle YOLO mode.`,
        });
      }
      const mode = yield* yoloYeet
        .setYolo(input.sessionId, input.enabled, principal.actorId, input.nowMs)
        .pipe(Effect.mapError(mapYoloError));
      return { mode };
    },
  );

  const setYeet: IdeationRpc["Service"]["setYeet"] = Effect.fn("IdeationRpc.setYeet")(
    function* (input, session) {
      const current = yield* engine
        .getSession(input.sessionId)
        .pipe(Effect.mapError(mapIdeationError));
      const principal = yield* assertRequestAccess(
        session,
        current.requestId,
        current.projectId,
        "steer",
      );
      if (principal.actorId !== current.ownerActorId) {
        return yield* new FactoryIdeationRpcError({
          reason: "not_permitted",
          message: `Principal "${principal.actorId}" cannot toggle YEET mode.`,
        });
      }
      const mode = yield* yoloYeet
        .setYeet(input.sessionId, input.enabled, principal.actorId, input.nowMs)
        .pipe(Effect.mapError(mapYoloError));
      return { mode };
    },
  );

  const verifyScreenshot = Effect.fn("IdeationRpc.verifyScreenshot")(function* (
    input: IdeationRpcSubmitScreenshotAnnotationsInput,
    principal: ProjectPrincipal,
  ) {
    const stale = () =>
      new FactoryIdeationRpcError({
        reason: "stale_version",
        message:
          "Open the current build’s screenshot and mark it again. The selected evidence could not be verified.",
      });
    if (Option.isNone(artifacts)) return yield* stale();
    const id = yield* decodeArtifactId(input.artifactId).pipe(Effect.mapError(stale));
    const { artifact, bytes } = yield* artifacts.value
      .readBytes(id, principal.actorId)
      .pipe(Effect.mapError(stale));
    const { binding } = artifact;
    if (
      artifact.kind !== "screenshot" ||
      !artifact.valid ||
      artifact.invalidatedAtMs !== null ||
      artifact.artifactId !== id ||
      artifact.requestId !== input.requestId ||
      bytes.byteLength === 0 ||
      bytes.byteLength !== artifact.bytes ||
      binding.contentSha256 !== input.artifactSha256 ||
      binding.headRevision !== input.headSha ||
      binding.buildId !== input.buildId ||
      binding.criterionId !== input.criterionId ||
      binding.intentRevision !== input.intentRevision
    )
      return yield* stale();
    if (Option.isSome(ledger)) {
      const current = yield* ledger.value
        .getCorrelationByRequest(artifact.requestId)
        .pipe(Effect.mapError(storeError));
      if (Option.isSome(current) && current.value.interpretedRunId !== null) {
        const candidate = yield* ledger.value
          .getLatestCandidateManifest(current.value.correlationId)
          .pipe(Effect.mapError(storeError));
        if (
          Option.isNone(candidate) ||
          candidate.value.status !== "committed" ||
          candidate.value.projectId !== input.projectId ||
          candidate.value.requestId !== input.requestId ||
          current.value.interpretedRunId !== artifact.runId ||
          candidate.value.runId !== artifact.runId ||
          candidate.value.attemptId !== binding.attemptId ||
          candidate.value.headSha !== binding.headRevision ||
          candidate.value.buildId !== binding.buildId
        )
          return yield* stale();
      }
    }
  });

  const submitScreenshotAnnotations: IdeationRpc["Service"]["submitScreenshotAnnotations"] =
    Effect.fn("IdeationRpc.submitScreenshotAnnotations")(function* (input, session) {
      const principal = yield* assertRequestAccess(
        session,
        input.requestId,
        input.projectId,
        "steer",
      );
      yield* assertRequestAccess(session, input.requestId, input.projectId, "read_artifact");
      // Accepted feedback advances the revision. The engine compares every replay field
      // before returning a receipt even when the old screenshot has since been retired.
      // Someone else's submission id is checked like a new one, so it reveals nothing.
      const [existing] = yield* sql<{ readonly authorId: string }>`
        SELECT author_id AS authorId FROM factory_screenshot_annotations
        WHERE submission_id=${input.submissionId}`.pipe(Effect.mapError(storeError));
      if (existing?.authorId !== principal.actorId) yield* verifyScreenshot(input, principal);
      const annotation = yield* engine
        .submitScreenshotAnnotations({
          projectId: input.projectId,
          requestId: input.requestId,
          artifactId: input.artifactId,
          artifactSha256: input.artifactSha256,
          headSha: input.headSha,
          buildId: input.buildId,
          criterionId: input.criterionId,
          intentRevision: input.intentRevision,
          authorId: principal.actorId,
          submissionId: input.submissionId,
          marks: input.marks,
          ...(input.note === undefined ? {} : { note: input.note }),
          ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
        })
        .pipe(Effect.mapError(mapIdeationError));
      return { annotation };
    }, atomic);

  const listScreenshotAnnotations: IdeationRpc["Service"]["listScreenshotAnnotations"] = Effect.fn(
    "IdeationRpc.listScreenshotAnnotations",
  )(function* (input, session) {
    const principal = yield* assertRequestAccess(
      session,
      input.requestId,
      input.projectId,
      "read_artifact",
    );
    const annotations = yield* engine
      .listScreenshotAnnotations({
        projectId: input.projectId,
        requestId: input.requestId,
        ...(input.includeHistorical === undefined
          ? {}
          : { includeHistorical: input.includeHistorical }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    const visible = yield* readableAnnotations(
      artifacts,
      principal.actorId,
      input.requestId,
      annotations,
    ).pipe(Effect.mapError(storeError));
    return { annotations: visible };
  });

  return IdeationRpc.of({
    getSession,
    startSession,
    submitAnswers,
    overrideAnswer,
    acceptVersion,
    selectShortPath,
    approveDrafts,
    setYolo,
    setYeet,
    submitScreenshotAnnotations,
    listScreenshotAnnotations,
  });
});

export const layer: Layer.Layer<
  IdeationRpc,
  never,
  SqlClient.SqlClient | ProjectRolePort | IdeationEngine | YoloYeetModeService
> = Layer.effect(IdeationRpc, make);

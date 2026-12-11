import {
  FactoryRequestId,
  ProjectId,
  type FactoryProjectRole,
  type ProjectAccessAction,
  type ProjectPrincipal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import {
  ProjectRolePort,
  type ProjectRoleError,
  type ProjectRoleSession,
} from "../c1/ports/ProjectRolePort.ts";
import {
  IdeationEngine,
  type IdeationError,
  type IdeationSessionSnapshot,
  type ScreenshotAnnotationRecord,
  type ScreenshotMark,
} from "./IdeationEngine.ts";
import {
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
  },
) {}

export interface IdeationRpcGetSessionInput {
  readonly sessionId?: string;
  readonly requestId?: string;
}

export interface IdeationRpcStartSessionInput {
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
  readonly sessionId: string;
  readonly stage: IdeationStage;
  readonly versionNumber: number;
  readonly nextStage?: IdeationStage;
  readonly carryRecommended?: boolean;
  readonly nowMs?: number;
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
  if (roles.includes("owner")) return "owner";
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

const make = Effect.gen(function* () {
  const roles = yield* ProjectRolePort;
  const engine = yield* IdeationEngine;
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
    if (Option.isSome(boundProjectOpt)) {
      if (boundProjectOpt.value !== projectIdRaw) {
        return yield* new FactoryIdeationRpcError({
          reason: "not_permitted",
          message: `Request "${requestIdRaw}" does not belong to project "${projectIdRaw}".`,
        });
      }
      const allowed = yield* roles
        .canAccessRequest(principal.actorId, requestId, action)
        .pipe(Effect.mapError(mapRoleError));
      if (!allowed) {
        return yield* new FactoryIdeationRpcError({
          reason: "not_permitted",
          message: `Principal "${principal.actorId}" is not permitted to perform "${action}" on request "${requestIdRaw}".`,
        });
      }
      return principal;
    }

    // If request is not yet in factory_request_project_map, fall back strictly to project-level check!
    const projectAllowed = yield* roles
      .canAccessProject({
        actorId: principal.actorId,
        projectId: ProjectId.make(projectIdRaw),
        action,
      })
      .pipe(Effect.mapError(mapRoleError));
    if (!projectAllowed) {
      return yield* new FactoryIdeationRpcError({
        reason: "not_permitted",
        message: `Principal "${principal.actorId}" is not permitted to perform "${action}" on project "${projectIdRaw}".`,
      });
    }
    return principal;
  });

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
        : yield* engine
            .getSessionByRequest(input.requestId!)
            .pipe(Effect.mapError(mapIdeationError));

      yield* assertRequestAccess(session, loaded.requestId, loaded.projectId, "read_request");
      return { session: loaded };
    },
  );

  const startSession: IdeationRpc["Service"]["startSession"] = Effect.fn(
    "IdeationRpc.startSession",
  )(function* (input, session) {
    const principal = yield* assertProjectAccess(session, input.projectId, "steer");
    yield* roles
      .bindRequestProject(FactoryRequestId.make(input.requestId), ProjectId.make(input.projectId))
      .pipe(Effect.mapError(mapRoleError));

    const started = yield* engine
      .startSession({
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        projectId: input.projectId,
        requestId: input.requestId,
        ownerActorId: principal.actorId,
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    return { session: started };
  });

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
    const updated = yield* engine
      .submitHumanAnswers({
        sessionId: input.sessionId,
        answers: input.answers,
        actorId: principal.actorId,
        actorRole,
        ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    return { session: updated };
  });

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
  });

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
      })
      .pipe(Effect.mapError(mapIdeationError));
    return { session: updated };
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
    return { session: updated };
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
    return { session: updated };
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
      if (!canToggleYoloYeet(principal, current.projectId, current.ownerActorId)) {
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

  const submitScreenshotAnnotations: IdeationRpc["Service"]["submitScreenshotAnnotations"] =
    Effect.fn("IdeationRpc.submitScreenshotAnnotations")(function* (input, session) {
      const principal = yield* assertRequestAccess(
        session,
        input.requestId,
        input.projectId,
        "steer",
      );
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
    });

  const listScreenshotAnnotations: IdeationRpc["Service"]["listScreenshotAnnotations"] = Effect.fn(
    "IdeationRpc.listScreenshotAnnotations",
  )(function* (input, session) {
    yield* assertRequestAccess(session, input.requestId, input.projectId, "read_artifact");
    const annotations = yield* engine
      .listScreenshotAnnotations({
        projectId: input.projectId,
        requestId: input.requestId,
        ...(input.includeHistorical === undefined
          ? {}
          : { includeHistorical: input.includeHistorical }),
      })
      .pipe(Effect.mapError(mapIdeationError));
    return { annotations };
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
  ProjectRolePort | IdeationEngine | YoloYeetModeService
> = Layer.effect(IdeationRpc, make);

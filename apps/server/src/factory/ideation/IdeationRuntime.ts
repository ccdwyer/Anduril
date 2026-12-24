import {
  FactoryIdeationError,
  type FactoryIdeationAcceptVersionInput,
  type FactoryIdeationAcceptVersionResult,
  type FactoryIdeationApproveDraftsInput,
  type FactoryIdeationApproveDraftsResult,
  type FactoryIdeationGetSessionInput,
  type FactoryIdeationGetSessionResult,
  type FactoryIdeationListScreenshotAnnotationsInput,
  type FactoryIdeationListScreenshotAnnotationsResult,
  type FactoryIdeationOverrideAnswerInput,
  type FactoryIdeationOverrideAnswerResult,
  type FactoryIdeationSelectShortPathInput,
  type FactoryIdeationSelectShortPathResult,
  type FactoryIdeationStartSessionInput,
  type FactoryIdeationStartSessionResult,
  type FactoryIdeationSubmitAnswersInput,
  type FactoryIdeationSubmitAnswersResult,
  type FactoryIdeationSubmitScreenshotAnnotationsInput,
  type FactoryIdeationSubmitScreenshotAnnotationsResult,
  type FactoryIdeationToggleModeInput,
  type FactoryIdeationToggleModeResult,
} from "@t3tools/contracts/factoryIdeation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import type { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as DeclarativeFixtureService from "./DeclarativeFixtureService.ts";
import * as IdeationEngine from "./IdeationEngine.ts";
import * as IdeationRpc from "./IdeationRpc.ts";
import * as YoloYeetModeService from "./YoloYeetModeService.ts";

export type IdeationRpcSession = Pick<AuthenticatedSession, "scopes" | "subject">;

/**
 * Single WS RPC gateway for all 11 Factory PM Ideation, YOLO/YEET & Screenshot Annotation
 * methods (`factory.ideation.*`), routed from `apps/server/src/ws.ts`.
 */
export class IdeationRpcGateway extends Context.Service<
  IdeationRpcGateway,
  {
    readonly getSession: (
      input: FactoryIdeationGetSessionInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationGetSessionResult, FactoryIdeationError>;
    readonly listScreenshotAnnotations: (
      input: FactoryIdeationListScreenshotAnnotationsInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationListScreenshotAnnotationsResult, FactoryIdeationError>;
    readonly startSession: (
      input: FactoryIdeationStartSessionInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationStartSessionResult, FactoryIdeationError>;
    readonly submitAnswers: (
      input: FactoryIdeationSubmitAnswersInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationSubmitAnswersResult, FactoryIdeationError>;
    readonly overrideAnswer: (
      input: FactoryIdeationOverrideAnswerInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationOverrideAnswerResult, FactoryIdeationError>;
    readonly acceptVersion: (
      input: FactoryIdeationAcceptVersionInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationAcceptVersionResult, FactoryIdeationError>;
    readonly selectShortPath: (
      input: FactoryIdeationSelectShortPathInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationSelectShortPathResult, FactoryIdeationError>;
    readonly approveDrafts: (
      input: FactoryIdeationApproveDraftsInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationApproveDraftsResult, FactoryIdeationError>;
    readonly setYolo: (
      input: FactoryIdeationToggleModeInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationToggleModeResult, FactoryIdeationError>;
    readonly setYeet: (
      input: FactoryIdeationToggleModeInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationToggleModeResult, FactoryIdeationError>;
    readonly submitScreenshotAnnotations: (
      input: FactoryIdeationSubmitScreenshotAnnotationsInput,
      session: IdeationRpcSession,
    ) => Effect.Effect<FactoryIdeationSubmitScreenshotAnnotationsResult, FactoryIdeationError>;
  }
>()("t3/factory/ideation/IdeationRuntime/IdeationRpcGateway") {}

const unimplementedIdeationRpc = (method: string) =>
  Effect.fail(
    new FactoryIdeationError({
      reason: "unimplemented",
      message: `${method} is not wired yet.`,
    }),
  );

export const layerRpcStub: Layer.Layer<IdeationRpcGateway> = Layer.succeed(
  IdeationRpcGateway,
  IdeationRpcGateway.of({
    getSession: Effect.fn("IdeationRpcGateway.getSession")(() =>
      unimplementedIdeationRpc("factory.ideation.getSession"),
    ),
    listScreenshotAnnotations: Effect.fn("IdeationRpcGateway.listScreenshotAnnotations")(() =>
      unimplementedIdeationRpc("factory.ideation.listScreenshotAnnotations"),
    ),
    startSession: Effect.fn("IdeationRpcGateway.startSession")(() =>
      unimplementedIdeationRpc("factory.ideation.startSession"),
    ),
    submitAnswers: Effect.fn("IdeationRpcGateway.submitAnswers")(() =>
      unimplementedIdeationRpc("factory.ideation.submitAnswers"),
    ),
    overrideAnswer: Effect.fn("IdeationRpcGateway.overrideAnswer")(() =>
      unimplementedIdeationRpc("factory.ideation.overrideAnswer"),
    ),
    acceptVersion: Effect.fn("IdeationRpcGateway.acceptVersion")(() =>
      unimplementedIdeationRpc("factory.ideation.acceptVersion"),
    ),
    selectShortPath: Effect.fn("IdeationRpcGateway.selectShortPath")(() =>
      unimplementedIdeationRpc("factory.ideation.selectShortPath"),
    ),
    approveDrafts: Effect.fn("IdeationRpcGateway.approveDrafts")(() =>
      unimplementedIdeationRpc("factory.ideation.approveDrafts"),
    ),
    setYolo: Effect.fn("IdeationRpcGateway.setYolo")(() =>
      unimplementedIdeationRpc("factory.ideation.setYolo"),
    ),
    setYeet: Effect.fn("IdeationRpcGateway.setYeet")(() =>
      unimplementedIdeationRpc("factory.ideation.setYeet"),
    ),
    submitScreenshotAnnotations: Effect.fn("IdeationRpcGateway.submitScreenshotAnnotations")(() =>
      unimplementedIdeationRpc("factory.ideation.submitScreenshotAnnotations"),
    ),
  }),
);

const mapIdeationRpcError = (err: IdeationRpc.FactoryIdeationRpcError): FactoryIdeationError =>
  new FactoryIdeationError({
    reason: err.reason,
    message: err.message,
    ...(err.stoppedChat ? { stoppedChat: err.stoppedChat } : {}),
  });

const layerGateway = Layer.effect(
  IdeationRpcGateway,
  Effect.gen(function* () {
    const rpc = yield* IdeationRpc.IdeationRpc;
    return IdeationRpcGateway.of({
      getSession: Effect.fn("IdeationRpcGateway.getSession")((input, session) =>
        rpc
          .getSession(
            {
              ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
              ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      listScreenshotAnnotations: Effect.fn("IdeationRpcGateway.listScreenshotAnnotations")(
        (input, session) =>
          rpc
            .listScreenshotAnnotations(
              {
                projectId: input.projectId,
                requestId: input.requestId,
                ...(input.includeHistorical !== undefined
                  ? { includeHistorical: input.includeHistorical }
                  : {}),
              },
              session,
            )
            .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      startSession: Effect.fn("IdeationRpcGateway.startSession")((input, session) =>
        rpc
          .startSession(
            {
              ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
              projectId: input.projectId,
              requestId: input.requestId,
              ...(input.brief !== undefined ? { brief: input.brief } : {}),
              ...(input.platform !== undefined ? { platform: input.platform } : {}),
              ...(input.reviseFrom !== undefined ? { reviseFrom: input.reviseFrom } : {}),
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      submitAnswers: Effect.fn("IdeationRpcGateway.submitAnswers")((input, session) =>
        rpc
          .submitAnswers(
            {
              sessionId: input.sessionId,
              answers: input.answers,
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      overrideAnswer: Effect.fn("IdeationRpcGateway.overrideAnswer")((input, session) =>
        rpc
          .overrideAnswer(
            {
              sessionId: input.sessionId,
              questionId: input.questionId,
              answerText: input.answerText,
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      acceptVersion: Effect.fn("IdeationRpcGateway.acceptVersion")((input, session) =>
        rpc
          .acceptVersion(
            {
              sessionId: input.sessionId,
              stage: input.stage,
              versionNumber: input.versionNumber,
              ...(input.nextStage !== undefined ? { nextStage: input.nextStage } : {}),
              ...(input.carryRecommended !== undefined
                ? { carryRecommended: input.carryRecommended }
                : {}),
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
              ...(input.tickets ? { tickets: input.tickets } : {}),
              ...(input.wholeFeatureCheck !== undefined
                ? { wholeFeatureCheck: input.wholeFeatureCheck }
                : {}),
              ...(input.shownCriterion !== undefined
                ? { shownCriterion: input.shownCriterion }
                : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      selectShortPath: Effect.fn("IdeationRpcGateway.selectShortPath")((input, session) =>
        rpc
          .selectShortPath(
            {
              sessionId: input.sessionId,
              offeredVersion: input.offeredVersion,
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      approveDrafts: Effect.fn("IdeationRpcGateway.approveDrafts")((input, session) =>
        rpc
          .approveDrafts(
            {
              sessionId: input.sessionId,
              versionNumber: input.versionNumber,
              selectedDraftIds: input.selectedDraftIds,
              ...(input.carryRecommended !== undefined
                ? { carryRecommended: input.carryRecommended }
                : {}),
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      setYolo: Effect.fn("IdeationRpcGateway.setYolo")((input, session) =>
        rpc
          .setYolo(
            {
              sessionId: input.sessionId,
              enabled: input.enabled,
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      setYeet: Effect.fn("IdeationRpcGateway.setYeet")((input, session) =>
        rpc
          .setYeet(
            {
              sessionId: input.sessionId,
              enabled: input.enabled,
              ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
            },
            session,
          )
          .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
      submitScreenshotAnnotations: Effect.fn("IdeationRpcGateway.submitScreenshotAnnotations")(
        (input, session) =>
          rpc
            .submitScreenshotAnnotations(
              {
                projectId: input.projectId,
                requestId: input.requestId,
                artifactId: input.artifactId,
                artifactSha256: input.artifactSha256,
                headSha: input.headSha,
                buildId: input.buildId,
                criterionId: input.criterionId,
                intentRevision: input.intentRevision,
                submissionId: input.submissionId,
                marks: input.marks.map((mark) => ({
                  n: mark.n,
                  kind: mark.kind,
                  x: mark.x,
                  y: mark.y,
                  ...(mark.w !== undefined ? { w: mark.w } : {}),
                  ...(mark.h !== undefined ? { h: mark.h } : {}),
                  comment: mark.comment,
                })),
                ...(input.note !== undefined ? { note: input.note } : {}),
                ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
              },
              session,
            )
            .pipe(Effect.mapError(mapIdeationRpcError)),
      ),
    });
  }),
);

const layerIdeationCore = Layer.mergeAll(
  IdeationEngine.layer,
  YoloYeetModeService.layer,
  DeclarativeFixtureService.layer,
);
const layerIdeationRpc = IdeationRpc.layer.pipe(Layer.provide(layerIdeationCore));

/**
 * Composes `IdeationEngine`, `YoloYeetModeService`, `DeclarativeFixtureService`,
 * `IdeationRpc`, and `IdeationRpcGateway`.
 */
export const layer: Layer.Layer<
  | IdeationEngine.IdeationEngine
  | YoloYeetModeService.YoloYeetModeService
  | DeclarativeFixtureService.DeclarativeFixtureService
  | IdeationRpc.IdeationRpc
  | IdeationRpcGateway,
  never,
  SqlClient.SqlClient | ProjectRolePort
> = Layer.mergeAll(
  layerIdeationCore,
  layerIdeationRpc,
  layerGateway.pipe(Layer.provide(layerIdeationRpc)),
);

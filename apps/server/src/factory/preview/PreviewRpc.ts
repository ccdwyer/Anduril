import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  FactoryPreviewError,
  type FactoryPreviewListByRequestInput,
  type FactoryPreviewListByRequestResult,
  type FactoryPreviewPublishResult,
  type FactoryPreviewReconcileInput,
  type FactoryPreviewReconcileResult,
  type PreviewPublishCommand,
} from "@t3tools/contracts/factoryPreview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerConfig } from "../../config.ts";
import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import type { B2RpcSession } from "../verification/VerificationGateways.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { makeBuildOpener } from "./OpenBuild.ts";
import type { B2RpcGateway } from "../verification/VerificationGateways.ts";
import { makeVerifiedPreviewPublisher } from "./CandidatePreviewTurn.ts";
import { PreviewPublisherService } from "./PreviewPublisherService.ts";

/**
 * B2-9 / B2-10 WS RPC handlers for `FACTORY_PREVIEW_WS_METHODS` (`listByRequest`, `publish`,
 * `reconcile`). Wired into `B2RpcGateway` in Wave 2.
 */
export class PreviewRpc extends Context.Service<
  PreviewRpc,
  {
    readonly openBuild: B2RpcGateway["Service"]["openBuild"];
    readonly listByRequest: (
      input: FactoryPreviewListByRequestInput,
      session: B2RpcSession,
      localViewer?: boolean,
    ) => Effect.Effect<FactoryPreviewListByRequestResult, FactoryPreviewError>;
    readonly publish: (
      input: PreviewPublishCommand,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPreviewPublishResult, FactoryPreviewError>;
    readonly reconcile: (
      input: FactoryPreviewReconcileInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPreviewReconcileResult, FactoryPreviewError>;
  }
>()("t3/factory/preview/PreviewRpc") {}

const canRead = (session: B2RpcSession): boolean =>
  session.scopes.includes(AuthOrchestrationReadScope) ||
  session.scopes.includes(AuthOrchestrationOperateScope);

const make = Effect.gen(function* () {
  const publisher = yield* PreviewPublisherService;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const publishVerified = yield* makeVerifiedPreviewPublisher(publisher);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  const resolvePrincipalOrFail = Effect.fn("PreviewRpc.resolvePrincipalOrFail")(function* (
    projectRoles: ProjectRolePort["Service"],
    session: B2RpcSession,
    action: string,
  ) {
    const principalOpt = yield* projectRoles.resolveActor(session).pipe(
      Effect.mapError(
        (error) =>
          new FactoryPreviewError({
            reason: "not_permitted",
            message: `Principal resolution failed: ${error.message}`,
          }),
      ),
    );
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryPreviewError({
        reason: "not_permitted",
        message: `Session is not mapped to a registered principal to ${action} previews.`,
      });
    }
    return principalOpt.value;
  });

  const requireRequestAccess = Effect.fn("PreviewRpc.requireRequestAccess")(function* (
    projectRoles: ProjectRolePort["Service"],
    actorId: Parameters<ProjectRolePort["Service"]["canAccessRequest"]>[0],
    requestId: FactoryRequestId,
    accessAction: "read_request" | "publish_preview",
    actionLabel: string,
  ) {
    const allowed = yield* projectRoles.canAccessRequest(actorId, requestId, accessAction).pipe(
      Effect.mapError(
        (error) =>
          new FactoryPreviewError({
            reason: "not_permitted",
            message: `Project access check failed: ${error.message}`,
          }),
      ),
    );
    if (!allowed) {
      return yield* new FactoryPreviewError({
        reason: "not_permitted",
        message: `Principal ${actorId} is not permitted to ${actionLabel} previews for request ${requestId}.`,
      });
    }
  });

  const requireOperate = Effect.fn("PreviewRpc.requireOperate")(function* (
    session: B2RpcSession,
    action: string,
  ) {
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      if (
        session.subject === MCP_CLIENT_SUBJECT ||
        !session.scopes.includes(AuthOrchestrationOperateScope)
      ) {
        return yield* new FactoryPreviewError({
          reason: "not_permitted",
          message: `Session is not permitted to ${action} previews.`,
        });
      }
      const principal = yield* resolvePrincipalOrFail(projectRoles.value, session, action);
      return Option.some({ projectRoles: projectRoles.value, principal });
    }
    if (identity.actorOf(session) === null) {
      return yield* new FactoryPreviewError({
        reason: "not_permitted",
        message: `Session is not permitted to ${action} previews.`,
      });
    }
    return Option.none();
  });

  const listByRequest: PreviewRpc["Service"]["listByRequest"] = Effect.fn(
    "PreviewRpc.listByRequest",
  )(function* (input, session, localViewer) {
    if (!canRead(session)) {
      return yield* new FactoryPreviewError({
        reason: "not_permitted",
        message: "Session lacks orchestration read scope for listing previews.",
      });
    }
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      const principal = yield* resolvePrincipalOrFail(projectRoles.value, session, "list");
      const authorize = requireRequestAccess(
        projectRoles.value,
        principal.actorId,
        input.requestId,
        "read_request",
        "list",
      );
      yield* authorize;
      const cards = yield* publisher.listByRequest(input.requestId, principal.actorId);
      yield* authorize;
      return { cards, ...(localViewer !== undefined && { localViewer }) };
    }
    const cards = yield* publisher.listByRequest(input.requestId);
    return { cards, ...(localViewer !== undefined && { localViewer }) };
  });

  const publish: PreviewRpc["Service"]["publish"] = Effect.fn("PreviewRpc.publish")(
    function* (input, session) {
      const auth = yield* requireOperate(session, "publish");
      const authorize = Option.isSome(auth)
        ? requireRequestAccess(
            auth.value.projectRoles,
            auth.value.principal.actorId,
            input.requestId,
            "publish_preview",
            "publish",
          )
        : Effect.void;
      yield* authorize;
      if ("verifiedCandidateId" in input) {
        if (Option.isNone(auth)) {
          return yield* new FactoryPreviewError({
            reason: "not_permitted",
            message: "Candidate previews require project authorization.",
          });
        }
        const card = yield* publishVerified(
          input,
          auth.value.projectRoles,
          auth.value.principal.actorId,
          authorize,
        );
        yield* authorize;
        return { card };
      }
      const card = yield* publisher.publish(input, {
        authorize,
        ...(input.targetKind !== "ios_simulator_build" && Option.isSome(auth)
          ? {
              candidateProof: {
                producerAttemptId: input.attemptId,
                viewerActorId: auth.value.principal.actorId,
              },
            }
          : {}),
      });
      yield* authorize;
      return { card };
    },
  );

  const reconcile: PreviewRpc["Service"]["reconcile"] = Effect.fn("PreviewRpc.reconcile")(
    function* (input, session) {
      const auth = yield* requireOperate(session, "reconcile");
      if (Option.isNone(auth)) return yield* publisher.reconcile(input.cardId);
      const authorize = (requestId: FactoryRequestId) =>
        requireRequestAccess(
          auth.value.projectRoles,
          auth.value.principal.actorId,
          requestId,
          "publish_preview",
          "reconcile",
        ).pipe(Effect.as(auth.value.principal.actorId));
      const result = yield* publisher.reconcile(input.cardId, authorize);
      yield* authorize(result.card.requestId);
      return result;
    },
  );

  const localhostPort = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig))?.port;
  const open = yield* makeBuildOpener;
  const openBuild: PreviewRpc["Service"]["openBuild"] = Effect.fn("PreviewRpc.openBuild")(
    function* (input, session, localViewer) {
      const auth = yield* requireOperate(session, "open");
      if (Option.isNone(auth))
        return yield* new FactoryPreviewError({
          reason: "not_permitted",
          message: "Project access required.",
        });
      const { projectRoles, principal } = auth.value;
      yield* requireRequestAccess(
        projectRoles,
        principal.actorId,
        input.requestId,
        "read_request",
        "open",
      );
      if (localViewer !== true) return localhostPort ? { localhostPort } : ("remote" as const);
      return yield* open(input, projectRoles, principal.actorId);
    },
  );
  return PreviewRpc.of({
    openBuild,
    listByRequest,
    publish,
    reconcile,
  });
});

export const layer: Layer.Layer<
  PreviewRpc,
  never,
  PreviewPublisherService | SteeringIdentity.SteeringIdentity
> = Layer.effect(PreviewRpc, make);

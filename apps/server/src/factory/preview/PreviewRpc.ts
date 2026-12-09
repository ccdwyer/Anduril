import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  FactoryPreviewError,
  type FactoryPreviewListByRequestInput,
  type FactoryPreviewListByRequestResult,
  type FactoryPreviewPublishResult,
  type FactoryPreviewReconcileInput,
  type FactoryPreviewReconcileResult,
  type PreviewPublishInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { B2RpcSession } from "../b2/ports/B2Gateways.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import { PreviewPublisherService } from "./PreviewPublisherService.ts";

/**
 * B2-9 / B2-10 WS RPC handlers for `FACTORY_PREVIEW_WS_METHODS` (`listByRequest`, `publish`,
 * `reconcile`). Wired into `B2RpcGateway` in Wave 2.
 */
export class PreviewRpc extends Context.Service<
  PreviewRpc,
  {
    readonly listByRequest: (
      input: FactoryPreviewListByRequestInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPreviewListByRequestResult, FactoryPreviewError>;
    readonly publish: (
      input: PreviewPublishInput,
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

  const requireOperate = (session: B2RpcSession, action: string) =>
    Effect.suspend(() =>
      identity.actorOf(session) === null
        ? Effect.fail(
            new FactoryPreviewError({
              reason: "not_permitted",
              message: `Session is not permitted to ${action} previews.`,
            }),
          )
        : Effect.void,
    );

  const listByRequest: PreviewRpc["Service"]["listByRequest"] = Effect.fn(
    "PreviewRpc.listByRequest",
  )(function* (input, session) {
    if (!canRead(session)) {
      return yield* new FactoryPreviewError({
        reason: "not_permitted",
        message: "Session lacks orchestration read scope for listing previews.",
      });
    }
    const cards = yield* publisher.listByRequest(input.requestId);
    return { cards };
  });

  const publish: PreviewRpc["Service"]["publish"] = Effect.fn("PreviewRpc.publish")(
    function* (input, session) {
      yield* requireOperate(session, "publish");
      const card = yield* publisher.publish(input);
      return { card };
    },
  );

  const reconcile: PreviewRpc["Service"]["reconcile"] = Effect.fn("PreviewRpc.reconcile")(
    function* (input, session) {
      yield* requireOperate(session, "reconcile");
      return yield* publisher.reconcile(input.cardId);
    },
  );

  return PreviewRpc.of({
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

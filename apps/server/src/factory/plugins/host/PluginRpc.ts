import {
  FactoryPluginError,
  type FactoryPluginsBindProjectInput,
  type FactoryPluginsBindProjectResult,
  type FactoryPluginsListInput,
  type FactoryPluginsListResult,
  type FactoryPluginsSetEnabledInput,
  type FactoryPluginsSetEnabledResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { B2RpcSession } from "../../b2/ports/B2Gateways.ts";
import { PluginHostPort, type PluginHostError } from "../../b2/ports/PluginHostPort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";

/**
 * § 3.7 WS RPC handler implementing `FACTORY_PLUGIN_WS_METHODS`:
 * - `factory.plugins.list`
 * - `factory.plugins.bindProject`
 * - `factory.plugins.setEnabled`
 */
export class PluginRpc extends Context.Service<
  PluginRpc,
  {
    readonly listPlugins: (
      input: FactoryPluginsListInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsListResult, FactoryPluginError>;
    readonly bindPluginProject: (
      input: FactoryPluginsBindProjectInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsBindProjectResult, FactoryPluginError>;
    readonly setPluginEnabled: (
      input: FactoryPluginsSetEnabledInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsSetEnabledResult, FactoryPluginError>;
  }
>()("t3/factory/plugins/host/PluginRpc") {}

const mapPluginError = (error: PluginHostError): FactoryPluginError =>
  new FactoryPluginError({
    reason: error.reason,
    message: error.message,
  });

const make = Effect.gen(function* () {
  const host = yield* PluginHostPort;
  const identity = yield* SteeringIdentity.SteeringIdentity;

  const requireOperator = (session: B2RpcSession) => {
    const actor = identity.actorOf(session);
    if (actor === null) {
      return Effect.fail(
        new FactoryPluginError({
          reason: "not_permitted",
          message: "Authenticated session is not permitted to modify plugin bindings.",
        }),
      );
    }
    return Effect.succeed(actor);
  };

  const listPlugins: PluginRpc["Service"]["listPlugins"] = Effect.fn("PluginRpc.listPlugins")(
    function* (input, _session) {
      const plugins = yield* host.listPlugins(
        input.kind === undefined ? undefined : { kind: input.kind },
      );
      const bindings = yield* host.listBindings(input.projectId);
      return {
        plugins: [...plugins],
        bindings: [...bindings],
      };
    },
    Effect.mapError(mapPluginError),
  );

  const bindPluginProject: PluginRpc["Service"]["bindPluginProject"] = Effect.fn(
    "PluginRpc.bindPluginProject",
  )(function* (input, session) {
    yield* requireOperator(session);
    const binding = yield* host
      .bindProject({
        projectId: input.projectId,
        pluginName: input.pluginName,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        config: input.config,
        ...(input.secretBindings === undefined ? {} : { secretBindings: input.secretBindings }),
      })
      .pipe(Effect.mapError(mapPluginError));
    return { binding };
  });

  const setPluginEnabled: PluginRpc["Service"]["setPluginEnabled"] = Effect.fn(
    "PluginRpc.setPluginEnabled",
  )(function* (input, session) {
    yield* requireOperator(session);
    const binding = yield* host
      .setEnabled(input.projectId, input.pluginName, input.enabled)
      .pipe(Effect.mapError(mapPluginError));
    return { binding };
  });

  return PluginRpc.of({
    listPlugins,
    bindPluginProject,
    setPluginEnabled,
  });
});

export const layer = Layer.effect(PluginRpc, make);

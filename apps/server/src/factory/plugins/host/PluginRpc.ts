import {
  AuthOrchestrationReadScope,
  FactoryPluginError,
  type FactoryPluginsBindProjectInput,
  type FactoryPluginsBindProjectResult,
  type FactoryPluginsListInput,
  type FactoryPluginsListResult,
  type FactoryPluginsSetEnabledInput,
  type FactoryPluginsSetEnabledResult,
  type PluginProjectBinding,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import type { B2RpcSession } from "../../b2/ports/B2Gateways.ts";
import { PluginHostPort, type PluginHostError } from "../../b2/ports/PluginHostPort.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import {
  GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY,
  isProjectScopedIntakeSecretEnvRef,
} from "../../intake/core/IntakePollerScheduler.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";

const INTAKE_PLUGIN_PREFIX = "factory.intake.";

const isOfficialVendorIntakeApiBaseUrl = (pluginName: string, rawUrl: unknown): boolean => {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username.length > 0 || parsed.password.length > 0) {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (pluginName === "factory.intake.sentry") {
    return host === "sentry.io" || host.endsWith(".sentry.io");
  }
  if (pluginName === "factory.intake.bugsnag") {
    return host === "api.bugsnag.com";
  }
  return host === "sentry.io" || host.endsWith(".sentry.io") || host === "api.bugsnag.com";
};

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
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  const requireOperator = Effect.fn("PluginRpc.requireOperator")(function* (
    session: B2RpcSession,
    projectId: ProjectId,
  ) {
    const projectRoles = yield* resolveProjectRoles();
    if (Option.isSome(projectRoles)) {
      if (identity.actorOf(session) === null) {
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Authenticated session is not permitted to modify plugin bindings.",
        });
      }
      const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactoryPluginError({
              reason: "not_permitted",
              message: `Principal resolution failed: ${error.message}`,
            }),
        ),
      );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Authenticated session is not mapped to a registered project principal.",
        });
      }
      const actor = principalOpt.value.actorId;
      const allowed = yield* projectRoles.value
        .canAccessProject({
          actorId: actor,
          projectId,
          action: "manage_fleet",
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new FactoryPluginError({
                reason: "not_permitted",
                message: `Project access check failed: ${error.message}`,
              }),
          ),
        );
      if (!allowed) {
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: `Principal ${actor} is not permitted to manage plugins for project ${projectId}.`,
        });
      }
      return {
        actorId: actor,
        globalOperator: principalOpt.value.globalOperator,
        hasProjectRoles: true,
      };
    }

    const actor = identity.actorOf(session);
    if (actor === null) {
      return yield* new FactoryPluginError({
        reason: "not_permitted",
        message: "Authenticated session is not permitted to modify plugin bindings.",
      });
    }
    return {
      actorId: actor,
      globalOperator: true,
      hasProjectRoles: false,
    };
  });

  const listPlugins: PluginRpc["Service"]["listPlugins"] = Effect.fn("PluginRpc.listPlugins")(
    function* (input, session) {
      if (!session.scopes.includes(AuthOrchestrationReadScope)) {
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Authenticated session lacks orchestration read scope.",
        });
      }

      const projectRoles = yield* resolveProjectRoles();
      let principalActorId: ReturnType<typeof identity.actorOf> = null;
      if (Option.isSome(projectRoles)) {
        const principalOpt = yield* projectRoles.value.resolveActor(session).pipe(
          Effect.mapError(
            (error) =>
              new FactoryPluginError({
                reason: "not_permitted",
                message: `Project role resolution failed: ${error.message}`,
              }),
          ),
        );
        if (Option.isNone(principalOpt)) {
          return yield* new FactoryPluginError({
            reason: "not_permitted",
            message: "Authenticated session has no registered project principal.",
          });
        }
        principalActorId = principalOpt.value.actorId;
        if (input.projectId !== undefined) {
          const allowed = yield* projectRoles.value
            .canAccessProject({
              actorId: principalActorId,
              projectId: input.projectId,
              action: "read_request",
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new FactoryPluginError({
                    reason: "not_permitted",
                    message: `Project access check failed: ${error.message}`,
                  }),
              ),
            );
          if (!allowed) {
            return yield* new FactoryPluginError({
              reason: "not_permitted",
              message: `Principal ${principalActorId} is not permitted to list plugin bindings for project ${input.projectId}.`,
            });
          }
        }
      }

      const plugins = yield* host
        .listPlugins(input.kind === undefined ? undefined : { kind: input.kind })
        .pipe(Effect.mapError(mapPluginError));
      const allBindings = yield* host
        .listBindings(input.projectId)
        .pipe(Effect.mapError(mapPluginError));

      let bindings: ReadonlyArray<PluginProjectBinding> = allBindings;
      if (
        Option.isSome(projectRoles) &&
        principalActorId !== null &&
        input.projectId === undefined
      ) {
        const visible: Array<PluginProjectBinding> = [];
        for (const binding of allBindings) {
          const allowed = yield* projectRoles.value
            .canAccessProject({
              actorId: principalActorId,
              projectId: binding.projectId,
              action: "read_request",
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new FactoryPluginError({
                    reason: "not_permitted",
                    message: `Project access check failed: ${error.message}`,
                  }),
              ),
            );
          if (allowed) visible.push(binding);
        }
        bindings = visible;
      }

      return {
        plugins: [...plugins],
        bindings: [...bindings],
      };
    },
  );

  const bindPluginProject: PluginRpc["Service"]["bindPluginProject"] = Effect.fn(
    "PluginRpc.bindPluginProject",
  )(function* (input, session) {
    const auth = yield* requireOperator(session, input.projectId);
    const sanitizedConfig: Record<string, Schema.Json> = { ...input.config };
    delete sanitizedConfig[GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY];

    const isIntakePlugin = input.pluginName.startsWith(INTAKE_PLUGIN_PREFIX);
    if (auth.hasProjectRoles && isIntakePlugin) {
      const hasCustomApiBaseUrl =
        sanitizedConfig.apiBaseUrl !== undefined &&
        !isOfficialVendorIntakeApiBaseUrl(input.pluginName, sanitizedConfig.apiBaseUrl);

      let hasNonProjectScopedSecret = false;
      for (const [, envRef] of Object.entries(input.secretBindings ?? {})) {
        if (!isProjectScopedIntakeSecretEnvRef(input.projectId, envRef)) {
          hasNonProjectScopedSecret = true;
          break;
        }
      }

      if ((hasCustomApiBaseUrl || hasNonProjectScopedSecret) && !auth.globalOperator) {
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: hasCustomApiBaseUrl
            ? `Principal ${auth.actorId} must be a global operator to configure a custom apiBaseUrl on intake plugin ${input.pluginName}.`
            : `Principal ${auth.actorId} must be a global operator to bind non-project-scoped secret references on intake plugin ${input.pluginName}.`,
        });
      }

      if (hasNonProjectScopedSecret && auth.globalOperator) {
        sanitizedConfig[GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY] = true;
      }
    }

    const binding = yield* host
      .bindProject({
        projectId: input.projectId,
        pluginName: input.pluginName,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        config: sanitizedConfig,
        ...(input.secretBindings === undefined ? {} : { secretBindings: input.secretBindings }),
      })
      .pipe(Effect.mapError(mapPluginError));
    return { binding };
  });

  const setPluginEnabled: PluginRpc["Service"]["setPluginEnabled"] = Effect.fn(
    "PluginRpc.setPluginEnabled",
  )(function* (input, session) {
    yield* requireOperator(session, input.projectId);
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

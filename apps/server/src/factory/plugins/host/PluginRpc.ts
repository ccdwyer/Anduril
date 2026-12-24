import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { projectCheckConflict } from "../../evidence/mobileCoverage.ts";
import { offeredScripts } from "../../execution/ProjectCheckSettings.ts";
// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 of a settings change for the audit log.
import * as NodeCrypto from "node:crypto";
import { mobileChecksEnabled } from "../../intake/manual/MobileVerifierReadiness.ts";
import { phoneSetupSuggestions } from "../verifiers/PhoneSetup.ts";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import {
  PROJECT_CHECKS,
  projectScripts,
  FACTORY_BUILDER_MODEL_PLUGIN,
  FACTORY_PRODUCTS_PLUGIN,
  FactoryBuilderModelConfig,
  FACTORY_NOTIFICATIONS_PLUGIN,
  FACTORY_REPOSITORY_PLUGIN,
  FactoryPluginError,
  type FactoryPluginsBindProjectInput,
  type FactoryPluginsBindProjectResult,
  type FactoryPluginsListInput,
  type FactoryPluginsListResult,
  FactoryPluginsSetModelPriceInput,
  type FactoryPluginsSetModelPriceResult,
  type FactoryPluginsSetBuildsInput,
  type FactoryFirstVersion,
  type FactoryFirstVersionInput,
  type FactorySaveFirstVersionInput,
  type FactorySaveFirstVersionResult,
  type FactoryPluginsSetBuildsResult,
  type FactoryPluginsSetEnabledInput,
  type FactoryPluginsSetEnabledResult,
  type PluginProjectBinding,
} from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as SqlClient from "effect/sql/SqlClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { B2RpcSession } from "../../verification/VerificationGateways.ts";
import { stopStaleBuilds } from "../../distributed/BuilderChoice.ts";
import { cancelQueuedBuilds, queuedBuildIds } from "../../distributed/JobStore.ts";
import { QueueClient } from "../../distributed/QueueClient.ts";
import {
  readBuildsPin,
  readBuildsState,
  recordBuildsCancellations,
  writeBuildsSwitch,
} from "../../execution/BuildsSwitch.ts";
import { PluginHostPort, type PluginHostError } from "./PluginHostPort.ts";
import * as FactoryOwnerCaller from "../../roles/FactoryOwnerCaller.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { builderModelChoices } from "../../execution/MemberProviders.ts";
import {
  lookupModelTariff,
  modelPricing,
  readModelPrices,
} from "../../execution/ProviderMeteredDispatcher.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import {
  checkRepositoryScope,
  firstVersionFolder,
  readRepositorySetup,
  validateRepository,
} from "../../intake/core/RepositorySetup.ts";
import { listFirstVersion, saveFirstVersion as saveFiles } from "../../intake/core/FirstVersion.ts";
import {
  GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY,
  formatProjectIntakeSecretEnvPrefix,
  isProjectScopedIntakeSecretEnvRef,
} from "../../intake/core/IntakePollerScheduler.ts";
import {
  recordPolicy,
  readNotificationSummary,
} from "../../notifications/WorkflowNotifications.ts";
import { readAlertChannel } from "../../notifications/OperatorAlerts.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import {
  projectVerifierSecretVariable,
  verifierSecretStatuses,
} from "../../verification/verifierSecrets.ts";

const INTAKE_PLUGIN_PREFIX = "factory.intake.";
const VERIFIER_OWNER_ONLY = "Only a project owner can change or turn off verifier settings.";

const describeVerifierChange = (
  before: PluginProjectBinding | undefined,
  after: PluginProjectBinding,
) => {
  const changes: Array<string> = [];
  if (!before || before.enabled !== after.enabled)
    changes.push(after.enabled ? "turned on" : "turned off");
  if (before) {
    const show = (value: unknown) => (value === undefined ? "none" : JSON.stringify(value));
    const keys = new Set([...Object.keys(before.config), ...Object.keys(after.config)]);
    for (const key of [...keys].sort()) {
      const [was, now] = [show(before.config[key]), show(after.config[key])];
      if (key !== GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY && was !== now)
        changes.push(`${key} ${was} → ${now}`);
    }
  }
  // Bindings name the variables that hold secrets, never their values.
  const names = new Set([
    ...Object.keys(before?.secretBindings ?? {}),
    ...Object.keys(after.secretBindings),
  ]);
  for (const name of [...names].sort()) {
    const [was, now] = [before?.secretBindings[name], after.secretBindings[name]];
    if (was !== now)
      changes.push(now ? `secret ${name} bound to ${now}` : `secret ${name} unbound`);
  }
  if (changes.length === 0) return null;
  // Binding settings are JSON values, so they serialize without throwing.
  const settings = (binding: PluginProjectBinding | undefined) => {
    if (!binding) return undefined;
    const { enabled, config, secretBindings } = binding;
    return { enabled, config, secretBindings };
  };
  return {
    summary: `${after.pluginName} for ${after.projectId}: ${changes.join("; ")}`.slice(0, 1000),
    payloadSha256: Sha256Hex.make(
      NodeCrypto.createHash("sha256")
        .update(JSON.stringify({ before: settings(before), after: settings(after) }))
        .digest("hex"),
    ),
  };
};

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Terminal setup changes a verifier's preset or its secret bindings, never both in one call, and
 * binds a secret only to the project's own variable for it.
 */
const terminalVerifierRefusal = (
  grant: "set_verifier" | "set_verifier_secrets",
  input: FactoryPluginsBindProjectInput,
  current: PluginProjectBinding | undefined,
) => {
  const before = current?.secretBindings ?? {};
  const after = input.secretBindings ?? {};
  if (grant === "set_verifier")
    return sameJson(before, after)
      ? null
      : "Saving a preset from the terminal keeps its secret bindings. Use `verifier secrets` to change them.";
  if (
    !current ||
    (input.enabled ?? true) !== current.enabled ||
    !sameJson(input.config, current.config)
  )
    return "Changing secret bindings from the terminal keeps the saved preset as it is.";
  for (const [name, variable] of Object.entries(after)) {
    const own = projectVerifierSecretVariable(input.projectId, name);
    if (before[name] !== variable && variable !== own)
      return `${name} can be bound only to this project's own variable, ${own}.`;
  }
  return null;
};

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
    readonly setModelPrice: (
      input: FactoryPluginsSetModelPriceInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsSetModelPriceResult, FactoryPluginError>;
    readonly setBuilds: (
      input: FactoryPluginsSetBuildsInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryPluginsSetBuildsResult, FactoryPluginError>;
    readonly firstVersion: (
      input: FactoryFirstVersionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactoryFirstVersion, FactoryPluginError>;
    readonly saveFirstVersion: (
      input: FactorySaveFirstVersionInput,
      session: B2RpcSession,
    ) => Effect.Effect<FactorySaveFirstVersionResult, FactoryPluginError>;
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

const isModelPriceInput = Schema.is(FactoryPluginsSetModelPriceInput);
const encodePriceChange = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isBuilderModelConfig = Schema.is(FactoryBuilderModelConfig);

const make = Effect.gen(function* () {
  const host = yield* PluginHostPort;
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);
  const constructedRegistry = yield* Effect.serviceOption(ProviderRegistry);
  const scope = yield* Effect.scope;
  const constructedQueue = yield* Effect.serviceOption(QueueClient);

  const offeredBuilder = Effect.fn("PluginRpc.offeredBuilder")(function* ({
    providerFamily,
    model,
    effort,
  }: FactoryBuilderModelConfig) {
    const registry = Option.orElse(
      yield* Effect.serviceOption(ProviderRegistry),
      () => constructedRegistry,
    );
    return Option.isNone(registry)
      ? effort === undefined
      : builderModelChoices(yield* registry.value.getProviders).some(
          (choice) =>
            choice.providerFamily === providerFamily &&
            choice.model === model &&
            (effort === undefined || choice.efforts?.some((level) => level.id === effort)),
        );
  });

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) => Option.orElse(opt, () => constructedProjectRoles)),
    );

  const requireOperator = Effect.fn("PluginRpc.requireOperator")(function* (
    session: B2RpcSession,
    projectId: ProjectId,
  ) {
    const projectRoles = yield* resolveProjectRoles();
    const owner = yield* FactoryOwnerCaller.current;
    if (owner) {
      if (
        owner.grant !== "bind_repository" &&
        owner.grant !== "set_verifier" &&
        owner.grant !== "set_verifier_secrets"
      )
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Factory setup from the terminal cannot change this connection.",
        });
      return {
        actorId: owner.actorId,
        globalOperator: false,
        projectOwner: true,
        hasProjectRoles: Option.isSome(projectRoles),
      };
    }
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
        projectOwner: principalOpt.value.rolesByProject[projectId]?.includes("owner") === true,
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
      projectOwner: false,
      hasProjectRoles: false,
    };
  });

  const listPlugins: PluginRpc["Service"]["listPlugins"] = Effect.fn("PluginRpc.listPlugins")(
    function* (input, session) {
      const owner = yield* FactoryOwnerCaller.current;
      if (!owner && !session.scopes.includes(AuthOrchestrationReadScope)) {
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Authenticated session lacks orchestration read scope.",
        });
      }

      const projectRoles = yield* resolveProjectRoles();
      const readPrincipal = Effect.gen(function* () {
        if (owner)
          return {
            actorId: owner.actorId,
            displayName: owner.actorId,
            globalOperator: false,
            rolesByProject: input.projectId ? { [input.projectId]: ["owner" as const] } : {},
          };
        if (Option.isNone(projectRoles)) return null;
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
        const principalActorId = principalOpt.value.actorId;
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
        return principalOpt.value;
      });
      const principal = yield* readPrincipal;
      const principalActorId = principal?.actorId ?? null;
      const repositoryOwner =
        input.projectId && principal?.rolesByProject[input.projectId]?.includes("owner");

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

      const repositorySetup =
        repositoryOwner && input.projectId && input.kind === "harness" && Option.isSome(sqlOpt)
          ? yield* readRepositorySetup(
              sqlOpt.value,
              input.projectId,
              bindings.find((item) => item.pluginName === FACTORY_REPOSITORY_PLUGIN),
            )
          : undefined;
      const available =
        repositorySetup && Option.isSome(sqlOpt)
          ? yield* offeredScripts(sqlOpt.value, repositorySetup.projectId)
          : undefined;
      const phoneSetup =
        repositoryOwner &&
        input.projectId &&
        input.kind === "verifier" &&
        input.phoneSetup &&
        session.scopes.includes(AuthOrchestrationOperateScope) &&
        (yield* mobileChecksEnabled(input.phoneSetup)) &&
        Option.isSome(sqlOpt)
          ? yield* phoneSetupSuggestions(sqlOpt.value, input.projectId, input.phoneSetup)
          : undefined;
      if ((repositorySetup || phoneSetup) && input.projectId) {
        // Git inspection can outlive the owner's membership or signed-in identity.
        const current = yield* readPrincipal;
        if (
          !current ||
          current.actorId !== principalActorId ||
          !current.rolesByProject[input.projectId]?.includes("owner")
        )
          return yield* new FactoryPluginError({
            reason: "not_permitted",
            message: "Project access changed. Refresh project access.",
          });
      }
      const summary =
        input.projectId &&
        input.kind === "action" &&
        Option.isSome(sqlOpt) &&
        plugins.some((plugin) => plugin.name === FACTORY_NOTIFICATIONS_PLUGIN)
          ? yield* Effect.all({
              summary: readNotificationSummary(sqlOpt.value, input.projectId),
              alertChannel: readAlertChannel(sqlOpt.value, input.projectId),
            }).pipe(
              Effect.map(({ summary, alertChannel }) => ({ ...summary, alertChannel })),
              Effect.tapError((cause) =>
                Effect.logWarning("Failed to read notification history", { cause }),
              ),
              Effect.mapError(
                () =>
                  new FactoryPluginError({
                    reason: "store",
                    message: "Cannot retrieve notification history.",
                  }),
              ),
            )
          : {};
      const secretsProject = input.kind === "verifier" ? input.projectId : undefined;
      return {
        ...summary,
        ...(repositorySetup ? { repositorySetup } : {}),
        ...available,
        ...(phoneSetup ? { phoneSetup } : {}),
        ...(input.projectId && input.kind === "intake"
          ? { intakeSecretPrefix: formatProjectIntakeSecretEnvPrefix(input.projectId) }
          : {}),
        ...(secretsProject
          ? {
              verifierSecrets: plugins.flatMap((plugin) =>
                verifierSecretStatuses(
                  secretsProject,
                  plugin.name,
                  plugin.secretNames,
                  bindings.find((item) => item.pluginName === plugin.name),
                ),
              ),
            }
          : {}),
        plugins: [...plugins],
        bindings: bindings.filter(
          (item) =>
            item.pluginName !== FACTORY_REPOSITORY_PLUGIN &&
            // Which model and provider account a project pays for is the owner's business.
            (item.pluginName !== FACTORY_BUILDER_MODEL_PLUGIN ||
              principal === null ||
              principal.rolesByProject[item.projectId]?.includes("owner") === true),
        ),
      };
    },
  );

  const isVerifierPlugin = (pluginName: string) =>
    host.listPlugins({ kind: "verifier" }).pipe(
      Effect.map((plugins) => plugins.some((plugin) => plugin.name === pluginName)),
      Effect.mapError(mapPluginError),
    );

  // Runs inside the write's transaction, so a change that cannot be recorded is not made.
  const auditVerifierChange = Effect.fn("PluginRpc.auditVerifierChange")(function* (
    actorId: string,
    before: PluginProjectBinding | undefined,
    after: PluginProjectBinding,
  ) {
    const change = describeVerifierChange(before, after);
    const auditLog = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (!change || Option.isNone(auditLog)) return;
    yield* auditLog.value
      .append({
        actorId: SteeringAuthorId.make(actorId),
        projectId: after.projectId,
        category: "command",
        entityId: `${after.projectId}:${after.pluginName}`,
        ...change,
        createdAtMs: after.updatedAtMs,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to record the settings change", { cause }),
        ),
        Effect.mapError(
          () =>
            new FactoryPluginError({
              reason: "store",
              message: "Cannot record the settings change.",
            }),
        ),
      );
  });

  const bindPluginProject: PluginRpc["Service"]["bindPluginProject"] = Effect.fn(
    "PluginRpc.bindPluginProject",
  )(function* (input, session) {
    const auth = yield* requireOperator(session, input.projectId);
    const owner = yield* FactoryOwnerCaller.current;
    if (
      owner &&
      !(owner.grant === "bind_repository"
        ? input.pluginName === FACTORY_REPOSITORY_PLUGIN
        : yield* isVerifierPlugin(input.pluginName))
    )
      return yield* new FactoryPluginError({
        reason: "not_permitted",
        message: `Factory setup from the terminal cannot change ${input.pluginName} this way.`,
      });
    const checks = input.pluginName === PROJECT_CHECKS;
    if (
      (checks || input.pluginName === FACTORY_PRODUCTS_PLUGIN) &&
      session.subject === MCP_CLIENT_SUBJECT
    )
      return yield* new FactoryPluginError({
        reason: "not_permitted",
        message: "A project owner must choose the project type and commands in project setup.",
      });
    if (checks) {
      if (!auth.projectOwner || Option.isNone(sqlOpt) || input.expectedUpdatedAtMs === undefined)
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Only a project owner can choose project checks.",
        });
    }
    const offered =
      checks && Option.isSome(sqlOpt)
        ? yield* offeredScripts(sqlOpt.value, input.projectId)
        : undefined;
    if (input.pluginName === FACTORY_REPOSITORY_PLUGIN) {
      if (!auth.projectOwner || Option.isNone(sqlOpt))
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "A project owner must confirm the repository.",
        });
      if (input.expectedUpdatedAtMs === undefined || input.enabled === false)
        return yield* new FactoryPluginError({
          reason: "invalid_config",
          message: "Refresh repository setup before confirming.",
        });
      yield* checkRepositoryScope(sqlOpt.value, input.projectId, input.config);
      yield* validateRepository(input.config);
    }
    if (
      input.pluginName === FACTORY_BUILDER_MODEL_PLUGIN &&
      (!auth.projectOwner || input.expectedUpdatedAtMs === undefined || input.enabled === false)
    )
      return yield* new FactoryPluginError({
        reason: "not_permitted",
        message: "A project owner chooses the default model. Refresh project setup and try again.",
      });
    if (input.pluginName === FACTORY_BUILDER_MODEL_PLUGIN) {
      const config = isBuilderModelConfig(input.config) ? input.config : null;
      const prices =
        config && Option.isSome(sqlOpt)
          ? yield* readModelPrices(sqlOpt.value, config).pipe(Effect.orElseSucceed(() => null))
          : [];
      // Every build refuses a model with no price, so a stale or hand-made choice is not saved.
      if (
        !config ||
        !prices ||
        !modelPricing(config.providerFamily, config.model, prices).tariff ||
        !(yield* offeredBuilder(config))
      )
        return yield* new FactoryPluginError({
          reason: "invalid_config",
          message: "Choose one of the models offered in project setup.",
        });
    }
    const sanitizedConfig: Record<string, Schema.Json> = { ...input.config };
    delete sanitizedConfig[GLOBAL_SECRET_REF_APPROVED_CONFIG_KEY];

    const isIntakePlugin =
      input.pluginName.startsWith(INTAKE_PLUGIN_PREFIX) ||
      (auth.hasProjectRoles &&
        (yield* host.listPlugins({ kind: "intake" }).pipe(Effect.mapError(mapPluginError))).some(
          (plugin) => plugin.name === input.pluginName,
        ));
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

    const isVerifier = yield* isVerifierPlugin(input.pluginName);
    const isNotification = input.pluginName === FACTORY_NOTIFICATIONS_PLUGIN;
    if (
      isNotification &&
      (!auth.hasProjectRoles || Option.isNone(sqlOpt) || input.expectedUpdatedAtMs === undefined)
    ) {
      return yield* new FactoryPluginError({
        reason: "not_permitted",
        message: "Notification rules require an authorized, versioned project update.",
      });
    }
    const write = Effect.gen(function* () {
      const current = Option.getOrUndefined(
        yield* host
          .getBinding(input.projectId, input.pluginName)
          .pipe(Effect.mapError(mapPluginError)),
      );
      if (
        input.expectedUpdatedAtMs !== undefined &&
        input.expectedUpdatedAtMs !== (current?.updatedAtMs ?? null)
      ) {
        return yield* new FactoryPluginError({
          reason: "invalid_config",
          message: "This connection changed. Reload before saving.",
        });
      }
      if (owner?.grant === "set_verifier" || owner?.grant === "set_verifier_secrets") {
        const refusal = terminalVerifierRefusal(owner.grant, input, current);
        if (refusal)
          return yield* new FactoryPluginError({ reason: "not_permitted", message: refusal });
      }
      if (input.pluginName === FACTORY_PRODUCTS_PLUGIN) {
        const latest = yield* requireOperator(session, input.projectId);
        if (
          !latest.projectOwner ||
          latest.actorId !== auth.actorId ||
          input.expectedUpdatedAtMs === undefined ||
          input.enabled === false ||
          Option.isNone(sqlOpt)
        )
          return yield* new FactoryPluginError({
            reason: "not_permitted",
            message:
              "Only a project owner can choose what this project makes. Refresh and try again.",
          });
        if (input.config.choice === "other") {
          const conflict = yield* projectCheckConflict(sqlOpt.value, input.projectId).pipe(
            Effect.catchTags({
              SqlError: () =>
                Effect.fail(
                  new FactoryPluginError({
                    reason: "store",
                    message: "Could not read phone verification settings.",
                  }),
                ),
            }),
          );
          if (conflict)
            return yield* new FactoryPluginError({ reason: "invalid_config", message: conflict });
          if (input.config.acknowledgeNoAppCheck !== true)
            return yield* new FactoryPluginError({
              reason: "invalid_config",
              message: "Confirm that there will be no app check before saving this choice.",
            });
        }
      }
      if (
        offered &&
        input.enabled !== false &&
        projectScripts.some(
          (name) =>
            input.config[name] === true &&
            !(current?.enabled && current.config[name] === true) &&
            !offered.projectScripts.includes(name),
        )
      )
        return yield* new FactoryPluginError({
          reason: "invalid_config",
          message: "The project scripts or npm lockfile changed. Refresh project setup.",
        });
      if (checks && !(yield* requireOperator(session, input.projectId)).projectOwner)
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Only a project owner can choose project checks.",
        });
      if (input.pluginName === FACTORY_REPOSITORY_PLUGIN && Option.isSome(sqlOpt)) {
        // The owner or project may have changed while Git was inspecting the checkout.
        const latest = yield* requireOperator(session, input.projectId);
        if (!latest.projectOwner || latest.actorId !== auth.actorId)
          return yield* new FactoryPluginError({
            reason: "not_permitted",
            message: "A project owner must confirm the repository.",
          });
        yield* checkRepositoryScope(sqlOpt.value, input.projectId, input.config);
      }
      if (isVerifier && auth.hasProjectRoles && !auth.projectOwner)
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: VERIFIER_OWNER_ONLY,
        });
      const binding = yield* host
        .bindProject({
          updatedAtMs: Math.max(yield* Clock.currentTimeMillis, (current?.updatedAtMs ?? -1) + 1),
          projectId: input.projectId,
          pluginName: input.pluginName,
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          config: sanitizedConfig,
          ...(input.secretBindings === undefined ? {} : { secretBindings: input.secretBindings }),
        })
        .pipe(Effect.mapError(mapPluginError));
      if (checks && Option.isSome(sqlOpt)) {
        const sql = sqlOpt.value;
        for (const name of projectScripts) {
          if (binding.enabled && binding.config[name] === true) continue;
          yield* Effect.gen(function* () {
            yield* sql`DELETE FROM factory_project_checks WHERE script=${name} AND status='pending'
              AND candidate_id IN (SELECT candidate_id FROM factory_candidate_manifests WHERE project_id=${input.projectId})`;
            yield* sql`UPDATE factory_project_checks SET status='cancelled' WHERE script=${name} AND status IN ('running','restarted')
              AND candidate_id IN (SELECT candidate_id FROM factory_candidate_manifests WHERE project_id=${input.projectId})`;
          }).pipe(
            Effect.catchTags({
              SqlError: () =>
                Effect.fail(
                  new FactoryPluginError({
                    reason: "store",
                    message: "Could not stop project checks.",
                  }),
                ),
            }),
          );
        }
      }
      if (
        checks ||
        isVerifier ||
        input.pluginName === FACTORY_REPOSITORY_PLUGIN ||
        input.pluginName === FACTORY_PRODUCTS_PLUGIN ||
        input.pluginName === FACTORY_BUILDER_MODEL_PLUGIN
      )
        yield* auditVerifierChange(auth.actorId, current, binding);
      if (input.pluginName === FACTORY_BUILDER_MODEL_PLUGIN && Option.isSome(sqlOpt)) {
        const queue = Option.orElse(
          yield* Effect.serviceOption(QueueClient),
          () => constructedQueue,
        );
        yield* stopStaleBuilds(
          sqlOpt.value,
          Option.getOrElse(queue, () => sqlOpt.value),
          input.projectId,
        ).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not stop builds waiting for the old model", { cause }),
          ),
          Effect.mapError(
            () =>
              new FactoryPluginError({
                reason: "store",
                message: "Could not stop builds waiting for the old model. Try again.",
              }),
          ),
        );
      }
      if (isNotification && Option.isSome(sqlOpt))
        yield* recordPolicy(sqlOpt.value, binding, auth.actorId).pipe(
          Effect.catchTags({
            SqlError: () =>
              Effect.fail(
                new FactoryPluginError({
                  reason: "store",
                  message: "Cannot record notification policy.",
                }),
              ),
          }),
        );
      return { binding };
    });
    return yield* Option.isSome(sqlOpt)
      ? sqlOpt.value.withTransaction(write).pipe(
          Effect.catchTags({
            SqlError: () =>
              Effect.fail(
                new FactoryPluginError({
                  reason: "store",
                  message: "Cannot commit the connection update.",
                }),
              ),
          }),
        )
      : write;
  });

  const setPluginEnabled: PluginRpc["Service"]["setPluginEnabled"] = Effect.fn(
    "PluginRpc.setPluginEnabled",
  )(function* (input, session) {
    if (yield* FactoryOwnerCaller.current)
      return yield* new FactoryPluginError({
        reason: "not_permitted",
        message: "Factory setup from the terminal saves a whole preset instead.",
      });
    const auth = yield* requireOperator(session, input.projectId);
    if (input.pluginName === PROJECT_CHECKS || input.pluginName === FACTORY_REPOSITORY_PLUGIN)
      return yield* new FactoryPluginError({
        reason: "invalid_config",
        message: "Confirm the complete repository configuration.",
      });
    if (input.pluginName === FACTORY_BUILDER_MODEL_PLUGIN)
      return yield* new FactoryPluginError({
        reason: "invalid_config",
        message: "Choose a default model instead.",
      });
    if (input.pluginName === FACTORY_PRODUCTS_PLUGIN)
      return yield* new FactoryPluginError({
        reason: "invalid_config",
        message: "Choose what this project makes instead.",
      });
    if (input.pluginName === FACTORY_NOTIFICATIONS_PLUGIN)
      return yield* new FactoryPluginError({
        reason: "invalid_config",
        message: "Save the complete notification policy to change its status.",
      });
    const isVerifier = yield* isVerifierPlugin(input.pluginName);
    const write = Effect.gen(function* () {
      const before = isVerifier
        ? Option.getOrUndefined(
            yield* host
              .getBinding(input.projectId, input.pluginName)
              .pipe(Effect.mapError(mapPluginError)),
          )
        : undefined;
      if (before && auth.hasProjectRoles && !auth.projectOwner)
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: VERIFIER_OWNER_ONLY,
        });
      const binding = yield* host
        .setEnabled(input.projectId, input.pluginName, input.enabled)
        .pipe(Effect.mapError(mapPluginError));
      if (isVerifier) yield* auditVerifierChange(auth.actorId, before, binding);
      return { binding };
    });
    return yield* Option.isSome(sqlOpt)
      ? sqlOpt.value.withTransaction(write).pipe(
          Effect.catchTags({
            SqlError: () =>
              Effect.fail(
                new FactoryPluginError({
                  reason: "store",
                  message: "Cannot commit the connection update.",
                }),
              ),
          }),
        )
      : write;
  });

  const setModelPrice: PluginRpc["Service"]["setModelPrice"] = Effect.fn("PluginRpc.setModelPrice")(
    function* (input, session) {
      if (
        (yield* FactoryOwnerCaller.current) ||
        !session.scopes.includes(AuthEnvironmentMaintainScope) ||
        Option.isNone(sqlOpt)
      )
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Only a server administrator can change model prices.",
        });
      const sql = sqlOpt.value;
      const audit = Option.orElse(
        yield* Effect.serviceOption(AuditLogPort),
        () => constructedAuditLog,
      );
      const failed = new FactoryPluginError({
        reason: "store",
        message: "Could not save and record the price.",
      });
      if (Option.isNone(audit)) return yield* failed;
      const { model, providerFamily, price, overrideBuiltIn, expectedUpdatedAtMs } = input;
      if (price && !(yield* offeredBuilder(input)))
        return yield* new FactoryPluginError({
          reason: "invalid_config",
          message: "Choose a model currently offered in project setup.",
        });
      const builtIn = lookupModelTariff(providerFamily, model);
      if (
        !isModelPriceInput(input) ||
        (price &&
          (price.cachedInputUsdPer1M > price.inputUsdPer1M || overrideBuiltIn !== !!builtIn))
      )
        return yield* new FactoryPluginError({
          reason: "invalid_config",
          message: "Check the rates and confirm any replacement of a built-in price.",
        });
      const actorId = SteeringAuthorId.make(identity.actorOf(session) ?? session.subject);
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [before] = yield* readModelPrices(sql, input);
            if ((before?.updated_at_ms ?? null) !== expectedUpdatedAtMs || (!before && !price))
              return yield* new FactoryPluginError({
                reason: "invalid_config",
                message: "The price changed. Refresh and try again.",
              });
            const now = Math.max(yield* Clock.currentTimeMillis, (expectedUpdatedAtMs ?? -1) + 1);
            if (!price)
              yield* sql`DELETE FROM factory_model_prices WHERE provider=${providerFamily} AND model=${model}`;
            else
              yield* sql`INSERT OR REPLACE INTO factory_model_prices
        (provider,model,input,cached,output,override_builtin,updated_at_ms) VALUES
        (${providerFamily},${model},${price.inputUsdPer1M},${price.cachedInputUsdPer1M},${price.outputUsdPer1M},${overrideBuiltIn ? 1 : 0},${now})`;
            yield* audit.value
              .append({
                actorId,
                projectId: null,
                category: "command",
                entityId: `server:price:${providerFamily}:${model}`,
                summary: price
                  ? `${overrideBuiltIn ? "Overrode" : "Set"} ${providerFamily} ${model} USD per million tokens (input ${price.inputUsdPer1M}, cached ${price.cachedInputUsdPer1M}, output ${price.outputUsdPer1M})`
                  : `Removed administrator price for ${providerFamily} ${model}`,
                payloadSha256: Sha256Hex.make(
                  NodeCrypto.createHash("sha256")
                    .update(encodePriceChange({ before, input }))
                    .digest("hex"),
                ),
                createdAtMs: now,
              })
              .pipe(Effect.mapError(() => failed));
            return { saved: true };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: () => Effect.fail(failed) }));
    },
  );

  const auditBuilds = Effect.fn("PluginRpc.auditBuilds")(function* (input: {
    readonly actorId: string;
    readonly projectId: ProjectId | null;
    readonly entityId: string;
    readonly summary: string;
    readonly before: boolean | null;
    readonly after: boolean;
    readonly atMs: number;
  }) {
    const auditLog = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isNone(auditLog)) return;
    yield* auditLog.value
      .append({
        actorId: SteeringAuthorId.make(input.actorId),
        projectId: input.projectId,
        category: "command",
        entityId: input.entityId,
        summary: input.summary,
        payloadSha256: Sha256Hex.make(
          NodeCrypto.createHash("sha256")
            .update(`builds ${input.entityId}: ${input.before} -> ${input.after}`)
            .digest("hex"),
        ),
        createdAtMs: input.atMs,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to record the builds change", { cause }),
        ),
        Effect.mapError(
          () => new FactoryPluginError({ reason: "store", message: "Cannot record the change." }),
        ),
      );
  });

  // Builds need the server administrator's permission and the project owner's switch. Neither lives
  // in the plugin bindings, so no generic plugin write can turn builds on.
  const setBuilds: PluginRpc["Service"]["setBuilds"] = Effect.fn("PluginRpc.setBuilds")(
    function* (input, session) {
      if ((yield* FactoryOwnerCaller.current) || Option.isNone(sqlOpt))
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Builds are switched in project setup.",
        });
      const sql = sqlOpt.value;
      const pin = yield* readBuildsPin;
      if (pin !== "unset")
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message:
            pin === "unreadable"
              ? "The server's builds setting could not be read, so builds stay off. Check the server's configuration."
              : "The server setting ANDURIL_FACTORY_EXECUTION_ENABLED decides builds for every project on this server.",
        });
      const admin = session.scopes.includes(AuthEnvironmentMaintainScope);
      const wantsServer = input.scope === "server" || input.allowServer === true;
      if (wantsServer && !admin)
        return yield* new FactoryPluginError({
          reason: "not_permitted",
          message: "Only a server administrator can allow builds on this server.",
        });
      let actorId: string;
      if (input.scope === "project") {
        const auth = yield* requireOperator(session, input.projectId);
        if (!auth.projectOwner)
          return yield* new FactoryPluginError({
            reason: "not_permitted",
            message: "Only a project owner switches builds for this project.",
          });
        actorId = auth.actorId;
      } else {
        actorId = identity.actorOf(session) ?? session.subject;
      }
      const stale = new FactoryPluginError({
        reason: "invalid_config",
        message: "Someone changed this switch first. Refresh project setup and try again.",
      });
      const queue = Option.getOrElse(
        Option.orElse(yield* Effect.serviceOption(QueueClient), () => constructedQueue),
        () => sql,
      );
      // The saved off switch is the durable instruction to drain its queue. A late
      // snapshot must never cancel work submitted after another save turned builds on.
      const drain = Effect.fn("PluginRpc.drainWaitingBuilds")(
        function* (server: boolean, version: number | null) {
          const ids = yield* queuedBuildIds(server ? null : input.projectId);
          const state = yield* readBuildsState(sql, input.projectId);
          const current = server ? state.server : state.project;
          if (current?.enabled || (current?.updatedAtMs ?? null) !== version) return;
          yield* recordBuildsCancellations(
            sql,
            ids,
            server ? "server_not_allowed" : "project_off",
            yield* Clock.currentTimeMillis,
          );
          if (ids.length) yield* cancelQueuedBuilds(ids);
        },
        Effect.provideService(SqlClient.SqlClient, queue),
        Effect.timeout("2 seconds"),
      );
      const enablingServer = input.scope === "server" ? input.allowed : input.allowServer;
      if (enablingServer || (input.scope === "project" && input.enabled)) {
        yield* Effect.gen(function* () {
          const state = yield* readBuildsState(sql, input.projectId);
          if (enablingServer && !state.server?.enabled)
            yield* drain(true, state.server?.updatedAtMs ?? null);
          else if (input.scope === "project" && input.enabled && !state.project?.enabled)
            yield* drain(false, state.project?.updatedAtMs ?? null);
        }).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not clear waiting builds", { cause }),
          ),
          Effect.mapError(
            () =>
              new FactoryPluginError({
                reason: "store",
                message: "Builds are still off. Check the job queue connection and try again.",
              }),
          ),
        );
      }
      const write = Effect.gen(function* () {
        let cleanup;
        const before = yield* readBuildsState(sql, input.projectId);
        const nowMs = yield* Clock.currentTimeMillis;
        if (wantsServer) {
          const allowed = input.scope === "server" ? input.allowed : true;
          const expected =
            input.scope === "server"
              ? input.expectedUpdatedAtMs
              : (input.expectedServerUpdatedAtMs ?? null);
          const saved = yield* writeBuildsSwitch(sql, {
            scope: { server: true },
            enabled: allowed,
            expectedUpdatedAtMs: expected,
            actorId,
            nowMs,
          });
          if (!saved) return yield* stale;
          if (!allowed) cleanup = drain(true, saved.updatedAtMs);
          if (before.server?.enabled !== allowed)
            yield* auditBuilds({
              actorId,
              projectId: null,
              entityId: "server:builds",
              summary: allowed
                ? "Builds allowed on this server"
                : "Builds no longer allowed on this server",
              before: before.server?.enabled ?? null,
              after: allowed,
              atMs: saved.updatedAtMs,
            });
        }
        if (input.scope === "project") {
          const saved = yield* writeBuildsSwitch(sql, {
            scope: { projectId: input.projectId },
            enabled: input.enabled,
            expectedUpdatedAtMs: input.expectedUpdatedAtMs,
            actorId,
            nowMs,
          });
          if (!saved) return yield* stale;
          if (!input.enabled) cleanup = drain(false, saved.updatedAtMs);
          if (before.project?.enabled !== input.enabled)
            yield* auditBuilds({
              actorId,
              projectId: input.projectId,
              entityId: `${input.projectId}:builds`,
              summary: `Builds for ${input.projectId}: ${input.enabled ? "turned on" : "turned off"}`,
              before: before.project?.enabled ?? null,
              after: input.enabled,
              atMs: saved.updatedAtMs,
            });
        }
        const after = yield* readBuildsState(sql, input.projectId);
        return {
          cleanup,
          serverAllowed: after.server?.enabled === true,
          enabled: after.project?.enabled === true,
        };
      });
      const result = yield* sql.withTransaction(write).pipe(
        Effect.catchTags({
          SqlError: () =>
            Effect.fail(
              new FactoryPluginError({
                reason: "store",
                message: "Cannot save the builds switch.",
              }),
            ),
        }),
      );
      if (result.cleanup)
        yield* result.cleanup.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to cancel waiting builds", { cause }),
          ),
          Effect.forkIn(scope, { startImmediately: true }),
        );
      return { serverAllowed: result.serverAllowed, enabled: result.enabled };
    },
  );

  /** The project's own folder, for its owner. Saving needs the right to change source control too. */
  const ownedFolder = Effect.fn("PluginRpc.ownedFolder")(function* (
    session: B2RpcSession,
    projectId: ProjectId,
  ) {
    if ((yield* FactoryOwnerCaller.current) || Option.isNone(sqlOpt))
      return yield* new FactoryPluginError({
        reason: "not_permitted",
        message: "Save the first version in project setup.",
      });
    const auth = yield* requireOperator(session, projectId);
    if (!auth.projectOwner || !session.scopes.includes(AuthSourceControlWriteScope))
      return yield* new FactoryPluginError({
        reason: "not_permitted",
        message: "Only a project owner who may change source control saves the first version.",
      });
    return { actorId: auth.actorId, folder: yield* firstVersionFolder(sqlOpt.value, projectId) };
  });
  const readFiles = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({
      try: work,
      catch: (cause) =>
        new FactoryPluginError({
          reason: "store",
          message: cause instanceof Error ? cause.message : "Could not read this folder.",
        }),
    });
  // One at a time: each reads and searches up to 200 MB. The folder and the person's rights are
  // looked up after the wait, because both can change during it.
  const reading = yield* Semaphore.make(1);
  const firstVersion: PluginRpc["Service"]["firstVersion"] = Effect.fn("PluginRpc.firstVersion")(
    function* (input, session) {
      const listing = yield* reading.withPermits(1)(
        ownedFolder(session, input.projectId).pipe(
          Effect.flatMap(({ folder }) =>
            Effect.uninterruptible(readFiles(() => listFirstVersion(folder))),
          ),
        ),
      );
      return (
        listing ??
        (yield* new FactoryPluginError({
          reason: "invalid_config",
          message: "This folder already has a first version.",
        }))
      );
    },
  );
  const saveFirstVersion: PluginRpc["Service"]["saveFirstVersion"] = Effect.fn(
    "PluginRpc.saveFirstVersion",
  )(function* (input, session) {
    // Stopping halfway through would skip the clean-up, so a closed page does not end a save.
    const { actorId, result } = yield* reading.withPermits(1)(
      ownedFolder(session, input.projectId).pipe(
        Effect.flatMap(({ actorId, folder }) =>
          Effect.uninterruptible(readFiles(() => saveFiles(folder, input))).pipe(
            Effect.map((result) => ({ actorId, result })),
          ),
        ),
      ),
    );
    const auditLog = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (result.status === "saved" && Option.isSome(auditLog))
      yield* auditLog.value
        .append({
          actorId: SteeringAuthorId.make(actorId),
          projectId: input.projectId,
          category: "command",
          entityId: `${input.projectId}:first-version`,
          summary: `Saved a first version with ${input.paths.length} ${input.paths.length === 1 ? "file" : "files"}`,
          payloadSha256: input.fingerprint,
          createdAtMs: yield* Clock.currentTimeMillis,
        })
        .pipe(
          // The files are saved by now, and Git's own history names the person.
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to record the first version", { cause }),
          ),
        );
    return result;
  });

  return PluginRpc.of({
    listPlugins,
    bindPluginProject,
    setPluginEnabled,
    setModelPrice,
    setBuilds,
    firstVersion,
    saveFirstVersion,
  });
});

export const layer = Layer.effect(PluginRpc, make);

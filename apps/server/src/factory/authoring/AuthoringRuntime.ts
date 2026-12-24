import { REVIEW_NODE_ID, starterReview } from "@t3tools/shared/factoryWorkflowProposals";
import { canonicalDefinitionSha256 } from "./registry/CanonicalSerializer.ts";
import { FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { buildsOffMessage, readBuildsPin } from "../execution/BuildsSwitch.ts";
import * as AuthoringAccessGuard from "./acl/AuthoringAccessGuard.ts";
import * as AuthoringRpc from "./acl/AuthoringRpc.ts";
import * as DraftStore from "./drafts/DraftStore.ts";
import * as AuthoringHttpHandler from "./export/AuthoringHttpHandler.ts";
import * as PublishController from "./registry/PublishController.ts";
import * as TrustedActionRegistry from "./registry/TrustedActionRegistry.ts";
import * as WorkflowDefinitionStore from "./registry/WorkflowDefinitionStore.ts";
import * as DryRunSandbox from "./sandbox/DryRunSandbox.ts";
import { PromptTemplateResolverPort } from "../steering/templates/promptTemplates.ts";
import * as PromptTemplateResolverLive from "./templates/PromptTemplateResolverLive.ts";
import * as PromptTemplateStore from "./templates/PromptTemplateStore.ts";
import * as WorkflowValidator from "./validator/WorkflowValidator.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import * as C2Runtime from "../intake/IntakeRuntime.ts";
import { WorkflowCompositionPort } from "../workflows/WorkflowCompositionPort.ts";
import { WorkflowExecutionBridge } from "../workflows/WorkflowStarterPort.ts";
import { WorkflowDefinitionStorePort } from "./registry/WorkflowDefinitionStorePort.ts";
import { TrustedActionRegistryPort } from "./registry/TrustedActionRegistryPort.ts";
import { StepFailed } from "../interpreter/ControlFlowExecutor.ts";
import { WorkflowInterpreterPort } from "../interpreter/WorkflowInterpreterPort.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../org/policies/OrgRolePolicyPort.ts";
import { QueueClient } from "../distributed/QueueClient.ts";
import { holdPausedCheck, pauseWhenNotRun } from "../distributed/CheckRerun.ts";
import { makeRemoteCheckHandler } from "../distributed/RemoteCheck.ts";
import { withTestQuarantine } from "../fleet/checks/TestQuarantine.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import {
  hasTrustedActionAccess,
  resolveTrustedActionWorkspace,
} from "../execution/ProjectWorkspaceBinding.ts";
import { FactoryTrustedScriptExecutor } from "../execution/FactoryTrustedScriptExecutor.ts";
import { executionDefaults } from "../execution/MemberProviders.ts";
import { ProviderMeteredDispatcher } from "../execution/ProviderMeteredDispatcher.ts";
import { WorktreeSessionCoordinator } from "../execution/WorktreeSessionCoordinator.ts";
import { CanaryVersionOverridePort } from "../improvement/canary/CanaryVersionOverridePort.ts";
import * as FactoryWorkflowInterpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";

export interface DRuntimeOptions {
  /** Workspace root used by `TrustedActionRegistry` for on-disk SHA-256 verification (`R2-S3-04`). Defaults to `process.cwd()`. */
  readonly workspaceDir?: string;
  readonly trustedActionRegistry?: TrustedActionRegistry.TrustedActionRegistryOptions;
  readonly draftStore?: DraftStore.DraftStoreOptions;
  readonly workflowDefinitionStore?: WorkflowDefinitionStore.WorkflowDefinitionStoreOptions;
  readonly promptTemplateStore?: PromptTemplateStore.PromptTemplateStoreOptions;
  readonly interpreterHooks?: FactoryWorkflowInterpreter.DeclarativeInterpreterHooks;
  readonly workflowComposition?: Layer.Layer<WorkflowCompositionPort, never, SqlClient.SqlClient>;
}

/**
 * Thin Milestone D target-store layer (`DraftStore`, `WorkflowDefinitionStore`, `PromptTemplateStore`)
 * with zero dependency on `FRuntime`, ready for `runtimeLayer.ts` to mount ahead of `FRuntime` so
 * `CanaryController` and `ImprovementRpc` can enforce `requireTargetStore: true` (`R2-S4-15`).
 */
export const layerTargetStores = Layer.mergeAll(
  DraftStore.layer,
  WorkflowDefinitionStore.layer.pipe(Layer.provide(DraftStore.layer)),
  PromptTemplateStore.layer,
);

/**
 * Composes live SQLite-backed Milestone D authoring, template, validator, sandbox, interpreter,
 * and WS/HTTP gateway layers; reuses ambient C1/B1/C2 services or falls back to shared SQLite layers.
 */
export const layerWith = (options: DRuntimeOptions = {}) => {
  const layerProjectRoles: Layer.Layer<ProjectRolePort, never, SqlClient.SqlClient> = Layer.unwrap(
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(ProjectRolePort, opt.value) : ProjectRoleStore.layer,
      ),
    ),
  );

  const layerSteeringIdentity = Layer.unwrap(
    Effect.gen(function* () {
      const existing = yield* Effect.serviceOption(SteeringIdentity.SteeringIdentity);
      if (Option.isSome(existing)) {
        return Layer.succeed(SteeringIdentity.SteeringIdentity, existing.value);
      }
      const roleStoreOpt = yield* Effect.serviceOption(ProjectRoleStore.ProjectRoleStore);
      const rolePortOpt = yield* Effect.serviceOption(ProjectRolePort);
      if (Option.isSome(roleStoreOpt) && Option.isSome(rolePortOpt)) {
        return ProjectRoleStore.steeringIdentityLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProjectRoleStore.ProjectRoleStore, roleStoreOpt.value),
              Layer.succeed(ProjectRolePort, rolePortOpt.value),
            ),
          ),
        );
      }
      return SteeringIdentity.layer;
    }),
  );

  const layerSteeringCoordinator = SteeringCoordinatorAdapter.layer.pipe(
    Layer.provide(Layer.mergeAll(FactoryCoordinator.layer, layerSteeringIdentity)),
  );
  const layerDefaultSteeringDecisions = SteeringDecisions.layer.pipe(
    Layer.provide(Layer.mergeAll(layerSteeringCoordinator, layerProjectRoles)),
  );
  const layerSteeringDecisions: Layer.Layer<
    SteeringDecisions.SteeringDecisions,
    never,
    SqlClient.SqlClient
  > = Layer.unwrap(
    Effect.serviceOption(SteeringDecisions.SteeringDecisions).pipe(
      Effect.map((opt) =>
        Option.isSome(opt)
          ? Layer.succeed(SteeringDecisions.SteeringDecisions, opt.value)
          : layerDefaultSteeringDecisions,
      ),
    ),
  );

  const layerDefaultWorkflowComposition: Layer.Layer<
    WorkflowCompositionPort,
    never,
    SqlClient.SqlClient
  > = Layer.effect(WorkflowCompositionPort, WorkflowCompositionPort).pipe(
    Layer.provide(C2Runtime.layer),
  );
  const layerWorkflowComposition: Layer.Layer<WorkflowCompositionPort, never, SqlClient.SqlClient> =
    options.workflowComposition ??
    Layer.unwrap(
      Effect.serviceOption(WorkflowCompositionPort).pipe(
        Effect.map((opt) =>
          Option.isSome(opt)
            ? Layer.succeed(WorkflowCompositionPort, opt.value)
            : layerDefaultWorkflowComposition,
        ),
      ),
    );

  // R2-S3-04: Always wire workspaceDir into TrustedActionRegistry so on-disk SHA-256 verification runs.
  // Reuse ambient TrustedActionRegistryPort when mounted by runtimeLayer so FactoryTrustedScriptExecutor shares one registry.
  const resolvedWorkspaceDir =
    options.trustedActionRegistry?.workspaceDir ?? options.workspaceDir ?? process.cwd();
  const layerTrustedActions: Layer.Layer<TrustedActionRegistryPort, never, SqlClient.SqlClient> =
    options.trustedActionRegistry !== undefined || options.workspaceDir !== undefined
      ? TrustedActionRegistry.layerWith({
          ...options.trustedActionRegistry,
          workspaceDir: resolvedWorkspaceDir,
        })
      : Layer.unwrap(
          Effect.serviceOption(TrustedActionRegistryPort).pipe(
            Effect.map((opt) =>
              Option.isSome(opt)
                ? Layer.succeed(TrustedActionRegistryPort, opt.value)
                : TrustedActionRegistry.layerWith({ workspaceDir: resolvedWorkspaceDir }),
            ),
          ),
        );

  const layerDraftStore =
    options.draftStore === undefined ? DraftStore.layer : DraftStore.layerWith(options.draftStore);

  const layerWorkflowDefinitions: Layer.Layer<
    WorkflowDefinitionStorePort,
    never,
    SqlClient.SqlClient
  > =
    options.workflowDefinitionStore !== undefined
      ? WorkflowDefinitionStore.layerWith(options.workflowDefinitionStore).pipe(
          Layer.provide(layerDraftStore),
        )
      : Layer.unwrap(
          Effect.serviceOption(WorkflowDefinitionStorePort).pipe(
            Effect.map((opt) =>
              Option.isSome(opt)
                ? Layer.succeed(WorkflowDefinitionStorePort, opt.value)
                : WorkflowDefinitionStore.layer.pipe(Layer.provide(layerDraftStore)),
            ),
          ),
        );

  const layerAmbientCanaryOverride = Layer.unwrap(
    Effect.serviceOption(CanaryVersionOverridePort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(CanaryVersionOverridePort, opt.value) : Layer.empty,
      ),
    ),
  );

  const layerAmbientOrgRolePolicy = Layer.unwrap(
    Effect.serviceOption(OrgRolePolicyPort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(OrgRolePolicyPort, opt.value) : Layer.empty,
      ),
    ),
  );

  const layerAmbientAuditLog = Layer.unwrap(
    Effect.serviceOption(AuditLogPort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(AuditLogPort, opt.value) : Layer.empty,
      ),
    ),
  );

  const layerAmbientWorkflowBridge = Layer.unwrap(
    Effect.serviceOption(WorkflowExecutionBridge).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(WorkflowExecutionBridge, opt.value) : Layer.empty,
      ),
    ),
  );

  const layerAmbientExecutionLedger = Layer.unwrap(
    Effect.serviceOption(ExecutionLedgerStore).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(ExecutionLedgerStore, opt.value) : Layer.empty,
      ),
    ),
  );

  const layerPromptTemplateStore = (
    options.promptTemplateStore === undefined
      ? PromptTemplateStore.layer
      : PromptTemplateStore.layerWith(options.promptTemplateStore)
  ).pipe(Layer.provide(layerAmbientCanaryOverride));

  const layerPromptTemplateResolver = PromptTemplateResolverLive.layer.pipe(
    Layer.provide(layerPromptTemplateStore),
  );

  const layerAuthoringAccessGuard = AuthoringAccessGuard.layer.pipe(
    Layer.provide(Layer.mergeAll(layerProjectRoles, layerAmbientOrgRolePolicy)),
  );

  const layerWorkflowValidator = WorkflowValidator.layer.pipe(
    Layer.provide(Layer.mergeAll(layerTrustedActions, layerPromptTemplateStore)),
  );

  const layerPublishController = PublishController.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAuthoringAccessGuard,
        layerWorkflowDefinitions,
        layerWorkflowValidator,
        layerTrustedActions,
        layerAmbientCanaryOverride,
        layerAmbientAuditLog,
      ),
    ),
  );

  const layerDryRunSandbox = DryRunSandbox.layer;

  // N-2: Fail closed when no real step/trusted-action executor is supplied in production
  // rather than fabricating synthetic completed steps or verified trusted actions.
  const failClosedStepHandler: NonNullable<
    FactoryWorkflowInterpreter.DeclarativeInterpreterHooks["stepHandler"]
  > = ({ definition, node }) =>
    Effect.fail(
      new FactoryAuthoringError({
        reason: "unimplemented",
        message: `Step executor is not configured for workflow "${definition.workflowId}" node "${node.nodeId}". Provide an explicit interpreterHooks.stepHandler.`,
      }),
    );

  const failClosedTrustedActionHandler: NonNullable<
    FactoryWorkflowInterpreter.DeclarativeInterpreterHooks["trustedActionHandler"]
  > = ({ node, descriptor }) =>
    Effect.fail(
      new FactoryAuthoringError({
        reason: "unimplemented",
        message: `Trusted action executor is not configured for action "${descriptor.actionId}@v${descriptor.version}" at node "${node.nodeId}". Provide an explicit interpreterHooks.trustedActionHandler.`,
      }),
    );

  const layerInterpreterHooks = Layer.effect(
    FactoryWorkflowInterpreter.FactoryInterpreterHooks,
    Effect.gen(function* () {
      if (options.interpreterHooks !== undefined) {
        return {
          stepHandler: options.interpreterHooks.stepHandler ?? failClosedStepHandler,
          trustedActionHandler:
            options.interpreterHooks.trustedActionHandler ?? failClosedTrustedActionHandler,
          ...(options.interpreterHooks.workerProfile !== undefined
            ? { workerProfile: options.interpreterHooks.workerProfile }
            : {}),
        };
      }

      const readEnvString = (name: string) =>
        Config.option(Config.String(name)).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
      const pin = yield* readBuildsPin;
      const templateResolver = yield* PromptTemplateResolverPort;
      const definitions = yield* WorkflowDefinitionStorePort;
      const dispatcherOpt = yield* Effect.serviceOption(ProviderMeteredDispatcher);
      const scriptExecutorOpt = yield* Effect.serviceOption(FactoryTrustedScriptExecutor);
      const ledgerOpt = yield* Effect.serviceOption(ExecutionLedgerStore);
      const worktreeOpt = yield* Effect.serviceOption(WorktreeSessionCoordinator);
      const leasePortOpt = yield* Effect.serviceOption(LeasePort);
      const workerRegistryOpt = yield* Effect.serviceOption(WorkerRegistryPort);

      if (Option.isNone(dispatcherOpt) || Option.isNone(scriptExecutorOpt)) {
        yield* Effect.logWarning(
          "factory.d.execution-enabled-missing-executors: T3CODE_FACTORY_EXECUTION_ENABLED=1 but ProviderMeteredDispatcher or FactoryTrustedScriptExecutor is absent from layer; falling back to fail-closed handlers.",
        );
      }

      const { providerFamily: defaultProviderFamily, model: defaultModel } = executionDefaults(
        yield* readEnvString("T3CODE_FACTORY_DEFAULT_PROVIDER"),
        yield* readEnvString("T3CODE_FACTORY_DEFAULT_MODEL"),
      );
      const envWorktreeRoot = ((yield* readEnvString("T3CODE_FACTORY_WORKTREE_ROOT")) ?? "").trim();

      const sql = yield* Effect.serviceOption(SqlClient.SqlClient);

      const queue = yield* Effect.serviceOption(QueueClient);
      const roles = yield* ProjectRolePort;
      const resolveWorkspaceRoot = (runId: string, projectId: string) =>
        Option.isSome(ledgerOpt) && Option.isSome(worktreeOpt)
          ? resolveTrustedActionWorkspace(
              runId,
              projectId,
              ledgerOpt.value,
              worktreeOpt.value,
              sql,
              roles,
            )
          : Effect.succeed(null);
      const resolveLeasedWorkspace = Effect.fn("resolveWorkspace")(function* (
        runId: string,
        projectId: string,
      ) {
        if (Option.isNone(ledgerOpt)) return null;
        const workspacePath = yield* resolveWorkspaceRoot(runId, projectId);
        if (!workspacePath) return null;
        const record = yield* ledgerOpt.value
          .getCorrelationByInterpretedRun(runId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isNone(record) ||
          record.value.workspacePath !== workspacePath ||
          record.value.projectId !== projectId ||
          !record.value.baseSha
        )
          return null;
        return {
          workspacePath,
          baseSha: record.value.baseSha,
          requestId: record.value.requestId,
        };
      });
      const local = Option.isSome(scriptExecutorOpt)
        ? scriptExecutorOpt.value.makeInterpreterTrustedActionHook({
            resolveWorkspaceRoot,
            verifyWorkspaceAccess: (binding) => hasTrustedActionAccess(binding, sql, roles),
            ...(Option.isSome(ledgerOpt) ? { ledger: ledgerOpt.value } : {}),
            ...(Option.isSome(leasePortOpt) ? { leasePort: leasePortOpt.value } : {}),
            ...(Option.isSome(workerRegistryOpt)
              ? { workerRegistry: workerRegistryOpt.value }
              : {}),
          })
        : failClosedTrustedActionHandler;

      const beforeTrustedAction = Option.isSome(sql)
        ? { beforeTrustedAction: holdPausedCheck(sql.value) }
        : {};
      const hooks = {
        stepHandler: Option.isSome(dispatcherOpt)
          ? dispatcherOpt.value.makeInterpreterStepHook({
              templateResolver,
              getVersion: definitions.getVersion,
              defaultProviderFamily,
              defaultModel,
              requireLeasedWorkspace: true,
              ...(Option.isSome(worktreeOpt) ? { worktreeCoordinator: worktreeOpt.value } : {}),
              ...(Option.isSome(leasePortOpt) ? { leasePort: leasePortOpt.value } : {}),
              ...(Option.isSome(workerRegistryOpt)
                ? { workerRegistry: workerRegistryOpt.value }
                : {}),
              ...(envWorktreeRoot.length > 0 ? { defaultWorktreeRoot: envWorktreeRoot } : {}),
            })
          : failClosedStepHandler,
        trustedActionHandler: Option.isSome(sql)
          ? pauseWhenNotRun(
              { sql: Option.getOrElse(queue, () => sql.value), stateSql: sql.value },
              withTestQuarantine(
                makeRemoteCheckHandler({
                  local,
                  sql: Option.getOrElse(queue, () => sql.value),
                  stateSql: sql.value,
                  resolveWorkspace: resolveLeasedWorkspace,
                }),
                resolveLeasedWorkspace,
              ),
            )
          : failClosedTrustedActionHandler,
        ...beforeTrustedAction,
      };
      if (pin === "off" || pin === "unreadable") {
        const switchedOff = () =>
          Effect.fail(
            new StepFailed({
              reason: "builds_disabled",
              message: buildsOffMessage(pin === "off" ? "pinned_off" : "unreadable"),
            }),
          );
        const stepHandler: typeof failClosedStepHandler = (context) =>
          context.node.nodeId === REVIEW_NODE_ID &&
          starterReview(context.definition, canonicalDefinitionSha256)
            ? hooks.stepHandler(context)
            : switchedOff();
        return { stepHandler, trustedActionHandler: switchedOff, ...beforeTrustedAction };
      }

      return hooks;
    }),
  );

  const layerInterpreter = FactoryWorkflowInterpreter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerWorkflowDefinitions,
        layerWorkflowValidator,
        layerPromptTemplateStore,
        layerTrustedActions,
        layerSteeringDecisions,
        layerWorkflowComposition,
        layerProjectRoles,
        layerInterpreterHooks.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerPromptTemplateResolver,
              layerProjectRoles,
              layerWorkflowDefinitions,
            ),
          ),
        ),
        layerAmbientExecutionLedger,
      ),
    ),
  );

  // Register live Milestone D PublishController + WorkflowInterpreterPort onto ambient
  // WorkflowExecutionBridge so C2Runtime's WorkflowStarterPort invokes real interpreted runs.
  const layerWorkflowBridgeRegistration = Layer.effectDiscard(
    Effect.gen(function* () {
      const bridgeOpt = yield* Effect.serviceOption(WorkflowExecutionBridge);
      if (Option.isNone(bridgeOpt)) return;
      const publishController = yield* PublishController.PublishController;
      const interpreter = yield* WorkflowInterpreterPort;
      const definitions = yield* WorkflowDefinitionStorePort;
      bridgeOpt.value.setDelegate({
        getVersion: definitions.getVersion,
        resolveEffectiveVersion: publishController.resolveEffectiveVersion,
        startInterpretedRun: interpreter.startInterpretedRun,
        getRunNodePin: interpreter.getRunNodePin,
      });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAmbientWorkflowBridge,
        layerPublishController,
        layerInterpreter,
        layerWorkflowDefinitions,
      ),
    ),
  );

  const layerAuthoringRpc = AuthoringRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAuthoringAccessGuard,
        layerWorkflowDefinitions,
        layerPublishController,
        layerPromptTemplateStore,
        layerTrustedActions,
        layerWorkflowValidator,
        layerDryRunSandbox,
      ),
    ),
  );

  const layerAuthoringHttp = AuthoringHttpHandler.layer.pipe(
    Layer.provide(Layer.mergeAll(layerAuthoringAccessGuard, layerWorkflowDefinitions)),
  );

  return Layer.mergeAll(
    layerAuthoringRpc,
    layerAuthoringHttp,
    layerPromptTemplateResolver,
    layerTrustedActions,
    layerDraftStore,
    layerWorkflowDefinitions,
    layerPromptTemplateStore,
    layerAuthoringAccessGuard,
    layerWorkflowValidator,
    layerPublishController,
    layerDryRunSandbox,
    layerInterpreter,
    layerWorkflowBridgeRegistration,
  );
};

/**
 * Live Milestone D runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();

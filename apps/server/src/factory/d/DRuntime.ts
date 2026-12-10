import { type ManagedPromptTemplateId, SteeringAuthorId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as AuthoringAccessGuard from "../authoring/acl/AuthoringAccessGuard.ts";
import * as AuthoringRpc from "../authoring/acl/AuthoringRpc.ts";
import * as DraftStore from "../authoring/drafts/DraftStore.ts";
import * as AuthoringHttpHandler from "../authoring/export/AuthoringHttpHandler.ts";
import * as PublishController from "../authoring/registry/PublishController.ts";
import * as TrustedActionRegistry from "../authoring/registry/TrustedActionRegistry.ts";
import * as WorkflowDefinitionStore from "../authoring/registry/WorkflowDefinitionStore.ts";
import * as DryRunSandbox from "../authoring/sandbox/DryRunSandbox.ts";
import * as PromptTemplateResolverLive from "../authoring/templates/PromptTemplateResolverLive.ts";
import * as PromptTemplateStore from "../authoring/templates/PromptTemplateStore.ts";
import * as WorkflowValidator from "../authoring/validator/WorkflowValidator.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import * as C2Runtime from "../c2/C2Runtime.ts";
import { WorkflowCompositionPort } from "../c2/ports/WorkflowCompositionPort.ts";
import { WorkflowExecutionBridge } from "../c2/ports/WorkflowStarterPort.ts";
import { WorkflowDefinitionStorePort } from "./ports/WorkflowDefinitionStorePort.ts";
import { WorkflowInterpreterPort } from "./ports/WorkflowInterpreterPort.ts";
import { AuditLogPort } from "../e/ports/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../e/ports/OrgRolePolicyPort.ts";
import { CanaryVersionOverridePort } from "../f/ports/CanaryVersionOverridePort.ts";
import { DecisionRetrievalPort } from "../f/ports/DecisionRetrievalPort.ts";
import * as FactoryWorkflowInterpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import {
  PromptTemplateResolverPort,
  resolveScopedMemoryContext,
} from "../steering/templates/promptTemplates.ts";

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

const MANAGED_PROMPT_TEMPLATE_IDS: ReadonlySet<string> = new Set([
  "refiner",
  "builder",
  "steering-classifier",
  "reviewer",
  "verifier",
  "planner",
]);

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
  const resolvedWorkspaceDir =
    options.trustedActionRegistry?.workspaceDir ?? options.workspaceDir ?? process.cwd();
  const layerTrustedActions = TrustedActionRegistry.layerWith({
    ...options.trustedActionRegistry,
    workspaceDir: resolvedWorkspaceDir,
  });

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

  const layerAmbientDecisionRetrieval = Layer.unwrap(
    Effect.serviceOption(DecisionRetrievalPort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(DecisionRetrievalPort, opt.value) : Layer.empty,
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

  // R2-S4-07: Wire real production interpreterHooks that resolve prompt templates (honoring canary
  // overrides) via PromptTemplateResolverPort and inject scoped decision memory via resolveScopedMemoryContext.
  const layerInterpreterHooks = Layer.effect(
    FactoryWorkflowInterpreter.FactoryInterpreterHooks,
    Effect.gen(function* () {
      const templateResolver = yield* PromptTemplateResolverPort;
      const decisionRetrievalOpt = yield* Effect.serviceOption(DecisionRetrievalPort);
      const customHooks = options.interpreterHooks;

      const defaultStepHandler: NonNullable<
        FactoryWorkflowInterpreter.DeclarativeInterpreterHooks["stepHandler"]
      > = Effect.fn("DRuntime.defaultStepHandler")(function* (ctx) {
        const startedAtMs = yield* Clock.currentTimeMillis;
        const rawTemplateId = ctx.node.templateId;
        let resolvedTemplate: {
          readonly id: string;
          readonly version: number;
          readonly contentSha256: string;
        } | null = null;

        if (rawTemplateId !== undefined && MANAGED_PROMPT_TEMPLATE_IDS.has(rawTemplateId)) {
          const templateId = rawTemplateId as ManagedPromptTemplateId;
          const resolvedOpt = yield* templateResolver
            .resolveLatest(ctx.definition.projectId, templateId)
            .pipe(Effect.option);
          if (Option.isSome(resolvedOpt)) {
            resolvedTemplate = {
              id: resolvedOpt.value.id,
              version: resolvedOpt.value.version,
              contentSha256: resolvedOpt.value.contentSha256,
            };
          }
        }

        const memoryEffect = resolveScopedMemoryContext({
          projectId: ctx.definition.projectId,
          actorId: SteeringAuthorId.make("system:workflow-interpreter"),
          actorRoles: ["workflow_admin"],
          query: ctx.node.label,
          scopeKeys: [ctx.definition.workflowId, ctx.node.nodeId],
          limit: 5,
        });
        const memoryResult = yield* (
          Option.isSome(decisionRetrievalOpt)
            ? memoryEffect.pipe(
                Effect.provideService(DecisionRetrievalPort, decisionRetrievalOpt.value),
              )
            : memoryEffect
        ).pipe(
          Effect.orElseSucceed(() => ({
            projectId: ctx.definition.projectId,
            currentDecisions: [],
            conflicts: [],
            retrievalEnabled: false,
          })),
        );

        const finishedAtMs = yield* Clock.currentTimeMillis;
        const output: Schema.Json = {
          nodeId: ctx.node.nodeId,
          status: "completed",
          template: resolvedTemplate
            ? {
                id: resolvedTemplate.id,
                version: resolvedTemplate.version,
                contentSha256: resolvedTemplate.contentSha256,
              }
            : null,
          memory: {
            retrievalEnabled: memoryResult.retrievalEnabled,
            decisionIds: memoryResult.currentDecisions.map((d) => d.decisionId),
            conflictCount: memoryResult.conflicts.length,
          },
          recordedAtMs: finishedAtMs,
        };
        return {
          output,
          turnsUsed: 1,
          durationMs: Math.max(0, finishedAtMs - startedAtMs),
        };
      });

      return FactoryWorkflowInterpreter.FactoryInterpreterHooks.of({
        stepHandler: customHooks?.stepHandler ?? defaultStepHandler,
        ...(customHooks?.trustedActionHandler !== undefined
          ? { trustedActionHandler: customHooks.trustedActionHandler }
          : {}),
        ...(customHooks?.workerProfile !== undefined
          ? { workerProfile: customHooks.workerProfile }
          : {}),
      });
    }),
  ).pipe(Layer.provide(Layer.mergeAll(layerPromptTemplateResolver, layerAmbientDecisionRetrieval)));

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
        layerInterpreterHooks,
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
      bridgeOpt.value.setDelegate({
        resolveEffectiveVersion: publishController.resolveEffectiveVersion,
        startInterpretedRun: interpreter.startInterpretedRun,
        getRunNodePin: interpreter.getRunNodePin,
      });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerAmbientWorkflowBridge, layerPublishController, layerInterpreter),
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

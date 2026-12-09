import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import { AuditLogPort } from "../e/ports/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../e/ports/OrgRolePolicyPort.ts";
import { CanaryVersionOverridePort } from "../f/ports/CanaryVersionOverridePort.ts";
import * as FactoryWorkflowInterpreter from "../interpreter/FactoryWorkflowInterpreter.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";

export interface DRuntimeOptions {
  readonly trustedActionRegistry?: TrustedActionRegistry.TrustedActionRegistryOptions;
  readonly draftStore?: DraftStore.DraftStoreOptions;
  readonly workflowDefinitionStore?: WorkflowDefinitionStore.WorkflowDefinitionStoreOptions;
  readonly promptTemplateStore?: PromptTemplateStore.PromptTemplateStoreOptions;
  readonly interpreterHooks?: FactoryWorkflowInterpreter.DeclarativeInterpreterHooks;
  readonly workflowComposition?: Layer.Layer<WorkflowCompositionPort, never, SqlClient.SqlClient>;
}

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

  const layerSteeringCoordinator = SteeringCoordinatorAdapter.layer.pipe(
    Layer.provide(Layer.mergeAll(FactoryCoordinator.layer, SteeringIdentity.layer)),
  );
  const layerDefaultSteeringDecisions = SteeringDecisions.layer.pipe(
    Layer.provide(layerSteeringCoordinator),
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

  const layerTrustedActions =
    options.trustedActionRegistry === undefined
      ? TrustedActionRegistry.layer
      : TrustedActionRegistry.layerWith(options.trustedActionRegistry);

  const layerDraftStore =
    options.draftStore === undefined ? DraftStore.layer : DraftStore.layerWith(options.draftStore);

  const layerWorkflowDefinitions = (
    options.workflowDefinitionStore === undefined
      ? WorkflowDefinitionStore.layer
      : WorkflowDefinitionStore.layerWith(options.workflowDefinitionStore)
  ).pipe(Layer.provide(layerDraftStore));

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

  const layerInterpreterHooks =
    options.interpreterHooks !== undefined
      ? Layer.succeed(FactoryWorkflowInterpreter.FactoryInterpreterHooks, options.interpreterHooks)
      : Layer.empty;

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
  );
};

/**
 * Live Milestone D runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();

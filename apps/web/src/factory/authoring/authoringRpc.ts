import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_AUTHORING_WS_METHODS,
  type FactoryAuthoringExportDefinitionInput,
  type FactoryAuthoringPublishDraftInput,
  type FactoryAuthoringRollbackVersionInput,
  type FactoryAuthoringRunDryRunInput,
  type FactoryAuthoringSaveDraftInput,
  type FactoryAuthoringValidateDefinitionInput,
} from "@t3tools/contracts/factoryAuthoring";
import {
  FACTORY_TEMPLATE_WS_METHODS,
  type FactoryTemplatesCreateVersionInput,
} from "@t3tools/contracts/factoryPromptTemplates";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";

const authoringLabel = (name: string) => `environment-data:factory:authoring-${name}`;
const templateLabel = (name: string) => `environment-data:factory:templates-${name}`;

export const createAuthoringQueries = () => ({
  listDefinitions: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: authoringLabel("list-definitions"),
    tag: FACTORY_AUTHORING_WS_METHODS.listDefinitions,
  }),
  getDefinition: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: authoringLabel("get-definition"),
    tag: FACTORY_AUTHORING_WS_METHODS.getDefinition,
  }),
  listDrafts: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: authoringLabel("list-drafts"),
    tag: FACTORY_AUTHORING_WS_METHODS.listDrafts,
  }),
  listTrustedActions: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: authoringLabel("list-trusted-actions"),
    tag: FACTORY_AUTHORING_WS_METHODS.listTrustedActions,
  }),
  listEditorRoles: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: authoringLabel("list-editor-roles"),
    tag: FACTORY_AUTHORING_WS_METHODS.listEditorRoles,
  }),
});

/** Typed WS RPC queries and commands for `FACTORY_AUTHORING_WS_METHODS`. */
export const factoryAuthoringEnvironment = {
  ...createAuthoringQueries(),
  exportDefinition: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: authoringLabel("export-definition"),
    tag: FACTORY_AUTHORING_WS_METHODS.exportDefinition,
  }),
  saveDraft: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: authoringLabel("save-draft"),
    tag: FACTORY_AUTHORING_WS_METHODS.saveDraft,
  }),
  validateDefinition: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: authoringLabel("validate-definition"),
    tag: FACTORY_AUTHORING_WS_METHODS.validateDefinition,
  }),
  publishDraft: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: authoringLabel("publish-draft"),
    tag: FACTORY_AUTHORING_WS_METHODS.publishDraft,
  }),
  rollbackVersion: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: authoringLabel("rollback-version"),
    tag: FACTORY_AUTHORING_WS_METHODS.rollbackVersion,
  }),
  runDryRun: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: authoringLabel("run-dry-run"),
    tag: FACTORY_AUTHORING_WS_METHODS.runDryRun,
  }),
};

export const createTemplateQueries = () => ({
  listTemplates: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: templateLabel("list-templates"),
    tag: FACTORY_TEMPLATE_WS_METHODS.listTemplates,
  }),
  getTemplateVersion: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: templateLabel("get-template-version"),
    tag: FACTORY_TEMPLATE_WS_METHODS.getTemplateVersion,
  }),
});

/** Typed WS RPC queries and commands for `FACTORY_TEMPLATE_WS_METHODS`. */
export const factoryTemplateEnvironment = {
  ...createTemplateQueries(),
  createTemplateVersion: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: templateLabel("create-template-version"),
    tag: FACTORY_TEMPLATE_WS_METHODS.createTemplateVersion,
  }),
};

export const exportWorkflowDefinition = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryAuthoringExportDefinitionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryAuthoringEnvironment.exportDefinition,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const saveWorkflowDraft = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryAuthoringSaveDraftInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryAuthoringEnvironment.saveDraft,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const validateWorkflowDefinition = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryAuthoringValidateDefinitionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryAuthoringEnvironment.validateDefinition,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const publishWorkflowDraft = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryAuthoringPublishDraftInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryAuthoringEnvironment.publishDraft,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const rollbackWorkflowVersion = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryAuthoringRollbackVersionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryAuthoringEnvironment.rollbackVersion,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const runWorkflowDryRun = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryAuthoringRunDryRunInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryAuthoringEnvironment.runDryRun,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const createPromptTemplateVersion = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryTemplatesCreateVersionInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryTemplateEnvironment.createTemplateVersion,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

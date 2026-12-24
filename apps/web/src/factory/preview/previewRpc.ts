import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_PREVIEW_WS_METHODS,
  type FactoryPreviewReconcileInput,
  type OpenVerifiedBuild,
  type PreviewPublishCommand,
} from "@t3tools/contracts/factoryPreview";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";
import { factoryActivityEnvironment } from "../activity/state";

const label = (name: string) => `environment-data:factory:preview-${name}`;

export const factoryPreviewEnvironment = {
  listByRequest: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: label("list-by-request"),
    tag: FACTORY_PREVIEW_WS_METHODS.listByRequest,
    refreshTrigger: ({ environmentId, input }) =>
      factoryActivityEnvironment.activity({ environmentId, input: { requestId: input.requestId } }),
  }),
  openBuild: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("open-build"),
    tag: FACTORY_PREVIEW_WS_METHODS.openBuild,
  }),
  publish: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("publish"),
    tag: FACTORY_PREVIEW_WS_METHODS.publish,
  }),
  reconcile: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: label("reconcile"),
    tag: FACTORY_PREVIEW_WS_METHODS.reconcile,
  }),
};

export const openFactoryBuild = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: OpenVerifiedBuild,
) =>
  runAtomCommand(
    registry,
    factoryPreviewEnvironment.openBuild,
    { environmentId, input },
    { reportFailure: false },
  );

export const publishFactoryPreview = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: PreviewPublishCommand,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryPreviewEnvironment.publish,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

export const reconcileFactoryPreview = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryPreviewReconcileInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryPreviewEnvironment.reconcile,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

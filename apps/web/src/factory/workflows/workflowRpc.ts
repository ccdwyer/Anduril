import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_WORKFLOW_COMP_WS_METHODS,
  type FactoryWorkflowsCancelNodeInput,
} from "@t3tools/contracts/factoryWorkflows";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";

const workflowCompLabel = (name: string) => `environment-data:factory:workflows-${name}`;

/** Typed WS RPC queries and commands for `FACTORY_WORKFLOW_COMP_WS_METHODS`. */
export const factoryWorkflowCompEnvironment = {
  getCompositionTree: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: workflowCompLabel("get-composition-tree"),
    tag: FACTORY_WORKFLOW_COMP_WS_METHODS.getCompositionTree,
  }),
  listPilotWorkflows: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: workflowCompLabel("list-pilot-workflows"),
    tag: FACTORY_WORKFLOW_COMP_WS_METHODS.listPilotWorkflows,
  }),
  cancelNode: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: workflowCompLabel("cancel-node"),
    tag: FACTORY_WORKFLOW_COMP_WS_METHODS.cancelNode,
  }),
};

export const cancelWorkflowNode = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  input: FactoryWorkflowsCancelNodeInput,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    factoryWorkflowCompEnvironment.cancelNode,
    { environmentId, input },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );

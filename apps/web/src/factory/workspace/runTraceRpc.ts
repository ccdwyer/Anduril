import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { FACTORY_EXECUTION_WS_METHODS } from "@t3tools/contracts/factoryExecution";
import { connectionAtomRuntime } from "../../connection/runtime";

// Interpreter checkpoints may advance without a chat event. Poll only while
// the explorer is mounted, including after completion to pick up corrections.
export const createRunTraceQuery = () =>
  createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:factory:run-trace",
    tag: FACTORY_EXECUTION_WS_METHODS.getRunTrace,
    refreshIntervalMs: 5000,
  });

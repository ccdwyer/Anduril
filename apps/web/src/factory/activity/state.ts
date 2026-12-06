import { createFactoryActivityEnvironmentAtoms } from "@t3tools/client-runtime/state/factory-activity";

import { connectionAtomRuntime } from "../../connection/runtime";

export const factoryActivityEnvironment =
  createFactoryActivityEnvironmentAtoms(connectionAtomRuntime);

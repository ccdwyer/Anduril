import type {
  FactoryVerifierSecretStatus,
  PluginProjectBinding,
} from "@t3tools/contracts/factoryPlugins";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";

import { formatProjectIntakeSecretEnvPrefix } from "../intake/core/IntakePollerScheduler.ts";
import { serverValue } from "../ServerEnvironment.ts";

// A binding names a server-only variable scoped to the run's own project, with intake's scheme:
// FACTORY_SECRET_<PROJECT>_<HASH8>__<NAME>. No other variable is read, so a project cannot bind
// another project's secret and have the verifier type it into its own app.
const projectVerifierSecretPrefix = (projectId: string) =>
  formatProjectIntakeSecretEnvPrefix(projectId).replace(/^FACTORY_INTAKE_/, "FACTORY_SECRET_");

/** The one variable a project's binding of `name` may name. */
export const projectVerifierSecretVariable = (projectId: string, name: string) =>
  projectVerifierSecretPrefix(projectId) + name;

/** The bound variable's value, when it is the project's own and the server has it. */
export const resolveProjectVerifierSecret = (ref: string, projectId: string) => {
  const prefix = projectVerifierSecretPrefix(projectId);
  return prefix.length > 0 &&
    ref.startsWith(prefix) &&
    /^[A-Z0-9][A-Z0-9_]*$/.test(ref.slice(prefix.length))
    ? serverValue(ref)
    : undefined;
};

/** Each declared secret of a verifier as the project binds it; never a value. */
export const verifierSecretStatuses = (
  projectId: string,
  pluginName: string,
  secretNames: ReadonlyArray<string>,
  binding: PluginProjectBinding | undefined,
): ReadonlyArray<FactoryVerifierSecretStatus> =>
  secretNames.map((name) => {
    const boundVariable = binding?.secretBindings[name] ?? null;
    return {
      pluginName: TrimmedNonEmptyString.make(pluginName),
      name: TrimmedNonEmptyString.make(name),
      variable: projectVerifierSecretVariable(projectId, name),
      boundVariable,
      present: boundVariable !== null && !!resolveProjectVerifierSecret(boundVariable, projectId),
    };
  });

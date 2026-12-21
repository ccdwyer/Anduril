import { isFactoryServerOnlyKey } from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";

// Keep synchronous key readers working without putting secrets back into the
// environment inherited by execFile, shell commands and worker threads.
const privateValues = new Map<string, string>();

export function serverValue(name: string): string | undefined {
  return privateValues.get(name) ?? process.env[name];
}

/**
 * For masking text and for a restart in the same process. The names are gone from the
 * environment, so neither can find the values there.
 */
export const factoryPrivateValues = () => Object.fromEntries(privateValues);
export const restoreFactoryPrivateValues = (values: Readonly<Record<string, string>>) => {
  for (const [name, value] of Object.entries(values))
    if (isFactoryServerOnlyKey(name)) privateValues.set(name, value);
};

// The server CLI strips secrets before resolving the home, then builds its
// provider with the saved choices. Other commands must still pass them on.
export function isolateFactoryEnvironment(
  webChecks = false,
  android = false,
  ios = false,
  building = false,
) {
  const snapshot = { ...Object.fromEntries(privateValues), ...process.env };
  if (building) snapshot.T3CODE_FACTORY ??= "1";
  // An explicit administrator policy takes precedence. Never activate dormant device runners.
  if (webChecks || android || ios) {
    snapshot.T3CODE_FACTORY ??= "1";
    if (snapshot.T3CODE_FACTORY === "1") {
      if (snapshot.T3CODE_FACTORY_VERIFIERS_ENABLED === undefined) {
        snapshot.T3CODE_FACTORY_VERIFIERS_ENABLED = "1";
        if (!webChecks) snapshot.T3CODE_FACTORY_WEB_VERIFIER = "0";
        if (!ios) snapshot.T3CODE_FACTORY_IOS_VERIFIER = "0";
        if (!android) snapshot.T3CODE_FACTORY_ANDROID_VERIFIER = "0";
      }
      if (android) snapshot.T3CODE_FACTORY_ANDROID_VERIFIER ??= "1";
      if (ios) snapshot.T3CODE_FACTORY_IOS_VERIFIER ??= "1";
    }
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (!isFactoryServerOnlyKey(name)) continue;
    if (value !== undefined) privateValues.set(name, value);
    delete process.env[name];
  }
  return ConfigProvider.fromEnvRecord(snapshot);
}

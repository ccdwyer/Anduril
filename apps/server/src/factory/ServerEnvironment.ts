import { isFactoryServerOnlyKey } from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";

// Keep synchronous key readers working without putting secrets back into the
// environment inherited by execFile, shell commands and worker threads.
const privateValues = new Map<string, string>();

export function serverValue(name: string): string | undefined {
  return privateValues.get(name) ?? process.env[name];
}

// Called once when the CLI commits to running the server, before its dynamic
// import. Other CLI commands (including the service launcher) must remain able
// to pass the original configuration to their server.
export function isolateFactoryEnvironment(webChecks = false) {
  const snapshot = { ...Object.fromEntries(privateValues), ...process.env };
  // An explicit administrator policy takes precedence. Never activate dormant device runners.
  if (webChecks) snapshot.T3CODE_FACTORY ??= "1";
  if (
    webChecks &&
    snapshot.T3CODE_FACTORY === "1" &&
    snapshot.T3CODE_FACTORY_VERIFIERS_ENABLED === undefined
  ) {
    snapshot.T3CODE_FACTORY_VERIFIERS_ENABLED = "1";
    snapshot.T3CODE_FACTORY_IOS_VERIFIER = "0";
    snapshot.T3CODE_FACTORY_ANDROID_VERIFIER = "0";
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (!isFactoryServerOnlyKey(name)) continue;
    if (value !== undefined) privateValues.set(name, value);
    delete process.env[name];
  }
  return ConfigProvider.fromEnvRecord(snapshot);
}

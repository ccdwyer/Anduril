import { APP_CLI_NAME, APP_HOME_DIR_NAME } from "@t3tools/contracts/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeHostname, isWildcardHost } from "@t3tools/shared/hostClassification";
import {
  readTailscaleStatus,
  readTailscaleRootPorts,
  buildTailscaleHttpsBaseUrl,
  checkTailscaleHttpsEndpoint,
} from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ServerConfig } from "../../config.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { ManagedPolicy } from "../../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../../policy/managedLimits.ts";

export const workerPairCommand = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig);
  const path = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(config) || Option.isNone(path)) return {};
  const home = config.value.baseDir;
  if (/\p{Cc}/u.test(home)) return {};
  const standard = path.value.join(yield* HostProcess.HomeDirectory, APP_HOME_DIR_NAME);
  const quoted =
    (yield* HostProcess.Platform) === "win32"
      ? home.replaceAll("'", "''")
      : home.replaceAll("'", "'\\''");
  return {
    workerPairCommand:
      APP_CLI_NAME +
      " pair --tailscale" +
      (home === standard ? "" : " --base-dir '" + quoted + "'"),
  };
});

export const checkWorkerAddress = Effect.fn("WorkerAddress.check")(
  function* (expected: string | undefined) {
    const policy = yield* Effect.serviceOption(ManagedPolicy);
    if (Option.isNone(policy) || !allowsRemoteClients(policy.value)) return "policy" as const;
    const config = yield* Effect.serviceOption(ServerConfig);
    const environment = yield* Effect.serviceOption(ServerEnvironment);
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const client = yield* Effect.serviceOption(HttpClient.HttpClient);
    if (
      Option.isNone(config) ||
      Option.isNone(environment) ||
      Option.isNone(spawner) ||
      Option.isNone(client)
    )
      return "unavailable" as const;
    const status = yield* readTailscaleStatus.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
    );
    if (!status.running) return "unavailable" as const;
    const name = status.magicDnsName;
    if (
      !name ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(name) ||
      status.httpsServeEnabled === false
    )
      return "disabled" as const;
    const { host, port, devUrl } = config.value;
    const target = devUrl
      ? {
          host: normalizeHostname(devUrl.hostname),
          port: Number(devUrl.port || (devUrl.protocol === "https:" ? 443 : 80)),
        }
      : { host: host && !isWildcardHost(host) ? normalizeHostname(host) : "127.0.0.1", port };
    const ports = yield* readTailscaleRootPorts(name, target).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
    );
    if (typeof ports === "string") return ports;
    const environmentId = yield* environment.value.getEnvironmentId;
    let problem: "missing" | "different" | "starting" = "missing";
    for (const servePort of ports) {
      const origin = new URL(buildTailscaleHttpsBaseUrl({ magicDnsName: name, servePort })).origin;
      if (expected !== undefined && origin !== expected) continue;
      const result = yield* checkTailscaleHttpsEndpoint({ baseUrl: origin, environmentId }).pipe(
        Effect.provideService(HttpClient.HttpClient, client.value),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      );
      if (result === "verified") return { origin };
      if (result === "unanswered") problem = "starting";
      else if (problem === "missing") problem = "different";
    }
    return problem;
  },
  (effect) =>
    effect.pipe(
      Effect.orElseSucceed(() => "unavailable" as const),
      Effect.withTracerEnabled(false),
    ),
);

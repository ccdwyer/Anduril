import { PortSchema } from "@t3tools/contracts/baseSchemas";
import type { ComputerSetupResponse } from "@t3tools/contracts/computerSetup";
import type { WorkerAddress } from "@t3tools/contracts/factoryFleet";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { formatHostForUrl, isWildcardHost } from "@t3tools/shared/hostClassification";
import {
  buildTailscaleHttpsBaseUrl,
  disableTailscaleServe,
  ensureTailscaleServe,
  inspectPrivateServePort,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ServerConfig } from "../../config.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { acquireServeLock } from "../../environment/ServeLock.ts";
import { ManagedPolicy } from "../../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../../policy/managedLimits.ts";
import { checkWorkerAddress } from "./WorkerAddress.ts";

const receiptJson = Schema.fromJsonString(
  Schema.Struct({
    environmentId: Schema.String,
    name: Schema.String,
    port: PortSchema,
    proxy: Schema.String,
    pending: Schema.optionalKey(Schema.Boolean),
  }),
);
const decodeReceipt = Schema.decodeUnknownEffect(receiptJson);
const encodeReceipt = Schema.encodeEffect(receiptJson);

function problem(error: { readonly _tag: string }): WorkerAddress {
  if (error._tag === "TailscaleCommandSpawnError") return "install";
  if (error._tag === "TailscaleServeHttpsDisabledError") return "disabled";
  if ("stderrDiagnostic" in error) {
    switch (error.stderrDiagnostic) {
      case "permission-denied":
        return "permission";
      case "unsupported-target":
        return "target";
      case "not-logged-in":
        return "login";
    }
  }
  return "unavailable";
}

export const workerServe = Effect.fn("WorkerServe.run")(
  function* (operation: "inspect" | "publish" | "remove") {
    const config = yield* ServerConfig;
    const allowed = allowsRemoteClients(yield* ManagedPolicy);
    if (!allowed && operation === "publish") return { address: "policy" } as const;
    if (config.mode !== "web" || config.tailscaleServeEnabled) {
      const address = yield* checkWorkerAddress(undefined);
      return { address: typeof address === "string" ? ("managed" as const) : address };
    }
    yield* acquireServeLock(config.baseDir);
    const fs = yield* FileSystem.FileSystem;
    const filePath = (yield* Path.Path).join(config.stateDir, "worker-address.json");
    const receipt = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeReceipt),
      Effect.orElseSucceed(() => undefined),
    );
    if (!allowed && !receipt) return { address: "policy" } as const;
    const status = yield* readTailscaleStatus;
    if (!status.running) return { address: "login" } as const;
    const name = status.magicDnsName;
    if (!name || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(name))
      return { address: "disabled" } as const;
    const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
    const host = config.devUrl?.hostname ?? config.host;
    const localHost = host && !isWildcardHost(host) ? formatHostForUrl(host) : "127.0.0.1";
    const localPort = config.devUrl ? Number(config.devUrl.port || 80) : config.port;
    const proxy = "http://" + localHost + ":" + localPort;
    const port = config.tailscaleServePort;
    const origin = new URL(buildTailscaleHttpsBaseUrl({ magicDnsName: name, servePort: port }))
      .origin;
    const save = Effect.fn("WorkerServe.save")(function* (pending: boolean) {
      yield* writeFileStringAtomically({
        filePath,
        contents: yield* encodeReceipt({ environmentId, name, port, proxy, pending }),
      });
    });
    let owned = false;
    const sameServer = receipt && receipt.environmentId === environmentId && receipt.name === name;
    if (sameServer) {
      const current = yield* inspectPrivateServePort(name, receipt.port, receipt.proxy);
      if (current === "unknown") return { address: "unavailable" } as const;
      if (current === "conflict") return { address: "occupied" } as const;
      owned = current === "matching";
      if (!owned && !(receipt.pending && current === "free")) {
        yield* fs.remove(filePath);
        if (current !== "free" && operation !== "publish") return { address: "stale" } as const;
      }
      if (owned && operation === "remove") {
        yield* disableTailscaleServe({ servePort: receipt.port });
        const after = yield* inspectPrivateServePort(name, receipt.port, receipt.proxy);
        if (after === "conflict") return { address: "occupied" } as const;
        if (after === "matching" || after === "unknown")
          return { address: "unavailable", addressOwned: true } as const;
        yield* fs.remove(filePath);
        return { address: "missing" } as const;
      } else if (owned && (receipt.proxy !== proxy || receipt.port !== port)) {
        return { address: "stale", addressOwned: true } as const;
      }
      if (owned && receipt.pending) yield* save(false);
    }
    if (!allowed) return { address: "policy", addressOwned: owned } as const;
    if (status.httpsServeEnabled === false)
      return { address: "disabled", addressOwned: owned } as const;
    const address = yield* checkWorkerAddress(owned ? origin : undefined);
    if (receipt && !sameServer && address === "missing" && operation === "inspect")
      return { address: "stale" } as const;
    if (operation !== "publish" || address !== "missing" || owned)
      return { address, addressOwned: owned };
    if (config.devUrl && config.devUrl.protocol !== "http:") return { address: "target" } as const;
    const state = yield* inspectPrivateServePort(name, port, proxy);
    if (state !== "free")
      return { address: state === "unknown" ? "unavailable" : "occupied" } as const;
    // Record intent first. After a crash only an exact live match can authorize removal.
    yield* save(true);
    const failure = yield* ensureTailscaleServe({ localHost, localPort, servePort: port }).pipe(
      Effect.match({ onSuccess: () => undefined, onFailure: (error) => error }),
    );
    const after = yield* inspectPrivateServePort(name, port, proxy);
    if (after === "conflict") return { address: "occupied" } as const;
    if (after !== "matching") {
      if (after !== "unknown" && failure?._tag !== "TailscaleCommandTimeoutError")
        yield* fs.remove(filePath);
      return { address: failure ? problem(failure) : ("starting" as const) };
    }
    yield* save(false);
    return { address: yield* checkWorkerAddress(origin), addressOwned: true };
  },
  Effect.scoped,
  (effect) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.succeed<ComputerSetupResponse>({
          address: error === "busy" ? "busy" : problem(error),
        }),
      ),
      Effect.withTracerEnabled(false),
    ),
);

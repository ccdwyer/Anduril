import type { WorkerOs } from "@t3tools/contracts";

export function isLocalCoordinator(url: URL | null) {
  return !!url && ["127.0.0.1", "[::1]"].includes(url.hostname);
}

export function localWorkerLauncher(os: WorkerOs, script?: string) {
  return os !== "windows" &&
    script?.startsWith("/") &&
    script.endsWith("/scripts/factory/distributed/worker.mjs") &&
    !/\p{Cc}/u.test(script)
    ? "'" + script.replaceAll("'", "'\\''") + "'"
    : undefined;
}

export function workerInstallCommand(origin: string, payload: string) {
  return (
    "curl -fsSL '" +
    origin +
    "/api/factory/worker/install.sh' | sh -s -- '" +
    origin +
    "' " +
    payload
  );
}

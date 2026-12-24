import type { WorkerOs } from "@t3tools/contracts/factoryFleet";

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

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

// curl reads no config file, follows no redirect and fetches only the server's own protocol. Only
// this computer's own address may use plain HTTP. The setup code goes in sh's environment, which
// other accounts can't read, rather than its arguments.
export function workerInstallCommand(origin: string, payload: string) {
  const url = URL.parse(origin);
  const protocol = url?.protocol === "http:" && isLocalCoordinator(url) ? "'=http'" : "'=https'";
  return (
    "curl -q --globoff --proto " +
    protocol +
    " --proto-redir " +
    protocol +
    " --max-redirs 0 -fsSL " +
    shellQuote(origin + "/api/factory/worker/install.sh") +
    " | FACTORY_WORKER_SETUP=" +
    shellQuote(payload) +
    " sh -s -- " +
    shellQuote(origin)
  );
}

// The same for a worker run from this checkout. On Windows the command is for PowerShell.
export function workerCheckoutCommand(os: WorkerOs, launcher: string, payload: string) {
  return os === "windows"
    ? "$env:FACTORY_WORKER_SETUP=" + shellQuote(payload) + "; node " + launcher + " --setup"
    : "FACTORY_WORKER_SETUP=" + shellQuote(payload) + " node " + launcher + " --setup";
}

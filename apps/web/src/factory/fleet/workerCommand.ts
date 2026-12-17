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

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

// curl follows no redirect, and over HTTPS refuses any other protocol. Only this computer's own
// address may use plain HTTP.
export function workerInstallCommand(origin: string, payload: string) {
  const url = URL.parse(origin);
  const transport =
    url?.protocol === "http:" && isLocalCoordinator(url)
      ? ""
      : "--proto '=https' --proto-redir '=https' ";
  return (
    "curl " +
    transport +
    "--max-redirs 0 -fsSL " +
    shellQuote(origin + "/api/factory/worker/install.sh") +
    " | sh -s -- " +
    shellQuote(origin) +
    " " +
    shellQuote(payload)
  );
}

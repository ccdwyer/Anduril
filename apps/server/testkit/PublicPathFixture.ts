// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Standalone test process that outlives a killed Vitest worker.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

export type FixtureEvent = { home: string } | { line: string } | { exit: string };

type Command = "restart" | { port: number; env: NodeJS.ProcessEnv };

const home = NodeFS.realpathSync(NodeFS.mkdtempSync("/tmp/factory-public-"));
let server: NodeChildProcess.ChildProcess | undefined;

function send(event: FixtureEvent) {
  if (process.connected) process.send?.(event, () => {});
}

function signal(signal: NodeJS.Signals) {
  // Only the disposable CLI and its helpers belong to this detached group.
  if (!server?.pid) return;
  try {
    process.kill(-server.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function cleanup() {
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}

// The worker owns the IPC pipe across restarts, including while no CLI is running.
process.on("disconnect", () => {
  if (!server) return cleanup();
  signal("SIGTERM");
  setTimeout(() => signal("SIGKILL"), 5000).unref();
});

process.on("message", (command: Command) => {
  if (!process.connected) return;
  if (command === "restart") return signal("SIGKILL");
  const cli = NodePath.resolve(import.meta.dirname, "../src/bin.ts");
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      cli,
      "serve",
      "--no-browser",
      "--host",
      "127.0.0.1",
      "--port",
      String(command.port),
      "--base-dir",
      home,
    ],
    {
      cwd: NodePath.join(home, "web"),
      env: command.env,
      detached: true,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  server = child;
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => send({ line }));
  let spawnError: string | undefined;
  child.once("error", (error) => {
    spawnError = error.message;
  });
  child.once("close", (code, reason) => {
    server = undefined;
    if (process.connected) send({ exit: spawnError ?? String(reason ?? code) });
    else cleanup();
  });
});

send({ home });

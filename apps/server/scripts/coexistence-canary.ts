// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/global-fetch -- Standalone canary that runs the real server as a child process.
/**
 * Proves Anduril leaves an installed T3 Code alone: runs the real server under a throwaway HOME
 * with a fake `~/.t3`, T3 MCP entries and hostile `T3CODE_*` values, then checks T3's files are
 * byte-identical. Run it with `node apps/server/scripts/coexistence-canary.ts`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { APP_CLI_NAME, APP_DEFAULT_PORT, APP_HOME_DIR_NAME } from "@t3tools/contracts/appIdentity";

const serverDir = NodePath.resolve(import.meta.dirname, "..");
const T3_DEFAULT_PORT = 3773;
const POISON = "poison-value-anduril-must-ignore";

/** Values that point Anduril at T3 Code's data or break startup if it ever reads them. */
const hostileT3Environment = (fakeHome: string): Record<string, string> => ({
  T3CODE_HOME: NodePath.join(fakeHome, ".t3"),
  T3CODE_PORT: String(T3_DEFAULT_PORT),
  T3CODE_HOST: "203.0.113.1",
  T3CODE_MODE: "desktop",
  T3CODE_LOG_LEVEL: POISON,
  T3CODE_DEV_AUTH_TOKEN: POISON,
  T3CODE_INSTALL_BIN_DIR: NodePath.join(fakeHome, "t3-bin"),
  T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:9/t3-releases",
  T3CODE_FEATURE_FLAGS: POISON,
  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: POISON,
});

const T3_SENTINELS: Record<string, string> = {
  ".t3/userdata/statev2.sqlite": "T3 database sentinel\n",
  ".t3/userdata/settings.json": '{"sentinel":"t3-settings"}\n',
  ".t3/userdata/secrets/provider.bin": "t3 credential sentinel\n",
  ".t3/userdata/server-runtime.json": '{"port":3773}\n',
  ".t3/runtime/versions/1.0.0/.install-complete": "1.0.0",
  ".claude.json": '{"mcpServers":{"t3-code":{"type":"http","url":"http://127.0.0.1:3773/mcp"}}}\n',
  ".codex/config.toml": '[mcp_servers.t3-code]\nurl = "http://127.0.0.1:3773/mcp"\n',
  ".cursor/mcp.json": '{"mcpServers":{"t3-code":{"url":"http://127.0.0.1:3773/mcp"}}}\n',
  ".local/bin/t3": "#!/bin/sh\necho t3 launcher sentinel\n",
};

export interface CanaryResult {
  readonly ok: boolean;
  readonly failures: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
}

const hashTree = (root: string): Map<string, string> => {
  const hashes = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile())
        hashes.set(
          NodePath.relative(root, full),
          NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(full)).digest("hex"),
        );
    }
  };
  if (NodeFS.existsSync(root)) walk(root);
  return hashes;
};

const portIsFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = NodeNet.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });

const waitForHttp = async (
  port: number,
  child: NodeChildProcess.ChildProcess,
  timeoutMs: number,
) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(2_000),
      });
      await response.body?.cancel();
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return false;
};

const stopChild = (child: NodeChildProcess.ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const force = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill("SIGTERM");
  });

const childEnvironment = (fakeHome: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  // Only what Node needs to run; nothing from the caller's own T3 Code or Anduril setup.
  for (const name of ["PATH", "SystemRoot", "TMPDIR", "TEMP", "TMP", "LANG"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return {
    ...env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: NodePath.join(fakeHome, ".config"),
    XDG_DATA_HOME: NodePath.join(fakeHome, ".local", "share"),
    XDG_CACHE_HOME: NodePath.join(fakeHome, ".cache"),
    ...hostileT3Environment(fakeHome),
  };
};

const runCli = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  NodeChildProcess.spawnSync(process.execPath, ["src/bin.ts", ...args], {
    cwd: serverDir,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });

export async function runCoexistenceCanary(
  options: { readonly startupTimeoutMs?: number } = {},
): Promise<CanaryResult> {
  const failures: Array<string> = [];
  const notes: Array<string> = [];
  const fakeHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "anduril-canary-"));
  let child: NodeChildProcess.ChildProcess | undefined;
  try {
    for (const [relative, contents] of Object.entries(T3_SENTINELS)) {
      const file = NodePath.join(fakeHome, relative);
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(file, contents);
    }
    const before = hashTree(fakeHome);
    const env = childEnvironment(fakeHome);

    const packageJson = JSON.parse(
      NodeFS.readFileSync(NodePath.join(serverDir, "package.json"), "utf8"),
    ) as { readonly bin?: Record<string, string> };
    const binNames = Object.keys(packageJson.bin ?? {});
    if (binNames.length !== 1 || binNames[0] !== APP_CLI_NAME) {
      failures.push(`package bin is ${JSON.stringify(binNames)}, expected ["${APP_CLI_NAME}"]`);
    }
    const version = runCli(["--version"], env);
    if (!version.stdout.trim().startsWith(`${APP_CLI_NAME} v`)) {
      failures.push(
        `\`--version\` printed ${JSON.stringify(version.stdout.trim())} ${version.stderr}`,
      );
    }

    if (!(await portIsFree(APP_DEFAULT_PORT))) {
      failures.push(
        `port ${APP_DEFAULT_PORT} is already in use, so the default-port check cannot run`,
      );
    } else {
      child = NodeChildProcess.spawn(process.execPath, ["src/bin.ts", "serve"], {
        cwd: serverDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout?.on("data", (chunk) => (output += chunk));
      child.stderr?.on("data", (chunk) => (output += chunk));
      const listening = await waitForHttp(
        APP_DEFAULT_PORT,
        child,
        options.startupTimeoutMs ?? 90_000,
      );
      if (!listening) {
        failures.push(
          `the server did not answer on port ${APP_DEFAULT_PORT}. Output:\n${output.slice(-4_000)}`,
        );
      }
      await stopChild(child);
    }

    const andurilHome = NodePath.join(fakeHome, APP_HOME_DIR_NAME);
    if (!NodeFS.existsSync(NodePath.join(andurilHome, "userdata", "statev2.sqlite"))) {
      failures.push(`${APP_HOME_DIR_NAME}/userdata/statev2.sqlite was not created`);
    }

    const after = hashTree(fakeHome);
    const outsideFolders = new Set<string>();
    for (const [relative, hash] of before) {
      if (after.get(relative) !== hash) failures.push(`${relative} changed or disappeared`);
    }
    for (const relative of after.keys()) {
      if (before.has(relative)) continue;
      const top = relative.split(NodePath.sep)[0];
      if (top === APP_HOME_DIR_NAME) continue;
      if (top === ".t3") failures.push(`Anduril wrote ${relative} inside T3 Code's folder`);
      else if (/t3/i.test(relative)) failures.push(`Anduril wrote ${relative} under a T3 name`);
      else outsideFolders.add(relative.split(NodePath.sep).slice(0, 2).join("/"));
    }
    for (const folder of outsideFolders) notes.push(`wrote outside its data folder: ${folder}`);
  } finally {
    if (child) await stopChild(child);
    NodeFS.rmSync(fakeHome, { recursive: true, force: true });
  }
  return { ok: failures.length === 0, failures, notes };
}

if (import.meta.main) {
  const result = await runCoexistenceCanary();
  for (const note of result.notes) console.log(`note: ${note}`);
  for (const failure of result.failures) console.error(`FAIL: ${failure}`);
  console.log(result.ok ? "coexistence canary passed" : "coexistence canary failed");
  process.exitCode = result.ok ? 0 : 1;
}

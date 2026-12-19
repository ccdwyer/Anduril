// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Exercise the real installer, broken HTTP responses and installed SQLite database.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "vite-plus/test";
import {
  APP_CLI_NAME,
  APP_ENV_PREFIX,
  cliExecutableName,
  cliLauncherName,
} from "@t3tools/contracts/appIdentity";
import { cliArchiveFileName, cliArchivePlatformKey } from "@t3tools/shared/cliRelease";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const windows = HostProcess.Platform.defaultValue() === "win32";
const installer = NodePath.resolve(
  import.meta.dirname,
  windows ? "../install.ps1" : "../install.sh",
);
const install = (script: string, env: NodeJS.ProcessEnv) =>
  run(windows ? "powershell.exe" : "sh", windows ? ["-NoProfile", "-File", script] : [script], {
    env,
    timeout: 120_000,
  });

function isolated(home: string) {
  const bin = NodePath.join(home, "bin");
  return {
    HOME: home,
    USERPROFILE: home,
    PATH: bin + NodePath.delimiter + process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    [APP_ENV_PREFIX + "INSTALL_BIN_DIR"]: bin,
    [APP_ENV_PREFIX + "HOME"]: NodePath.join(home, "data"),
    [APP_ENV_PREFIX + "TELEMETRY_ENABLED"]: "false",
    ...(windows
      ? {
          PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE,
          PATHEXT: process.env.PATHEXT,
          ComSpec: process.env.ComSpec,
          LOCALAPPDATA: home,
          APPDATA: home,
        }
      : {}),
  };
}

async function listen(server: NodeHttp.Server) {
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback port");
  return address.port;
}

it("offers source instructions when there is no stable release", async () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-empty-"));
  const server = NodeHttp.createServer((_, res) => res.writeHead(404).end());
  try {
    const port = await listen(server);
    const script = NodePath.join(home, NodePath.basename(installer));
    NodeFS.writeFileSync(
      script,
      NodeFS.readFileSync(installer, "utf8").replace(
        "https://github.com/" + (windows ? "$repo" : "${repo}") + "/releases/latest",
        `http://127.0.0.1:${port}/latest`,
      ),
    );
    await expect(install(script, isolated(home))).rejects.toThrow(
      /No stable release[\s\S]*install.md#build-from-source/,
    );
  } finally {
    server.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
});

if (!windows) {
  it("directs Intel Mac users to the source guide before downloading", async () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-intel-"));
    try {
      const bin = NodePath.join(home, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n',
        { mode: 0o755 },
      );
      await expect(install(installer, isolated(home))).rejects.toThrow(
        /On Intel Macs, build .* from source .*install.md#build-from-source/,
      );
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
}

async function serve(executable: string, env: NodeJS.ProcessEnv) {
  const socket = NodeHttp.createServer();
  const port = await listen(socket);
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const child = NodeChildProcess.spawn(
    executable,
    ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
    { env, stdio: "ignore" },
  );
  const stopped = NodeEvents.EventEmitter.once(child, "exit");
  try {
    await expect
      .poll(
        async () => {
          const response = await fetch(`http://127.0.0.1:${port}/`, {
            signal: AbortSignal.timeout(2000),
          }).catch(() => undefined);
          return response?.ok ? response.text() : "";
        },
        { timeout: 60_000 },
      )
      .toContain('<div id="root"');
  } finally {
    child.kill();
    await stopped;
  }
}

// Release jobs supply two independently built archives. Ordinary CI exercises the installer fixture above.
const directory = process.env.RELEASE_MIRROR_DIR;
if (directory) {
  it("keeps the old runtime through failed downloads and reopens its database after update", async () => {
    const key = cliArchivePlatformKey(
      HostProcess.Platform.defaultValue(),
      HostProcess.Architecture.defaultValue(),
    );
    if (!key) throw new Error("Unsupported release runner");
    const [old, next] = NodeFS.readdirSync(directory)
      .filter((name) => /^v\d+\.\d+\.\d+$/.test(name))
      .map((name) => name.slice(1))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    if (!old || !next) throw new Error("Expected two version directories");
    const assets = new Map<string, string>();
    for (const version of [old, next]) {
      const name = cliArchiveFileName(version, key);
      const folder = NodePath.join(directory, "v" + version);
      const file = NodePath.join(folder, name);
      const sums = NodePath.join(folder, "SHA256SUMS");
      const hash = NodeCrypto.createHash("sha256");
      for await (const chunk of NodeFS.createReadStream(file)) hash.update(chunk);
      NodeFS.writeFileSync(sums, hash.digest("hex") + "  " + name + "\n");
      assets.set("/v" + version + "/" + name, file);
      assets.set("/v" + version + "/SHA256SUMS", sums);
    }
    let fault = "";
    const server = NodeHttp.createServer((req, res) => {
      const file = assets.get(req.url ?? "");
      if (!file) return res.writeHead(404).end();
      if (file.endsWith("SHA256SUMS")) {
        const body = NodeFS.readFileSync(file, "utf8");
        return res.end(fault === "checksum" ? body.replace(/^.{64}/, "0".repeat(64)) : body);
      }
      if (fault === "missing") return res.writeHead(404).end();
      if (fault === "cut")
        return res.writeHead(200, { "Content-Length": 1024, Connection: "close" }).end("truncated");
      NodeFS.createReadStream(file).pipe(res);
    });
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-mirror-"));
    try {
      const port = await listen(server);
      const env = {
        ...isolated(home),
        [APP_ENV_PREFIX + "RELEASE_BASE_URL"]: `http://127.0.0.1:${port}`,
      };
      const cli = NodePath.join(home, "bin", cliLauncherName(HostProcess.Platform.defaultValue()));
      const command = (args: string[]) =>
        windows
          ? run("cmd.exe", ["/d", "/c", cliLauncherName("win32"), ...args], {
              env,
              cwd: home,
              timeout: 120_000,
            })
          : run(cli, args, { env, timeout: 120_000 });
      // A shell wrapping the server would leave the child running when the test stops it.
      const installed = (value: string) =>
        windows
          ? NodePath.join(home, "data", "runtime", "versions", value, cliExecutableName("win32"))
          : cli;
      const version = async (value: string) =>
        expect((await command(["--version"])).stdout.trim()).toBe(`${APP_CLI_NAME} v${value}`);
      await install(installer, { ...env, [APP_ENV_PREFIX + "VERSION"]: old });
      await version(old);
      await serve(installed(old), env);
      const db = NodePath.join(home, "data", "userdata", "statev2.sqlite");
      {
        using connection = new NodeSqlite.DatabaseSync(db);
        connection.exec(
          "CREATE TABLE release_probe (value TEXT); INSERT INTO release_probe VALUES ('saved')",
        );
      }
      for (fault of ["checksum", "missing", "cut"]) {
        await expect(
          install(installer, { ...env, [APP_ENV_PREFIX + "VERSION"]: next }),
        ).rejects.toThrow();
        await version(old);
        await expect(command(["update", next])).rejects.toThrow();
        await version(old);
      }
      fault = "";
      if (!windows)
        await expect(
          run("sh", ["-c", 'ulimit -f 128 && exec sh "$1"', "sh", installer], {
            env: { ...env, [APP_ENV_PREFIX + "VERSION"]: next },
          }),
        ).rejects.toThrow();
      await version(old);
      await command(["update", next]);
      await version(next);
      await serve(installed(next), env);
      {
        using connection = new NodeSqlite.DatabaseSync(db, { readOnly: true });
        expect(connection.prepare("SELECT value FROM release_probe").get()?.value).toBe("saved");
      }
      await command(["uninstall", "--yes"]);
      await expect
        .poll(() => NodeFS.existsSync(NodePath.join(home, "data", "runtime")), { timeout: 30_000 })
        .toBe(false);
      expect(NodeFS.existsSync(cli)).toBe(false);
    } finally {
      server.close();
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
}

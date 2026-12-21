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
const install = (script: string, env: NodeJS.ProcessEnv, cwd?: string) =>
  run(windows ? "powershell.exe" : "sh", windows ? ["-NoProfile", "-File", script] : [script], {
    env,
    ...(cwd === undefined ? {} : { cwd }),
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

/** PowerShell wraps errors at the console width, so compare text without its spaces. */
const unwrapped = (text: string) => text.replace(/\s+/g, "");

/** The installer with GitHub replaced by a local server that serves `files` and records every request. */
async function fakeGitHub(files: ReadonlyMap<string, string | Buffer> = new Map()) {
  await using stack = new AsyncDisposableStack();
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-github-"));
  stack.defer(() => NodeFS.rmSync(home, { recursive: true, force: true }));
  const requests: string[] = [];
  const server = NodeHttp.createServer((request, response) => {
    const path = (request.url ?? "").replace(/\?.*/, "");
    requests.push(path);
    const file = files.get(path);
    response.writeHead(file === undefined ? 404 : 200).end(file);
  });
  const port = await listen(server);
  stack.defer(() => void server.close());
  const script = NodePath.join(home, NodePath.basename(installer));
  NodeFS.writeFileSync(
    script,
    NodeFS.readFileSync(installer, "utf8").replace(
      /https:\/\/(?:api\.)?github\.com/g,
      `http://127.0.0.1:${port}`,
    ),
  );
  const resources = stack.move();
  return {
    home,
    requests,
    /** Whether the installer succeeded, and everything it printed, unwrapped. */
    install: (variables: Readonly<Record<string, string>>) =>
      install(
        script,
        {
          ...isolated(home),
          ...Object.fromEntries(
            Object.entries(variables).map(([name, value]) => [APP_ENV_PREFIX + name, value]),
          ),
        },
        home,
      ).then(
        ({ stdout, stderr }) => ({ installed: true, output: unwrapped(stdout + stderr) }),
        (error: { stdout?: string; stderr?: string }) => ({
          installed: false,
          output: unwrapped(`${error.stdout}${error.stderr}`),
        }),
      ),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

it.each([
  [undefined, "stable", "/ccdwyer/Anduril/releases/latest"],
  ["acme/my.fork", "stable", "/acme/my.fork/releases/latest"],
  ["acme/my.fork", "nightly", "/repos/acme/my.fork/releases"],
])(
  "asks only repository %s for a %s release, and names it when there is none",
  async (repository, channel, request) => {
    await using github = await fakeGitHub();
    const { installed, output } = await github.install({
      CHANNEL: channel,
      ...(repository ? { REPOSITORY: repository } : {}),
    });
    expect(installed).toBe(false);
    const name = repository ?? "ccdwyer/Anduril";
    expect(output).toContain(
      unwrapped(`No ${channel} release of Anduril is available from ${name} yet`),
    );
    expect(output).toContain(`/${name}/blob/main/docs/user/install.md#build-from-source`);
    expect(github.requests).toEqual([request]);
  },
);

it("refuses a malformed repository before any request, and never runs it", async () => {
  await using github = await fakeGitHub();
  const before = NodeFS.readdirSync(github.home);
  const malformed = [
    "acme",
    "acme/",
    "/fork",
    "acme/fork/more",
    "acme/..",
    "../fork",
    "https://github.com/acme/fork",
    "acme/fork?tab=x",
    "acme/fork\n",
    "acme/fork\nacme/other",
    "acme/fork; echo > ran",
    "$(echo > ran)/fork",
    "`echo > ran`/fork",
    'acme/fork"; echo > ran; "',
    "acme/fork'; echo > ran; '",
  ];
  await Promise.all(
    malformed.map(async (repository) => {
      const { installed, output } = await github.install({
        REPOSITORY: repository,
        VERSION: "1.2.3",
      });
      expect(installed, repository).toBe(false);
      expect(output, repository).toContain(
        unwrapped("ANDURIL_REPOSITORY must be a GitHub repository"),
      );
    }),
  );
  expect(github.requests).toEqual([]);
  expect(NodeFS.readdirSync(github.home)).toEqual(before);
});

it("stops before the archive when the repository does not have the requested version", async () => {
  await using github = await fakeGitHub();
  const { installed, output } = await github.install({ REPOSITORY: "acme/fork", VERSION: "1.2.3" });
  expect(installed).toBe(false);
  expect(output).toMatch(/anduril1\.2\.3hasnoreleasearchivefor[\w-]+inacme\/fork;/);
  expect(github.requests).toEqual(["/acme/fork/releases/download/v1.2.3/SHA256SUMS"]);
});

if (!windows) {
  it("says which repository it installed from, and when it reused another copy", async () => {
    const key = cliArchivePlatformKey(
      HostProcess.Platform.defaultValue(),
      HostProcess.Architecture.defaultValue(),
    );
    if (!key) throw new Error("Unsupported release runner");
    const name = cliArchiveFileName("1.2.3", key);
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "release-archive-"));
    try {
      const stem = name.replace(".tar.gz", "");
      NodeFS.mkdirSync(NodePath.join(folder, stem));
      NodeFS.writeFileSync(NodePath.join(folder, stem, APP_CLI_NAME), "#!/bin/sh\n", {
        mode: 0o755,
      });
      await run("tar", ["-czf", NodePath.join(folder, name), "-C", folder, stem]);
      const archive = NodeFS.readFileSync(NodePath.join(folder, name));
      const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
      const release = "/acme/fork/releases/download/v1.2.3/";
      await using github = await fakeGitHub(
        new Map<string, string | Buffer>([
          [release + "SHA256SUMS", `${digest}  ${name}\n`],
          [release + name, archive],
        ]),
      );
      const first = await github.install({ REPOSITORY: "acme/fork", VERSION: "1.2.3" });
      expect(first.output).toContain(unwrapped("Installing Anduril 1.2.3 from acme/fork"));
      expect(first.installed).toBe(true);
      const asked = github.requests.length;
      const second = await github.install({ REPOSITORY: "other/app", VERSION: "1.2.3" });
      expect(second.output).toContain(unwrapped("Nothing was downloaded from other/app"));
      expect(second.output).not.toContain("acme/fork");
      expect(github.requests).toHaveLength(asked);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
}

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

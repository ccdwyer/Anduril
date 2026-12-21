import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "../../packages/shared/src/HostProcess.ts";
import { APP_ENV_PREFIX } from "../../packages/contracts/src/appIdentity.ts";
import { RELEASE_REPOSITORY } from "../../scripts/lib/release-repository.ts";
import { archiveName, checkVersion, runners } from "./anduril-release.mjs";

export function buildEnvironment(env) {
  const keep =
    /^(?:PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|TMPDIR|RUNNER_TEMP|GITHUB_ACTIONS|CARGO_HOME|RUSTUP_HOME|SDKROOT|DEVELOPER_DIR|npm_config_store_dir)$/i;
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => keep.test(key))),
    // Compiled in: an installed copy finds its updates and links through it.
    T3CODE_DESKTOP_UPDATE_REPOSITORY: RELEASE_REPOSITORY,
  };
}

function build() {
  const host = HostProcess.Platform.defaultValue();
  const arch = HostProcess.Architecture.defaultValue();
  const key = host + "-" + arch;
  if (!Object.hasOwn(runners, key) || key !== process.env.RELEASE_TARGET)
    throw new Error("The runner does not match the selected target.");
  const version = process.env.RELEASE_VERSION;
  const old = JSON.parse(NodeFS.readFileSync("apps/server/package.json", "utf8")).version;
  checkVersion(version, [old], []);
  for (const dir of [".", "apps/web", "apps/server"]) {
    if (
      NodeFS.readdirSync(dir).some((file) =>
        /^\.env(?:\.(?:local|production|production\.local))?$/.test(file),
      )
    )
      throw new Error("Build in a clean checkout without local environment files.");
  }
  const env = buildEnvironment(process.env);
  const vp = NodePath.resolve("node_modules/vite-plus/bin/vp");
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cli-run-"));
  const mirror = NodePath.join(scratch, "mirror");
  const run = (command, args, cwd = ".") =>
    NodeChildProcess.execFileSync(command, args, { env, stdio: "inherit", cwd });
  const node = (args, cwd) => run(process.execPath, args, cwd);
  try {
    const platform = host === "darwin" ? "mac" : host === "win32" ? "win" : "linux";
    const monitor = "t3-resource-monitor" + (platform === "win" ? ".exe" : "");
    const resources = NodePath.join(scratch, "resource-monitor");
    NodeFS.mkdirSync(NodePath.join(resources, key), { recursive: true });
    const paths = [NodeOS.homedir(), env.CARGO_HOME, env.RUSTUP_HOME, process.cwd()].filter(
      Boolean,
    );
    env.CARGO_ENCODED_RUSTFLAGS = paths
      .map((path, index) => `--remap-path-prefix=${path}=/build/${index}`)
      .join("\x1f");
    run("cargo", [
      "build",
      "--locked",
      "--release",
      "--manifest-path",
      "native/resource-monitor/Cargo.toml",
      "-j2",
    ]);
    NodeFS.copyFileSync(
      NodePath.join("native/resource-monitor/target/release", monitor),
      NodePath.join(resources, key, monitor),
    );
    for (const stamp of [old, version]) {
      env.APP_VERSION = stamp;
      node([vp, "build"], "apps/web");
      NodeFS.rmSync("apps/server/dist/client", { force: true, recursive: true });
      NodeFS.cpSync("apps/web/dist", "apps/server/dist/client", { recursive: true });
      node(["apps/server/scripts/cli.ts", "build-exe"]);
      const folder = NodePath.join(mirror, "v" + stamp);
      node([
        "scripts/build-cli-archive.ts",
        "--platform",
        platform,
        "--arch",
        arch,
        "--version",
        stamp,
        "--resource-monitor-dir",
        resources,
        "--output-dir",
        folder,
      ]);
    }
    const name = archiveName(version, key);
    const archive = NodePath.join(mirror, "v" + version, name);
    const home = NodePath.join(scratch, "home");
    NodeFS.mkdirSync(home);
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      [APP_ENV_PREFIX + "HOME"]: NodePath.join(home, "data"),
      [APP_ENV_PREFIX + "INSTALL_BIN_DIR"]: NodePath.join(home, "bin"),
    });
    node(["scripts/smoke-cli-archive.ts", "--archive", archive, "--expect-version", version]);
    env.RELEASE_MIRROR_DIR = mirror;
    node([
      vp,
      "test",
      "run",
      "scripts/anduril/release-mirror.test.ts",
      "--maxWorkers=2",
      "--testTimeout=600000",
    ]);
    NodeFS.mkdirSync("release-cli");
    NodeFS.copyFileSync(archive, NodePath.join("release-cli", name));
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) build();

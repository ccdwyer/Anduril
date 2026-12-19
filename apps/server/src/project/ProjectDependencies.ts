// oxlint-disable-next-line effecttsgo/node-builtin-import -- Incrementally hash bounded manifests and binary lockfiles without retaining all bytes.
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as SemVer from "effect/SemVer";
import * as SemVerRange from "effect/SemVerRange";
import { parse as parseToml } from "smol-toml";
import { npmShimExecutable, resolveCommandPaths } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Yaml from "yaml";
import * as ProcessRunner from "../processRunner.ts";

type Manager = "npm" | "pnpm" | "yarn" | "bun";
export interface DependencyStatus {
  readonly kind:
    | "none"
    | "ready"
    | "missing"
    | "manager-missing"
    | "ambiguous"
    | "unsupported"
    | "failed";
  readonly manager: string | null;
  readonly fingerprint: string | null;
  readonly setting?: "install.security.scanner" | "bunfig.toml";
  readonly requiredVersion?: string;
  readonly directories?: readonly string[];
  /** Keep the declared patterns so Git sees deleted workspaces too. */
  readonly workspaces?: readonly string[];
}

const locks: ReadonlyArray<readonly [string, Manager]> = [
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
];
const settingsFiles = [".npmrc", ".yarnrc", ".yarnrc.yml", "pnpm-workspace.yaml", "bunfig.toml"];
/** Files in the project folder itself that decide which packages it needs. */
export const packageFiles = ["package.json", ...locks.map(([file]) => file), ...settingsFiles];
const unsupported: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.(?:slnx?|[cf]sproj|vbproj)$/i, ".NET"],
  [/^(?:pyproject\.toml|requirements\.txt|Pipfile|setup\.py)$/, "Python"],
  [/^Cargo\.toml$/, "Cargo"],
  [/^go\.mod$/, "Go"],
  [/^Gemfile$/, "Bundler"],
  [/^pom\.xml$/, "Maven"],
  [/^build\.gradle(?:\.kts)?$/, "Gradle"],
  [/^composer\.json$/, "Composer"],
  [/^Package\.swift$/, "Swift"],
  [/^pubspec\.yaml$/, "Dart"],
];

const packages = Schema.Array(Schema.String);
const dependencyMap = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const decodeManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      packageManager: Schema.optionalKey(Schema.String),
      dependencies: dependencyMap,
      devDependencies: dependencyMap,
      optionalDependencies: dependencyMap,
      workspaces: Schema.optionalKey(Schema.Union([packages, Schema.Struct({ packages })])),
    }),
  ),
);
const decodePackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      version: Schema.String,
    }),
  ),
);
const decodeLock = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      packages: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.Struct({ version: Schema.optionalKey(Schema.String) })),
      ),
    }),
  ),
);
const decodeSettings = Schema.decodeUnknownEffect(
  Schema.Struct({
    packages: Schema.optionalKey(packages),
    nodeLinker: Schema.optionalKey(Schema.String),
    plugins: Schema.optionalKey(Schema.Unknown),
  }),
);
const readSettings = (text: string) =>
  Effect.try({
    try: (): unknown => Yaml.parse(text, { maxAliasCount: 10 }) ?? {},
    catch: () => "invalid settings" as const,
  }).pipe(Effect.flatMap(decodeSettings));

function matchesRange(version: string, range: string) {
  const actual = SemVer.parse(version);
  const expected = SemVerRange.parse(range);
  return (
    actual._tag === "Success" &&
    (expected._tag === "Failure" || SemVerRange.matches(expected.success, actual.success))
  );
}

function bunSetting(text: string) {
  try {
    const settings = parseToml(text);
    const install = settings.install;
    if (install && typeof install === "object" && "security" in install) {
      const security = install.security;
      if (security && typeof security === "object" && "scanner" in security)
        return "install.security.scanner" as const;
    }
    return undefined;
  } catch {
    return "bunfig.toml" as const;
  }
}

const marker = ".anduril-dependencies";
const status = (
  kind: DependencyStatus["kind"],
  manager: string | null = null,
  fingerprint: string | null = null,
): DependencyStatus => ({ kind, manager, fingerprint });
const timestamp = (info: FileSystem.File.Info) => Option.getOrUndefined(info.mtime)?.getTime() ?? 0;

const executable = Effect.fn("ProjectDependencies.executable")(function* (
  manager: Manager,
  root: string,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const windows = (yield* HostProcess.Platform) === "win32";
  const env = yield* HostProcess.Environment;
  const realRoot = yield* fs.realPath(root);
  const outside = (file: string) => workspaceRelativeFilePath(file, realRoot) === null;
  const delimiter = windows ? ";" : ":";
  const PATH = (env.PATH ?? env.Path ?? env.path ?? "")
    .split(delimiter)
    .filter((dir) => path.isAbsolute(dir) && outside(path.resolve(dir)))
    .join(delimiter);
  const find = Effect.fnUntraced(function* (name: string) {
    const file = yield* resolveCommandPaths(name, {
      env: { ...env, PATH },
      until: path.isAbsolute,
    }).pipe(Effect.map((matches) => matches.find(path.isAbsolute)));
    return file && outside(yield* fs.realPath(file)) ? file : null;
  });
  const git = yield* find("git");
  const command = yield* find(manager);
  const node = manager === "bun" ? undefined : yield* find("node");
  if (manager !== "bun" && !node) return null;
  if (!command) {
    if (!node || (manager !== "pnpm" && manager !== "yarn")) return null;
    const corepack = yield* find("corepack");
    if (!corepack) return null;
    if (!windows || /\.exe$/i.test(corepack))
      return { command: corepack, args: [manager], PATH, git, corepack: true };
    const cli = path.join(path.dirname(corepack), "node_modules/corepack/dist/corepack.js");
    if (!/\.exe$/i.test(node) || !(yield* fs.exists(cli)) || !outside(yield* fs.realPath(cli)))
      return null;
    return { command: node, args: [cli, manager], PATH, git, corepack: true };
  }
  if (!windows || /\.exe$/i.test(command)) {
    const resolved = yield* fs.realPath(command);
    const corepack = /[/\\]corepack[/\\]dist[/\\](?:npm|pnpm|yarn)\.js$/i.test(resolved);
    return { command, args: [], PATH, git, corepack };
  }
  // Batch launchers require a shell. Use only known adjacent entry points from the tool installation.
  const native = npmShimExecutable(command);
  if (native && outside(yield* fs.realPath(native)))
    return { command: native, args: [], PATH, git };
  if (!node || !/\.exe$/i.test(node)) return null;
  const entry = {
    npm: "npm/bin/npm-cli.js",
    pnpm: "pnpm/bin/pnpm.cjs",
    yarn: "yarn/bin/yarn.js",
    bun: "",
  };
  for (const file of [entry[manager], "corepack/dist/" + manager + ".js"]) {
    const cli = path.join(path.dirname(command), "node_modules", file);
    if (
      (yield* fs.stat(cli).pipe(Effect.orElseSucceed(() => null)))?.type === "File" &&
      outside(yield* fs.realPath(cli))
    )
      return { command: node, args: [cli], PATH, git, corepack: file.startsWith("corepack/") };
  }
  return null;
});

function installArgs(manager: Manager, locked: boolean, modernYarn: boolean, git: string | null) {
  const frozen = locked ? "--frozen-lockfile" : "--no-lockfile";
  switch (manager) {
    case "npm":
      return [
        "install",
        "--global=false",
        "--no-save",
        ...(locked ? [] : ["--package-lock=false"]),
        "--include=dev",
        "--ignore-scripts",
        // A project's .npmrc can name any file as Git, which npm runs even without scripts.
        git ? "--git=" + git : "--no-git",
        "--no-audit",
        "--no-fund",
      ];
    case "pnpm":
      return ["install", frozen, "--ignore-scripts", "--ignore-pnpmfile", "--prod=false"];
    case "yarn":
      return modernYarn
        ? ["install", "--immutable", "--mode=skip-build"]
        : ["install", frozen, "--ignore-scripts", "--non-interactive", "--production=false"];
    case "bun":
      return ["install", ...(locked ? ["--frozen-lockfile"] : []), "--no-save", "--ignore-scripts"];
  }
}

interface Inspection {
  readonly state: DependencyStatus;
  readonly launch?: {
    readonly command: string;
    readonly args: readonly string[];
    readonly PATH: string;
  };
}

const inspect = Effect.fn("ProjectDependencies.inspect")(function* (
  root: string,
  installed?: string,
): Effect.fn.Return<
  Inspection,
  Schema.SchemaError | PlatformError.PlatformError | "invalid input" | "invalid settings",
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const contents = yield* fs.readDirectory(root);
  // Where names ignore case, tools also read "Bunfig.toml", which the checks below would miss.
  for (const file of packageFiles)
    if (!contents.includes(file) && (yield* fs.exists(path.join(root, file))))
      return { state: status("unsupported") };
  if (!contents.includes("package.json")) {
    const other = unsupported.find(([pattern]) => contents.some((name) => pattern.test(name)));
    return { state: other ? status("unsupported", other[1]) : status("none") };
  }
  const hash = NodeCrypto.createHash("sha256");
  let newest = 0;
  let remaining = 32 * 1024 * 1024;
  const read = Effect.fnUntraced(function* (name: string) {
    const file = path.join(root, name);
    const info = yield* fs.lstat(file);
    remaining -= Number(info.size);
    if (info.type !== "File" || remaining < 0) return yield* Effect.fail("invalid input" as const);
    newest = Math.max(newest, timestamp(info));
    const bytes = yield* fs.readFile(file);
    hash.update(name + "\0" + bytes.length + "\0").update(bytes);
    return new TextDecoder().decode(bytes);
  });
  const manifest = yield* decodeManifest(yield* read("package.json"));
  const present = locks.filter(([file]) => contents.includes(file));
  const declared = manifest.packageManager?.split("@")[0];
  if (
    declared !== undefined &&
    declared !== "npm" &&
    declared !== "pnpm" &&
    declared !== "yarn" &&
    declared !== "bun"
  )
    return { state: status("unsupported") };
  if (
    manifest.packageManager &&
    !/^(?:npm|pnpm|yarn|bun)(?:@\d+(?:\.\d+){0,2}(?:[-+][A-Za-z0-9._-]+)?)?$/.test(
      manifest.packageManager,
    )
  )
    return { state: status("unsupported") };
  const [lock, chosen] = present[0] ?? [];
  if (present.length > 1 || (chosen && declared && chosen !== declared))
    return { state: status("ambiguous") };
  const manager = declared ?? chosen ?? "npm";
  const lockText = lock ? yield* read(lock) : "";
  const versions = manager === "npm" && lock ? (yield* decodeLock(lockText)).packages : undefined;
  const config = new Map<string, string>();
  for (const file of settingsFiles) {
    if (contents.includes(file)) config.set(file, yield* read(file));
  }
  // Bun runs the scanner a project names here during an install, and has no option to turn it off.
  if (manager === "bun") {
    const setting = bunSetting(config.get("bunfig.toml") ?? "");
    if (setting) return { state: { ...status("unsupported", manager), setting } };
  }
  const modernYarn =
    manager === "yarn" &&
    (config.has(".yarnrc.yml") ||
      /^yarn@(?:[2-9]|\d{2,})\./.test(manifest.packageManager ?? "") ||
      lockText.includes("__metadata:"));
  if (modernYarn) {
    const settings = yield* readSettings(config.get(".yarnrc.yml") ?? "");
    if (settings.nodeLinker !== "node-modules" || settings.plugins || !lock)
      return { state: status("unsupported", manager) };
  }

  const declaredWorkspaces = manifest.workspaces;
  let workspaces =
    declaredWorkspaces && "packages" in declaredWorkspaces
      ? declaredWorkspaces.packages
      : declaredWorkspaces;
  if (manager === "pnpm" && config.has("pnpm-workspace.yaml"))
    workspaces =
      (yield* readSettings(config.get("pnpm-workspace.yaml") ?? "")).packages ?? workspaces;
  const manifests = new Map([["", manifest]]);

  if (workspaces?.length) {
    // Bound traversal and refuse external roots, recursive globs and executable path syntax.
    if (
      workspaces.length > 128 ||
      workspaces.some(
        (glob) =>
          glob.split("/").length > 8 ||
          glob.split("*").length > 3 ||
          !glob
            .split("/")
            .every((part) => part === "*" || /^[a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*$/.test(part)),
      )
    )
      return { state: status("unsupported", manager) };
    // The fingerprint covers the manifests in order, and a glob's order is not stable.
    const files = (yield* fs.glob(
      workspaces.map((glob) => glob + "/package.json"),
      { root },
    )).toSorted();
    if (files.length > 512) return { state: status("unsupported", manager) };
    const realRoot = yield* fs.realPath(root);
    for (const file of files) {
      if ((yield* fs.realPath(path.join(root, file))) !== path.join(realRoot, file))
        return { state: status("unsupported", manager) };
      manifests.set(
        file.slice(0, -"package.json".length),
        yield* decodeManifest(yield* read(file)),
      );
    }
  }

  const required = [];
  const directories: string[] = [];
  for (const [dir, pkg] of manifests) {
    for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      if (
        !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name) ||
        name.startsWith("@../") ||
        name.startsWith("@./")
      )
        return { state: status("unsupported", manager) };
      if (!Object.hasOwn(pkg.optionalDependencies ?? {}, name)) required.push({ dir, name, range });
    }
    const modules = path.join(root, dir, "node_modules");
    const existing = yield* fs.lstat(modules).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (existing && existing.type !== "Directory") return { state: status("unsupported", manager) };
    if (existing) directories.push(dir.slice(0, -1));
  }
  const patterns = workspaces?.map((glob) => glob + "/package.json") ?? [];
  if (!required.length) return { state: { ...status("none"), workspaces: patterns } };
  const fingerprint = hash.digest("hex");
  const result = (kind: DependencyStatus["kind"]) => ({
    ...status(kind, manager, fingerprint),
    ...(patterns.length ? { workspaces: patterns } : {}),
  });
  if (required.length > 8192) return { state: status("unsupported", manager) };
  const tool = yield* executable(manager, root).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => null),
  );
  const requiredVersion = manifest.packageManager?.split("@")[1]?.split("+")[0];
  const unavailable = {
    state: { ...result("manager-missing"), ...(requiredVersion ? { requiredVersion } : {}) },
  };
  if (!tool) return unavailable;
  // Probe outside the checkout so a version check cannot load project plugins or download a manager.
  const runner = yield* ProcessRunner.ProcessRunner;
  const probe = yield* runner
    .run({
      command: tool.command,
      args: [...tool.args, "--version"],
      shell: false,
      cwd: yield* HostProcess.HomeDirectory,
      timeout: "5 seconds",
      maxOutputBytes: 4096,
      env: {
        PATH: tool.PATH,
        COREPACK_ENABLE_NETWORK: "0",
        COREPACK_ENABLE_AUTO_PIN: "0",
        COREPACK_ENV_FILE: "0",
        YARN_IGNORE_PATH: "1",
      },
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (
    !probe ||
    probe.code !== 0 ||
    probe.timedOut ||
    probe.stdoutTruncated ||
    probe.stdoutInvalidUtf8
  )
    return unavailable;
  const actual = SemVer.parse(probe.stdout.trim());
  if (actual._tag === "Failure") return unavailable;
  // Outside the checkout Corepack and self-managing pnpm report their default, not the project's version.
  if (
    requiredVersion &&
    !tool.corepack &&
    !(manager === "pnpm" && actual.success.major >= 10) &&
    actual.success.major !== Number(requiredVersion.split(".")[0])
  )
    return unavailable;
  const missing = {
    state: result("missing"),
    launch: {
      command: tool.command,
      PATH: tool.PATH,
      args: [...tool.args, ...installArgs(manager, !!lock, modernYarn, tool.git)],
    },
  };
  if (!directories.length) return missing;
  const receipt = path.join(root, directories[0] ?? "", "node_modules", marker);
  let proven = installed === fingerprint;
  if (!proven && (yield* fs.exists(receipt))) {
    const info = yield* fs.lstat(receipt);
    if (
      info.type !== "File" ||
      Number(info.size) !== 64 ||
      (yield* fs.readFileString(receipt)) !== fingerprint
    )
      return missing;
    proven = true;
  }

  const checks = yield* Effect.forEach(
    required,
    ({ dir, name, range }) =>
      Effect.gen(function* () {
        const entry = "node_modules/" + name;
        const local = dir && (yield* fs.exists(path.join(root, dir, entry))) ? dir + entry : entry;
        const file = path.join(root, local, "package.json");
        const info = yield* fs.stat(file);
        if (info.type !== "File" || Number(info.size) > 1024 * 1024) return null;
        const pkg = yield* decodePackage(yield* fs.readFileString(file));
        const alias = /^npm:(@[^/]+\/[^@]+|[^@]+)@(.+)$/.exec(range);
        if (pkg.name !== (alias?.[1] ?? name)) return null;
        const pinned = versions?.[local]?.version;
        if (pinned && pkg.version !== pinned) return null;
        const spec = alias?.[2] ?? range.replace(/^workspace:/, "");
        if (!matchesRange(pkg.version, spec)) return null;
        return timestamp(info);
      }).pipe(Effect.orElseSucceed(() => null)),
    { concurrency: 12 },
  );
  if (checks.some((time) => time === null)) return missing;
  if (!proven) {
    const evidence = {
      npm: ".package-lock.json",
      pnpm: ".modules.yaml",
      yarn: modernYarn ? ".yarn-state.yml" : ".yarn-integrity",
      bun: ".bun",
    };
    const info = yield* fs
      .stat(path.join(root, "node_modules", evidence[manager]))
      .pipe(Effect.orElseSucceed(() => null));
    if (info ? timestamp(info) < newest : checks.some((time) => time === null || time < newest))
      return missing;
  }
  return { state: { ...result("ready"), directories } };
});

export const inspectDependencies = Effect.fn("ProjectDependencies.inspectDependencies")(function* (
  root: string,
) {
  return yield* inspect(root).pipe(
    Effect.map(({ state }) => state),
    Effect.orElseSucceed(() => status("failed")),
  );
});

export const installDependencies = Effect.fn("ProjectDependencies.installDependencies")(
  function* (root: string, expectedFingerprint: string) {
    const { state, launch } = yield* inspect(root);
    const failed = status("failed", state.manager, state.fingerprint);
    if (state.fingerprint !== expectedFingerprint) return failed;
    if (!launch) return state;
    const runner = yield* ProcessRunner.ProcessRunner;
    const result = yield* runner
      .run({
        command: launch.command,
        args: launch.args,
        cwd: root,
        shell: false,
        stdin: "",
        timeout: "10 minutes",
        maxOutputBytes: 8192,
        outputMode: "truncate",
        env: {
          PATH: launch.PATH,
          CI: "true",
          npm_config_global: "false",
          npm_config_ignore_scripts: "true",
          YARN_IGNORE_PATH: "1",
          YARN_ENABLE_SCRIPTS: "false",
          // With these on, an install also runs the project's yarn.config.cjs.
          YARN_ENABLE_CONSTRAINTS_CHECKS: "false",
          COREPACK_ENABLE_AUTO_PIN: "0",
          // A project's .corepack.env can choose where the package manager itself comes from.
          COREPACK_ENV_FILE: "0",
          GIT_TERMINAL_PROMPT: "0",
        },
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (!result || result.timedOut || result.code !== 0) return failed;
    const after = yield* inspect(root, expectedFingerprint);
    if (after.state.kind !== "ready" || after.state.fingerprint !== expectedFingerprint)
      return failed;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(root, after.state.directories?.[0] ?? "", "node_modules");
    const temp = yield* fs.makeTempFileScoped({ directory });
    yield* fs.writeFileString(temp, expectedFingerprint);
    yield* fs.rename(temp, path.join(directory, marker));
    return after.state;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => status("failed")),
);

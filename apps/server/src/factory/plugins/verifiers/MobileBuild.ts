// oxlint-disable effecttsgo/node-builtin-import -- Finds the host's lsof once, at load, to read who holds WebDriverAgent's port; asks getconf for the Darwin temp folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { factoryPrivateValues } from "../../ServerEnvironment.ts";
import { ensureCandidateDirectory } from "../../verification/CandidateIsolation.ts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

/**
 * What made a build: the preset's command, each lockfile restore run before it (as
 * "<folder>: <command>"), and the head's blob of each build file they may run.
 * It names the inputs; it does not prove the bytes came from the head's sources.
 */
export const MobileBuildRecipe = Schema.Struct({
  artifactDigest: Schema.optional(Schema.String),
  command: Schema.String,
  isolation: Schema.optional(Schema.Array(Schema.String)),
  restore: Schema.optional(Schema.Array(Schema.String)),
  /** Each build step as "<folder>: <command>", in the order it ran. */
  steps: Schema.optional(Schema.Array(Schema.String)),
  buildEnv: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  files: Schema.Array(Schema.Struct({ path: Schema.String, blob: Schema.String })),
  truncated: Schema.optional(Schema.Boolean),
  // Set when this verdict used the verifier's own earlier build of the same head and settings.
  reusedBuild: Schema.optional(Schema.Struct({ key: Schema.String, builtAtMs: Schema.Number })),
});
export type MobileBuildRecipe = typeof MobileBuildRecipe.Type;

/** A mobile build the verifier made itself, from a clean checkout of exactly this head. */
export interface FreshMobileBuild {
  readonly artifactPath: string;
  readonly headRevision: string;
  readonly recipe?: MobileBuildRecipe;
  /** The process that held WebDriverAgent's port when the build began; the screen is read from it. */
  readonly wdaListenerPid?: number;
}

export const LSOF_BIN =
  ["/usr/sbin/lsof", "/usr/bin/lsof"].find((path) => NodeFS.existsSync(path)) ?? "/usr/sbin/lsof";
export const lsofListenerArgs = (port: number) => ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"];

// `lsof -t` prints one pid per line; a port held by several processes has no one listener.
export const singleListenerPid = (stdout: string): number | null => {
  const pids = new Set(stdout.split(/\s+/).filter(Boolean));
  const pid = pids.size === 1 ? Number([...pids][0]) : NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
};

export const UNBUILT_BINARY =
  "No build was made at this head by the verifier, and a binary already in the working tree is never accepted.";

export const STALE_FRESH_BUILD =
  "The verifier's build was made at another head than the one checked.";

/**
 * The candidate manifest names a source state, `build:<head12>:<digest12>`, not a binary. Only a
 * build the verifier made at that head may stand for it; a binary's own hash never may.
 */
export const bindsToManifest = (buildId: string, headRevision: string) =>
  /^build:[0-9a-f]{12}:[0-9a-f]{12}$/.test(buildId) &&
  buildId.startsWith(`build:${headRevision.slice(0, 12)}:`);

// A path segment that is not empty, `.` or `..`, has no backslash, and has no edge whitespace.
const PATH_SEGMENT = String.raw`(?!\.\.?(?:/|$))[^/\\\s](?:[^/\\]*[^/\\\s])?`;
const NORMAL_PATH = `${PATH_SEGMENT}(?:/${PATH_SEGMENT})*/?$`;

/** A normal path inside the repository, refused at save otherwise. */
export const RELATIVE_PATH_PATTERN = `^${NORMAL_PATH}`;
/** A normal build path; it may be absolute because DerivedData often lives outside the repository. */
export const BUILD_PATH_PATTERN = `^/?${NORMAL_PATH}`;

// Where Android Studio installs the SDK when ANDROID_HOME is not set, under the user's home.
const STANDARD_ANDROID_SDKS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Library/Android/sdk",
  linux: "Android/Sdk",
};

/** The server's own SDK setting, or the standard SDK folder in the server user's real home. */
export const androidSdkFolder = (
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean = NodeFS.existsSync,
): string | undefined => {
  const configured = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (configured) return configured;
  const standard = STANDARD_ANDROID_SDKS[platform];
  const folder = standard && home ? `${home.replace(/\/+$/, "")}/${standard}` : undefined;
  return folder && exists(folder) ? folder : undefined;
};

const BUILD_OUTPUT_TAIL_LINES = 200;
const BUILD_LOG_MAX_BYTES = 16 * 1024 * 1024;
/** A step that writes more than this is stopped: real builds write a few MiB. */
export const BUILD_OUTPUT_STOP_BYTES = 256 * 1024 * 1024;

/**
 * Keeps everything a build wrote to stdout and stderr, in the order it came. Past `maxBytes` it
 * keeps the first quarter and the last three quarters, and says how much it left out between.
 */
export const makeBuildLog = (maxBytes = BUILD_LOG_MAX_BYTES) => {
  const headLimit = Math.floor(maxBytes / 4);
  const tailLimit = maxBytes - headLimit;
  let head = Buffer.alloc(0);
  let tail: Array<Buffer> = [];
  let tailBytes = 0;
  let omitted = 0;
  return {
    push: (chunk: Buffer) => {
      if (head.length < headLimit) {
        const room = headLimit - head.length;
        head = Buffer.concat([head, chunk.subarray(0, room)]);
        chunk = chunk.subarray(room);
      }
      if (chunk.length === 0) return;
      tail.push(chunk);
      tailBytes += chunk.length;
      if (tailBytes > 2 * tailLimit) {
        const joined = Buffer.concat(tail);
        omitted += joined.length - tailLimit;
        tail = [joined.subarray(joined.length - tailLimit)];
        tailBytes = tailLimit;
      }
    },
    text: () => {
      const joined = Buffer.concat(tail);
      const cut = Math.max(0, joined.length - tailLimit);
      const dropped = omitted + cut;
      return (
        head.toString("utf8") +
        (dropped > 0 ? `\n[${dropped} bytes of build output omitted here]\n` : "") +
        joined.subarray(cut).toString("utf8")
      );
    },
  };
};

const SECRET_NAME =
  /token|secret|password|passwd|credential|auth|api_?key|private_?key|cookie|session/i;
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
    "[redacted]",
  ],
  // A key whose start fell before the kept window: drop everything up to its end.
  [/^[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/, "[redacted]"],
  [/(authorization\s*[:=]\s*)[^\r\n]+/gi, "$1[redacted]"],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "$1 [redacted]"],
  [
    /\b(\w*(?:token|secret|password|passwd|api[_-]?key|cookie|session)\w*["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi,
    "$1[redacted]",
  ],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@"],
  [
    /\b(?:gh[pousr]_|github_pat_|glpat-|npm_|xox[abpr]-|sk-|sk_live_|rk_live_|AKIA)[A-Za-z0-9_-]{12,}/g,
    "[redacted]",
  ],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]"],
];

interface ScrubOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  /** Values the build was handed, such as a registry token, removed wherever they appear. */
  readonly secrets?: ReadonlyArray<string>;
}

/**
 * A build's output, fit to show a person: no colour codes, no value of a secret-named variable
 * from the server's environment or secret the build was given, no token-shaped text, no home path.
 */
export const scrubBuildText = (text: string, options: ScrubOptions): string => {
  let scrubbed = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r(?!\n)/g, "\n");
  const secrets = [
    ...Object.entries(options.env).flatMap(([name, value]) =>
      value && value.length >= 8 && SECRET_NAME.test(name) ? [value] : [],
    ),
    ...Object.values(factoryPrivateValues()).filter((value) => value.length >= 8),
    ...(options.secrets ?? []).filter((value) => value.length >= 4),
  ].sort((a, b) => b.length - a.length);
  for (const secret of secrets) scrubbed = scrubbed.split(secret).join("[redacted]");
  for (const [pattern, replacement] of SECRET_PATTERNS)
    scrubbed = scrubbed.replace(pattern, replacement);
  if (options.home.length > 1) scrubbed = scrubbed.split(options.home).join("~");
  return scrubbed;
};

/** The scrubbed end of a build's output, short enough for a verdict. */
export const scrubBuildOutput = (
  text: string,
  options: ScrubOptions,
  lines = BUILD_OUTPUT_TAIL_LINES,
): string => scrubBuildText(text, options).split("\n").slice(-lines).join("\n").trim();

const HIGHLIGHT_MAX_LINES = 40;
const HIGHLIGHT_MAX_LINE = 500;

/**
 * The lines of a scrubbed build log that say why it failed: compiler `error:` lines and
 * xcodebuild's failed-commands summary, Gradle's "What went wrong" block, pnpm and npm errors,
 * and CocoaPods' `[!]` lines. Empty when the log has none of them.
 */
export const buildFailureHighlights = (log: string): ReadonlyArray<string> => {
  const lines = log
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  const picked: Array<string> = [];
  const seen = new Set<string>();
  const pick = (line: string) => {
    const short = line.length > HIGHLIGHT_MAX_LINE ? `${line.slice(0, HIGHLIGHT_MAX_LINE)}…` : line;
    if (short.trim() === "" || seen.has(short)) return;
    seen.add(short);
    picked.push(short);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^The following build commands failed:/.test(line)) {
      pick(line);
      for (i++; i < lines.length; i++) {
        const next = lines[i] ?? "";
        pick(next);
        if (/^\(\d+ failures?\)/.test(next) || next.trim() === "") break;
      }
    } else if (/^\* What went wrong:/.test(line)) {
      pick(line);
      for (i++; i < lines.length && !/^\* (Try|Where|Exception is):/.test(lines[i] ?? ""); i++)
        pick(lines[i] ?? "");
      i--;
    } else if (
      /(?:^|[\s:])(?:fatal )?error: /.test(line) ||
      /\bERR_PNPM_\w+/.test(line) ||
      /^npm (?:error|ERR!) /.test(line) ||
      /^\[!\] /.test(line) ||
      /^\s*(?:\w*Error|Error): \S/.test(line)
    )
      pick(line.trim());
  }
  return picked.length > HIGHLIGHT_MAX_LINES
    ? [...picked.slice(0, HIGHLIGHT_MAX_LINES), `… and ${picked.length - HIGHLIGHT_MAX_LINES} more`]
    : picked;
};

/** Why a build step failed, beyond its exit code. */
export type BuildFailureCause =
  | "restore_failed"
  | "registry_auth"
  | "pods_failed"
  | "build_failed"
  | "timeout";

const REGISTRY_AUTH =
  /\b(?:E401|E403|ERR_PNPM_FETCH_40[13]|40[13] Unauthorized|401 - Unauthorized|Unauthorized - 401|403 Forbidden|Forbidden - 403|authentication token not provided|need auth|code E?401)\b/i;

/** The blocked cause of a failed step: what it was doing, read against what it wrote. */
export const buildFailureCause = (
  step: "restore" | "pods" | "build",
  log: string,
): BuildFailureCause => {
  if (step === "restore") return REGISTRY_AUTH.test(log) ? "registry_auth" : "restore_failed";
  if (step === "pods") return "pods_failed";
  // A build script that runs `pod install` itself stops at CocoaPods before any compiler runs.
  return /^\[!\] /m.test(log) && !/The following build commands failed:/.test(log)
    ? "pods_failed"
    : "build_failed";
};

/** The bound secret a preset's private registry reads its token from. */
export const REGISTRY_TOKEN_SECRET = "REGISTRY_TOKEN";

/** Manifest configSchema for the build fields both mobile presets share. */
export const MOBILE_BUILD_CONFIG_PROPERTIES = {
  buildCommand: { type: "string", minLength: 1 },
  buildRecipe: {
    type: "object",
    additionalProperties: false,
    required: ["kind"],
    properties: { kind: { const: "expo" }, configuration: { enum: ["Release", "Debug"] } },
  },
  buildEnv: { type: "object", additionalProperties: { type: "string" } },
  privateRegistry: {
    type: "object",
    additionalProperties: false,
    required: ["url"],
    properties: { url: { type: "string", minLength: 1 }, scope: { type: "string", minLength: 1 } },
  },
  verificationBudgetMs: { type: "integer", minimum: 1 },
} as const;

/** The programs a mobile build step may start. Each step is run directly, never by a shell. */
const MOBILE_BUILD_BINARIES: ReadonlySet<string> = new Set([
  "./gradlew",
  "gradle",
  "xcodebuild",
  "pod",
  "npx",
  "expo",
  "eas",
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
]);
const STEP_SHELL_META = /[\0;&|`$<>()\\\n\r]/;
const INSTALLS =
  /^(?:npm (?:ci|i|install|add)|pnpm (?:i|install|add)|yarn(?: install| add)?|bun (?:i|install|add)|npx (?:--?\S+ )*expo install)(?:\s|$)/;

/**
 * A preset's build command as argv steps: one command, or several joined by `&&`, each started
 * directly with no shell. The verifier restores the lockfile itself, so an install step is refused.
 */
export const parseMobileBuildCommand = (
  command: string,
): { readonly steps: ReadonlyArray<ReadonlyArray<string>> } | { readonly refusal: string } => {
  const steps: Array<ReadonlyArray<string>> = [];
  for (const part of command.trim().split(/\s+&&\s+/)) {
    const argv = part.trim().split(/\s+/).filter(Boolean);
    if (STEP_SHELL_META.test(part) || !MOBILE_BUILD_BINARIES.has(argv[0] ?? ""))
      return {
        refusal: `"${command}" is not a supported build command. Use one command, or several joined by &&, with no other shell operators, each starting with one of ${[...MOBILE_BUILD_BINARIES].join(", ")}.`,
      };
    if (INSTALLS.test(argv.join(" ")))
      return {
        refusal: `"${part.trim()}" installs dependencies, which the verifier does itself from the committed lockfile before the build. Remove it from the build command.`,
      };
    steps.push(argv);
  }
  return { steps };
};

const isInside = (root: string, path: string) => {
  const relative = NodePath.relative(root, path);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
};

/**
 * The first argument of a build step that names a file outside the checkout: by an absolute
 * path, by `..`, or through a committed symlink. A folder outside, such as DerivedData, is allowed.
 */
export const fileOutsideCheckout = (
  argv: ReadonlyArray<string>,
  cwd: string,
  root: string,
): string | undefined => {
  let realRoot = root;
  try {
    realRoot = NodeFS.realpathSync(root);
  } catch {}
  for (const arg of argv) {
    for (const value of arg.includes("=") ? [arg, arg.slice(arg.indexOf("=") + 1)] : [arg]) {
      if (value === "" || value.startsWith("-")) continue;
      const path = NodePath.resolve(cwd, value);
      let real: string;
      try {
        if (!NodeFS.statSync(path).isFile()) continue;
        real = NodeFS.realpathSync(path);
      } catch {
        continue;
      }
      if (!isInside(root, path) || !isInside(realRoot, real)) return value;
    }
  }
  return undefined;
};

const stringList = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** pnpm-workspace.yaml's settings, or nothing when it is missing or does not parse. */
export const parsePnpmWorkspace = (text: string | undefined): unknown => {
  if (text === undefined) return undefined;
  try {
    return parseYaml(text, { merge: true }) as unknown;
  } catch {
    return undefined;
  }
};

/** Stands for a file that exists but does not parse, which the registry check cannot clear. */
const UNREADABLE = Symbol("unreadable");

/** A lockfile or settings file's contents, or UNREADABLE when it exists but does not parse. */
export const parsePackageFile = (text: string | undefined, format: "json" | "yaml"): unknown => {
  if (text === undefined) return undefined;
  const body = text.replace(/^\uFEFF/, "");
  try {
    return format === "json"
      ? (JSON.parse(body) as unknown)
      : (parseYaml(body, { merge: true }) as unknown);
  } catch {
    return UNREADABLE;
  }
};

/**
 * The dependencies a pnpm repository lets run their install scripts: `onlyBuiltDependencies`
 * and `allowBuilds: { name: true }`, from package.json's `pnpm` field or pnpm-workspace.yaml,
 * less `neverBuiltDependencies` and `allowBuilds: { name: false }`.
 */
export const pnpmAllowedBuilds = (
  packageJson: unknown,
  workspace: unknown,
): ReadonlyArray<string> => {
  const sources = [record(record(packageJson).pnpm), record(workspace)];
  const allowed = new Set<string>();
  const denied = new Set<string>();
  for (const source of sources) {
    for (const name of stringList(source.onlyBuiltDependencies)) allowed.add(name);
    for (const name of stringList(source.neverBuiltDependencies)) denied.add(name);
    for (const [name, allow] of Object.entries(record(source.allowBuilds))) {
      if (allow === true) allowed.add(name);
      if (allow === false) denied.add(name);
    }
  }
  return [...allowed].filter((name) => !denied.has(name) && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name));
};

// The verifier owns these: a preset setting them could move the build's home, tools or caches,
// or load code from outside the checkout into every step.
const RESERVED_BUILD_ENV = new Set([
  "PATH",
  "HOME",
  "ZDOTDIR",
  "TMPDIR",
  "TZ",
  "CI",
  "LANG",
  "LC_ALL",
  "SHELL",
  "ENV",
  "BASH_ENV",
  "JAVA_HOME",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "GRADLE_OPTS",
  "GRADLE_USER_HOME",
  "DEVELOPER_DIR",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "CP_HOME_DIR",
  "CP_CACHE_DIR",
  "VP_HOME",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_BINARY",
  "RUBYOPT",
  "RUBYLIB",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PERL5OPT",
]);
const RESERVED_BUILD_ENV_PREFIX = /^(?:DYLD_|LD_|GIT_|NPM_CONFIG_|PNPM_|YARN_|BUN_|COREPACK_|XDG_)/;

/** Names in a preset's `buildEnv` the verifier will not pass, because it owns them. */
export const reservedBuildEnvNames = (env: Readonly<Record<string, string>>) =>
  Object.keys(env).filter(
    (name) => RESERVED_BUILD_ENV.has(name) || RESERVED_BUILD_ENV_PREFIX.test(name),
  );

/** The user npmrc that lets the restore read a private registry. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const privateRegistryNpmrc = (url: string, scope: string | undefined, token: string) => {
  const parsed = URL.parse(url);
  if (!parsed) return null;
  // Over plain http anyone on the path reads the token; only a registry on this machine may use it.
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
  )
    return null;
  const base = `${parsed.host}${parsed.pathname.replace(/\/*$/, "/")}`;
  const registry = `${parsed.protocol}//${base}`;
  return [
    scope
      ? `${scope.startsWith("@") ? scope : `@${scope}`}:registry=${registry}`
      : `registry=${registry}`,
    `//${base}:_authToken=${token}`,
    "",
  ].join("\n");
};

/**
 * The token install's network settings. Environment settings outrank a project `.npmrc`, which
 * could otherwise send the request through its own proxy, trust its own certificate authority,
 * or name its own git program.
 */
export const REGISTRY_INSTALL_ENV = {
  npm_config_git: "git",
  npm_config_noproxy: "*",
  npm_config_proxy: "",
  npm_config_https_proxy: "",
  npm_config_strict_ssl: "true",
  npm_config_ca: "",
  npm_config_cafile: "",
  npm_config_cert: "",
  npm_config_key: "",
  // pnpm 11 and later read only these from the environment, and skip an empty value.
  pnpm_config_git: "git",
  pnpm_config_noproxy: "*",
  pnpm_config_proxy: "",
  pnpm_config_https_proxy: "",
  pnpm_config_strict_ssl: "true",
  pnpm_config_ca: "",
  pnpm_config_cafile: "",
  pnpm_config_cert: "",
  pnpm_config_key: "",
  // Neither may fetch and run the pnpm release package.json names: pnpm 10 asks by one setting,
  // pnpm 11 by another.
  npm_config_manage_package_manager_versions: "false",
  pnpm_config_manage_package_manager_versions: "false",
  pnpm_config_pm_on_fail: "ignore",
  // pnpm 11 and later skip a Node runtime the lockfile pins (devEngines.runtime with onFail
  // "download") and still check the frozen lockfile. pnpm 10 has no such switch, so
  // registryTokenExposure refuses a lockfile that pins one.
  pnpm_config_runtime: "false",
  HTTP_PROXY: undefined,
  HTTPS_PROXY: undefined,
  ALL_PROXY: undefined,
  http_proxy: undefined,
  https_proxy: undefined,
  all_proxy: undefined,
  NODE_EXTRA_CA_CERTS: undefined,
  NODE_TLS_REJECT_UNAUTHORIZED: undefined,
} satisfies NodeJS.ProcessEnv;

const registryBase = (url: string) => {
  const parsed = URL.parse(url);
  return parsed
    ? `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/*$/, "/")}`
    : null;
};

// Settings that could send the token's requests elsewhere, change their auth or trust, load
// another config file, or fetch and run a program (a config dependency, another pnpm release or a
// Node runtime; pnpm 10 ranks pnpm-workspace.yaml over the environment). Any `@scope:…` or
// `//host/:…` key.
const NETWORK_SETTING =
  /^(?:registry|registries|proxy|httpproxy|httpsproxy|noproxy|strictssl|ca|cafile|cert|certfile|key|keyfile|localaddress|userconfig|globalconfig|npmrcauthfile|auth|authtoken|password|username|alwaysauth|git|replaceregistryhost|usenodeversion|configdependencies|pnpmfile|globalpnpmfile|ignorepnpmfile|scriptsshell|scriptshell|shell|nodeoptions|managepackagemanagerversions|pmonfail|runtime|runtimeonfail)$|[:@]|^\/\//;

/** A setting's name as npm and pnpm compare it: any case, `-` or `_`, and `[]` for a list. */
const settingName = (key: string) => key.toLowerCase().replace(/\[\]$/, "").replaceAll(/[-_]/g, "");

/**
 * What in a repository's package manager files could expose the registry token, if anything.
 * While the token is readable, neither an `.npmrc` nor pnpm settings may touch the network, except
 * to name the preset's own registry. The token is keyed by host and path, not scheme, so no
 * lockfile URL may reach the registry's host over plain http.
 */
export const registryTokenExposure = (
  files: {
    readonly npmrc?: string | undefined;
    readonly pnpmSettings?: ReadonlyArray<unknown>;
    readonly lockfiles?: ReadonlyArray<unknown>;
  },
  registryUrl: string,
) => {
  const ours = registryBase(registryUrl);
  // npm's ini parser ends a line at a bare \r as well.
  for (const line of (files.npmrc ?? "").split(/[\r\n]+/)) {
    const text = line.trim();
    if (!text || text.startsWith("#") || text.startsWith(";")) continue;
    const separator = text.indexOf("=");
    const key = (separator === -1 ? text : text.slice(0, separator)).trim();
    const value = separator === -1 ? "" : text.slice(separator + 1).trim();
    const refused = `.npmrc sets ${key.slice(0, 60)}`;
    // The ini parser unquotes keys, drops escapes and cuts a key at `;` or `#`, and npm expands
    // ${VAR} in a key to anything: a key it could read as another setting is refused outright.
    if (text.startsWith("[") || !/^[\w.@:/[\]-]+$/.test(key)) return refused;
    const name = settingName(key);
    const host = key.startsWith("//") ? key.slice(0, key.lastIndexOf(":")) : "";
    if (host && registryBase(`${URL.parse(registryUrl)?.protocol}${host}`) === ours)
      return `${refused}, which would replace the token the preset supplies for its own registry: remove that line from .npmrc and let the preset supply the token`;
    if (name === "registry" || /^@[a-z0-9][\w.-]*:registry$/.test(name)) {
      if (!/^\S+$/.test(value) || registryBase(value) !== ours) return refused;
    } else if (NETWORK_SETTING.test(name)) return refused;
  }
  const unreadable = [...(files.pnpmSettings ?? []), ...(files.lockfiles ?? [])].includes(
    UNREADABLE,
  );
  if (unreadable) return "lockfile or pnpm settings do not parse, so they cannot be checked";
  for (const settings of files.pnpmSettings ?? []) {
    if (typeof settings !== "object" || settings === null) continue;
    for (const key of Object.keys(settings))
      if (key === "<<" || NETWORK_SETTING.test(settingName(key)))
        return `pnpm settings set ${key.slice(0, 60)}`;
  }
  // A runtime is a `runtime:` specifier, also aliased (`node@runtime:…`), resolved to a binary.
  const pinned: Array<unknown> = [...(files.lockfiles ?? [])];
  while (pinned.length > 0) {
    const value = pinned.pop();
    if (typeof value !== "object" || value === null) continue;
    for (const [key, item] of Object.entries(value)) {
      const text = typeof item === "string" ? item.trim() : "";
      const runtime = [key.trim(), text].find((part) => /(?:^|@)runtime:/i.test(part));
      if (runtime !== undefined || (key === "type" && /^(?:binary|variations)$/i.test(text)))
        return `lockfile pins a runtime pnpm downloads during the install (${(runtime ?? `a ${text} resolution`).slice(0, 40)}, from devEngines.runtime or engines.runtime with onFail "download")`;
      if (typeof item === "object" && item !== null) pinned.push(item);
    }
  }
  const registry = URL.parse(registryUrl);
  if (registry?.protocol !== "https:") return undefined;
  const plain: Array<unknown> = [...(files.lockfiles ?? [])];
  while (plain.length > 0) {
    const value = plain.pop();
    if (typeof value === "string") {
      // The URL parser drops tabs and newlines anywhere, trims, and lower-cases the scheme.
      const url = /http/i.test(value.replaceAll(/[\t\r\n]/g, "")) ? URL.parse(value) : null;
      if (url?.protocol === "http:" && url.host === registry.host)
        return `lockfile fetches from http://${registry.host}`;
    } else if (typeof value === "object" && value !== null) plain.push(...Object.values(value));
  }
  return undefined;
};

/** Gradle's ABI for this host, so an emulator build compiles native code once. */
export const hostAndroidAbi = (arch: string) => (arch === "x64" ? "x86_64" : "arm64-v8a");
/** Xcode's simulator architecture for this host. */
export const hostSimulatorArch = (arch: string) => (arch === "x64" ? "x86_64" : "arm64");

// A Debug app asks Metro for its JavaScript before it reads its own bundle. On a shared machine
// another app's Metro may answer on 8081, so a Debug build points at a port nothing serves.
const CLOSED_DEV_SERVER_PORT = 1;

/** Makes a Debug APK carry its JavaScript, which React Native leaves out of debuggable variants. */
export const ANDROID_DEBUG_BUNDLE_INIT_SCRIPT = `allprojects {
  pluginManager.withPlugin("com.facebook.react") {
    extensions.getByName("react").debuggableVariants.set([])
  }
}
`;

/**
 * Appended to a Debug build's `.xcode.env.local`, which Expo's bundle phase sources after it skips
 * Debug bundling. The JavaScript is built without dev tools, as React Native does for Android.
 * React Core ships prebuilt with Metro on 8081, so `ip.txt` names the closed port.
 */
const IOS_DEBUG_BUNDLE_ENV = `
unset SKIP_BUNDLING
export FORCE_BUNDLING=1
case " $EXTRA_PACKAGER_ARGS " in
  *" --dev false "*) ;;
  *) export EXTRA_PACKAGER_ARGS="$EXTRA_PACKAGER_ARGS --dev false" ;;
esac
if [ "$WRAPPER_EXTENSION" = app ] && [ -n "$UNLOCALIZED_RESOURCES_FOLDER_PATH" ]; then
  mkdir -p "$CONFIGURATION_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH"
  printf '127.0.0.1:${CLOSED_DEV_SERVER_PORT}' > "$CONFIGURATION_BUILD_DIR/$UNLOCALIZED_RESOURCES_FOLDER_PATH/ip.txt"
fi
`;

/** The Expo recipe's commands for one platform, run in the app's folder or its native folder. */
export const expoRecipeCommands = {
  prebuild: (platform: "ios" | "android") => [
    "npx",
    "--no",
    "expo",
    "prebuild",
    "--platform",
    platform,
    "--no-install",
  ],
  pods: () => ["pod", "install"],
  xcodebuild: (input: {
    readonly workspace: string;
    readonly scheme: string;
    readonly configuration: "Release" | "Debug";
    readonly arch: string;
    readonly packageCache?: string;
  }) => [
    "xcodebuild",
    "-workspace",
    input.workspace,
    "-scheme",
    input.scheme,
    "-configuration",
    input.configuration,
    "-sdk",
    "iphonesimulator",
    "-destination",
    "generic/platform=iOS Simulator",
    "-derivedDataPath",
    "build",
    ...(input.packageCache ? ["-packageCachePath", input.packageCache] : []),
    `ARCHS=${input.arch}`,
    "ONLY_ACTIVE_ARCH=YES",
    "CODE_SIGNING_ALLOWED=NO",
    "build",
  ],
  gradle: (configuration: "Release" | "Debug", abi: string, debugInitScript?: string) => [
    "./gradlew",
    `assemble${configuration}`,
    `-PreactNativeArchitectures=${abi}`,
    ...(configuration === "Debug" ? [`-PreactNativeDevServerPort=${CLOSED_DEV_SERVER_PORT}`] : []),
    ...(configuration === "Debug" && debugInitScript ? ["-I", debugInitScript] : []),
  ],
  appPath: (scheme: string, configuration: "Release" | "Debug") =>
    `ios/build/Build/Products/${configuration}-iphonesimulator/${scheme}.app`,
  apkPath: (configuration: "Release" | "Debug") =>
    `android/app/build/outputs/apk/${configuration.toLowerCase()}/app-${configuration.toLowerCase()}.apk`,
};

/** A build the verifier made, kept so the same head and build settings are not built twice. */
export interface ReusableBuild {
  readonly key: string;
  readonly artifactPath: string;
  readonly digest: string;
  readonly recipe: MobileBuildRecipe;
  readonly log: string;
  readonly builtAtMs: number;
}

/**
 * The last verifier-made build per project and platform. The digests live in this process, never
 * on disk, so a later build that rewrites the kept copy cannot pass it off as the verifier's own.
 */
export const makeMobileBuildReuse = () => new Map<string, ReusableBuild>();
export const mobileProjectKey = (projectId: string) =>
  NodeCrypto.createHash("sha256").update(projectId).digest("hex").slice(0, 16);
export type MobileBuildReuse = ReturnType<typeof makeMobileBuildReuse>;

/** Everything that decides what a build makes, besides the toolchain. */
export const mobileBuildReuseKey = (input: {
  readonly head: string;
  readonly platform: "ios" | "android";
  readonly buildCommand: string | undefined;
  readonly buildRecipe: unknown;
  readonly buildEnv: Readonly<Record<string, string>>;
  readonly artifactPath: string | undefined;
  readonly derivedDataDir: string | undefined;
  readonly privateRegistry: unknown;
}) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        "candidate-isolation-v2",
        input.head,
        input.platform,
        input.buildCommand ?? null,
        input.buildRecipe ?? null,
        Object.entries(input.buildEnv).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        input.artifactPath ?? null,
        input.derivedDataDir ?? null,
        input.privateRegistry ?? null,
      ]),
    )
    .digest("hex");

/** A digest of an APK, or of every file, folder and link in an app bundle. */
export const mobileArtifactDigest = async (path: string, maxBytes = Infinity): Promise<string> => {
  let remaining = maxBytes;
  const hash = NodeCrypto.createHash("sha256");
  const walk = async (current: string, relative: string): Promise<void> => {
    const stat = await NodeFS.promises.lstat(current);
    remaining -= stat.size + 1024;
    if (remaining < 0) throw new RangeError("App exceeds review size limit");
    if (stat.isSymbolicLink()) {
      const link = await NodeFS.promises.readlink(current);
      // A framework's relative links must still resolve inside the bundle after it moves.
      if (
        !relative ||
        NodePath.isAbsolute(link) ||
        !isInside(path, NodePath.resolve(NodePath.dirname(current), link)) ||
        !isInside(path, await NodeFS.promises.realpath(current))
      )
        throw new Error("Unsafe app bundle link");
      hash.update(`link\0${relative}\0${link}\0`);
    } else if (stat.isDirectory()) {
      hash.update(`dir\0${relative}\0`);
      const names = (await NodeFS.promises.readdir(current)).toSorted();
      for (const name of names) await walk(NodePath.join(current, name), `${relative}/${name}`);
    } else {
      if (!stat.isFile()) throw new Error("Unsupported app bundle entry");
      hash.update(`file\0${relative}\0${stat.mode & 0o111 ? "x" : "-"}\0${stat.size}\0`);
      hash.update(await NodeFS.promises.readFile(current));
    }
  };
  await walk(path, ".");
  return hash.digest("hex");
};

/** Copies a kept build into a fresh checkout, and keeps it only if it is byte for byte the same. */
export const restoreReusableBuild = async (
  kept: string,
  target: string,
  digest: string,
  root: string,
): Promise<boolean> => {
  try {
    if ((await NodeFS.promises.realpath(kept)) !== kept) return false;
    await ensureCandidateDirectory(root, NodePath.dirname(target));
  } catch {
    return false;
  }
  try {
    await NodeFS.promises.cp(kept, target, {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
      mode: NodeFS.constants.COPYFILE_FICLONE,
    });
    if ((await mobileArtifactDigest(target)) === digest) return true;
  } catch {}
  await NodeFS.promises.rm(target, { recursive: true, force: true });
  return false;
};

/** Keeps a finished build for reuse; returns its digest, or null if it could not be kept. */
export const keepReusableBuild = async (artifact: string, kept: string): Promise<string | null> => {
  const parent = NodePath.dirname(kept);
  let staging: string | undefined;
  try {
    await ensureCandidateDirectory(NodePath.dirname(parent), parent);
    const made = await mobileArtifactDigest(artifact);
    staging = await NodeFS.promises.mkdtemp(NodePath.join(parent, `.stage-${process.pid}-`));
    const next = NodePath.join(staging, "next");
    await NodeFS.promises.cp(artifact, next, {
      recursive: true,
      verbatimSymlinks: true,
      mode: NodeFS.constants.COPYFILE_FICLONE,
    });
    if (made !== (await mobileArtifactDigest(next))) return null;
    // Move the old tree as a unit. A concurrent reader can miss, but writers never merge trees.
    await ensureCandidateDirectory(NodePath.dirname(parent), parent);
    await NodeFS.promises
      .rename(kept, NodePath.join(staging, "previous"))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    await NodeFS.promises.rename(next, kept);
    return made;
  } catch {
    return null;
  } finally {
    if (staging && (await NodeFS.promises.realpath(staging).catch(() => null)) === staging)
      await NodeFS.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
};

/** The kept build's log, and a line saying this run reused it. */
export const reusedBuildLog = (build: ReusableBuild) =>
  `${build.log}\n[This head was not rebuilt: the verifier reused its own build of it with the same build settings, made at ${DateTime.formatIso(DateTime.makeUnsafe(build.builtAtMs))}, after checking its content digest.]\n`;

/** Whether the app names its own Node version, which vite-plus's managed mode then installs. */
export const pinsNodeVersion = async (dirs: ReadonlyArray<string>): Promise<boolean> => {
  for (const dir of dirs) {
    for (const name of [".nvmrc", ".node-version"])
      if (
        await NodeFS.promises.stat(NodePath.join(dir, name)).then(
          (s) => s.isFile(),
          () => false,
        )
      )
        return true;
    const manifest = await NodeFS.promises
      .readFile(NodePath.join(dir, "package.json"), "utf8")
      .then((text) => record(JSON.parse(text)))
      .catch(() => record(undefined));
    if (typeof record(manifest.engines).node === "string") return true;
    if (record(manifest.devEngines).runtime !== undefined) return true;
  }
  return false;
};

/**
 * A fresh vite-plus home runs every `node` as the newest LTS it downloads. A build outside the
 * verifier runs the machine's Node instead, unless the app pins a version, and a Release build
 * bundles its JavaScript with it. So the verifier's vite-plus uses the machine's Node (system
 * first) unless the app pins one.
 */
export const setViteNodeMode = async (vpHome: string, pinned: boolean) => {
  await NodeFS.promises.writeFile(
    NodePath.join(vpHome, "config.json"),
    JSON.stringify({ nodeShimMode: pinned ? "managed" : "system_first" }),
    { mode: 0o600, flag: "wx" },
  );
};

export async function configureIosDebugBundle(dir: string) {
  try {
    if ((await NodeFS.promises.realpath(dir)) !== dir) return false;
    const file = NodePath.join(dir, ".xcode.env.local");
    const handle = await NodeFS.promises.open(
      file,
      NodeFS.constants.O_CREAT |
        NodeFS.constants.O_APPEND |
        NodeFS.constants.O_WRONLY |
        NodeFS.constants.O_NOFOLLOW |
        NodeFS.constants.O_NONBLOCK,
    );
    try {
      if (!(await handle.stat()).isFile()) return false;
      await handle.writeFile(IOS_DEBUG_BUNDLE_ENV);
      return true;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

// A PID in the name establishes ownership at mkdir, even if a process stops immediately.
// Keep unmarked folders from older versions and err on the side of a live or reused PID.
export async function cleanAbandonedBuilds(
  store?: string,
  temp = NodeOS.tmpdir(),
  options: { signal?: AbortSignal; isShared?: () => boolean } = {},
) {
  const ownedDirectory = async (path: string) => {
    const stat = await NodeFS.promises.lstat(path).catch(() => undefined);
    return stat?.isDirectory() && stat.uid === process.getuid?.();
  };
  const remove = (path: string) =>
    NodeFS.promises
      .rm(path, { recursive: true, force: true, maxRetries: 3 })
      .catch(() => undefined);
  const entries = (dir: string) =>
    NodeFS.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  const clean = async (dir: string, pattern: RegExp) => {
    for (const entry of await entries(dir)) {
      if (options.signal?.aborted) return;
      const pid = Number(pattern.exec(entry.name)?.[1]);
      if (!entry.isDirectory() || !Number.isSafeInteger(pid) || pid <= 0) continue;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        const path = NodePath.join(dir, entry.name);
        if (await ownedDirectory(path)) await remove(path);
      }
    }
  };
  await clean(temp, /^factory-web-proof-([1-9]\d*)-[a-zA-Z0-9]{6}$/);
  if (!store) return;
  const root = await NodeFS.promises.realpath(store).catch(() => undefined);
  if (!root || root !== NodePath.resolve(store) || !(await ownedDirectory(root))) return;
  const downloads = NodePath.join(root, "public-gradle");
  if ((await NodeFS.promises.realpath(downloads).catch(() => null)) === downloads)
    await clean(downloads, /^\.stage-([1-9]\d*)-[a-zA-Z0-9]{6}$/);
  for (const project of await entries(root)) {
    if (!project.isDirectory() || !/^[a-f0-9]{16}$/.test(project.name)) continue;
    if (options.signal?.aborted) return;
    const dir = NodePath.join(root, project.name);
    if (!(await ownedDirectory(dir))) continue;
    const legacy = NodePath.join(dir, "tools");
    // Older servers in another profile can still use this shared cache.
    if (
      (await ownedDirectory(legacy)) &&
      (await NodeFS.promises.realpath(legacy).catch(() => null)) === legacy &&
      !options.isShared?.()
    )
      await remove(legacy);
    const builds = NodePath.join(dir, "builds");
    if ((await NodeFS.promises.realpath(builds).catch(() => null)) === builds)
      await clean(builds, /^\.stage-([1-9]\d*)-[a-zA-Z0-9]{6}$/);
  }
}

const SWIFTPM_LOCK_SUFFIX = "_workspace-state.json.lock";
// SwiftPM keeps the end of a lock file's name when the whole would pass the file system's limit.
const LOCK_NAME_LIMIT = 255;
// The random characters mkdtemp appends: a cut name must keep them all to name this checkout alone.
const MKDTEMP_RANDOM_LENGTH = 6;

/** Whether `encoded`, a path under `dir` with each `/` written as `_`, names an existing file. */
const resolvesUnder = async (dir: string, encoded: string): Promise<boolean> => {
  const entries = await NodeFS.promises.readdir(dir).catch(() => []);
  for (const entry of entries) {
    const path = NodePath.join(dir, entry);
    if (encoded === entry) {
      if (
        await NodeFS.promises.stat(path).then(
          (stat) => stat.isFile(),
          () => false,
        )
      )
        return true;
    } else if (
      encoded.startsWith(`${entry}_`) &&
      (await NodeFS.promises.stat(path).then(
        (stat) => stat.isDirectory(),
        () => false,
      )) &&
      (await resolvesUnder(path, encoded.slice(entry.length + 1)))
    )
      return true;
  }
  return false;
};

/**
 * expo-modules-jsi's build-xcframework.sh runs xcodebuild under `env -i`, which drops TMPDIR, so
 * SwiftPM puts its workspace-state.json lock in the Darwin user temp folder. The lock is named for
 * the locked path with `/` as `_`, cut to its last 255 characters. Removes the locks in `tempDir`
 * that lead back to a file under `root`, a folder mkdtemp made.
 */
export const removeSwiftPmLocksUnder = async (root: string, tempDir: string) => {
  const roots = [...new Set([root, await NodeFS.promises.realpath(root).catch(() => root)])];
  const names = await NodeFS.promises.readdir(tempDir).catch(() => []);
  const removed: Array<string> = [];
  for (const name of names.filter((entry) => entry.endsWith(SWIFTPM_LOCK_SUFFIX))) {
    const encoded = name.slice(0, -".lock".length);
    const truncated = name.length >= LOCK_NAME_LIMIT;
    let ours = false;
    for (const candidate of roots) {
      const encodedRoot = candidate.split(NodePath.sep).join("_");
      // Untruncated, the name starts with the whole root; truncated, with an end of it that
      // keeps the root's random part. A cut into or past that part could be another build's.
      const lastStart = truncated ? encodedRoot.length - MKDTEMP_RANDOM_LENGTH : 0;
      for (let start = 0; !ours && start <= lastStart; start++) {
        const prefix = `${encodedRoot.slice(start)}_`;
        if (encoded.startsWith(prefix))
          ours = await resolvesUnder(candidate, encoded.slice(prefix.length));
      }
    }
    if (
      ours &&
      (await NodeFS.promises.rm(NodePath.join(tempDir, name)).then(
        () => true,
        () => false,
      ))
    )
      removed.push(name);
  }
  return removed;
};

/** The per-user temp folder macOS gives a process with no TMPDIR, or null on other systems. */
export const darwinUserTempDir = async (platform: NodeJS.Platform) =>
  platform !== "darwin"
    ? null
    : NodeUtil.promisify(NodeChildProcess.execFile)("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
        encoding: "utf8",
        timeout: 5_000,
      }).then(
        ({ stdout }) => stdout.trim() || null,
        () => null,
      );

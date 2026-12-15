// oxlint-disable effecttsgo/node-builtin-import -- Finds the host's lsof once, at load, to read who holds WebDriverAgent's port.
import * as NodeFS from "node:fs";

import * as Schema from "effect/Schema";

/**
 * What made a build: the preset's command, each lockfile restore run before it (as
 * "<folder>: <command>"), and the head's blob of each build file they may run.
 * It names the inputs; it does not prove the bytes came from the head's sources.
 */
export const MobileBuildRecipe = Schema.Struct({
  command: Schema.String,
  restore: Schema.optional(Schema.Array(Schema.String)),
  files: Schema.Array(Schema.Struct({ path: Schema.String, blob: Schema.String })),
  truncated: Schema.optional(Schema.Boolean),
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
const BUILD_LOG_MAX_BYTES = 48 * 1024 * 1024;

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

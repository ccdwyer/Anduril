// @effect-diagnostics nodeBuiltinImport:off -- Finds the host's lsof once, at load, to read who holds WebDriverAgent's port.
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

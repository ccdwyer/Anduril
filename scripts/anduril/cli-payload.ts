import { APP_CLI_NAME } from "@t3tools/contracts/appIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ALLOWED, UPSTREAM_PATTERNS } from "./upstream-endpoints.ts";

export class CliPayloadError extends Schema.TaggedError<CliPayloadError>()("CliPayloadError", {
  message: Schema.String,
}) {}

// Only quoted constants survive minification. Never exempt a host, a URL prefix or an entire chunk.
const identifiers = ALLOWED.flatMap(({ file, text }) => {
  if (!/\.tsx?$/.test(file)) return [];
  const url = /"([^"]+)";$/.exec(text)?.[1];
  return url ? ['"', "'", "`"].map((quote) => quote + url + quote) : [];
});

const secret =
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\s+[A-Za-z0-9+/]{32,}|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|pk_test_|sk_live_)[A-Za-z0-9_-]{32,}\b|\bnpm_[A-Za-z0-9]{36,}\b/;
const privateFile =
  /(?:^|[/\\])(?:\.env(?:\..*)?|\.npmrc|\.git|\.ssh|\.aws|secrets|settings\.json|[^/\\]+\.(?:sqlite3?|db|p12|p8|key))(?:$|[/\\])/i;

export function payloadProblem(file: string, content: string, paths: ReadonlyArray<string>) {
  if (privateFile.test(file)) return "private file";
  if (
    paths.some(
      (value) =>
        value && (content.includes(value) || content.includes(value.replaceAll("\\", "\\\\"))),
    )
  )
    return "local build path";
  if (secret.test(content)) return "credential";
  const upstream = (text: string) => UPSTREAM_PATTERNS.some((pattern) => pattern.test(text));
  if (
    upstream(content) &&
    upstream(identifiers.reduce((text, id) => text.replaceAll(id, ""), content))
  )
    return "upstream address or key";
  return undefined;
}

/** Each must know the release repository: an installed copy without it never finds an update. */
const programOf = (file: string) =>
  /^client[/\\].*\.js$/.test(file)
    ? "web app"
    : [APP_CLI_NAME, `${APP_CLI_NAME}.exe`].includes(file)
      ? "command"
      : undefined;

export const checkCliPayload = Effect.fn("checkCliPayload")(function* (
  directory: string,
  repository: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("../..", import.meta.url));
  const env = yield* HostProcess.Environment;
  // Prebuilt dependencies contain their own hosted runner paths. Match the checkout
  // and job temp directory on CI, and personal home and toolchain paths locally.
  const paths = [
    root,
    env.TMPDIR,
    env.RUNNER_TEMP,
    ...(env.GITHUB_ACTIONS === "true"
      ? []
      : [
          /^((?:\/Users|\/home)\/[^/]+)\//.exec(root)?.[1],
          yield* HostProcess.HomeDirectory,
          env.CARGO_HOME,
          env.RUSTUP_HOME,
        ]),
  ].filter((p): p is string => !!p && p.length > 5);
  for (const name of [
    "LICENSE",
    "LICENSE.node",
    "LICENSE.resource-monitor",
    "client/third-party-licenses.json",
  ]) {
    if (!(yield* fs.readFileString(path.join(directory, name))).trim())
      return yield* new CliPayloadError({ message: "Empty license: " + name });
  }
  const uninformed = new Set(["web app", "command"]);
  for (const file of yield* fs.readDirectory(directory, { recursive: true })) {
    const full = path.join(directory, file);
    const stat = yield* fs.lstat(full);
    if (stat.type === "Directory") continue;
    if (stat.type !== "File")
      return yield* new CliPayloadError({ message: "Unexpected archive entry: " + file });
    // Latin-1 preserves byte offsets and ASCII markers even inside the Node executable.
    const content = Buffer.from(yield* fs.readFile(full)).toString("latin1");
    const problem = payloadProblem(file, content, paths);
    if (problem) return yield* new CliPayloadError({ message: `Blocked ${problem} in ${file}` });
    const program = programOf(file);
    if (program && content.includes(repository)) uninformed.delete(program);
  }
  if (uninformed.size > 0) {
    return yield* new CliPayloadError({
      message: `Built without the release repository ${repository}: ${[...uninformed].join(", ")}. Installed copies would never find an update. Set T3CODE_DESKTOP_UPDATE_REPOSITORY for every build step.`,
    });
  }
});

// oxlint-disable effecttsgo/node-builtin-import -- Reads release history from the project's local git repository.
import * as NodeChildProcess from "node:child_process";

import * as Effect from "effect/Effect";

import { ErrorWatchError } from "./ErrorWatchRecorder.ts";

const GIT_TIMEOUT_MS = 15_000;

/** Read-only, local git commands. Nothing here fetches, writes a ref or runs hooks. */
const run = (repoPath: string, args: ReadonlyArray<string>) =>
  Effect.callback<{ readonly code: number; readonly stdout: string }, never>((resume) => {
    const child = NodeChildProcess.execFile(
      "git",
      ["-C", repoPath, "-c", "core.hooksPath=/dev/null", ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
      (error, stdout) => {
        const code =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === "number"
              ? (error as { code: number }).code
              : -1;
        resume(Effect.succeed({ code, stdout: stdout ?? "" }));
      },
    );
    return Effect.sync(() => {
      child.kill("SIGTERM");
    });
  });

const failed = (what: string) =>
  new ErrorWatchError({ message: `Error watch could not read ${what} from the repository.` });

const lines = (stdout: string) =>
  stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

/** The full SHA a release token names, or null when the repository has no such single commit. */
export const resolveCommit = Effect.fn("ReleaseGit.resolveCommit")(function* (
  repoPath: string,
  token: string,
) {
  const result = yield* run(repoPath, ["rev-parse", "--verify", "--quiet", `${token}^{commit}`]);
  if (result.code !== 0) return null;
  const sha = result.stdout.trim();
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
});

export const isAncestor = Effect.fn("ReleaseGit.isAncestor")(function* (
  repoPath: string,
  ancestor: string,
  descendant: string,
) {
  const result = yield* run(repoPath, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  return yield* failed("commit ancestry");
});

/** Commits on the first-parent line in (base, head], newest first. Squash merges land there. */
export const firstParentRange = Effect.fn("ReleaseGit.firstParentRange")(function* (
  repoPath: string,
  base: string,
  head: string,
) {
  const result = yield* run(repoPath, ["rev-list", "--first-parent", `${base}..${head}`]);
  if (result.code !== 0) return yield* failed("the commits of a release");
  return lines(result.stdout);
});

/** Paths a landed change touched, measured against the base it landed on. */
export const changedPaths = Effect.fn("ReleaseGit.changedPaths")(function* (
  repoPath: string,
  base: string | null,
  sha: string,
) {
  const result = yield* run(
    repoPath,
    base === null
      ? ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha]
      : ["diff", "--name-only", base, sha],
  );
  if (result.code !== 0) return yield* failed("the files of a landed change");
  return lines(result.stdout);
});

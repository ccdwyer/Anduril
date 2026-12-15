// oxlint-disable effecttsgo/node-builtin-import -- Build a bounded snapshot from a committed Git tree.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AgentTurnTransportError } from "../execution/ProviderMeteredDispatcher.ts";
import { JobSpec } from "./Protocol.ts";
const revisionIsValid = Schema.is(JobSpec.fields.revision);
const maximum = 16 * 1024 * 1024;
export const packRevision = (cwd: string, revision: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      if (!revisionIsValid(revision)) throw new Error("Invalid revision");
      const git = (args: string[], input?: string) =>
        new Promise<Buffer>((resolve, reject) => {
          const child = NodeChildProcess.execFile(
            "git",
            ["--no-replace-objects", ...args],
            {
              cwd,
              signal,
              timeout: 30000,
              maxBuffer: maximum,
              encoding: "buffer",
              env: {
                PATH: process.env.PATH,
                GIT_CONFIG_GLOBAL: NodeOS.devNull,
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_NO_LAZY_FETCH: "1",
                GIT_TERMINAL_PROMPT: "0",
              },
            },
            (error, out) => (error ? reject(error) : resolve(out)),
          );
          child.stdin?.on("error", reject);
          child.stdin?.end(input);
        });
      const root = (await git(["rev-parse", "--verify", revision + "^{tree}"])).toString().trim();
      if (!revisionIsValid(root)) throw new Error("Unknown tree");
      const listing = (
        await git(["ls-tree", "-r", "-t", "--format=%(objecttype) %(objectname)", revision])
      ).toString();
      const ids = new Set([revision, root]);
      for (const line of listing.split("\n")) {
        if (!line) continue;
        const [kind, hash] = line.split(" ");
        if (!hash || !revisionIsValid(hash) || (kind !== "blob" && kind !== "tree"))
          throw new Error("Unsupported tree entry");
        ids.add(hash);
      }
      // Explicit object list excludes parents, other refs, untracked files and local config.
      return new Uint8Array(
        await git(
          ["pack-objects", "--stdout", "--no-reuse-delta", "--threads=1"],
          Array.from(ids).join("\n") + "\n",
        ),
      );
    },
    catch: () =>
      new AgentTurnTransportError({
        reason: "invalid_input",
        message:
          "Could not package the pinned Git tree. Verify the commit, submodules and 16 MiB transfer limit.",
      }),
  });

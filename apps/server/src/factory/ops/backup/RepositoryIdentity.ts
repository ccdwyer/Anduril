// oxlint-disable effecttsgo/node-builtin-import -- Offline snapshot and local-only Git checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import type * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import { FACTORY_REPOSITORY_PLUGIN } from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { restoredFolder } from "@t3tools/shared/path";
import { resolveGit } from "../../verification/TrustedTools.ts";

function options(cwd: string) {
  return {
    cwd,
    timeout: 5000,
    maxBuffer: 65536,
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: NodeOS.devNull,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_CEILING_DIRECTORIES: NodePath.dirname(cwd),
    },
  };
}
const originArgs = ["config", "--local", "--get", "remote.origin.url"];
const digest = (url: string) =>
  NodeCrypto.createHash("sha256").update(normalizeGitRemoteUrl(url.trim())).digest("hex");
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export interface RepositoryWarning {
  readonly projectId: string;
  readonly title: string;
  readonly kind: "no_remote" | "unpushed";
  readonly count: number;
}

export function recordRepositories(db: NodeSqlite.DatabaseSync, config: Record<string, string>) {
  const warnings: RepositoryWarning[] = [];
  for (const row of db
    .prepare(
      `SELECT b.project_id, p.title, json_extract(config_json,'$.repoPath') AS path,
        json_extract(config_json,'$.baseBranch') AS branch
       FROM factory_plugin_project_bindings b JOIN projection_projects p ON p.project_id=b.project_id
       WHERE plugin_name=? AND json_valid(config_json) AND p.deleted_at IS NULL`,
    )
    .iterate(FACTORY_REPOSITORY_PLUGIN)) {
    const { path: repoPath, branch: baseBranch } = row;
    if (typeof repoPath !== "string" || !NodePath.isAbsolute(repoPath)) continue;
    const key = "repository:" + String(row.project_id);
    try {
      const git = resolveGit([repoPath]);
      const read = (args: string[]) =>
        NodeChildProcess.execFileSync(git, args, {
          ...options(repoPath),
          stdio: ["ignore", "pipe", "ignore"],
        })
          .toString()
          .trim();
      let origin = "local";
      try {
        origin = digest(read(originArgs));
      } catch (error) {
        if (!(error instanceof Error && "status" in error && error.status === 1)) continue;
      }
      const project = { projectId: String(row.project_id), title: String(row.title) };
      if (origin === "local" && !read(["remote"]))
        warnings.push({ ...project, kind: "no_remote", count: 0 });
      const ref =
        typeof baseBranch === "string" && baseBranch ? "refs/heads/" + baseBranch : "HEAD";
      const base = read(["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
      if (!commit.test(base)) continue;
      config[key] = origin + "/" + base;
      if (origin === "local") continue;
      const branch = ref === "HEAD" ? read(["symbolic-ref", "--short", "HEAD"]) : baseBranch;
      const tracking = "refs/remotes/origin/" + String(branch);
      // A new branch may have no tracking ref yet. Exclude all known origin tips in that case.
      const known = read(["for-each-ref", "--format=%(refname)", tracking])
        .split("\n")
        .includes(tracking);
      const count = Number(
        read(["rev-list", "--count", base, "--not", known ? tracking : "--remotes=origin"]),
      );
      if (Number.isSafeInteger(count) && count > 0)
        warnings.push({ ...project, kind: "unpushed", count });
    } catch {
      /* An offline checkout may still have a recorded build base. */
    }
  }
  return warnings;
}

export function disconnectProjects(
  db: NodeSqlite.DatabaseSync,
  root: string,
  config: Record<string, string>,
) {
  const update = db.prepare(
    "UPDATE projection_projects SET workspace_root=?,auto_pull=0,scripts_json='[]',tracked_folders_json='[]' WHERE project_id=?",
  );
  const last = db.prepare(
    "SELECT base_sha FROM factory_execution_correlations WHERE project_id=? AND base_sha IS NOT NULL ORDER BY created_at_ms DESC LIMIT 1",
  );
  for (const row of db.prepare("SELECT project_id,workspace_root FROM projection_projects").all()) {
    const id = String(row.project_id);
    const previous = String(row.workspace_root);
    const prior = restoredFolder(previous);
    const folder = prior?.folder ?? previous.split(/[\\/]/).filter(Boolean).at(-1) ?? "project";
    const base = String(last.get(id)?.base_sha);
    const identity =
      config["repository:" + id] ??
      (prior ? prior.origin + "/" + prior.base : "local/" + (commit.test(base) ? base : "none"));
    if (!/^(?:[a-f0-9]{64}|local)\/(?:[a-f0-9]{40}|[a-f0-9]{64}|none)$/.test(identity))
      throw new Error("Invalid repository identity");
    update.run(
      NodePath.join(
        root,
        Buffer.from(id).toString("hex"),
        identity,
        folder === "." || folder === ".." ? "project" : folder,
      ),
      id,
    );
  }
}

const run = NodeUtil.promisify(NodeChildProcess.execFile);
export async function checkRepository(previous: string, cwd: string, allowMismatch = false) {
  const expected = restoredFolder(previous);
  if (!expected) return;
  const invalid = "Choose the top-level folder of a Git checkout.";
  const wrong = "This is a different repository. Choose a checkout of " + expected.folder + ".";
  try {
    const git = resolveGit([cwd]);
    const read = async (args: string[]) => (await run(git, args, options(cwd))).stdout.trim();
    if ((await read(["rev-parse", "--is-inside-work-tree", "--show-prefix"])) !== "true")
      return invalid;
    if (allowMismatch || expected.base === "none") return;
    try {
      if (expected.origin !== "local" && digest(await read(originArgs)) !== expected.origin)
        return wrong;
    } catch {
      return wrong;
    }
    try {
      await read(["merge-base", "--is-ancestor", expected.base, "HEAD"]);
    } catch {
      if (expected.origin === "local")
        return wrong + " The recorded base commit is " + expected.base + ".";
      return "Update this folder first. Its current branch needs commit " + expected.base + ".";
    }
  } catch {
    return invalid;
  }
}

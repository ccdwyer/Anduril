#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a maintainer CLI with no Effect runtime: it shells out to gh and prints what it changed
// Keeps every GitHub Actions workflow off except the ones in .github/anduril/allowed-workflows.txt.
// The upstream workflow files stay untouched so the daily sync never conflicts on them.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

export interface RepoWorkflow {
  readonly id: number;
  readonly name: string;
  readonly path: string;
  readonly state: string;
}

export interface WorkflowPlan {
  readonly disable: ReadonlyArray<RepoWorkflow>;
  readonly enable: ReadonlyArray<RepoWorkflow>;
  readonly missing: ReadonlyArray<string>;
}

const ALLOWLIST_PATH = NodePath.join(
  import.meta.dirname,
  "../../.github/anduril/allowed-workflows.txt",
);

export const parseAllowlist = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter((line) => line.length > 0);

// Workflows outside .github/workflows/ (Dependabot, Pages, Copilot) belong to GitHub, not to this repo.
export const planWorkflows = (
  workflows: ReadonlyArray<RepoWorkflow>,
  allowlist: ReadonlyArray<string>,
): WorkflowPlan => {
  const allowed = new Set(allowlist);
  const files = workflows.filter(
    (workflow) => workflow.path.startsWith(".github/workflows/") && workflow.state !== "deleted",
  );
  return {
    disable: files.filter((workflow) => !allowed.has(workflow.path) && workflow.state === "active"),
    enable: files.filter((workflow) => allowed.has(workflow.path) && workflow.state !== "active"),
    missing: allowlist.filter((path) => !files.some((workflow) => workflow.path === path)),
  };
};

const gh = (args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

const listWorkflows = (repo: string): ReadonlyArray<RepoWorkflow> =>
  gh([
    "api",
    "--paginate",
    `repos/${repo}/actions/workflows?per_page=100`,
    "--jq",
    ".workflows[] | {id, name, path, state}",
  ])
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RepoWorkflow);

const describe = (workflow: RepoWorkflow) =>
  `${workflow.path} (${workflow.name}, ${workflow.state})`;

const main = () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      check: { type: "boolean", default: false },
      repo: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "node scripts/anduril/github-workflows.ts [--check] [--repo owner/name]\n" +
        "  Disables every workflow not in .github/anduril/allowed-workflows.txt and enables the allowed ones.\n" +
        "  --check changes nothing and exits 1 if any workflow is in the wrong state.",
    );
    return;
  }
  const repo = values.repo ?? process.env.GITHUB_REPOSITORY ?? "ccdwyer/Anduril";
  const allowlist = parseAllowlist(NodeFS.readFileSync(ALLOWLIST_PATH, "utf8"));
  const plan = planWorkflows(listWorkflows(repo), allowlist);
  const annotate = process.env.GITHUB_ACTIONS === "true";

  for (const path of plan.missing) {
    console.log(
      `${annotate ? "::warning::" : ""}Allowed workflow not registered on ${repo} yet: ${path}`,
    );
  }

  if (values.check) {
    for (const workflow of plan.disable) {
      console.log(`${annotate ? "::error::" : ""}Enabled but not allowed: ${describe(workflow)}`);
    }
    for (const workflow of plan.enable) {
      console.log(`${annotate ? "::error::" : ""}Allowed but not enabled: ${describe(workflow)}`);
    }
    if (plan.disable.length + plan.enable.length > 0) {
      console.log(
        `Run \`node scripts/anduril/github-workflows.ts --repo ${repo}\` with a token that can manage Actions to fix this.`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(`Only allowed workflows are enabled on ${repo}.`);
    return;
  }

  for (const workflow of plan.disable) {
    gh(["workflow", "disable", String(workflow.id), "--repo", repo]);
    console.log(`Disabled ${describe(workflow)}`);
  }
  for (const workflow of plan.enable) {
    gh(["workflow", "enable", String(workflow.id), "--repo", repo]);
    console.log(`Enabled ${describe(workflow)}`);
  }
  if (plan.disable.length + plan.enable.length === 0) {
    console.log(`Nothing to change: only allowed workflows are enabled on ${repo}.`);
  }
};

if (import.meta.main) main();

// oxlint-disable effecttsgo/node-builtin-import -- checks the workflow GitHub actually runs.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { parseAllowlist, planWorkflows, type RepoWorkflow } from "./github-workflows.ts";

const workflow = (path: string, state: string, id = path.length): RepoWorkflow => ({
  id,
  name: path,
  path,
  state,
});

describe("parseAllowlist", () => {
  it("keeps one path per line and drops comments and blank lines", () => {
    expect(
      parseAllowlist(
        "# header\n\n.github/workflows/anduril-checks.yml  # ours\n  .github/workflows/other.yml\n",
      ),
    ).toEqual([".github/workflows/anduril-checks.yml", ".github/workflows/other.yml"]);
  });
});

describe("planWorkflows", () => {
  const allowlist = [".github/workflows/anduril-checks.yml"];

  it("disables every enabled workflow that is not allowed, including a newly synced one", () => {
    const plan = planWorkflows(
      [
        workflow(".github/workflows/anduril-checks.yml", "active"),
        workflow(".github/workflows/ci.yml", "active"),
        workflow(".github/workflows/brand-new-upstream.yml", "active"),
        workflow(".github/workflows/release.yml", "disabled_manually"),
      ],
      allowlist,
    );

    expect(plan.disable.map((entry) => entry.path)).toEqual([
      ".github/workflows/ci.yml",
      ".github/workflows/brand-new-upstream.yml",
    ]);
    expect(plan.enable).toEqual([]);
    expect(plan.missing).toEqual([]);
  });

  it("enables an allowed workflow that was switched off", () => {
    const plan = planWorkflows(
      [workflow(".github/workflows/anduril-checks.yml", "disabled_manually")],
      allowlist,
    );

    expect(plan.enable.map((entry) => entry.path)).toEqual([
      ".github/workflows/anduril-checks.yml",
    ]);
    expect(plan.disable).toEqual([]);
  });

  it("leaves GitHub's own dynamic workflows and deleted files alone", () => {
    const plan = planWorkflows(
      [
        workflow(".github/workflows/anduril-checks.yml", "active"),
        workflow("dynamic/dependabot/dependabot-updates", "active"),
        workflow(".github/workflows/removed.yml", "deleted"),
      ],
      allowlist,
    );

    expect(plan.disable).toEqual([]);
    expect(plan.enable).toEqual([]);
  });

  it("reports an allowed workflow that GitHub has not registered", () => {
    const plan = planWorkflows([workflow(".github/workflows/ci.yml", "active")], allowlist);

    expect(plan.missing).toEqual([".github/workflows/anduril-checks.yml"]);
    expect(plan.disable.map((entry) => entry.path)).toEqual([".github/workflows/ci.yml"]);
  });
});

it("requires desktop, both mobile clients, packages and scripts on shared changes", () => {
  const workflow = NodeFS.readFileSync(
    new URL("../../.github/workflows/anduril-checks.yml", import.meta.url),
    "utf8",
  );
  const job = workflow.split("  test_workspace:\n")[1]?.split(/^  \w+:/m)[0] ?? "";
  expect(job).not.toMatch(/^    if:/m);
  for (const filter of [
    "@t3tools/desktop",
    "@t3tools/mobile",
    "@t3tools/mobile-nitro",
    "'./packages/*'",
    "@t3tools/scripts",
  ]) {
    expect(job.replace(/\s+/g, " ")).toContain(`--filter ${filter} `);
  }
  expect(workflow.split("  checks:\n")[1]).toMatch(/needs: \[[^\]]*\btest_workspace\b/);
});

it("requires the first web build in the enabled workflow", () => {
  const workflow = NodeFS.readFileSync(
    new URL("../../.github/workflows/anduril-checks.yml", import.meta.url),
    "utf8",
  );
  const job = workflow.split("  first_run:\n")[1]?.split(/^  \w+:/m)[0] ?? "";
  expect(job).not.toMatch(/^    if:|continue-on-error:/m);
  expect(job).toContain("node --test apps/server/scripts/verify-first-run.ts");
  expect(workflow.split("  checks:\n")[1]).toMatch(/needs: \[[^\]]*\bfirst_run\b/);
});

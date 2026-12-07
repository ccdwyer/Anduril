// @effect-diagnostics nodeBuiltinImport:off - A throwaway git repository for the driver's provenance read.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { driverVersion } from "./provenance.ts";

const git = (repo: string, ...args: Array<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

const commitFile = (repo: string, file: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repo, file), text);
  git(repo, "add", "--", file);
  git(repo, "commit", "-q", "-m", file);
  return git(repo, "rev-parse", "HEAD");
};

describe("driver provenance", () => {
  it("keeps the reading from trial start when git changes before the record is written", () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "b1-provenance-"));
    try {
      git(repo, "init", "-q");
      git(repo, "config", "user.email", "driver@example.invalid");
      git(repo, "config", "user.name", "Driver");
      const first = commitFile(repo, "scripts/factory/driver.ts", "one\n");

      // Read at trial start, as each trial runner does before its server starts.
      const atStart = driverVersion(repo);
      assert.deepStrictEqual(atStart, { commit: first, uncommitted: false });

      // While the trial runs: a commit, then an uncommitted edit to the driver's files.
      const second = commitFile(repo, "scripts/factory/driver.ts", "two\n");
      NodeFS.writeFileSync(NodePath.join(repo, "scripts/factory/driver.ts"), "three\n");
      assert.deepStrictEqual(driverVersion(repo), { commit: second, uncommitted: true });

      // The record carries the start reading.
      const record = JSON.parse(JSON.stringify({ trialId: "t", driver: atStart }));
      assert.deepStrictEqual(record.driver, { commit: first, uncommitted: false });
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("counts only the driver's own paths as uncommitted, and is null outside a repo", () => {
    const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "b1-provenance-"));
    try {
      assert.isNull(driverVersion(repo));
      git(repo, "init", "-q");
      git(repo, "config", "user.email", "driver@example.invalid");
      git(repo, "config", "user.name", "Driver");
      const head = commitFile(repo, "docs/factory/b1/pilot/pilot.sh", "a\n");
      NodeFS.writeFileSync(NodePath.join(repo, "unrelated.md"), "b\n");
      assert.deepStrictEqual(driverVersion(repo), { commit: head, uncommitted: false });
      NodeFS.writeFileSync(NodePath.join(repo, "docs/factory/b1/pilot/pilot.sh"), "c\n");
      assert.deepStrictEqual(driverVersion(repo), { commit: head, uncommitted: true });
    } finally {
      NodeFS.rmSync(repo, { recursive: true, force: true });
    }
  });
});

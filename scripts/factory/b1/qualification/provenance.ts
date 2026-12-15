// oxlint-disable effecttsgo/node-builtin-import -- host-side driver code, as driver.ts.
import * as NodeChildProcess from "node:child_process";

import type { DriverVersion } from "./races.ts";

/**
 * Fable 06:23 UTC: the driver's commit, and whether the drill's files differ from it.
 *
 * Each trial reads this once, before its server starts, and writes that reading into its
 * record. Read at write time, a commit made while the trial ran named the wrong driver
 * (17:51 UTC drain trials, 2026-12-07).
 */
export function driverVersion(
  repo: string,
  /** Further paths the run's evidence depends on, such as server code it imports (Sol S6). */
  inputs: ReadonlyArray<string> = [],
): DriverVersion | null {
  try {
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    return {
      commit: git("rev-parse", "HEAD"),
      uncommitted:
        git(
          "status",
          "--porcelain",
          "--",
          "scripts/factory",
          "docs/factory/b1/pilot",
          ...inputs,
        ) !== "",
    };
  } catch {
    return null;
  }
}

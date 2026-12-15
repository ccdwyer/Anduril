#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a CI entry point with no Effect runtime: it runs Vitest with the skip list applied
// Runs a project's tests the way the anduril-checks workflow does, minus the tests on
// .github/anduril/test-skips.txt. Upstream test files stay untouched so the daily sync never
// conflicts on them.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface TestSkip {
  readonly project: string;
  readonly name: string;
  readonly reason: string;
}

const root = NodePath.join(import.meta.dirname, "../..");
const SKIPS_PATH = NodePath.join(root, ".github/anduril/test-skips.txt");

// In CI, also print each file as it starts and name long-running tests, so a hang shows where it is.
const CI_REPORTERS = [
  "default",
  "github-actions",
  NodePath.join(import.meta.dirname, "ci-progress-reporter.ts"),
].flatMap((reporter) => ["--reporter", reporter]);

export const PROJECTS = {
  server: { dir: "apps/server", args: ["test", "run"] },
  web: {
    dir: "apps/web",
    args: ["test", "run", "--passWithNoTests", "--project", "unit", "--project", "browser"],
  },
} as const;

export const parseSkips = (text: string): ReadonlyArray<TestSkip> =>
  text.split("\n").flatMap((raw, index) => {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) return [];
    const [project, name, reason] = line.split(" | ").map((part) => part.trim());
    if (!project || !name || !reason || !(project in PROJECTS)) {
      throw new Error(
        `test-skips.txt line ${index + 1}: expected "<server|web> | <test name> | <reason>", got: ${line}`,
      );
    }
    if (!/^(upstream|Anduril, to fix):/.test(reason)) {
      throw new Error(
        `test-skips.txt line ${index + 1}: the reason must start with "upstream:" or "Anduril, to fix:"`,
      );
    }
    return [{ project, name, reason }];
  });

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Vitest matches --testNamePattern against each test's full name, so a negative lookahead
// over the exact names runs everything else.
export const skipPattern = (skips: ReadonlyArray<TestSkip>, project: string) => {
  const names = skips.filter((skip) => skip.project === project).map((skip) => skip.name);
  if (names.length === 0) return undefined;
  return `^(?!(?:${names.map(escapeRegExp).join("|")})$)`;
};

const main = () => {
  const [project, ...vitestArgs] = process.argv.slice(2);
  if (!project || !(project in PROJECTS)) {
    console.error(
      `Usage: node scripts/anduril/test-skips.ts <${Object.keys(PROJECTS).join("|")}> [vitest args]`,
    );
    process.exitCode = 1;
    return;
  }
  const config = PROJECTS[project as keyof typeof PROJECTS];
  const skips = parseSkips(NodeFS.readFileSync(SKIPS_PATH, "utf8"));
  const pattern = skipPattern(skips, project);
  const listed = skips.filter((skip) => skip.project === project);
  console.log(
    `Skipping ${listed.length} ${project} tests listed in .github/anduril/test-skips.txt`,
  );
  const result = NodeChildProcess.spawnSync(
    "vp",
    [
      ...config.args,
      ...(pattern ? ["--testNamePattern", pattern] : []),
      ...(process.env.CI ? CI_REPORTERS : []),
      ...vitestArgs,
    ],
    { cwd: NodePath.join(root, config.dir), stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
};

if (import.meta.main) main();

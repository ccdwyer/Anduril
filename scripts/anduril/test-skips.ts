#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a CI entry point with no Effect runtime: it runs Vitest with the skip list applied
// Runs a project's tests the way the anduril-checks workflow does, minus the tests on
// .github/anduril/test-skips.txt. Upstream test files stay untouched so the daily sync never
// conflicts on them.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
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

// Files too long for one shard job: each test starts a server, and the file takes over
// 30 minutes on a runner. Shard runs leave them out; `--part <k>/<n>` runs every n-th test
// of them, so each part fits the job timeout.
export const SPLIT_FILES: Record<keyof typeof PROJECTS, ReadonlyArray<string>> = {
  server: ["src/factory/execution/PublicPathAcceptance.test.ts"],
  web: [],
};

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

// Round-robin, so the slowest neighbouring tests land in different parts.
export const partPattern = (
  names: ReadonlyArray<string>,
  skips: ReadonlyArray<TestSkip>,
  project: string,
  index: number,
  count: number,
) => {
  const skipped = new Set(
    skips.filter((skip) => skip.project === project).map((skip) => skip.name),
  );
  const picked = names
    .filter((name) => !skipped.has(name))
    .filter((_, position) => position % count === index - 1);
  if (!picked.length) throw new Error(`No tests selected for part ${index}/${count}`);
  return { picked, pattern: `^(?:${picked.map(escapeRegExp).join("|")})$` };
};

export const listTests = (cwd: string, splitFiles: ReadonlyArray<string>, listPath: string) => {
  // Static collection lists it.each templates, but --testNamePattern matches expanded names.
  const listing = NodeChildProcess.spawnSync(
    "vp",
    ["test", "list", "--no-static-parse", "--maxWorkers=1", ...splitFiles, `--json=${listPath}`],
    {
      cwd,
      stdio: "inherit",
    },
  );
  if (listing.status !== 0) throw new Error("vp test list failed for the split files");
  const listed = JSON.parse(NodeFS.readFileSync(listPath, "utf8"));
  return (listed as ReadonlyArray<{ readonly name: string }>).map((test) => test.name);
};

interface TestReport {
  testResults: Array<{
    assertionResults: Array<{ ancestorTitles: string[]; title: string; status: string }>;
  }>;
}

// The JSON reporter includes filtered-out tests too. Compare the entire inventory so
// even a case missing from the listing cannot silently disappear from every part.
export const verifyPart = (
  names: readonly string[],
  picked: readonly string[],
  report: TestReport,
) => {
  const remaining = new Set(names);
  if (remaining.size !== names.length) throw new Error("Split tests need unique full names");
  const selected = new Set(picked);
  for (const file of report.testResults) {
    for (const test of file.assertionResults) {
      const name = [...test.ancestorTitles, test.title].join(" > ");
      if (!remaining.delete(name)) throw new Error(`Unlisted or duplicate test: ${name}`);
      const expected = selected.has(name) ? "passed" : "skipped";
      if (test.status !== expected) {
        throw new Error(`Expected ${expected}, got ${test.status}: ${name}`);
      }
    }
  }
  if (remaining.size) throw new Error(`Missing test results: ${[...remaining].join(", ")}`);
};

const parsePart = (value: string | undefined) => {
  const match = /^(\d+)\/(\d+)$/.exec(value ?? "");
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || index < 1 || index > count) {
    throw new Error(`--part expects <k>/<n> with 1 <= k <= n, got: ${value}`);
  }
  return { index, count };
};

const main = () => {
  const [project, ...vitestArgs] = process.argv.slice(2);
  if (!project || !(project in PROJECTS)) {
    console.error(
      `Usage: node scripts/anduril/test-skips.ts <${Object.keys(PROJECTS).join("|")}> [--part <k>/<n>] [vitest args]`,
    );
    process.exitCode = 1;
    return;
  }
  const config = PROJECTS[project as keyof typeof PROJECTS];
  const splitFiles = SPLIT_FILES[project as keyof typeof PROJECTS];
  const cwd = NodePath.join(root, config.dir);
  const skips = parseSkips(NodeFS.readFileSync(SKIPS_PATH, "utf8"));
  const listed = skips.filter((skip) => skip.project === project);
  console.log(
    `Skipping ${listed.length} ${project} tests listed in .github/anduril/test-skips.txt`,
  );
  const reporters = process.env.CI ? CI_REPORTERS : [];
  const partAt = vitestArgs.indexOf("--part");
  const run = (args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("vp", args, { cwd, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return result.status === 0;
  };
  if (partAt === -1) {
    const pattern = skipPattern(skips, project);
    run([
      ...config.args,
      ...(pattern ? ["--testNamePattern", pattern] : []),
      ...splitFiles.flatMap((file) => ["--exclude", file]),
      ...reporters,
      ...vitestArgs,
    ]);
    return;
  }
  const { index, count } = parsePart(vitestArgs[partAt + 1]);
  if (!splitFiles.length) throw new Error(`No split files for ${project}`);
  using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "split-"));
  const names = listTests(cwd, splitFiles, NodePath.join(temp.path, "list.json"));
  const { picked, pattern } = partPattern(names, skips, project, index, count);
  const reportPath = NodePath.join(temp.path, "results.json");
  console.log(
    `Running part ${index}/${count}: ${picked.length} of ${names.length} tests in ${splitFiles.join(", ")}`,
  );
  const passed = run([
    ...config.args,
    ...splitFiles,
    "--testNamePattern",
    pattern,
    ...(reporters.length ? reporters : ["--reporter", "default"]),
    "--reporter",
    "json",
    `--outputFile.json=${reportPath}`,
    ...vitestArgs.toSpliced(partAt, 2),
  ]);
  if (passed) verifyPart(names, picked, JSON.parse(NodeFS.readFileSync(reportPath, "utf8")));
};

if (import.meta.main) main();

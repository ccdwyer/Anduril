// oxlint-disable effecttsgo/node-builtin-import -- Builds a real git repository for the bug-fix proof to check out.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { PresetTestCommand } from "@t3tools/contracts/factoryPlugins";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();

// A tiny runner committed in the fixture: it imports each test file, runs its exported `tests`
// and writes the JUnit XML that vitest writes, failure types included.
const RUNNER = `import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2);
const report = args[args.indexOf("--report") + 1];
const files = args.filter((arg, i) => arg !== "--report" && args[i - 1] !== "--report");
const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
let failures = 0;
const suites = [];
for (const file of files) {
  const cases = [];
  try {
    const mod = await import(pathToFileURL(file).href);
    for (const [name, fn] of Object.entries(mod.tests ?? {})) {
      try { await fn(); cases.push({ name }); }
      catch (error) { failures++; cases.push({ name, type: error?.name ?? "Error", message: error?.message ?? String(error) }); }
    }
  } catch (error) {
    failures++;
    cases.push({ name: file, type: "Error", message: error?.message ?? String(error) });
  }
  suites.push('<testsuite name="' + esc(file) + '" tests="' + cases.length + '">' + cases.map((c) =>
    '<testcase classname="' + esc(file) + '" name="' + esc(c.name) + '">' +
    (c.type ? '<failure message="' + esc(c.message) + '" type="' + esc(c.type) + '">' + esc(c.type + ": " + c.message) + '</failure>' : '') +
    '</testcase>').join("") + '</testsuite>');
}
writeFileSync(report, '<?xml version="1.0" encoding="UTF-8" ?><testsuites name="fixture">' + suites.join("") + '</testsuites>');
process.exit(failures ? 1 : 0);
`;

const BUGGY_ADD = "export const add = (a, b) => a - b;\n";
const FIXED_ADD = "export const add = (a, b) => a + b;\n";
const ADD_TEST = `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { add } from "./math.mjs";
const pairs = JSON.parse(readFileSync(new URL("../test/fixtures/pairs.json", import.meta.url), "utf8"));
export const tests = {
  "adds two numbers": () => assert.strictEqual(add(2, 2), 4),
  "adds every pair": () => { for (const [a, b, sum] of pairs) assert.strictEqual(add(a, b), sum); },
  "adds zero": () => assert.strictEqual(add(0, 0), 0),
};
`;
const PAIRS = "[[1, 2, 3], [5, 5, 10]]\n";

export type BugfixScenario =
  | "proven"
  | "disproven"
  | "nothing_failed_on_base"
  | "load_error_on_base"
  | "dependencies_changed"
  | "no_test_changes";

/** The head commit's files, written over the base. */
const HEAD_FILES: Record<BugfixScenario, Record<string, string>> = {
  proven: {
    "src/math.mjs": FIXED_ADD,
    "src/math.test.mjs": ADD_TEST,
    "test/fixtures/pairs.json": PAIRS,
  },
  // The test shows the bug, but the "fix" only renames a variable.
  disproven: {
    "src/math.mjs": "export const add = (x, y) => x - y;\n",
    "src/math.test.mjs": ADD_TEST,
    "test/fixtures/pairs.json": PAIRS,
  },
  nothing_failed_on_base: {
    "src/math.mjs": FIXED_ADD,
    "src/math.test.mjs": `import assert from "node:assert/strict";
import { add } from "./math.mjs";
export const tests = { "adds zero": () => assert.strictEqual(add(0, 0), 0) };
`,
  },
  // The test needs a source file only the head has, so on the base it cannot even load.
  load_error_on_base: {
    "src/format.mjs": "export const formatSum = (a, b) => `${a} + ${b}`;\n",
    "src/format.test.mjs": `import assert from "node:assert/strict";
import { formatSum } from "./format.mjs";
export const tests = { "formats a sum": () => assert.strictEqual(formatSum(1, 2), "1 + 2") };
`,
  },
  dependencies_changed: {
    "src/math.mjs": FIXED_ADD,
    "src/math.test.mjs": ADD_TEST,
    "test/fixtures/pairs.json": PAIRS,
    "package.json":
      '{ "name": "fixture-shop", "type": "module", "dependencies": { "left-pad": "1.3.0" } }\n',
  },
  no_test_changes: { "src/math.mjs": FIXED_ADD },
};

export interface BugfixRepo {
  readonly root: string;
  readonly repo: string;
  readonly baseSha: string;
  readonly headSha: string;
}

/** A repository whose base has the bug and whose head is the scenario's change. */
export function makeBugfixRepo(scenario: BugfixScenario): BugfixRepo {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bugfix-proof-")),
  );
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, path)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, path), text);
    }
    git(repo, "add", "-A");
  };
  write({
    "package.json": '{ "name": "fixture-shop", "type": "module" }\n',
    "run-tests.mjs": RUNNER,
    "src/math.mjs": BUGGY_ADD,
  });
  git(repo, "commit", "-q", "-m", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "fix");
  write(HEAD_FILES[scenario]);
  git(repo, "commit", "-q", "-m", "fix");
  return { root, repo, baseSha, headSha: git(repo, "rev-parse", "HEAD") };
}

/** The preset tests command for the fixture runner. */
export const FIXTURE_TESTS: PresetTestCommand = {
  command: [process.execPath, "run-tests.mjs", "--report", "{report}", "{files}"],
};

export const removeBugfixRepo = (repo: BugfixRepo) =>
  NodeFS.rmSync(repo.root, { recursive: true, force: true });

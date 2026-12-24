import type { FactoryBugfixProofUnprovenReason } from "@t3tools/contracts/factoryExecution";

/**
 * The pure half of the bug-fix proof: which changed files to carry onto the base commit, how to
 * read a JUnit report, and what the base and head runs together prove. BugfixProof.ts runs it.
 */

export interface ChangedPath {
  /** git's name-status letter: A, M, D, R, C or T. */
  readonly status: string;
  readonly path: string;
}

const TEST_FILE =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:(?:^|\/)test_[^/]+\.py$)|(?:_test\.(?:py|go)$)|(?:(?:Test|Tests|Spec)\.(?:kt|java|swift)$)/;
const SUPPORT_DIRECTORY =
  /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|__snapshots__|fixtures|testdata|test|tests)\//;
const SUPPORT_FILE = /(?:\.fixtures?\.[^/]+$)|(?:\.snap$)|(?:(?:^|\/)conftest\.py$)|testSupport\./;
const DEPENDENCY_FILE = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".npmrc",
  ".nvmrc",
  ".node-version",
  ".tool-versions",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "pyproject.toml",
  "poetry.lock",
  "uv.lock",
  "Pipfile",
  "Pipfile.lock",
  "Gemfile",
  "Gemfile.lock",
  "Podfile",
  "Podfile.lock",
  "Package.resolved",
  "composer.json",
  "composer.lock",
  "gradle.lockfile",
  "build.gradle",
  "build.gradle.kts",
  "libs.versions.toml",
]);
const REQUIREMENTS_FILE = /^requirements[^/]*\.txt$/;

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const isTestFile = (path: string) => TEST_FILE.test(path);

export type ProofFileSelection =
  | {
      readonly kind: "unproven";
      readonly reason: FactoryBugfixProofUnprovenReason;
      readonly files: readonly string[];
    }
  | {
      readonly kind: "selected";
      readonly testFiles: readonly string[];
      readonly supportFiles: readonly string[];
    };

/**
 * Only the tests the change adds or edits, plus test-only support files, go onto the base. A
 * source file never does, even next to a test, or the base would carry the fix.
 */
export function selectProofFiles(changes: readonly ChangedPath[]): ProofFileSelection {
  const dependencies = changes
    .filter(
      ({ path }) => DEPENDENCY_FILE.has(baseName(path)) || REQUIREMENTS_FILE.test(baseName(path)),
    )
    .map(({ path }) => path);
  if (dependencies.length > 0)
    return { kind: "unproven", reason: "dependencies_changed", files: dependencies };
  const present = changes.filter(({ status }) => status !== "D").map(({ path }) => path);
  const testFiles = present.filter(isTestFile).sort();
  if (testFiles.length === 0) return { kind: "unproven", reason: "no_test_changes", files: [] };
  const supportFiles = present
    .filter(
      (path) => !isTestFile(path) && (SUPPORT_DIRECTORY.test(path) || SUPPORT_FILE.test(path)),
    )
    .sort();
  return { kind: "selected", testFiles, supportFiles };
}

/** Parses `git diff --name-status -z` output. Renames and copies keep only the new path. */
export function parseNameStatus(output: string): ChangedPath[] {
  const fields = output.split("\0");
  const changes: ChangedPath[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++]?.charAt(0) ?? "";
    if (!status) continue;
    if (status === "R" || status === "C") index++;
    const path = fields[index++];
    if (path) changes.push({ status, path });
  }
  return changes;
}

export type CaseStatus = "passed" | "assertion_failed" | "errored" | "skipped";

export interface TestCaseResult {
  readonly id: string;
  readonly status: CaseStatus;
}

const ASSERTION_TYPE = /assert|expect|comparison/i;
// Runners that leave the type generic ("Error", "failure" or none) still name the assertion.
const GENERIC_TYPE = /^(?:|error|failure|failed)$/i;
const ASSERTION_TEXT =
  /AssertionError|AssertionFailedError|ComparisonFailure|\bexpect\(|\bassert\b/;
// A failure that only says the test checked nothing is a test without assertions, not a red test.
const NO_ASSERTIONS =
  /no assertions|but got none|expected (?:at least one|any number of) assertions?/i;

const decodeEntities = (text: string) =>
  text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|amp|quot|apos));/gi, (_, dec, hex, name) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[String(name).toLowerCase()] ?? "";
  });

const attributes = (tag: string) => {
  const found = new Map<string, string>();
  for (const match of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))
    found.set(match[1]!, decodeEntities(match[2] ?? match[3] ?? ""));
  return found;
};

/**
 * A failed case counts as red only when its failure is an assertion. A thrown TypeError, a file
 * that did not load and a test with no assertions are errors, which prove nothing about the bug.
 */
function classify(body: string): CaseStatus {
  const failure = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
  if (failure) {
    if (failure[1] === "error") return "errored";
    const attrs = attributes(failure[2] ?? "");
    const type = attrs.get("type") ?? "";
    const text = `${type} ${attrs.get("message") ?? ""} ${decodeEntities(failure[3] ?? "").slice(0, 2000)}`;
    if (NO_ASSERTIONS.test(text)) return "errored";
    if (ASSERTION_TYPE.test(type)) return "assertion_failed";
    return GENERIC_TYPE.test(type.trim()) && ASSERTION_TEXT.test(text)
      ? "assertion_failed"
      : "errored";
  }
  return /<skipped\b/.test(body) ? "skipped" : "passed";
}

/** Reads every `<testcase>` of a JUnit XML report; null when the text holds no report at all. */
export function parseJUnitReport(xml: string): TestCaseResult[] | null {
  if (!/<testsuites?\b/.test(xml)) return null;
  const cases: TestCaseResult[] = [];
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attrs = attributes(match[1] ?? "");
    const name = attrs.get("name") ?? "";
    const owner = attrs.get("file") ?? attrs.get("classname") ?? "";
    cases.push({ id: owner ? `${owner} > ${name}` : name, status: classify(match[2] ?? "") });
  }
  return cases;
}

export type TestRunResult =
  | { readonly ran: true; readonly cases: readonly TestCaseResult[] }
  | { readonly ran: false; readonly problem: string };

export type BugfixVerdict =
  | { readonly outcome: "proven"; readonly failedOnBase: readonly string[] }
  | {
      readonly outcome: "disproven";
      readonly failedOnBase: readonly string[];
      readonly notPassingOnHead: readonly string[];
    }
  | {
      readonly outcome: "unproven";
      readonly reason: FactoryBugfixProofUnprovenReason;
      readonly failedOnBase: readonly string[];
      readonly erroredOnBase: number;
    };

const failedOnBase = (base: TestRunResult) =>
  base.ran ? base.cases.filter((c) => c.status === "assertion_failed").map((c) => c.id) : [];

/** Whether the base run alone settles the proof, so the head need not run. */
export function judgeBase(base: TestRunResult): BugfixVerdict | null {
  if (!base.ran)
    return { outcome: "unproven", reason: "base_did_not_run", failedOnBase: [], erroredOnBase: 0 };
  const failed = failedOnBase(base);
  if (failed.length > 0) return null;
  return {
    outcome: "unproven",
    reason: "nothing_failed_on_base",
    failedOnBase: [],
    erroredOnBase: base.cases.filter((c) => c.status === "errored").length,
  };
}

/** Every case that failed an assertion on the base must pass on the head. */
export function judgeBugfixProof(base: TestRunResult, head: TestRunResult): BugfixVerdict {
  const settled = judgeBase(base);
  if (settled) return settled;
  const failed = failedOnBase(base);
  if (!head.ran)
    return {
      outcome: "unproven",
      reason: "head_did_not_run",
      failedOnBase: failed,
      erroredOnBase: 0,
    };
  const onHead = new Map(head.cases.map((c) => [c.id, c.status]));
  const notPassingOnHead = failed.filter((id) => onHead.get(id) !== "passed");
  return notPassingOnHead.length > 0
    ? { outcome: "disproven", failedOnBase: failed, notPassingOnHead }
    : { outcome: "proven", failedOnBase: failed };
}

const short = (sha: string) => sha.slice(0, 12);
const listed = (ids: readonly string[]) =>
  ids.slice(0, 5).join("; ") + (ids.length > 5 ? `; and ${ids.length - 5} more` : "");

const UNPROVEN_TEXT: Record<FactoryBugfixProofUnprovenReason, string> = {
  no_test_changes: "the change adds or edits no tests, so nothing shows the bug before the fix",
  dependencies_changed:
    "the change edits dependency or lockfiles, so its tests cannot run fairly on the base commit",
  no_test_command:
    "the project's verifier preset has no tests command, so the change's tests could not be run",
  conflicting_test_commands:
    "the project's verifier presets name different tests commands, so it is unclear which to run",
  base_did_not_run: "the change's tests did not run on the base commit",
  nothing_failed_on_base:
    "none of the change's tests failed an assertion on the base commit, so they do not show the bug",
  head_did_not_run: "the change's tests did not run on the head commit",
};

/** One line for the Board, the PM and the operator alert. */
export function describeBugfixVerdict(
  verdict: BugfixVerdict,
  shas: { readonly baseSha: string; readonly headSha: string },
  extra?: string,
): string {
  const base = short(shas.baseSha);
  const head = short(shas.headSha);
  switch (verdict.outcome) {
    case "proven":
      return `Bug fix proven: ${verdict.failedOnBase.length} test case(s) failed on base ${base} and pass on head ${head}.`;
    case "disproven":
      return `Bug fix disproven: ${verdict.notPassingOnHead.length} test case(s) that failed on base ${base} do not pass on head ${head} (${listed(verdict.notPassingOnHead)}). Correct the fix and rebuild.`;
    case "unproven": {
      const errored =
        verdict.erroredOnBase > 0
          ? ` ${verdict.erroredOnBase} case(s) errored on the base without an assertion failure; errors do not count.`
          : "";
      const more = extra ? ` ${extra}` : "";
      return `Bug fix unproven (base ${base}, head ${head}): ${UNPROVEN_TEXT[verdict.reason]}.${errored}${more} A person must confirm the change fixes the bug.`;
    }
  }
}

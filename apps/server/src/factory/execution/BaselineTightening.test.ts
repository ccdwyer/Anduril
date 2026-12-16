import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  describeBaselineFinding,
  findBaselineLoosening,
  matchesPathGlob,
  readTighteningPolicy,
  UNREADABLE_DIFF,
} from "./BaselineTightening.ts";

const policy = {
  policyPaths: [".github/workflows/**", "checks.config.json"],
  baselinePaths: ["lint-baseline.txt", "**/known-failures.json"],
};

const diffOf = (path: string, removed: ReadonlyArray<string>, added: ReadonlyArray<string>) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ].join("\n");

const check = (path: string, removed: ReadonlyArray<string>, added: ReadonlyArray<string>) =>
  findBaselineLoosening({ changedPaths: [path], diff: diffOf(path, removed, added), policy });

describe("BaselineTightening", () => {
  it.each([
    {
      name: "a CI workflow edit",
      path: ".github/workflows/ci.yml",
      removed: ["  run: pnpm test"],
      added: ["  run: pnpm test --bail"],
      finding: { kind: "policy_file", detail: "edits a file that decides what is checked" },
    },
    {
      name: "the checks config",
      path: "checks.config.json",
      removed: [],
      added: ['  "extra": true'],
      finding: { kind: "policy_file", detail: "edits a file that decides what is checked" },
    },
    {
      name: "new entries in a lint baseline",
      path: "lint-baseline.txt",
      removed: [],
      added: ["src/a.ts:12 no-unused-vars", "src/b.ts:4 no-console"],
      finding: { kind: "baseline_file", detail: "adds or widens 2 allowed entries" },
    },
    {
      name: "a skipped test",
      path: "src/cart.test.ts",
      removed: ['  it("totals the cart", () => {'],
      added: ['  it.skip("totals the cart", () => {'],
      finding: { kind: "skip_added", detail: "adds a skipped test" },
    },
    {
      name: "a suppressed type error",
      path: "src/cart.ts",
      removed: [],
      added: ["  // @ts-expect-error legacy shape"],
      finding: { kind: "skip_added", detail: "adds a suppressed type error" },
    },
    {
      name: "a lowered coverage threshold",
      path: "vitest.config.ts",
      removed: ["      lines: 80,"],
      added: ["      lines: 70,"],
      finding: { kind: "threshold_loosened", detail: "moves lines from 80 to 70" },
    },
    {
      name: "more allowed lint warnings",
      path: "package.json",
      removed: ['    "maxWarnings": 0,'],
      added: ['    "maxWarnings": 25,'],
      finding: { kind: "threshold_loosened", detail: "moves maxWarnings from 0 to 25" },
    },
    {
      name: "an allow-list line widened in place",
      path: "lint-baseline.txt",
      removed: ['["src/a.ts", "src/b.ts"]'],
      added: ['["src/a.ts", "src/b.ts", "src/c.ts"]'],
      finding: { kind: "baseline_file", detail: "adds or widens 1 allowed entry" },
    },
    {
      name: "an allow-list path widened to a glob",
      path: "lint-baseline.txt",
      removed: ["src/foo.ts"],
      added: ["src/**"],
      finding: { kind: "baseline_file", detail: "adds or widens 1 allowed entry" },
    },
    {
      name: "a threshold raised in exponent form",
      path: "package.json",
      removed: ['    "maxWarnings": 10,'],
      added: ['    "maxWarnings": 1e3,'],
      finding: { kind: "threshold_loosened", detail: "moves maxWarnings from 10 to 1000" },
    },
    {
      name: "a threshold raised with digit separators",
      path: "budget.config.ts",
      removed: ["  maxBytes: 9_000,"],
      added: ["  maxBytes: 10_000,"],
      finding: { kind: "threshold_loosened", detail: "moves maxBytes from 9000 to 10000" },
    },
    {
      name: "a threshold raised to Infinity",
      path: "package.json",
      removed: ['    "maxWarnings": 0,'],
      added: ['    "maxWarnings": Infinity,'],
      finding: { kind: "threshold_loosened", detail: "moves maxWarnings from 0 to Infinity" },
    },
    {
      name: "a deleted lint limit",
      path: "package.json",
      removed: ['    "max-warnings": 0,'],
      added: [],
      finding: { kind: "threshold_loosened", detail: "removes max-warnings (was 0)" },
    },
    {
      name: "a limit replaced by something that is not a number",
      path: "package.json",
      removed: ['    "maxWarnings": 0,'],
      added: ['    "maxWarnings": process.env.MAX,'],
      finding: { kind: "threshold_loosened", detail: "removes maxWarnings (was 0)" },
    },
    {
      name: "a limit padded with an expression after the number",
      path: "lint.config.js",
      removed: ["  maxWarnings: 0,"],
      added: ["  maxWarnings: 0 || 9999,"],
      finding: { kind: "threshold_loosened", detail: "removes maxWarnings (was 0)" },
    },
    {
      name: "a limit continued on the next line",
      path: "lint.config.js",
      removed: ["  maxWarnings: 0,"],
      added: ["  maxWarnings: 0", "    || 9999,"],
      finding: { kind: "threshold_loosened", detail: "removes maxWarnings (was 0)" },
    },
    ...[
      "    ^ 9999,",
      "    > 1 ? 0 : 9999,",
      "    in limits,",
      "    `${9999}`,",
      "    * 9999,",
      "    - Infinity,",
    ].map((continued) => ({
      name: `a limit continued with ${continued.trim()}`,
      path: "lint.config.js",
      removed: ["  maxWarnings: 0,"],
      added: ["  maxWarnings: 0", continued],
      finding: { kind: "threshold_loosened", detail: "removes maxWarnings (was 0)" } as const,
    })),
    {
      name: "a computed limit replaced by a looser plain one",
      path: "lint.config.js",
      removed: ["  maxWarnings: 0 || 5,"],
      added: ["  maxWarnings: 50,"],
      finding: { kind: "threshold_loosened", detail: "moves maxWarnings from 0 to 50" },
    },
  ] as const)("flags $name", ({ path, removed, added, finding }) => {
    assert.deepStrictEqual(check(path, removed, added), [{ ...finding, path }]);
  });

  it.each([
    {
      name: "a raised coverage threshold",
      path: "vitest.config.ts",
      removed: ["      lines: 70,"],
      added: ["      lines: 80,"],
    },
    {
      name: "a removed skip",
      path: "src/cart.test.ts",
      removed: ['  it.skip("totals the cart", () => {'],
      added: ['  it("totals the cart", () => {'],
    },
    {
      name: "a lint baseline that shrinks",
      path: "lint-baseline.txt",
      removed: ["src/a.ts:12 no-unused-vars"],
      added: [],
    },
    {
      name: "ordinary code",
      path: "src/cart.ts",
      removed: ["const a = 1;"],
      added: ["const a = 2;"],
    },
    {
      name: "an allow-list line reordered",
      path: "lint-baseline.txt",
      removed: ["src/b.ts", "src/a.ts"],
      added: ["src/a.ts", "src/b.ts"],
    },
    {
      name: "a threshold reformatted, same value",
      path: "vitest.config.ts",
      removed: ["      lines: 80,"],
      added: ["      lines: 8e1,"],
    },
    {
      name: "a threshold with a trailing comment",
      path: "codecov.yml",
      removed: ["  minCoverage: 80 # agreed in review"],
      added: ["  minCoverage: 85 # raised"],
    },
    {
      name: "a YAML threshold followed by a list item",
      path: ".github/settings.yml",
      removed: ["  minApprovals: 1"],
      added: ["  minApprovals: 2", "- reviewers"],
    },
    {
      name: "a threshold followed by the next key",
      path: "vitest.config.ts",
      removed: ["      lines: 80,"],
      added: ["      lines: 85,", "      branches: 70,"],
    },
  ] as const)("leaves $name alone", ({ path, removed, added }) => {
    assert.deepStrictEqual(check(path, removed, added), []);
  });

  it("reads a line that looks like a header inside a hunk as content", () => {
    const path = "src/cart.test.ts";
    // The added line's own text is "++ b/notes.md": it must not hide the skip that follows.
    const findings = check(path, [], ["++ b/notes.md", '  it.skip("totals the cart", () => {']);
    assert.deepStrictEqual(findings, [{ kind: "skip_added", path, detail: "adds a skipped test" }]);
  });

  it("flags a skip swapped for another, but not one moved unchanged with its body", () => {
    const path = "src/cart.test.ts";
    const skipA = '  it.skip("totals the cart", () => {';
    const skipB = '  it.skip("charges tax", () => {';
    const body = "    expect(total(cart)).toBe(12);";
    assert.deepStrictEqual(check(path, [skipA, body], [skipA, body]), []);
    assert.deepStrictEqual(check(path, [skipA, body], [skipB, body]), [
      { kind: "skip_added", path, detail: "adds a skipped test" },
    ]);
  });

  it("does not take a generic marker re-added elsewhere for a moved one", () => {
    const path = "src/cart.ts";
    const marker = "  // @ts-expect-error";
    const suppressed = {
      kind: "skip_added",
      path,
      detail: "adds a suppressed type error",
    } as const;
    // One marker deleted with the line it covered, an identical one added over another line.
    assert.deepStrictEqual(
      check(path, [marker, "  legacy.total = 1;"], [marker, "  cart.total = 'free';"]),
      [suppressed],
    );
    // A marker added over an unchanged line: nothing shows what it covers, so it counts as new.
    assert.deepStrictEqual(check(path, [marker, "  legacy.total = 1;"], [marker]), [suppressed]);
    assert.deepStrictEqual(check(path, [marker], [marker]), [suppressed]);
    assert.deepStrictEqual(check(path, [marker, ""], [marker, ""]), [suppressed]);
    // Moved together with the line it covers: not new.
    assert.deepStrictEqual(
      check(path, [marker, "  legacy.total = 1;"], [marker, "  legacy.total = 1;"]),
      [],
    );
  });

  it("pairs a marker only with the next line of its own run", () => {
    const path = "src/cart.ts";
    const marker = "  // @ts-expect-error";
    const covered = "  legacy.total = 1;";
    // The removed marker ended its hunk; the covered line sits in a later hunk.
    const diff = [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -3 +2,0 @@",
      `-${marker}`,
      "@@ -9 +7,0 @@",
      `-${covered}`,
      "@@ -20,0 +19,2 @@",
      `+${marker}`,
      `+${covered}`,
    ].join("\n");
    assert.deepStrictEqual(findBaselineLoosening({ changedPaths: [path], diff, policy }), [
      { kind: "skip_added", path, detail: "adds a suppressed type error" },
    ]);
  });

  it("compares every value a setting takes, not only the last", () => {
    const path = "vitest.config.ts";
    assert.deepStrictEqual(check(path, ["lines: 80,"], ["lines: 60, // lines: 90"]), [
      { kind: "threshold_loosened", path, detail: "moves lines from 80 to 60" },
    ]);
  });

  it("reads git's quoted paths and treats a diff it cannot read as unchecked", () => {
    const headers = (quoted: string) =>
      `diff --git x x\n--- ${quoted.replace("b/", "a/")}\n+++ ${quoted}\n@@ -0,0 +1 @@\n+it.skip("x")`;
    assert.deepStrictEqual(
      findBaselineLoosening({
        changedPaths: [" leading\nname é.ts"],
        diff: headers('"b/ leading\\nname \\303\\251.ts"'),
        policy,
      }).map((finding) => [finding.kind, finding.path]),
      [["skip_added", " leading\nname é.ts"]],
    );
    assert.deepStrictEqual(
      findBaselineLoosening({
        changedPaths: ["my tests.ts"],
        diff: headers("b/my tests.ts\t"),
        policy,
      }).map((finding) => [finding.kind, finding.path]),
      [["skip_added", "my tests.ts"]],
    );
    for (const malformed of ['"b/odd\\qname.ts"', '"b/odd"name.ts"', '"b/bad\\377.ts"']) {
      assert.deepStrictEqual(
        findBaselineLoosening({ changedPaths: ["odd"], diff: headers(malformed), policy }),
        [{ ...UNREADABLE_DIFF, path: "" }],
      );
    }
    assert.deepStrictEqual(
      findBaselineLoosening({ changedPaths: ["a.ts"], diff: diffOf("b.ts", [], ["x"]), policy }),
      [{ ...UNREADABLE_DIFF, path: "b.ts" }],
    );
  });

  it("takes policy files only from its configuration", () => {
    const path = ".github/workflows/ci.yml";
    assert.deepStrictEqual(
      findBaselineLoosening({
        changedPaths: [path],
        diff: diffOf(path, ["a"], ["b"]),
        policy: { policyPaths: [], baselinePaths: [] },
      }),
      [],
    );
  });

  it.effect("flags a new test quarantine entry even when other policy files are configured", () =>
    Effect.gen(function* () {
      const configured = yield* readTighteningPolicy.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ T3CODE_FACTORY_POLICY_PATHS: "checks.config.json" }),
        ),
      );
      const path = ".anduril/test-quarantine.json";
      assert.deepStrictEqual(
        findBaselineLoosening({
          changedPaths: [path],
          diff: diffOf(path, [], ['{ "test": "checkout retries", "until": "2027-01-31" }']),
          policy: configured,
        }).map((finding) => [finding.kind, finding.path]),
        [["policy_file", path]],
      );
      assert.isTrue(configured.policyPaths.includes("checks.config.json"));
    }),
  );

  it.each([
    ["it.only", 'it.only("pays", () => {})'],
    ["test.skipIf", 'test.skipIf(isCi)("pays", () => {})'],
    ["it.fails", 'it.fails("pays", () => {})'],
    ["describe.concurrent.skip", 'describe.concurrent.skip("checkout", () => {})'],
    ["fit", 'fit("pays", () => {})'],
  ])("flags %s as a test that no longer runs", (_name, line) => {
    assert.deepStrictEqual(
      check("src/checkout.test.ts", [], [line]).map((finding) => finding.kind),
      ["skip_added"],
    );
  });

  it("describes a path so it cannot add lines or markup to the PR", () => {
    const text = describeBaselineFinding({
      kind: "policy_file",
      path: "a\n## Approved`[x](y)`.json",
      detail: "edits a file that decides what is checked",
    });
    assert.notInclude(text, "\n");
    assert.strictEqual(
      text,
      "`a\\n## Approved\\u0060[x](y)\\u0060.json` edits a file that decides what is checked",
    );
  });

  it("matches globs across folders only with **", () => {
    assert.isTrue(matchesPathGlob(".github/workflows/ci.yml", ".github/workflows/**"));
    assert.isTrue(matchesPathGlob("pkg/a/known-failures.json", "**/known-failures.json"));
    assert.isTrue(matchesPathGlob("known-failures.json", "**/known-failures.json"));
    assert.isTrue(matchesPathGlob("deep/dir/checks.config.json", "checks.config.json"));
    assert.isFalse(matchesPathGlob("src/ci/x.yml", "src/*.yml"));
  });
});

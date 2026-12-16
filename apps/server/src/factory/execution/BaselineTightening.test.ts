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
      finding: { kind: "baseline_file", detail: "adds 2 allowed entries" },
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
  ] as const)("leaves $name alone", ({ path, removed, added }) => {
    assert.deepStrictEqual(check(path, removed, added), []);
  });

  it("reads a line that looks like a header inside a hunk as content", () => {
    const path = "src/cart.test.ts";
    // The added line's own text is "++ b/notes.md": it must not hide the skip that follows.
    const findings = check(path, [], ["++ b/notes.md", '  it.skip("totals the cart", () => {']);
    assert.deepStrictEqual(findings, [{ kind: "skip_added", path, detail: "adds a skipped test" }]);
  });

  it("flags a skip swapped for another, but not one moved unchanged", () => {
    const path = "src/cart.test.ts";
    const skipA = '  it.skip("totals the cart", () => {';
    const skipB = '  it.skip("charges tax", () => {';
    assert.deepStrictEqual(check(path, [skipA], [skipA]), []);
    assert.deepStrictEqual(check(path, [skipA], [skipB]), [
      { kind: "skip_added", path, detail: "adds a skipped test" },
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

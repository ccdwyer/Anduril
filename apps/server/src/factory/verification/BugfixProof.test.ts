import * as NodeNet from "node:net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../../persistence/Sqlite.ts";
import { runIntakeMigrations } from "../intake/core/IntakeMigrations.ts";
import { runFactoryPluginMigrations } from "../plugins/host/PluginMigrations.ts";
import { runFactorySourceMigrations } from "../sources/SourcesMigrations.ts";
import {
  bugfixProofOutcome,
  bugTicketReason,
  proveCandidateBugfix,
  readBugfixProof,
  readProjectTestCommand,
  runBugfixProof,
} from "./BugfixProof.ts";
import { runBugfixProofMigrations } from "./BugfixProofMigrations.ts";
import { parseJUnitReport, selectProofFiles } from "./BugfixProofJudge.ts";
import {
  type BugfixScenario,
  FIXTURE_TESTS,
  makeBugfixRepo,
  removeBugfixRepo,
} from "./BugfixProof.testSupport.ts";

// The shapes vitest's JUnit reporter writes for an assertion, a thrown TypeError, a test without
// assertions, a file that fails to import, a skipped test and a pass.
const VITEST_REPORT = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="7" failures="5" errors="0">
  <testsuite name="a.test.ts" tests="5" failures="3" errors="0" skipped="1">
    <testcase classname="a.test.ts" name="asserts">
      <failure message="expected 2 to be 3 // Object.is equality" type="AssertionError">AssertionError: expected 2 to be 3</failure>
    </testcase>
    <testcase classname="a.test.ts" name="throws">
      <failure message="Cannot read properties of undefined (reading &apos;x&apos;)" type="TypeError">TypeError: Cannot read properties of undefined</failure>
    </testcase>
    <testcase classname="a.test.ts" name="no assertions">
      <failure message="expected any number of assertion, but got none" type="Error">Error: expected any number of assertion, but got none</failure>
    </testcase>
    <testcase classname="a.test.ts" name="passes"></testcase>
    <testcase classname="a.test.ts" name="skipped"><skipped/></testcase>
  </testsuite>
  <testsuite name="b.test.ts" tests="1" failures="1">
    <testcase classname="b.test.ts" name="b.test.ts">
      <failure message="Cannot find module &apos;./missing.ts&apos; imported from /Users/dev/shop/b.test.ts" type="Error">Error: Cannot find module</failure>
    </testcase>
  </testsuite>
  <testsuite name="c.test.ts" tests="1" failures="1">
    <testcase classname="c.test.ts" name="c.test.ts">
      <failure message="Transform failed with 1 error: [PARSE_ERROR] Unexpected token" type="Error">Error: Transform failed</failure>
    </testcase>
  </testsuite>
</testsuites>`;

it("counts only assertion failures as red; errors, load failures and empty tests do not count", () => {
  assert.deepStrictEqual(parseJUnitReport(VITEST_REPORT), [
    { id: "a.test.ts > asserts", status: "assertion_failed" },
    { id: "a.test.ts > throws", status: "errored" },
    { id: "a.test.ts > no assertions", status: "errored" },
    { id: "a.test.ts > passes", status: "passed" },
    { id: "a.test.ts > skipped", status: "skipped" },
    { id: "b.test.ts > b.test.ts", status: "errored" },
    { id: "c.test.ts > c.test.ts", status: "errored" },
  ]);
  // Runners that leave the failure type generic still name the assertion in the text.
  assert.deepStrictEqual(
    parseJUnitReport(
      `<testsuites><testcase classname="cart" name="totals"><failure message="Error: expect(received).toBe(expected)"/></testcase></testsuites>`,
    ),
    [{ id: "cart > totals", status: "assertion_failed" }],
  );
  assert.strictEqual(parseJUnitReport("Tests: 3 passed"), null);
});

it("carries only changed tests and test-only support files, never a source file", () => {
  assert.deepStrictEqual(
    selectProofFiles([
      { status: "M", path: "src/cart.ts" },
      { status: "A", path: "src/cart.test.ts" },
      { status: "M", path: "src/__fixtures__/cart.json" },
      { status: "A", path: "tests/helpers/fakeClock.ts" },
      { status: "D", path: "src/old.test.ts" },
    ]),
    {
      kind: "selected",
      testFiles: ["src/cart.test.ts"],
      supportFiles: ["src/__fixtures__/cart.json", "tests/helpers/fakeClock.ts"],
    },
  );
  assert.deepStrictEqual(
    selectProofFiles([
      { status: "A", path: "src/cart.test.ts" },
      { status: "M", path: "apps/web/pnpm-lock.yaml" },
    ]),
    { kind: "unproven", reason: "dependencies_changed", files: ["apps/web/pnpm-lock.yaml"] },
  );
  assert.deepStrictEqual(selectProofFiles([{ status: "M", path: "src/cart.ts" }]), {
    kind: "unproven",
    reason: "no_test_changes",
    files: [],
  });
});

const withRepo = <A, E, R>(
  scenario: BugfixScenario,
  body: (repo: ReturnType<typeof makeBugfixRepo>) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => makeBugfixRepo(scenario)),
    body,
    (repo) => Effect.sync(() => removeBugfixRepo(repo)),
  );

const prove = (scenario: BugfixScenario, tests = FIXTURE_TESTS) =>
  withRepo(scenario, (repo) =>
    runBugfixProof({
      repoPath: repo.repo,
      baseSha: repo.baseSha,
      headSha: repo.headSha,
      tests: { kind: "found", tests },
    }).pipe(
      Effect.scoped,
      Effect.map((result) => ({ repo, result })),
    ),
  );

it.effect("proves a fix whose new tests fail an assertion on the base and pass on the head", () =>
  Effect.gen(function* () {
    const { repo, result } = yield* prove("proven");
    assert.deepStrictEqual(result.verdict, {
      outcome: "proven",
      failedOnBase: ["src/math.test.mjs > adds two numbers", "src/math.test.mjs > adds every pair"],
    });
    // The support file went onto the base with the test; the fixed source did not.
    assert.deepStrictEqual(result.evidence.testFiles, ["src/math.test.mjs"]);
    assert.deepStrictEqual(result.evidence.supportFiles, ["test/fixtures/pairs.json"]);
    assert.strictEqual(result.evidence.base?.ran, true);
    assert.strictEqual(result.evidence.head?.ran, true);
    assert.match(result.evidence.base?.isolation ?? "", /^(sandbox-exec|bwrap)$/);
    assert.strictEqual(result.evidence.head?.isolation, result.evidence.base?.isolation);
    assert.match(result.evidence.base?.reportSha256 ?? "", /^[0-9a-f]{64}$/);
    assert.strictEqual(
      result.evidence.head?.cases.every((c) => c.status === "passed"),
      true,
    );
    assert.include(result.detail, `base ${repo.baseSha.slice(0, 12)}`);
    assert.include(result.detail, `head ${repo.headSha.slice(0, 12)}`);
    assert.deepStrictEqual(bugfixProofOutcome({ kind: "proof", result }).status, "verified");
  }),
);

it.effect("keeps both test setup and the tests away from the source repository", () =>
  withRepo("proven", (repo) =>
    Effect.gen(function* () {
      const listener = NodeNet.createServer((socket) => socket.end("ready"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          listener.close();
        }),
      );
      yield* Effect.promise(
        () => new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve)),
      );
      const port = (listener.address() as NodeNet.AddressInfo).port;
      const check = `const fs=require("node:fs");if(fs.existsSync(${JSON.stringify(repo.repo + "/.git/HEAD")}) || fs.existsSync(".git/objects/info/alternates"))process.exit(7);
      require("node:child_process").execFileSync("git",["log","-1","--oneline"]);
      const net=require("node:net");`;
      const result = yield* runBugfixProof({
        repoPath: repo.repo,
        baseSha: repo.baseSha,
        headSha: repo.headSha,
        tests: {
          kind: "found",
          tests: {
            setupCommand: [
              "node",
              "-e",
              check +
                `net.connect(${port},"127.0.0.1").once("data",()=>fs.writeFileSync("setup-ready","yes"))`,
            ],
            command: [
              "node",
              "-e",
              check +
                `fs.readFileSync("setup-ready");
              const server=net.createServer(c=>c.end("local"));
              server.listen(0,"127.0.0.1",()=>net.connect(server.address().port,"127.0.0.1").once("data",()=>{server.close();import("./run-tests.mjs")}));
              const host=net.connect(${port},"127.0.0.1");
              host.on("data",()=>{if(process.platform==="linux")process.exit(10)});
              host.on("error",e=>{if(process.platform!=="linux" || e.code!=="ECONNREFUSED")process.exit(9)});
              if(process.platform==="darwin")net.connect(80,"192.0.2.1").on("connect",()=>process.exit(8)).on("error",e=>{if(e.code!=="EPERM")process.exit(9)});`,
              "runner",
              "--report",
              "{report}",
              "{files}",
            ],
          },
        },
      }).pipe(Effect.scoped);
      assert.include(result.detail, "setup: network on; tests: network off");
      if (result.evidence.base?.isolation === "sandbox-exec")
        assert.include(result.detail, "local connections allowed");
      assert.strictEqual(result.verdict.outcome, "proven", result.detail);
    }),
  ),
);

it.effect("disproves a fix when a case that failed on the base still fails on the head", () =>
  Effect.gen(function* () {
    const { result } = yield* prove("disproven");
    assert.strictEqual(result.verdict.outcome, "disproven");
    assert.deepStrictEqual(
      result.verdict.outcome === "disproven" ? result.verdict.notPassingOnHead : [],
      ["src/math.test.mjs > adds two numbers", "src/math.test.mjs > adds every pair"],
    );
    assert.deepStrictEqual(bugfixProofOutcome({ kind: "proof", result }).status, "failed");
  }),
);

it.effect("does not count a test that cannot load on the base as a failure", () =>
  Effect.gen(function* () {
    const { result } = yield* prove("load_error_on_base");
    assert.deepStrictEqual(result.verdict, {
      outcome: "unproven",
      reason: "nothing_failed_on_base",
      failedOnBase: [],
      erroredOnBase: 1,
    });
    assert.strictEqual(result.evidence.head, null);
    assert.include(result.detail, "errors do not count");
  }),
);

it.effect.each([
  ["nothing_failed_on_base", "nothing_failed_on_base"],
  ["dependencies_changed", "dependencies_changed"],
  ["no_test_changes", "no_test_changes"],
] as const)("leaves %s unproven, for a person", ([scenario, reason]) =>
  Effect.gen(function* () {
    const { result } = yield* prove(scenario);
    assert.strictEqual(result.verdict.outcome, "unproven");
    assert.strictEqual(result.verdict.outcome === "unproven" && result.verdict.reason, reason);
    assert.include(result.detail, "A person must confirm");
    assert.deepStrictEqual(bugfixProofOutcome({ kind: "proof", result }).status, "blocked");
    if (reason === "dependencies_changed")
      assert.deepStrictEqual(result.evidence.dependencyFiles, ["package.json"]);
  }),
);

it.effect("rejects a link in place of the proof report", () =>
  withRepo("proven", (repo) =>
    Effect.gen(function* () {
      const result = yield* runBugfixProof({
        repoPath: repo.repo,
        baseSha: repo.baseSha,
        headSha: repo.headSha,
        tests: {
          kind: "found",
          tests: {
            command: [
              "node",
              "-e",
              'require("node:fs").symlinkSync(process.cwd()+"/package.json",process.argv[1])',
              "{report}",
              "{files}",
            ],
          },
        },
      }).pipe(Effect.scoped);
      assert.include(result.detail, "tests command wrote no JUnit report");
    }),
  ),
);

it.effect("leaves the fix unproven when the base run writes no report", () =>
  Effect.gen(function* () {
    const { result } = yield* prove("proven", { command: [process.execPath, "-e", "0"] });
    assert.strictEqual(
      result.verdict.outcome === "unproven" && result.verdict.reason,
      "base_did_not_run",
    );
    assert.include(result.detail, "tests command wrote no JUnit report");
  }),
);

const PROJECT = "project-shop";

const seedProject = (configs: ReadonlyArray<Record<string, unknown>>) =>
  Effect.gen(function* () {
    yield* runIntakeMigrations();
    yield* runFactoryPluginMigrations();
    yield* runBugfixProofMigrations();
    const sql = yield* SqlClient.SqlClient;
    for (const [index, config] of configs.entries()) {
      const name = `factory.verifier.fixture-${index}`;
      yield* sql`INSERT INTO factory_plugins (
          name, version, kind, capabilities_json, secret_names_json, config_schema_json, registered_at_ms
        ) VALUES (${name}, '1', 'verifier', '[]', '[]', '{}', 0)`;
      yield* sql`INSERT INTO factory_plugin_project_bindings (
          project_id, plugin_name, enabled, config_json, secret_bindings_json, updated_at_ms
        ) VALUES (${PROJECT}, ${name}, 1, ${JSON.stringify(config)}, '{}', 0)`;
    }
  });

const workItem = (requestId: string, source: string, kind: "bug" | "not_bug" | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_work_items (
        work_item_id, project_id, source, incident_key, occurrence_key, trigger_kind,
        idempotency_key, redacted_summary, payload_digest_sha256, redacted_field_count, severity,
        first_seen_at_ms, last_seen_at_ms, occurrence_count, request_id, created_at_ms,
        updated_at_ms, ticket_kind
      ) VALUES (
        ${`wi-${requestId}`}, ${PROJECT}, ${source}, ${requestId}, 'v1', 'manual', ${`key-${requestId}`},
        'Totals are wrong', ${"0".repeat(64)}, 0, 'medium', 0, 0, 1, ${requestId}, 0, 0, ${kind}
      )`;
  });

const candidateFor = (repo: ReturnType<typeof makeBugfixRepo>, requestId: string) => ({
  candidateId: `candidate-${requestId}`,
  projectId: PROJECT,
  requestId,
  runId: "run",
  attemptId: "attempt",
  baseSha: repo.baseSha,
  headSha: repo.headSha,
  workspacePath: repo.repo,
});

it.effect("records the proof against both commits, and reads the preset's tests command", () =>
  Effect.gen(function* () {
    yield* seedProject([{ platform: "web", tests: FIXTURE_TESTS }, { platform: "ios" }]);
    yield* workItem("request-bug", "manual", "bug");
    yield* workItem("request-crash", "sentry", null);
    yield* workItem("request-feature", "manual", null);
    yield* withRepo("proven", (repo) =>
      Effect.gen(function* () {
        assert.strictEqual(
          yield* proveCandidateBugfix(candidateFor(repo, "request-feature")),
          null,
        );
        for (const requestId of ["request-bug", "request-crash"]) {
          const proof = yield* proveCandidateBugfix(candidateFor(repo, requestId));
          assert.strictEqual(proof?.kind === "proof" && proof.result.verdict.outcome, "proven");
          const recorded = yield* readBugfixProof(`candidate-${requestId}`);
          assert.deepStrictEqual(
            recorded && {
              outcome: recorded.outcome,
              baseSha: recorded.baseSha,
              headSha: recorded.headSha,
              testFiles: recorded.testFiles,
              failedOnBase: recorded.failedOnBase,
              notPassingOnHead: recorded.notPassingOnHead,
            },
            {
              outcome: "proven",
              baseSha: repo.baseSha,
              headSha: repo.headSha,
              testFiles: ["src/math.test.mjs"],
              failedOnBase: [
                "src/math.test.mjs > adds two numbers",
                "src/math.test.mjs > adds every pair",
              ],
              notPassingOnHead: [],
            },
          );
        }
        assert.strictEqual(yield* readBugfixProof("candidate-request-feature"), undefined);
      }),
    );
  }).pipe(Effect.provide(Layer.fresh(Sqlite.layerMemory))),
);

it.effect.each([
  ["no preset sets one", [{ platform: "web" }], "no_test_command"],
  [
    "two presets disagree",
    [
      { platform: "web", tests: FIXTURE_TESTS },
      { platform: "ios", tests: { command: ["npx", "jest", "{files}"] } },
    ],
    "conflicting_test_commands",
  ],
] as const)("leaves the fix unproven when %s", ([, configs, reason]) =>
  Effect.gen(function* () {
    yield* seedProject(configs);
    const tests = yield* readProjectTestCommand(PROJECT);
    assert.deepStrictEqual(tests, { kind: "unproven", reason });
    const result = yield* withRepo("proven", (repo) =>
      runBugfixProof({
        repoPath: repo.repo,
        baseSha: repo.baseSha,
        headSha: repo.headSha,
        tests,
      }).pipe(Effect.scoped),
    );
    assert.strictEqual(result.verdict.outcome === "unproven" && result.verdict.reason, reason);
    assert.deepStrictEqual(result.evidence.testFiles, ["src/math.test.mjs"]);
  }).pipe(Effect.provide(Layer.fresh(Sqlite.layerMemory))),
);

it.effect("a preset can stop error-tracker items counting as bugs; a marked bug still counts", () =>
  Effect.gen(function* () {
    yield* seedProject([{ platform: "web", tests: FIXTURE_TESTS, errorTrackerBugs: false }]);
    yield* workItem("request-crash", "bugsnag", null);
    yield* workItem("request-bug", "manual", "bug");
    yield* withRepo("proven", (repo) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* proveCandidateBugfix(candidateFor(repo, "request-crash")), null);
        const proof = yield* proveCandidateBugfix(candidateFor(repo, "request-bug"));
        assert.strictEqual(proof?.kind === "proof" && proof.result.verdict.outcome, "proven");
      }),
    );
  }).pipe(Effect.provide(Layer.fresh(Sqlite.layerMemory))),
);

const githubIssue = (requestId: string, eventKey: string, bug: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const snapshot = JSON.stringify({
      title: "Totals are wrong",
      body: "",
      state: "open",
      ...(bug ? { bug: true } : {}),
    });
    yield* sql`INSERT INTO factory_source_events (
        project_id, event_key, source, thread_key, kind, sender_provider, sender_external_id,
        source_order_ms, snapshot_json, snapshot_sha256, outcome, source_request_id, received_at_ms
      ) VALUES (${PROJECT}, ${eventKey}, 'github_issues', 'github:1:7', 'labeled', 'github', '501',
        0, ${snapshot}, ${"0".repeat(64)}, 'applied', ${requestId}, 0)`;
    yield* sql`INSERT INTO factory_source_threads (
        project_id, thread_key, source, source_request_id, current_event_key, current_order_ms,
        created_at_ms, updated_at_ms
      ) VALUES (${PROJECT}, 'github:1:7', 'github_issues', ${requestId}, ${eventKey}, 0, 0, 0)
      ON CONFLICT (project_id, thread_key) DO UPDATE SET current_event_key = ${eventKey}`;
  });

it.effect("a GitHub issue that ever carried the bug label stays a bug ticket", () =>
  Effect.gen(function* () {
    yield* seedProject([{ platform: "web", tests: FIXTURE_TESTS }]);
    yield* runFactorySourceMigrations();
    yield* githubIssue("request-issue", "github:issue:labeled", true);
    yield* githubIssue("request-issue", "github:issue:unlabeled", false);
    yield* githubIssue("request-plain", "github:issue:plain", false);
    yield* withRepo("proven", (repo) =>
      Effect.gen(function* () {
        const proof = yield* proveCandidateBugfix(candidateFor(repo, "request-issue"));
        assert.strictEqual(proof?.kind === "proof" && proof.result.verdict.outcome, "proven");
        assert.strictEqual(yield* proveCandidateBugfix(candidateFor(repo, "request-plain")), null);
      }),
    );
  }).pipe(Effect.provide(Layer.fresh(Sqlite.layerMemory))),
);

it.effect("an owner's not-a-bug overrides a GitHub label and an error tracker", () =>
  Effect.gen(function* () {
    yield* seedProject([{ platform: "web", tests: FIXTURE_TESTS }]);
    yield* runFactorySourceMigrations();
    yield* githubIssue("request-issue", "github:issue:labeled", true);
    yield* workItem("request-issue", "manual", "not_bug");
    yield* workItem("request-crash", "sentry", "not_bug");
    yield* withRepo("proven", (repo) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* proveCandidateBugfix(candidateFor(repo, "request-issue")), null);
        assert.strictEqual(yield* proveCandidateBugfix(candidateFor(repo, "request-crash")), null);
      }),
    );
  }).pipe(Effect.provide(Layer.fresh(Sqlite.layerMemory))),
);

it("decides a bug ticket from the owner's choice first, then the sticky automatic sources", () => {
  const reason = (input: Partial<Parameters<typeof bugTicketReason>[0]>) =>
    bugTicketReason({
      kinds: [],
      sources: ["manual"],
      githubLabel: false,
      errorTrackerBugs: true,
      ...input,
    });
  assert.strictEqual(reason({}), null);
  assert.strictEqual(reason({ kinds: ["bug"] }), "marked");
  assert.strictEqual(reason({ kinds: ["bug"], errorTrackerBugs: false }), "marked");
  assert.strictEqual(reason({ githubLabel: true }), "github_label");
  assert.strictEqual(reason({ sources: ["bugsnag"] }), "error_tracker");
  assert.strictEqual(reason({ sources: ["bugsnag"], errorTrackerBugs: false }), null);
  assert.strictEqual(reason({ kinds: ["not_bug"], githubLabel: true }), "not_bug");
  assert.strictEqual(reason({ kinds: ["not_bug"], sources: ["sentry"] }), "not_bug");
  assert.strictEqual(reason({ kinds: ["not_bug", "bug"] }), "marked");
});

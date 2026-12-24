import { reviewStarter } from "@t3tools/shared/factoryWorkflowProposals";
// oxlint-disable effecttsgo/node-builtin-import -- Test builds real temporary git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { canonicalizeJsonValue, sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { createIntakeWorkflow } from "@t3tools/contracts/factoryAuthoring";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import { makeFakeWorkflowDefinitionStore } from "../authoring/fakes/FakeAuthoringPorts.ts";
import { admitFeature, FEATURE_WAIT } from "./FeatureAdmission.ts";
import * as Schema from "effect/Schema";
import { runFactoryFeatureMigrations } from "./FeatureMigrations.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  findChildOverlaps,
  integrateFeature,
  integrationBranchOf,
  publishIntegration,
  verifyIntegration,
  type HeadVerdict,
  type IntegrationStepInput,
} from "./FeatureIntegration.ts";

const decodeBody = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));
const encodeCanonical = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trimEnd();

/** A disposable repository with a base commit and helpers to build child branches on it. */
const fixture = Effect.acquireRelease(
  Effect.sync(() => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-feature-int-"));
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "commit.gpgsign", "false");
    NodeChildProcess.execFileSync(
      "sh",
      ["-c", "printf 'ok\\n' > status.txt && printf 'one\\n' > shared.txt"],
      {
        cwd: dir,
      },
    );
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "base");
    const base = git(dir, "rev-parse", "HEAD");
    /** Commits files on top of `from` without touching main, and returns the new head. */
    const commitOn = (from: string, message: string, files: Record<string, string>) => {
      git(dir, "checkout", "-q", "--detach", from);
      for (const [path, content] of Object.entries(files)) {
        NodeChildProcess.execFileSync(
          "sh",
          ["-c", `mkdir -p "$(dirname "$2")" && printf '%s' "$1" > "$2"`, "sh", content, path],
          { cwd: dir },
        );
      }
      git(dir, "add", ".");
      git(dir, "commit", "-q", "-m", message);
      const head = git(dir, "rev-parse", "HEAD");
      git(dir, "checkout", "-q", "main");
      return head;
    };
    return { dir, base, commitOn };
  }),
  ({ dir }) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

const show = (dir: string, rev: string, path: string) => git(dir, "show", `${rev}:${path}`);
const isAncestor = (dir: string, ancestor: string, descendant: string) => {
  try {
    git(dir, "merge-base", "--is-ancestor", ancestor, descendant);
    return true;
  } catch {
    return false;
  }
};

const input = (
  dir: string,
  base: string,
  steps: ReadonlyArray<IntegrationStepInput>,
  expectedHead: string | null = null,
) => ({
  repoPath: dir,
  projectId: "proj-1",
  featureId: "feat-1",
  baseSha: base,
  steps,
  expectedHead,
});

it.effect(
  "integrates A, independent C and B (built on A) on an owned branch, one head per child",
  () =>
    Effect.gen(function* () {
      const { dir, base, commitOn } = yield* fixture;
      const a = commitOn(base, "A", { "a.txt": "a\n" });
      const b = commitOn(a, "B", { "a.txt": "a, refined by B\n", "b.txt": "b\n" });
      const c = commitOn(base, "C", { "c.txt": "c\n" });
      const steps = [
        { ticketId: "A", headSha: a },
        { ticketId: "C", headSha: c },
        { ticketId: "B", headSha: b },
      ];

      const result = yield* integrateFeature(input(dir, base, steps));
      assert.isTrue(result.ok);
      if (!result.ok) return;
      const branch = integrationBranchOf("proj-1", "feat-1");
      assert.match(branch, /^factory\/feature-[0-9a-f]{12}$/);
      assert.strictEqual(result.branch, branch);
      assert.strictEqual(git(dir, "rev-parse", `refs/heads/${branch}`), result.head);
      assert.deepStrictEqual(
        result.steps.map((step) => step.ticketId),
        ["A", "C", "B"],
      );
      assert.strictEqual(result.head, result.steps.at(-1)!.head);
      assert.strictEqual(new Set(result.steps.map((step) => step.head)).size, 3);

      // Each intermediate head contains exactly the children integrated so far.
      const [afterA, afterC, afterB] = result.steps;
      assert.strictEqual(show(dir, afterA!.head, "a.txt"), "a");
      assert.throws(() => show(dir, afterA!.head, "c.txt"));
      assert.strictEqual(show(dir, afterC!.head, "c.txt"), "c");
      assert.throws(() => show(dir, afterC!.head, "b.txt"));
      assert.strictEqual(show(dir, afterB!.head, "a.txt"), "a, refined by B");
      assert.strictEqual(git(dir, "rev-parse", `${afterB!.head}^{tree}`), afterB!.treeSha);
      for (const step of result.steps) assert.isTrue(isAncestor(dir, step.childHead, result.head));
      for (const step of result.steps) {
        assert.strictEqual(
          git(dir, "show", "-s", "--format=%an <%ae> %ad %cd", "--date=raw", step.head),
          `Anduril Factory <factory@anduril.invalid> ${git(dir, "show", "-s", "--format=%cd %cd", "--date=raw", step.childHead)}`,
        );
      }
      assert.strictEqual(git(dir, "rev-parse", "main"), base);

      // Running it again (a restart) gives the same heads and leaves the branch where it is.
      const again = yield* integrateFeature(input(dir, base, steps, result.head));
      assert.deepStrictEqual(again, result);
      const fromScratch = yield* integrateFeature(input(dir, base, steps));
      assert.deepStrictEqual(fromScratch, result);
    }),
);

it.effect(
  "stops at the first conflicting child, names its paths, and leaves the branch alone",
  () =>
    Effect.gen(function* () {
      const { dir, base, commitOn } = yield* fixture;
      const a = commitOn(base, "A", { "shared.txt": "A's line\n" });
      const c = commitOn(base, "C", { "shared.txt": "C's line\n" });
      const result = yield* integrateFeature(
        input(dir, base, [
          { ticketId: "A", headSha: a },
          { ticketId: "C", headSha: c },
        ]),
      );
      assert.deepInclude(result, {
        ok: false,
        reason: "conflict",
        conflictingTickets: ["A"],
        ticketId: "C",
        paths: ["shared.txt"],
      });
      assert.throws(() =>
        git(dir, "rev-parse", "--verify", `refs/heads/${integrationBranchOf("proj-1", "feat-1")}`),
      );
    }),
);

it.effect(
  "refuses to move a branch that someone else moved, and a child not built on the base",
  () =>
    Effect.gen(function* () {
      const { dir, base, commitOn } = yield* fixture;
      const a = commitOn(base, "A", { "a.txt": "a\n" });
      const first = yield* integrateFeature(input(dir, base, [{ ticketId: "A", headSha: a }]));
      assert.isTrue(first.ok);
      if (!first.ok) return;

      const branch = integrationBranchOf("proj-1", "feat-1");
      const foreign = commitOn(first.head, "pushed by hand", { "hand.txt": "x\n" });
      git(dir, "update-ref", `refs/heads/${branch}`, foreign);
      const c = commitOn(base, "C", { "c.txt": "c\n" });
      const moved = yield* integrateFeature(
        input(
          dir,
          base,
          [
            { ticketId: "A", headSha: a },
            { ticketId: "C", headSha: c },
          ],
          first.head,
        ),
      );
      assert.deepStrictEqual(moved, {
        ok: false,
        reason: "branch_moved",
        branch,
        expected: first.head,
        actual: foreign,
      });
      assert.strictEqual(git(dir, "rev-parse", `refs/heads/${branch}`), foreign);

      git(dir, "checkout", "-q", "--orphan", "elsewhere");
      git(dir, "rm", "-rq", "--cached", ".");
      NodeChildProcess.execFileSync("sh", ["-c", "printf 'z\\n' > z.txt"], { cwd: dir });
      git(dir, "add", "z.txt");
      git(dir, "commit", "-q", "-m", "unrelated");
      const unrelated = git(dir, "rev-parse", "HEAD");
      git(dir, "checkout", "-q", "-f", "main");
      const stray = yield* integrateFeature(
        input(dir, base, [{ ticketId: "Z", headSha: unrelated }], foreign),
      );
      assert.deepInclude(stray, { ok: false, reason: "not_built_on_base", ticketId: "Z" });
    }),
);

/** A stand-in for the project check: an intermediate head passes when status.txt says ok. */
const statusCheck = (dir: string, calls: string[]) => (head: string) =>
  Effect.sync((): HeadVerdict => {
    calls.push(head);
    return show(dir, head, "status.txt") === "ok"
      ? { verdict: "passed" }
      : { verdict: "failed", detail: "status.txt is not ok" };
  });

it.effect("a broken intermediate head fails the feature even when the final head passes", () =>
  Effect.gen(function* () {
    const { dir, base, commitOn } = yield* fixture;
    const a = commitOn(base, "A", { "status.txt": "broken\n", "a.txt": "a\n" });
    const b = commitOn(a, "B", { "status.txt": "ok\n", "b.txt": "b\n" });
    const result = yield* integrateFeature(
      input(dir, base, [
        { ticketId: "A", headSha: a },
        { ticketId: "B", headSha: b },
      ]),
    );
    assert.isTrue(result.ok);
    if (!result.ok) return;
    const calls: string[] = [];
    const proof = yield* verifyIntegration(result, statusCheck(dir, calls), new Map());
    assert.isFalse(proof.verified);
    assert.deepStrictEqual(
      proof.steps.map((step) => [step.ticketId, step.verdict, step.reused]),
      [
        ["A", "failed", false],
        ["B", "passed", false],
      ],
    );
    assert.deepStrictEqual(proof.firstFailure, {
      ticketId: "A",
      head: result.steps[0]!.head,
      verdict: "failed",
      detail: "status.txt is not ok",
    });
  }),
);

it.effect("reuses a head's proof only while that exact integration head is unchanged", () =>
  Effect.gen(function* () {
    const { dir, base, commitOn } = yield* fixture;
    const c = commitOn(base, "C", { "c.txt": "c\n" });
    const a1 = commitOn(base, "A", { "a.txt": "a\n" });
    const b1 = commitOn(a1, "B", { "b.txt": "b\n" });
    let lastHead: string | null = null;
    const integrate = (steps: ReadonlyArray<IntegrationStepInput>) =>
      integrateFeature(input(dir, base, steps, lastHead)).pipe(
        Effect.map((result) => {
          assert.isTrue(result.ok);
          const integrated = result as Extract<typeof result, { ok: true }>;
          lastHead = integrated.head;
          return integrated;
        }),
      );
    const order = (a: string, b: string) => [
      { ticketId: "C", headSha: c },
      { ticketId: "A", headSha: a },
      { ticketId: "B", headSha: b },
    ];
    const calls: string[] = [];
    const first = yield* integrate(order(a1, b1));
    const proof1 = yield* verifyIntegration(first, statusCheck(dir, calls), new Map());
    assert.isTrue(proof1.verified);
    assert.strictEqual(calls.length, 3);
    const known = new Map(proof1.steps.map((step) => [step.head, step] as const));

    // B changes: C and A keep their exact heads, so only B's head is checked again.
    const b2 = commitOn(a1, "B again", { "b.txt": "b, second try\n" });
    const second = yield* integrate(order(a1, b2));
    const proof2 = yield* verifyIntegration(second, statusCheck(dir, calls), known);
    assert.deepStrictEqual(
      proof2.steps.map((step) => [step.ticketId, step.reused]),
      [
        ["C", true],
        ["A", true],
        ["B", false],
      ],
    );
    assert.strictEqual(calls.length, 4);

    // A changes: C's head is unchanged and reused; A, and B on top of it, are new heads.
    const a2 = commitOn(base, "A again", { "a.txt": "a, second try\n" });
    const b3 = commitOn(a2, "B on new A", { "b.txt": "b\n" });
    const third = yield* integrate(order(a2, b3));
    const proof3 = yield* verifyIntegration(third, statusCheck(dir, calls), known);
    assert.deepStrictEqual(
      proof3.steps.map((step) => [step.ticketId, step.reused]),
      [
        ["C", true],
        ["A", false],
        ["B", false],
      ],
    );

    // C first in line no longer holds if A moves ahead of it: C's integration head changes.
    const reordered = yield* integrate([
      { ticketId: "A", headSha: a1 },
      { ticketId: "C", headSha: c },
      { ticketId: "B", headSha: b1 },
    ]);
    const proof4 = yield* verifyIntegration(reordered, statusCheck(dir, calls), known);
    assert.deepStrictEqual(
      proof4.steps.map((step) => [step.ticketId, step.reused]),
      [
        ["A", false],
        ["C", false],
        ["B", false],
      ],
    );

    // A failed or blocked verdict is never reused: it is checked again.
    const failedKnown = new Map([
      [first.steps[0]!.head, { ...proof1.steps[0]!, verdict: "failed" as const }],
    ]);
    const before = calls.length;
    const proof5 = yield* verifyIntegration(first, statusCheck(dir, calls), failedKnown);
    assert.strictEqual(proof5.steps[0]!.reused, false);
    assert.strictEqual(calls.length, before + 3);
  }),
);

it.effect("nothing integrated is never verified, and an empty integration is refused", () =>
  Effect.gen(function* () {
    const { dir, base } = yield* fixture;
    const refused = yield* integrateFeature(input(dir, base, [])).pipe(Effect.flip);
    assert.strictEqual(refused.reason, "invalid_input");
    const calls: string[] = [];
    const proof = yield* verifyIntegration(
      {
        ok: true,
        branch: integrationBranchOf("proj-1", "feat-1"),
        baseSha: base,
        head: base,
        steps: [],
      },
      statusCheck(dir, calls),
      new Map(),
    );
    assert.isFalse(proof.verified);
    assert.strictEqual(calls.length, 0);
  }),
);

it.effect(
  "reports children that edit the same paths as a hint, and still verifies every head",
  () =>
    Effect.gen(function* () {
      const { dir, base, commitOn } = yield* fixture;
      const lines = "one\ntwo\nthree\nfour\nfive\nsix\n";
      const start = commitOn(base, "lines", { "shared.txt": lines });
      const a = commitOn(start, "A", { "shared.txt": lines.replace("one", "one, by A") });
      const b = commitOn(start, "B", { "b.txt": "b\n" });
      const c = commitOn(start, "C", { "shared.txt": lines.replace("six", "six, by C") });
      const steps = [
        { ticketId: "A", headSha: a },
        { ticketId: "B", headSha: b },
        { ticketId: "C", headSha: c },
      ];

      const overlaps = yield* findChildOverlaps(dir, start, steps);
      assert.deepStrictEqual(overlaps, [
        { ticketIds: ["A", "C"], heads: [a, c], paths: ["shared.txt"] },
      ]);

      // Git merges the overlap cleanly; the hint changes nothing about the proof.
      const result = yield* integrateFeature(input(dir, start, steps));
      assert.isTrue(result.ok);
      if (!result.ok) return;
      const calls: string[] = [];
      const proof = yield* verifyIntegration(result, statusCheck(dir, calls), new Map());
      assert.isTrue(proof.verified);
      assert.deepStrictEqual(
        calls,
        result.steps.map((step) => step.head),
      );
    }),
);

const registry = (keys: ReadonlyArray<string>) =>
  `{\n${keys.map((key) => `  "${key}": "${key} text"`).join(",\n")}\n}\n`;
const jsonCheck = {
  kind: "json_unique_keys",
  name: "Translations",
  paths: ["i18n/*.json"],
} as const;

it.effect("a clean merge that repeats a translation key blocks that child with the reason", () =>
  Effect.gen(function* () {
    const { dir, base, commitOn } = yield* fixture;
    const start = commitOn(base, "strings", {
      "i18n/en.json": registry(["alpha", "bravo", "charlie", "delta"]),
    });
    const a = commitOn(start, "A", {
      "i18n/en.json": registry(["alpha", "save", "bravo", "charlie", "delta"]),
    });
    const c = commitOn(start, "C", {
      "i18n/en.json": registry(["alpha", "bravo", "charlie", "save", "delta"]),
    });
    const steps = [
      { ticketId: "A", headSha: a },
      { ticketId: "C", headSha: c },
    ];

    const unchecked = yield* integrateFeature(input(dir, start, steps));
    assert.isTrue(unchecked.ok, "Git alone sees no conflict");
    git(dir, "update-ref", "-d", `refs/heads/${integrationBranchOf("proj-1", "feat-1")}`);

    const checked = yield* integrateFeature({
      ...input(dir, start, steps),
      contentChecks: [jsonCheck],
    });
    assert.deepStrictEqual(checked, {
      ok: false,
      reason: "content_check_failed",
      ticketId: "C",
      headSha: c,
      problems: [
        {
          check: "Translations",
          path: "i18n/en.json",
          key: "duplicate:$:save",
          detail: 'i18n/en.json repeats the key "save" in $ (line 6).',
        },
      ],
    });
    assert.throws(() =>
      git(dir, "rev-parse", "--verify", `refs/heads/${integrationBranchOf("proj-1", "feat-1")}`),
    );
  }),
);

it.effect("a problem already on the base does not block, and a broken file does", () =>
  Effect.gen(function* () {
    const { dir, base, commitOn } = yield* fixture;
    const start = commitOn(base, "strings", {
      "i18n/en.json": '{\n  "menu": { "open": "Open", "open": "Open again" }\n}\n',
      "i18n/fr.json": registry(["alpha"]),
    });
    const a = commitOn(start, "A", { "a.txt": "a\n" });
    const ok = yield* integrateFeature({
      ...input(dir, start, [{ ticketId: "A", headSha: a }]),
      contentChecks: [jsonCheck],
    });
    assert.isTrue(ok.ok);

    const broken = commitOn(start, "B", { "i18n/fr.json": '{ "alpha": "unfinished' });
    const refused = yield* integrateFeature({
      ...input(dir, start, [
        { ticketId: "A", headSha: a },
        { ticketId: "B", headSha: broken },
      ]),
      contentChecks: [jsonCheck],
    });
    assert.isFalse(refused.ok);
    if (refused.ok || refused.reason !== "content_check_failed") return;
    assert.strictEqual(refused.ticketId, "B");
    assert.deepStrictEqual(
      refused.problems.map((problem) => problem.key),
      ["invalid"],
    );
    assert.match(refused.problems[0]!.detail, /^i18n\/fr\.json is not valid JSON/);
  }),
);

it.effect("a registry written as code may not name the same entry twice after a merge", () =>
  Effect.gen(function* () {
    const { dir, base, commitOn } = yield* fixture;
    const entries = (names: ReadonlyArray<string>) =>
      `export const migrations = {\n${names.map((name) => `  "${name}": load("${name}"),`).join("\n")}\n};\n`;
    const start = commitOn(base, "registry", {
      "src/migrations.ts": entries(["1_Init", "2_Items", "3_Tags", "4_Notes"]),
    });
    const a = commitOn(start, "A", {
      "src/migrations.ts": entries(["1_Init", "5_Lists", "2_Items", "3_Tags", "4_Notes"]),
    });
    const c = commitOn(start, "C", {
      "src/migrations.ts": entries(["1_Init", "2_Items", "3_Tags", "5_Lists", "4_Notes"]),
    });
    const result = yield* integrateFeature({
      ...input(dir, start, [
        { ticketId: "A", headSha: a },
        { ticketId: "C", headSha: c },
      ]),
      contentChecks: [
        {
          kind: "unique_matches",
          name: "Migration ids",
          paths: ["src/**/migrations.ts"],
          pattern: '^\\s*"([^"]+)":',
        },
      ],
    });
    assert.deepInclude(result, { ok: false, reason: "content_check_failed", ticketId: "C" });
    if (result.ok || result.reason !== "content_check_failed") return;
    assert.deepStrictEqual(
      result.problems.map((problem) => problem.detail),
      ['src/migrations.ts has "5_Lists" twice (lines 3 and 6).'],
    );
  }),
);

it.effect(
  "recovers the recorded head after a crash before saving the branch receipt and refuses another head",
  () =>
    Effect.gen(function* () {
      const { dir, base, commitOn } = yield* fixture;
      const headSha = commitOn(base, "A", { "a.txt": "A" });
      const intended = yield* integrateFeature({
        ...input(dir, base, [{ ticketId: "A", headSha }]),
        prepareOnly: true,
      });
      assert.isTrue(intended.ok);
      if (!intended.ok) return;
      const publish = () => publishIntegration(dir, "feat-1", intended, null);
      yield* publish();
      assert.deepStrictEqual(yield* publish(), intended);
      git(dir, "update-ref", "refs/heads/" + intended.branch, headSha);
      assert.deepInclude(yield* publish(), { ok: false, reason: "branch_moved", actual: headSha });
    }),
);

it.effect("accepts a child based on the merged heads of two prerequisites", () =>
  Effect.gen(function* () {
    const { dir, base, commitOn } = yield* fixture;
    const steps = [
      { ticketId: "A", headSha: commitOn(base, "A", { "a.txt": "a" }) },
      { ticketId: "C", headSha: commitOn(base, "C", { "c.txt": "c" }) },
    ];
    const parents = yield* integrateFeature({ ...input(dir, base, steps), prepareOnly: true });
    assert.isTrue(parents.ok);
    if (!parents.ok) return;
    const b = commitOn(parents.head, "B", { "b.txt": "b" });
    const result = yield* integrateFeature(
      input(dir, base, [...steps, { ticketId: "B", headSha: b }]),
    );
    assert.isTrue(result.ok);
    if (result.ok)
      assert.deepStrictEqual(
        ["a", "b", "c"].map((name) => show(dir, result.head, name + ".txt")),
        ["a", "b", "c"],
      );
  }).pipe(Effect.scoped),
);

it.effect(
  "a confirmed rebuild after publication but before saving readiness gets its own branch",
  () =>
    Effect.gen(function* () {
      const { dir, base, commitOn } = yield* fixture;
      const build = (generation: number, value: string) =>
        integrateFeature({
          ...input(dir, base, [
            { ticketId: "A", headSha: commitOn(base, value, { "a.txt": value }) },
          ]),
          generation,
        });
      const original = yield* build(0, "first");
      assert.isTrue(original.ok);
      const rebuilt = yield* build(1, "second");
      assert.isTrue(rebuilt.ok);
      if (!original.ok || !rebuilt.ok) return;
      assert.notStrictEqual(original.branch, rebuilt.branch);
      assert.strictEqual(show(dir, original.branch, "a.txt"), "first");
      assert.strictEqual(show(dir, rebuilt.branch, "a.txt"), "second");
    }).pipe(Effect.scoped),
);

it.effect(
  "preserves older multi-draft workflows but requires an explicit release gate for a ticket plan",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runFactoryFeatureMigrations();
      const { dir } = yield* fixture;
      yield* sql`CREATE TABLE factory_ideation_sessions(session_id, project_id, request_id, approved_draft_ids_json,intent_revision)`;
      yield* sql`CREATE TABLE factory_ideation_versions(session_id,stage,accepted_by,version_number,content_json,content_sha256)`;
      yield* sql`INSERT INTO factory_ideation_sessions VALUES('s','p','r','["A","B"]',0)`;
      yield* sql`INSERT INTO factory_ideation_versions VALUES('s','draft','owner',1,'{"drafts":[{"id":"A","title":"One"},{"id":"B","title":"Two"}]}','hash')`;
      const definition = createIntakeWorkflow(ProjectId.make("p"));
      const store = makeFakeWorkflowDefinitionStore();
      const published = store.seedPublished(definition);
      const attempt = (nodes: typeof definition.nodes, graph = definition, localDelivery = true) =>
        admitFeature(sql, {
          featureId: "f",
          key: "k",
          projectId: "p",
          requestId: "r",
          sessionId: "s",
          actorId: "owner",
          selected: true,
          localDelivery,
          repoPath: dir,
          baseBranch: "main",
          published: { ...published, definition: { ...graph, nodes } },
        });
      const [build, review] = definition.nodes;
      if (!build || !review || review.kind !== "approval_gate")
        return assert.fail("Missing intake gate");
      const steps = [build, { ...build, nodeId: review.nodeId }];
      yield* attempt(steps);
      yield* sql`UPDATE factory_ideation_versions SET content_json=json_set(content_json,'$.tickets',json_extract(content_json,'$.drafts'))`;
      const [draft] = yield* sql<{
        content_json: string;
      }>`SELECT content_json FROM factory_ideation_versions`;
      const raw = yield* decodeBody(draft!.content_json);
      const canonical = yield* encodeCanonical(canonicalizeJsonValue(raw));
      yield* sql`UPDATE factory_ideation_versions SET content_sha256=${sha256Hex(canonical)}`;
      yield* sql`CREATE TABLE factory_evidence_criteria(request_id,intent_revision,scope_step_ids_json)`;
      yield* sql`INSERT INTO factory_evidence_criteria VALUES('r',0,'["A"]'),('r',0,'["build"]'),('r',1,'["B"]')`;
      assert.match(
        (yield* Effect.flip(attempt(definition.nodes))).message,
        /Two.*see or run.*join/i,
      );
      assert.isEmpty(yield* sql`SELECT * FROM factory_feature_runs`);
      yield* sql`INSERT INTO factory_evidence_criteria VALUES('r',0,'["B"]')`;
      const reviewed = reviewStarter(definition.projectId, definition.version, {
        model: "claude-opus-4-6",
        effort: "high",
      });
      git(dir, "clone", "-q", "--bare", dir, "origin.git");
      git(dir, "remote", "add", "origin", NodePath.join(dir, "origin.git"));
      git(dir, "commit", "--allow-empty", "-m", "local change");
      assert.include(
        (yield* Effect.flip(attempt(reviewed.nodes, reviewed, false))).message,
        "share the local commits",
      );
      assert.isEmpty(yield* sql`SELECT * FROM factory_feature_runs`);
      assert.strictEqual(
        (yield* Effect.flip(attempt(reviewed.nodes, reviewed))).message,
        FEATURE_WAIT,
      );
      const [pinned] = yield* sql`SELECT base_sha FROM factory_feature_runs WHERE feature_id='f'`;
      assert.strictEqual(pinned?.base_sha, git(dir, "rev-parse", "main"));
      assert.strictEqual((yield* Effect.flip(attempt(reviewed.nodes))).reason, "invalid_input");
      assert.strictEqual((yield* Effect.flip(attempt(definition.nodes))).message, FEATURE_WAIT);
      assert.lengthOf(
        yield* sql`SELECT feature_id FROM factory_feature_runs WHERE feature_id='f'`,
        1,
      );
      for (const nodes of [
        steps,
        [build, { ...review, approvalGate: { ...review.approvalGate, gateId: "other" } }],
      ]) {
        const error = yield* Effect.flip(attempt(nodes));
        assert.strictEqual(error.reason, "invalid_input");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

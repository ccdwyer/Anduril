// oxlint-disable effecttsgo/node-builtin-import -- Test builds a real temporary git repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { TrustedActionHandler } from "../../interpreter/ControlFlowExecutor.ts";
import {
  evaluateTestQuarantine,
  quarantineRefusal,
  readTestQuarantine,
  TEST_QUARANTINE_PATH,
  withTestQuarantine,
} from "./TestQuarantine.ts";

const NOW = Date.parse("2026-12-15T09:00:00Z");
const entry = (test: string, quarantinedOn: string, expiresOn: string) => ({
  test,
  owner: "fixture-owner",
  reason: "Fails about one run in ten on a loaded runner.",
  quarantinedOn,
  expiresOn,
});
const list = (...entries: ReadonlyArray<unknown>) => JSON.stringify({ version: 1, entries });

describe("TestQuarantine", () => {
  it("keeps current entries, lapses old ones the day after expiry, and refuses long ones", () => {
    const status = evaluateTestQuarantine(
      list(
        entry("src/cart.test.ts", "2026-12-10", "2026-12-15"),
        entry("src/login.test.ts", "2026-12-01", "2026-12-14"),
        entry("src/search.test.ts", "2026-12-01", "2026-12-16"),
        entry("src/later.test.ts", "2026-12-20", "2026-12-22"),
        entry("src/cart.test.ts", "2026-12-12", "2026-12-13"),
      ),
      NOW,
    );
    assert.deepStrictEqual(
      status.quarantined.map((item) => item.test),
      ["src/cart.test.ts"],
    );
    assert.deepStrictEqual(
      status.expired.map((item) => item.test),
      ["src/login.test.ts", "src/cart.test.ts"],
    );
    assert.deepStrictEqual(status.problems, [
      "src/search.test.ts is quarantined from 2026-12-01 to 2026-12-16. An entry lasts at most 14 days; fixture-owner can add it again with new dates.",
      "src/later.test.ts is dated 2026-12-20, which has not come yet.",
      "src/cart.test.ts is listed more than once.",
    ]);
    assert.strictEqual(
      quarantineRefusal(status),
      `The test quarantine in ${TEST_QUARANTINE_PATH} needs attention before checks run. Lapsed: src/login.test.ts (owner fixture-owner, expired 2026-12-14); src/cart.test.ts (owner fixture-owner, expired 2026-12-13). Remove these entries so the tests run again. ${status.problems.join(" ")}`,
    );
  });

  it("refuses an entry without an owner or reason, and a date that does not exist", () => {
    const { test: _test, ...withoutTest } = entry("x", "2026-12-10", "2026-12-12");
    for (const bad of [
      { ...entry("src/a.test.ts", "2026-12-10", "2026-12-12"), owner: " " },
      { ...entry("src/a.test.ts", "2026-12-10", "2026-12-12"), reason: "" },
      withoutTest,
    ]) {
      const status = evaluateTestQuarantine(list(bad), NOW);
      assert.strictEqual(status.quarantined.length, 0);
      assert.match(status.problems[0]!, /is not a valid quarantine list/);
    }
    assert.deepStrictEqual(
      evaluateTestQuarantine(list(entry("src/a.test.ts", "2026-02-30", "2026-03-02")), NOW)
        .problems,
      ["src/a.test.ts has a date that does not exist."],
    );
    const current = evaluateTestQuarantine(
      list(entry("src/a.test.ts", "2026-12-01", "2026-12-15")),
      NOW,
    );
    assert.isNull(quarantineRefusal(current));
  });

  it.effect(
    "reads the list on the base, and fails trusted checks while it needs attention or the head proposes entries",
    () =>
      Effect.gen(function* () {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "factory-quarantine-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const git = (...args: string[]) =>
          NodeChildProcess.execFileSync(
            "git",
            ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
            { cwd: dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, stdio: "ignore" },
          );
        const commitList = (text: string) => {
          NodeFS.mkdirSync(NodePath.join(dir, ".anduril"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(dir, TEST_QUARANTINE_PATH), text);
          git("add", ".");
          git("commit", "-q", "--no-gpg-sign", "-m", "quarantine");
        };
        git("init", "-q", "-b", "main");
        NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "fixture\n");
        git("add", ".");
        git("commit", "-q", "--no-gpg-sign", "-m", "base");
        yield* TestClock.setTime(NOW);

        const head = () =>
          NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: dir,
            encoding: "utf8",
          }).trim();
        let base = head();
        assert.isNull(yield* readTestQuarantine(dir, base));

        let ran = 0;
        const inner: TrustedActionHandler = () =>
          Effect.sync(() => {
            ran++;
            return { output: null };
          });
        const gated = withTestQuarantine(inner, () =>
          Effect.succeed({ workspacePath: dir, baseSha: base }),
        );
        const context = {
          runId: "run-1",
          definition: { projectId: "proj-1" },
        } as unknown as Parameters<TrustedActionHandler>[0];

        yield* gated(context);
        assert.strictEqual(ran, 1, "no list: checks run as before");

        const cart = entry("src/cart.test.ts", "2026-12-10", "2026-12-20");
        commitList(list(cart));
        base = head();
        const current = yield* readTestQuarantine(dir, base);
        assert.deepStrictEqual(
          current?.quarantined.map((item) => item.test),
          ["src/cart.test.ts"],
        );
        yield* gated(context);
        assert.strictEqual(ran, 2);

        // A local check runs in the working tree, so an uncommitted edit to the list refuses.
        NodeFS.writeFileSync(NodePath.join(dir, TEST_QUARANTINE_PATH), list(cart, cart));
        assert.match(
          (yield* gated(context).pipe(Effect.flip)).message,
          /has uncommitted changes in the checkout/,
        );
        // Index flags hide the edit from `git status`; the bytes on disk still differ.
        git("update-index", "--skip-worktree", TEST_QUARANTINE_PATH);
        assert.match(
          (yield* gated(context).pipe(Effect.flip)).message,
          /has uncommitted changes in the checkout/,
        );
        git("update-index", "--no-skip-worktree", TEST_QUARANTINE_PATH);
        git("checkout", "-q", "--", TEST_QUARANTINE_PATH);

        // A link in place of the file is refused even when it points at the same text.
        const copy = NodePath.join(dir, "copy.json");
        NodeFS.copyFileSync(NodePath.join(dir, TEST_QUARANTINE_PATH), copy);
        NodeFS.rmSync(NodePath.join(dir, TEST_QUARANTINE_PATH));
        NodeFS.symlinkSync(copy, NodePath.join(dir, TEST_QUARANTINE_PATH));
        assert.strictEqual((yield* gated(context).pipe(Effect.flip)).reason, "validation_failed");
        NodeFS.rmSync(NodePath.join(dir, TEST_QUARANTINE_PATH));
        NodeFS.rmSync(copy);
        git("checkout", "-q", "--", TEST_QUARANTINE_PATH);
        yield* gated(context);
        assert.strictEqual(ran, 3);

        // A head list git cannot hand over in full fails closed, never reads as "no list".
        commitList(`${list(cart)}${" ".repeat(2 * 1024 * 1024)}`);
        assert.deepStrictEqual((yield* readTestQuarantine(dir, base))?.problems, [
          "The quarantine list on the change under check could not be read, so checks fail until it can.",
        ]);
        assert.strictEqual((yield* gated(context).pipe(Effect.flip)).reason, "validation_failed");
        git("reset", "-q", "--hard", base);

        // The change under check quarantines its own failing test: proposed, not in effect.
        const failing = entry("src/failing.test.ts", "2026-12-15", "2026-12-20");
        commitList(list(cart, failing));
        const proposed = yield* readTestQuarantine(dir, base);
        assert.deepStrictEqual(
          proposed?.quarantined.map((item) => item.test),
          ["src/cart.test.ts"],
        );
        assert.deepStrictEqual(proposed?.proposed, [failing]);
        const refused = yield* gated(context).pipe(Effect.flip);
        assert.strictEqual(refused.reason, "validation_failed");
        assert.include(
          refused.message,
          "Proposed in this change, not in effect: src/failing.test.ts (owner fixture-owner).",
        );
        assert.strictEqual(ran, 3, "the check never ran on the head's list");

        // Stretching an existing entry is a proposal too; dropping one is not.
        commitList(list({ ...cart, expiresOn: "2026-12-24" }));
        assert.strictEqual((yield* gated(context).pipe(Effect.flip)).reason, "validation_failed");
        commitList(list());
        yield* gated(context);
        assert.strictEqual(ran, 4);

        git("reset", "-q", "--hard", base);
        yield* TestClock.setTime(Date.parse("2026-12-21T00:00:00Z"));
        const failure = yield* gated(context).pipe(Effect.flip);
        assert.strictEqual(failure.reason, "validation_failed");
        assert.match(
          failure.message,
          /src\/cart\.test\.ts \(owner fixture-owner, expired 2026-12-20\)/,
        );
        assert.strictEqual(ran, 4, "the check itself never ran");
      }).pipe(Effect.scoped),
  );
});

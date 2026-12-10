import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resetAndBuildBlindedIosCase } from "./fixtures/ios/cases.ts";
import { resetAndBuildBlindedWebCase } from "./fixtures/web/cases.ts";
import {
  computeManifestSha256,
  evaluateBlindedCase,
  runSeededSuite,
  verifyDoubleRunDeterminism,
} from "./runner.ts";
import type { BlindedCaseInput } from "./schema.ts";

it.effect(
  "executes all 40 cases from deterministic reset with strict verifier blinding (zero labels passed)",
  () =>
    Effect.gen(function* () {
      const seenInputs: Array<BlindedCaseInput> = [];
      const run = yield* runSeededSuite({
        runId: "runner-blinded-test-1",
        onBlindedCaseInput: (input) => {
          seenInputs.push(input);
        },
      });

      assert.strictEqual(run.isWholeSuite, true);
      assert.strictEqual(run.resetVerified, true);
      assert.strictEqual(run.results.length, 40);
      assert.strictEqual(seenInputs.length, 40);
      assert.strictEqual(run.manifestSha256, computeManifestSha256());

      const webCount = run.results.filter((r) => r.platform === "web").length;
      const iosCount = run.results.filter((r) => r.platform === "ios").length;
      assert.strictEqual(webCount, 20);
      assert.strictEqual(iosCount, 20);

      // Blinded inputs must never contain label or failure-class fields or leak hints in caseId.
      for (const input of seenInputs) {
        const raw = input as unknown as Record<string, unknown>;
        assert.isUndefined(raw["expectedLabel"]);
        assert.isUndefined(raw["failureClass"]);
        assert.isUndefined(raw["isBroken"]);
        assert.notInclude(input.caseId.toLowerCase(), "broken");
        assert.notInclude(input.caseId.toLowerCase(), "good");
      }

      // All 40 cases produce decisive verdicts (pass or fail), 0 blocked, 0 exception.
      assert.isTrue(
        run.results.every((r) => r.executed && (r.verdict === "pass" || r.verdict === "fail")),
      );
    }),
);

it("resets web and iOS fixtures idempotently to identical buildIds", () => {
  const webA = resetAndBuildBlindedWebCase("case-web-02");
  const webB = resetAndBuildBlindedWebCase("case-web-02");
  assert.strictEqual(webA.probe.buildId, webB.probe.buildId);
  assert.deepStrictEqual(webA, webB);

  const iosA = resetAndBuildBlindedIosCase("case-ios-11");
  const iosB = resetAndBuildBlindedIosCase("case-ios-11");
  assert.strictEqual(iosA.probe.buildId, iosB.probe.buildId);
  assert.deepStrictEqual(iosA, iosB);
});

it.effect(
  "produces 40/40 identical verdicts and artifact hashes across two consecutive runs from reset",
  () =>
    Effect.gen(function* () {
      const check = yield* verifyDoubleRunDeterminism();
      assert.strictEqual(check.totalCases, 40);
      assert.strictEqual(check.identicalCount, 40);
      assert.deepStrictEqual([...check.mismatchedCaseIds], []);
      assert.strictEqual(check.deterministic, true);
    }),
);

it("S1-07: returns blocked (no_check_executed) when a blinded case defines empty checks", () => {
  const sample = resetAndBuildBlindedWebCase("case-web-01");
  const verdict = evaluateBlindedCase({
    ...sample,
    checks: {},
  });
  assert.strictEqual(verdict.verdict, "blocked");
  assert.strictEqual(verdict.executed, false);
  assert.strictEqual(verdict.blockedCause, "no_check_executed");
});

import { assert, describe, it } from "@effect/vitest";
import { FactoryRunId } from "@t3tools/contracts/factory";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";

import {
  R23_CANARY_PROJECT_IDS,
  R23_FAILURE_CLASS_A11Y_SNACKBAR,
  R23_FAILURE_CLASS_VERIFY_LOOP,
  R23_PILOT_PROJECT_ID,
  clusterR23RunOutcomesFromSqlite,
  createR23PilotFixtures,
  scanR23FixturesForUnsanitizedContent,
  seedR23PilotRunOutcomes,
  verifyR23SplitDisjointness,
} from "./r23PilotFixtures.ts";

describe("R23 2-Failure-Class Sanitized Pilot Fixtures", () => {
  it("provides 2 cleanly separated recurring failure classes with zero 3-way split overlap", () => {
    const fixtures = createR23PilotFixtures();
    assert.strictEqual(fixtures.projectId, R23_PILOT_PROJECT_ID);
    assert.deepStrictEqual(fixtures.canaryProjectIds, R23_CANARY_PROJECT_IDS);
    assert.strictEqual(fixtures.classes.length, 2);

    const [a11yClass, retryClass] = fixtures.classes;
    assert.strictEqual(a11yClass.signature, R23_FAILURE_CLASS_A11Y_SNACKBAR);
    assert.strictEqual(retryClass.signature, R23_FAILURE_CLASS_VERIFY_LOOP);

    // Every per-class split and the combined split must have zero overlap.
    assert.deepStrictEqual(verifyR23SplitDisjointness(a11yClass.splitSpec), {
      disjoint: true,
      overlaps: [],
    });
    assert.deepStrictEqual(verifyR23SplitDisjointness(retryClass.splitSpec), {
      disjoint: true,
      overlaps: [],
    });
    assert.deepStrictEqual(verifyR23SplitDisjointness(fixtures.combinedSplitSpec), {
      disjoint: true,
      overlaps: [],
    });

    // Every held-out matched case ID must be present in heldOutEvalFixtureIds and have >= 5 cases
    // with 0 candidate false passes.
    for (const cls of fixtures.classes) {
      assert.isAtLeast(cls.heldOutMatchedCases.length, 5);
      const heldOutFixtureSet = new Set(cls.splitSpec.heldOutEvalFixtureIds);
      const formationRunSet = new Set(cls.splitSpec.proposalFormationRunIds);

      for (const matchedCase of cls.heldOutMatchedCases) {
        assert.isTrue(heldOutFixtureSet.has(matchedCase.caseId));
        const candidateFalsePass = matchedCase.candidatePassed && !matchedCase.groundTruthPassed;
        assert.isFalse(candidateFalsePass);
      }

      // Every proposal sourceRunId must belong strictly to proposal_formation.
      assert.isAbove(cls.candidateProposal.sourceRunIds.length, 0);
      for (const runId of cls.candidateProposal.sourceRunIds) {
        assert.isTrue(formationRunSet.has(runId));
      }
    }
  });

  it("contains zero PII, secret, local-path, private-IP, or cross-project raw project-ID findings", () => {
    const fixtures = createR23PilotFixtures();
    const findings = scanR23FixturesForUnsanitizedContent(fixtures);
    assert.deepStrictEqual(findings, []);
  });

  it.effect(
    "seeds into SQLite and clusters deterministically into exactly 2 clusters with exact run attribution",
    () =>
      Effect.gen(function* () {
        const fixtures = createR23PilotFixtures();
        yield* seedR23PilotRunOutcomes(fixtures);
        // Re-seeding is idempotent.
        yield* seedR23PilotRunOutcomes(fixtures);
        const clusters = yield* clusterR23RunOutcomesFromSqlite(R23_PILOT_PROJECT_ID);

        assert.strictEqual(clusters.length, 2);
        assert.deepStrictEqual(clusters[0], {
          signature: R23_FAILURE_CLASS_A11Y_SNACKBAR,
          normalizedCategory: "verifier.a11y",
          runCount: 6,
          sourceRunIds: [
            FactoryRunId.make("pilot-run-a11y-form-01"),
            FactoryRunId.make("pilot-run-a11y-form-02"),
            FactoryRunId.make("pilot-run-a11y-form-03"),
            FactoryRunId.make("pilot-run-a11y-form-04"),
            FactoryRunId.make("pilot-run-a11y-eval-01"),
            FactoryRunId.make("pilot-run-a11y-eval-02"),
          ],
        });
        assert.deepStrictEqual(clusters[1], {
          signature: R23_FAILURE_CLASS_VERIFY_LOOP,
          normalizedCategory: "build.verify_loop",
          runCount: 5,
          sourceRunIds: [
            FactoryRunId.make("pilot-run-retry-form-01"),
            FactoryRunId.make("pilot-run-retry-form-02"),
            FactoryRunId.make("pilot-run-retry-form-03"),
            FactoryRunId.make("pilot-run-retry-eval-01"),
            FactoryRunId.make("pilot-run-retry-eval-02"),
          ],
        });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

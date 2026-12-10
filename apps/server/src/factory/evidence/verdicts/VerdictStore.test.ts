// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import {
  ArtifactId,
  CommandId,
  CriterionId,
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  SteeringAuthorId,
  SteeringDecisionId,
  ThreadId,
  TrimmedNonEmptyString,
  type CriterionSpec,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../../config.ts";
import { ArtifactStorePort } from "../../b2/ports/ArtifactStorePort.ts";
import { VerdictPort } from "../../b2/ports/VerdictPort.ts";
import * as SteeringDecisions from "../../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../../steering/testing/FakeSteeringCoordinator.ts";
import * as ArtifactStore from "../artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "../EvidenceMigrations.ts";
import * as VerdictStore from "./VerdictStore.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:verdicts");
const RUN_ID = FactoryRunId.make("run:1");
const STEP_A = FactoryStepId.make("step:a");
const STEP_B = FactoryStepId.make("step:b");
const ATTEMPT_ID = FactoryAttemptId.make("att:1");
const OWNER = SteeringAuthorId.make("environment-owner");
const OUTSIDER = SteeringAuthorId.make("outsider");
const REV_0 = FactoryIntentRevision.make(0);

const makeCriterion = (
  id: string,
  platform: "web" | "ios",
  stepId: FactoryStepId,
): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: REV_0,
  platform,
  title: TrimmedNonEmptyString.make(`Criterion ${id}`),
  expectationText: TrimmedNonEmptyString.make(`Must satisfy ${id}`),
  textSha256: sha256(new TextEncoder().encode(`Must satisfy ${id}`)),
  scopeStepIds: [stepId],
  createdAtMs: 1_700_000_000_000,
});

const testLayer = VerdictStore.layer.pipe(
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provideMerge(SteeringDecisions.layer),
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(
    FakeSteeringCoordinator.layer({
      step: { _tag: "Active", currentAttemptId: ATTEMPT_ID },
    }),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-verdict-store-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "enforces N7 verdict rules, zero-execution blocking, disabled verifier blocking, and waiver lifecycle",
  () =>
    Effect.gen(function* () {
      const artifacts = yield* ArtifactStorePort;
      const verdicts = yield* VerdictPort;
      const decisions = yield* SteeringDecisions.SteeringDecisions;

      // Empty criteria -> not accepted.
      const emptyEval = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        intentRevision: REV_0,
      });
      assert.isFalse(emptyEval.acceptance.accepted);

      const crit1 = makeCriterion("crit:web-1", "web", STEP_A);
      const crit2 = makeCriterion("crit:ios-1", "ios", STEP_B);
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [crit1, crit2],
      });
      // Conflicting re-freeze is rejected.
      const conflict = yield* Effect.flip(
        verdicts.freezeCriteria({
          requestId: REQUEST_ID,
          intentRevision: REV_0,
          criteria: [crit1],
        }),
      );
      assert.strictEqual(conflict.reason, "criteria_already_frozen");

      // Zero-execution check produces `blocked` with `no_check_executed`.
      const zeroExec = yield* verdicts.submit({
        criterionId: crit1.criterionId,
        requestId: REQUEST_ID,
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        intentRevision: REV_0,
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: false,
        expectedSummary: "Title visible",
        observedSummary: "Not checked",
        artifactIds: [],
      });
      assert.strictEqual(zeroExec.verdict, "blocked");
      assert.strictEqual(zeroExec.blockedCause, "no_check_executed");

      // Ambient snapshot rejected as verification proof.
      const ambientErr = yield* Effect.flip(
        verdicts.submit({
          criterionId: crit1.criterionId,
          requestId: REQUEST_ID,
          runId: RUN_ID,
          attemptId: ATTEMPT_ID,
          intentRevision: REV_0,
          pluginName: "factory.verifier.web",
          pluginVersion: "1.0.0",
          verdict: "pass",
          executed: true,
          expectedSummary: "Title visible",
          observedSummary: "Title visible",
          artifactIds: [ArtifactId.make("snap:ambient-1")],
        }),
      );
      assert.strictEqual(ambientErr.reason, "artifact_not_found_in_verification_store");

      // Record valid proof artifact and submit pass for crit1.
      const proofBytes = new TextEncoder().encode("verified-screenshot");
      const art1 = yield* artifacts.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("build-1"),
          headRevision: TrimmedNonEmptyString.make("head-1"),
          attemptId: ATTEMPT_ID,
          criterionId: crit1.criterionId,
          toolCallId: TrimmedNonEmptyString.make("tool-1"),
          contentSha256: sha256(proofBytes),
          intentRevision: REV_0,
          viewers: [OWNER],
        },
        bytes: proofBytes,
      });
      yield* verdicts.submit({
        criterionId: crit1.criterionId,
        requestId: REQUEST_ID,
        runId: RUN_ID,
        attemptId: ATTEMPT_ID,
        intentRevision: REV_0,
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: "Title visible",
        observedSummary: "Title visible",
        artifactIds: [art1.artifactId],
      });

      // Still not accepted because crit2 has no verdict (derived blocked).
      const partial = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        intentRevision: REV_0,
      });
      assert.isFalse(partial.acceptance.accepted);
      assert.deepStrictEqual(partial.accounting, {
        total: 2,
        executed: 1,
        passed: 1,
        failed: 0,
        blocked: 1,
        excepted: 0,
      });

      // Non-owner cannot grant exception.
      const deniedOwner = yield* Effect.flip(
        verdicts.grantException({
          commandId: CommandId.make("cmd:waive-deny"),
          requestId: REQUEST_ID,
          runId: RUN_ID,
          criterionId: crit2.criterionId,
          actor: OUTSIDER,
          decisionId: SteeringDecisionId.make("dec:waive-1"),
          rationale: "Outsider waiver",
          alternativesConsidered: [],
        }),
      );
      assert.strictEqual(deniedOwner.reason, "owner_required");

      // Owner without a SteeringDecisions approval is refused.
      const missingDecision = yield* Effect.flip(
        verdicts.grantException({
          commandId: CommandId.make("cmd:waive-no-dec"),
          requestId: REQUEST_ID,
          runId: RUN_ID,
          criterionId: crit2.criterionId,
          actor: OWNER,
          decisionId: SteeringDecisionId.make("dec:missing"),
          rationale: "No decision card",
          alternativesConsidered: [],
        }),
      );
      assert.strictEqual(missingDecision.reason, "invalid_state");

      // Open & approve a revision-bound decision record via SteeringDecisions.
      const waiverDecisionId = SteeringDecisionId.make("dec:waive-valid");
      const binding = { intentRevision: REV_0, headRevision: null, build: null };
      yield* decisions.open({
        decisionId: waiverDecisionId,
        requestId: REQUEST_ID,
        projectId: TrimmedNonEmptyString.make("proj:1"),
        stepId: STEP_B,
        sourceThreadId: ThreadId.make(REQUEST_ID),
        title: TrimmedNonEmptyString.make("Waive iOS check temporarily"),
        owner: OWNER,
        permittedActions: ["approve", "reject"],
        scopeStepIds: [STEP_B],
        binding,
        supersedes: null,
      });
      yield* decisions.decide({
        commandId: CommandId.make("cmd:approve-waiver"),
        decisionId: waiverDecisionId,
        actor: OWNER,
        action: "approve",
        seenBinding: binding,
        rationale: "Approved temporary waiver",
        alternativesConsidered: ["Wait for simulator runtime"],
      });

      yield* verdicts.grantException({
        commandId: CommandId.make("cmd:waive-ok"),
        requestId: REQUEST_ID,
        runId: RUN_ID,
        criterionId: crit2.criterionId,
        actor: OWNER,
        decisionId: waiverDecisionId,
        rationale: "Approved temporary waiver",
        alternativesConsidered: ["Wait for simulator runtime"],
      });

      // Now run is accepted!
      const accepted = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        intentRevision: REV_0,
      });
      assert.isTrue(accepted.acceptance.accepted);
      assert.deepStrictEqual(accepted.accounting, {
        total: 2,
        executed: 1,
        passed: 1,
        failed: 0,
        blocked: 0,
        excepted: 1,
      });

      // R13 scored mode disallows exceptions.
      const scored = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        intentRevision: REV_0,
        disallowExceptions: true,
      });
      assert.isFalse(scored.acceptance.accepted);

      // Disabled verifier plugin blocks its platform's criteria with plugin_disabled.
      const disabledWeb = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        intentRevision: REV_0,
        disabledPlatforms: ["web"],
      });
      assert.isFalse(disabledWeb.acceptance.accepted);
      assert.strictEqual(disabledWeb.accounting.blocked, 1);
      assert.isTrue(
        disabledWeb.acceptance.blockingReasons.some((reason) => reason.includes("plugin_disabled")),
      );

      // Superseding the waiver decision invalidates the exception dynamically on evaluateRun.
      yield* decisions.open({
        decisionId: SteeringDecisionId.make("dec:waive-superseded"),
        requestId: REQUEST_ID,
        projectId: TrimmedNonEmptyString.make("proj:1"),
        stepId: STEP_B,
        sourceThreadId: ThreadId.make(REQUEST_ID),
        title: TrimmedNonEmptyString.make("Supersede waiver"),
        owner: OWNER,
        permittedActions: ["approve", "reject"],
        scopeStepIds: [STEP_B],
        binding,
        supersedes: waiverDecisionId,
      });
      const afterSupersede = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        intentRevision: REV_0,
      });
      assert.isFalse(afterSupersede.acceptance.accepted);
      assert.strictEqual(afterSupersede.accounting.blocked, 1);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "S1-06: binds verdicts to head/build/attempt, refuses mismatched evaluateRun, and preserves invalidation history across generations",
  () =>
    Effect.gen(function* () {
      const artifacts = yield* ArtifactStorePort;
      const verdicts = yield* VerdictPort;
      const sql = yield* SqlClient.SqlClient;

      const req = FactoryRequestId.make("req:s1-06");
      const run = FactoryRunId.make("run:s1-06");
      const att1 = FactoryAttemptId.make("att:s1-06-1");
      const att2 = FactoryAttemptId.make("att:s1-06-2");
      const crit: CriterionSpec = {
        criterionId: CriterionId.make("crit:s1-06"),
        requestId: req,
        intentRevision: REV_0,
        platform: "web",
        title: TrimmedNonEmptyString.make("Head/build bound"),
        expectationText: TrimmedNonEmptyString.make("Displays 'OK'"),
        textSha256: sha256(new TextEncoder().encode("Displays 'OK'")),
        scopeStepIds: [STEP_A],
        createdAtMs: 1_700_000_000_000,
      };
      yield* verdicts.freezeCriteria({ requestId: req, intentRevision: REV_0, criteria: [crit] });

      const bytesA = new TextEncoder().encode("head-a-proof");
      const artA = yield* artifacts.record({
        requestId: req,
        runId: run,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("build-A"),
          headRevision: TrimmedNonEmptyString.make("head-A"),
          attemptId: att1,
          criterionId: crit.criterionId,
          toolCallId: TrimmedNonEmptyString.make("tool-A"),
          contentSha256: sha256(bytesA),
          intentRevision: REV_0,
          viewers: [OWNER],
        },
        bytes: bytesA,
      });

      // Mismatched headRevision in submit is refused.
      const headMismatch = yield* Effect.flip(
        verdicts.submit({
          criterionId: crit.criterionId,
          requestId: req,
          runId: run,
          attemptId: att1,
          intentRevision: REV_0,
          headRevision: "head-B",
          buildId: "build-A",
          pluginName: "factory.verifier.web",
          pluginVersion: "1.0.0",
          verdict: "pass",
          executed: true,
          expectedSummary: crit.expectationText,
          observedSummary: "OK",
          artifactIds: [artA.artifactId],
        }),
      );
      assert.strictEqual(headMismatch.reason, "invalid_artifact_binding");

      // Matching head/build succeeds.
      yield* verdicts.submit({
        criterionId: crit.criterionId,
        requestId: req,
        runId: run,
        attemptId: att1,
        intentRevision: REV_0,
        headRevision: "head-A",
        buildId: "build-A",
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: crit.expectationText,
        observedSummary: "OK",
        artifactIds: [artA.artifactId],
      });

      // evaluateRun accepts for head-A/build-A and refuses head-B or build-B or wrong intentRevision.
      assert.isTrue(
        (yield* verdicts.evaluateRun({
          requestId: req,
          runId: run,
          expectedHeadRevision: "head-A",
          expectedBuildId: "build-A",
          expectedIntentRevision: REV_0,
        })).acceptance.accepted,
      );
      assert.isFalse(
        (yield* verdicts.evaluateRun({
          requestId: req,
          runId: run,
          expectedHeadRevision: "head-B",
          expectedBuildId: "build-A",
        })).acceptance.accepted,
      );
      assert.isFalse(
        (yield* verdicts.evaluateRun({
          requestId: req,
          runId: run,
          expectedHeadRevision: "head-A",
          expectedBuildId: "build-B",
        })).acceptance.accepted,
      );
      assert.isFalse(
        (yield* verdicts.evaluateRun({
          requestId: req,
          runId: run,
          expectedIntentRevision: FactoryIntentRevision.make(1),
        })).acceptance.accepted,
      );

      // Invalidate step A, then re-submit for the SAME (rev0, att1) -> invalidation MUST persist!
      yield* verdicts.invalidateForSteps({
        requestId: req,
        stepIds: [STEP_A],
        commandId: CommandId.make("cmd:steer-inv"),
        invalidatedAtMs: 5_000,
      });
      const resubmitted = yield* verdicts.submit({
        criterionId: crit.criterionId,
        requestId: req,
        runId: run,
        attemptId: att1,
        intentRevision: REV_0,
        headRevision: "head-A",
        buildId: "build-A",
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: crit.expectationText,
        observedSummary: "Retried on invalidated attempt",
        artifactIds: [artA.artifactId],
      });
      assert.isFalse(resubmitted.valid);
      assert.strictEqual(resubmitted.invalidatedAtMs, 5_000);
      assert.isFalse(
        (yield* verdicts.evaluateRun({ requestId: req, runId: run })).acceptance.accepted,
      );

      // Explicit re-evaluation on a new attempt (att2) inserts a new generation while keeping history.
      const bytesB = new TextEncoder().encode("head-b-proof");
      const artB = yield* artifacts.record({
        requestId: req,
        runId: run,
        stepId: STEP_A,
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("build-B"),
          headRevision: TrimmedNonEmptyString.make("head-B"),
          attemptId: att2,
          criterionId: crit.criterionId,
          toolCallId: TrimmedNonEmptyString.make("tool-B"),
          contentSha256: sha256(bytesB),
          intentRevision: REV_0,
          viewers: [OWNER],
        },
        bytes: bytesB,
      });
      const fresh = yield* verdicts.submit({
        criterionId: crit.criterionId,
        requestId: req,
        runId: run,
        attemptId: att2,
        intentRevision: REV_0,
        headRevision: "head-B",
        buildId: "build-B",
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: crit.expectationText,
        observedSummary: "Fresh pass on att2",
        artifactIds: [artB.artifactId],
      });
      assert.isTrue(fresh.valid);
      assert.isTrue(
        (yield* verdicts.evaluateRun({
          requestId: req,
          runId: run,
          expectedHeadRevision: "head-B",
          expectedBuildId: "build-B",
        })).acceptance.accepted,
      );
      const historyRows = yield* sql<{
        readonly generation: number;
        readonly invalidated_at_ms: number | null;
      }>`
        SELECT generation, invalidated_at_ms
        FROM factory_evidence_verdicts
        WHERE criterion_id = ${crit.criterionId} AND run_id = ${run}
        ORDER BY generation ASC
      `;
      assert.strictEqual(historyRows.length, 3);
      assert.strictEqual(historyRows[0]?.invalidated_at_ms, 5_000);
      assert.strictEqual(historyRows[1]?.invalidated_at_ms, 5_000);
      assert.isNull(historyRows[2]?.invalidated_at_ms);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("S1-09: verifyWaiverDecision fails closed when SteeringDecisions is absent", () => {
  const noDecisionsLayer = VerdictStore.layer.pipe(
    Layer.provideMerge(ArtifactStore.layer),
    Layer.provideMerge(SteeringIdentity.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-verdict-nodec-" })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(NodeServices.layer),
  );
  return Effect.gen(function* () {
    const verdicts = yield* VerdictPort;
    const crit = makeCriterion("crit:no-dec", "web", STEP_A);
    yield* verdicts.freezeCriteria({
      requestId: REQUEST_ID,
      intentRevision: REV_0,
      criteria: [crit],
    });
    const err = yield* Effect.flip(
      verdicts.grantException({
        commandId: CommandId.make("cmd:no-dec"),
        requestId: REQUEST_ID,
        runId: RUN_ID,
        criterionId: crit.criterionId,
        actor: OWNER,
        decisionId: SteeringDecisionId.make("dec:fake"),
        rationale: "Should fail closed",
        alternativesConsidered: [],
      }),
    );
    assert.strictEqual(err.reason, "invalid_state");
  }).pipe(Effect.provide(noDecisionsLayer));
});

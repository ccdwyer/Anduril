// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 digests in tests.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import { CommandId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import { CriterionId, type CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../../../config.ts";
import { ArtifactStorePort } from "../artifacts/ArtifactStorePort.ts";
import { VerdictPort } from "./VerdictPort.ts";
import * as FactoryDrainControl from "../../steering/FactoryDrainControl.ts";
import * as SteeringClassification from "../../steering/SteeringClassification.ts";
import * as SteeringClassifierModel from "../../steering/SteeringClassifierModel.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";
import { runFactorySteeringMigrations } from "../../steering/SteeringMigrations.ts";
import * as SteeringReceipts from "../../steering/SteeringReceipts.ts";
import * as FakeSteeringClassifierModel from "../../steering/testing/FakeSteeringClassifierModel.ts";
import * as FakeSteeringCoordinator from "../../steering/testing/FakeSteeringCoordinator.ts";
import * as ArtifactStore from "../artifacts/ArtifactStore.ts";
import { runFactoryEvidenceMigrations } from "../EvidenceMigrations.ts";
import * as EvidenceInvalidation from "./EvidenceInvalidation.ts";
import * as VerdictStore from "./VerdictStore.ts";

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const REQUEST_ID = FactoryRequestId.make("req:inv");
const RUN_ID = FactoryRunId.make("run:1");
const STEP_S = FactoryStepId.make("step:s");
const STEP_T = FactoryStepId.make("step:t");
const ATTEMPT_1 = FactoryAttemptId.make("att:1");
const OWNER = SteeringAuthorId.make("environment-owner");
const REV_0 = FactoryIntentRevision.make(0);

const makeCriterion = (id: string, stepId: FactoryStepId): CriterionSpec => ({
  criterionId: CriterionId.make(id),
  requestId: REQUEST_ID,
  intentRevision: REV_0,
  platform: "web",
  title: TrimmedNonEmptyString.make(`Check ${id}`),
  expectationText: TrimmedNonEmptyString.make(`Expect ${id}`),
  textSha256: sha256(new TextEncoder().encode(`Expect ${id}`)),
  scopeStepIds: [stepId],
  createdAtMs: 1_700_000_000_000,
});

const baseDeps = Layer.mergeAll(
  ArtifactStore.layer,
  VerdictStore.layer,
  FactoryDrainControl.layer,
).pipe(
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(Layer.effectDiscard(runFactoryEvidenceMigrations())),
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(
    FakeSteeringCoordinator.layer({ step: { _tag: "Active", currentAttemptId: ATTEMPT_1 } }),
  ),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-ev-invalidation-" })),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(NodeServices.layer),
);

const invalidationLayers = EvidenceInvalidation.invalidationHookLayer.pipe(
  Layer.provideMerge(EvidenceInvalidation.layer),
);

const fullLayer = Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer).pipe(
  Layer.provideMerge(invalidationLayers),
  Layer.provideMerge(
    Layer.succeed(
      SteeringClassifierModel.SteeringClassifierModel,
      FakeSteeringClassifierModel.make(() =>
        Effect.succeed({
          classification: "material",
          confidence: 0.99,
          affectedStepIds: [STEP_S],
          constraints: [],
        }),
      ),
    ),
  ),
  Layer.provideMerge(baseDeps),
);

it.effect(
  "material steer invalidates affected step S artifacts & verdicts while preserving unaffected step T",
  () =>
    Effect.gen(function* () {
      const artifacts = yield* ArtifactStorePort;
      const verdicts = yield* VerdictPort;
      const invalidation = yield* EvidenceInvalidation.EvidenceInvalidation;
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const classification = yield* SteeringClassification.SteeringClassification;

      const critS = makeCriterion("crit:s", STEP_S);
      const critT = makeCriterion("crit:t", STEP_T);
      yield* verdicts.freezeCriteria({
        requestId: REQUEST_ID,
        intentRevision: REV_0,
        criteria: [critS, critT],
      });

      const bytesS = new TextEncoder().encode("proof-s");
      const bytesT = new TextEncoder().encode("proof-t");
      const artS = yield* artifacts.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_S,
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("b1"),
          headRevision: TrimmedNonEmptyString.make("h1"),
          attemptId: ATTEMPT_1,
          criterionId: critS.criterionId,
          toolCallId: TrimmedNonEmptyString.make("t1"),
          contentSha256: sha256(bytesS),
          intentRevision: REV_0,
          viewers: [OWNER],
        },
        bytes: bytesS,
      });
      const artT = yield* artifacts.record({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        stepId: STEP_T,
        kind: "screenshot",
        mimeType: "image/png",
        binding: {
          buildId: TrimmedNonEmptyString.make("b1"),
          headRevision: TrimmedNonEmptyString.make("h1"),
          attemptId: ATTEMPT_1,
          criterionId: critT.criterionId,
          toolCallId: TrimmedNonEmptyString.make("t2"),
          contentSha256: sha256(bytesT),
          intentRevision: REV_0,
          viewers: [OWNER],
        },
        bytes: bytesT,
      });

      yield* verdicts.submit({
        criterionId: critS.criterionId,
        requestId: REQUEST_ID,
        runId: RUN_ID,
        attemptId: ATTEMPT_1,
        intentRevision: REV_0,
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: "S works",
        observedSummary: "S works",
        artifactIds: [artS.artifactId],
      });
      yield* verdicts.submit({
        criterionId: critT.criterionId,
        requestId: REQUEST_ID,
        runId: RUN_ID,
        attemptId: ATTEMPT_1,
        intentRevision: REV_0,
        pluginName: "factory.verifier.web",
        pluginVersion: "1.0.0",
        verdict: "pass",
        executed: true,
        expectedSummary: "T works",
        observedSummary: "T works",
        artifactIds: [artT.artifactId],
      });

      const before = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        intentRevision: REV_0,
      });
      assert.isTrue(before.acceptance.accepted);

      // Material steer affecting step S fires the invalidation hook automatically.
      const steerCmd = CommandId.make("cmd:material-s");
      yield* receipts.receive({
        commandId: steerCmd,
        author: OWNER,
        requestId: REQUEST_ID,
        target: { stepId: STEP_S, seenAttemptId: ATTEMPT_1 },
        expectedIntentRevision: REV_0,
        kind: "steer",
        content: "Change button color on step S.",
      });
      const outcome = yield* classification.classify(steerCmd);
      assert.strictEqual(outcome.classification, "material");
      assert.strictEqual(outcome.intentRevision, 1);

      // Step S proof invalidated; step T proof remains valid!
      assert.isFalse(Option.getOrThrow(yield* artifacts.get(artS.artifactId, OWNER)).valid);
      assert.isTrue(Option.getOrThrow(yield* artifacts.get(artT.artifactId, OWNER)).valid);

      assert.isFalse(
        yield* invalidation.isScopeCurrent({
          requestId: REQUEST_ID,
          fromRevision: REV_0,
          stepIds: [STEP_S],
        }),
      );
      assert.isTrue(
        yield* invalidation.isScopeCurrent({
          requestId: REQUEST_ID,
          fromRevision: REV_0,
          stepIds: [STEP_T],
        }),
      );

      const after = yield* verdicts.evaluateRun({
        requestId: REQUEST_ID,
        runId: RUN_ID,
        intentRevision: REV_0,
      });
      assert.isFalse(after.acceptance.accepted);
      assert.deepStrictEqual(after.accounting, {
        total: 2,
        executed: 1,
        passed: 1,
        failed: 0,
        blocked: 1,
        excepted: 0,
      });
    }).pipe(Effect.provide(fullLayer)),
);

it.effect(
  "R2-S1-10: invalidation hook failure surfaces and rolls back the revision transaction instead of leaving stale valid verdicts",
  () => {
    const failingHookLayer = Layer.succeed(
      SteeringClassification.EvidenceInvalidationHook,
      SteeringClassification.EvidenceInvalidationHook.of({
        onMaterialRevision: () =>
          Effect.fail(
            new EvidenceInvalidation.EvidenceInvalidationError({
              message: "Simulated invalidation write failure",
            }),
          ),
      }),
    );
    const layer = Layer.mergeAll(SteeringClassification.layer, SteeringReceipts.layer).pipe(
      Layer.provideMerge(failingHookLayer),
      Layer.provideMerge(
        Layer.succeed(
          SteeringClassifierModel.SteeringClassifierModel,
          FakeSteeringClassifierModel.make(() =>
            Effect.succeed({
              classification: "material",
              confidence: 0.99,
              affectedStepIds: [STEP_S],
              constraints: [],
            }),
          ),
        ),
      ),
      Layer.provideMerge(baseDeps),
    );

    return Effect.gen(function* () {
      const receipts = yield* SteeringReceipts.SteeringReceipts;
      const classification = yield* SteeringClassification.SteeringClassification;

      const steerCmd = CommandId.make("cmd:material-invalidation-fails");
      yield* receipts.receive({
        commandId: steerCmd,
        author: OWNER,
        requestId: REQUEST_ID,
        target: { stepId: STEP_S, seenAttemptId: ATTEMPT_1 },
        expectedIntentRevision: REV_0,
        kind: "steer",
        content: "Change requirement on step S.",
      });

      const err = yield* Effect.flip(classification.classify(steerCmd));
      assert.strictEqual(err._tag, "SteeringClassificationStoreError");
    }).pipe(Effect.provide(layer));
  },
);

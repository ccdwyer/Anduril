import { assert, describe, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryTurnEpoch,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as OutboundEffectSender from "../steering/OutboundEffectSender.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "../steering/testing/FakeSteeringCoordinator.ts";
import * as ReplaySafeEffect from "./ReplaySafeEffect.ts";

const requestId = FactoryRequestId.make("req:composed-1");
const stepId = FactoryStepId.make("step:composed");
const attemptId = FactoryAttemptId.make("attempt:1");
const pm = SteeringAuthorId.make("pm:alice");
const intentRevision = FactoryIntentRevision.make(0);

const defaultFence: OutboundDispatcher.OutboundFence = {
  leaseFence: FactoryLeaseFence.make(1),
  emitterId: FactoryEmitterId.make("runner:mac-01"),
  emitterEpoch: FactoryEmitterEpoch.make(1),
  turnEpoch: FactoryTurnEpoch.make(1),
};

const makeEnv = () => {
  let sendCount = 0;
  const sentKeys: Array<string> = [];

  const senderLayer = Layer.succeed(
    OutboundEffectSender.OutboundEffectSender,
    OutboundEffectSender.OutboundEffectSender.of({
      capabilities: () => ({ readback: false, idempotent: true }),
      send: (effect) =>
        Effect.sync(() => {
          sendCount += 1;
          sentKeys.push(effect.effectKey);
          return { _tag: "Confirmed" as const, remoteRef: `remote:${sendCount}` };
        }),
      readback: () => Effect.succeed({ _tag: "Unknown" as const }),
    }),
  );

  const coordinatorState: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attemptId },
    pm,
    attempt: { requestId, stepId, intentRevision },
  };

  const layer = ReplaySafeEffect.layer.pipe(
    Layer.provideMerge(
      OutboundDispatcher.layerWith({ sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS }),
    ),
    Layer.provideMerge(senderLayer),
    Layer.provideMerge(FactoryDrainControl.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer(coordinatorState)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

  return {
    layer,
    getSendCount: () => sendCount,
    sentKeys,
  };
};

describe("ReplaySafeEffect (C2-12)", () => {
  it.effect(
    "builds exact composite effect keys and proves full replay across parent, child Call, and detached Send Task creates 0 second claims",
    () => {
      const env = makeEnv();
      const parentRunId = FactoryRunId.make("run:parent-1");
      const childCallRunId = FactoryRunId.make("run:call-verify-1");
      const detachedTaskRunId = FactoryRunId.make("run:task-notes-1");

      const expectedParentKey = ReplaySafeEffect.buildCompositeEffectKey({
        runId: parentRunId,
        stepId,
        logicalEffectName: "preview_publish",
        attemptIntentRevision: intentRevision,
      });
      assert.strictEqual(expectedParentKey, "run%3Aparent-1:step%3Acomposed:preview_publish:0");

      const runComposedWorkflowEffects = Effect.gen(function* () {
        const replay = yield* ReplaySafeEffect.ReplaySafeEffect;
        const r1 = yield* replay.executeEffect({
          runId: parentRunId,
          requestId,
          stepId,
          attemptId,
          attemptIntentRevision: intentRevision,
          logicalEffectName: "preview_publish",
          effectType: "web_preview_publish",
          fence: defaultFence,
          payload: { url: "https://preview.example.test/42" },
        });
        const r2 = yield* replay.executeEffect({
          runId: childCallRunId,
          requestId,
          stepId,
          attemptId,
          attemptIntentRevision: intentRevision,
          logicalEffectName: "validation_report_comment",
          effectType: "pr_comment",
          fence: defaultFence,
          payload: { verdict: "pass" },
        });
        const r3 = yield* replay.executeEffect({
          runId: detachedTaskRunId,
          requestId,
          stepId,
          attemptId,
          attemptIntentRevision: intentRevision,
          logicalEffectName: "release_notes_publish",
          effectType: "release_notes",
          fence: defaultFence,
          payload: { version: "1.2.3" },
        });
        return [r1, r2, r3] as const;
      });

      return Effect.gen(function* () {
        const replay = yield* ReplaySafeEffect.ReplaySafeEffect;

        // Pass 1: fresh execution claims & dispatches each effect once.
        const firstPass = yield* runComposedWorkflowEffects;
        assert.strictEqual(firstPass[0]._tag, "Dispatched");
        assert.strictEqual(firstPass[1]._tag, "Dispatched");
        assert.strictEqual(firstPass[2]._tag, "Dispatched");
        assert.strictEqual(env.getSendCount(), 3);

        // Pass 2: full replay of the completed composed workflow creates 0 second claims!
        const secondPass = yield* runComposedWorkflowEffects;
        assert.strictEqual(secondPass[0]._tag, "ReplayedDuplicate");
        assert.strictEqual(secondPass[1]._tag, "ReplayedDuplicate");
        assert.strictEqual(secondPass[2]._tag, "ReplayedDuplicate");
        assert.strictEqual(
          secondPass[0].newClaimsCreated +
            secondPass[1].newClaimsCreated +
            secondPass[2].newClaimsCreated,
          0,
        );
        assert.strictEqual(env.getSendCount(), 3);

        const stats = yield* replay.inspectRunClaims([
          parentRunId,
          childCallRunId,
          detachedTaskRunId,
        ]);
        assert.strictEqual(stats.totalRows, 3);
        assert.strictEqual(stats.totalClaims, 3);
        assert.strictEqual(stats.duplicateClaims, 0);
      }).pipe(Effect.provide(env.layer));
    },
  );

  it.effect(
    "detects key conflicts when replaying the same composite key with mutated payload",
    () => {
      const env = makeEnv();
      const runId = FactoryRunId.make("run:conflict-1");

      return Effect.gen(function* () {
        const replay = yield* ReplaySafeEffect.ReplaySafeEffect;

        const first = yield* replay.executeEffect({
          runId,
          requestId,
          stepId,
          attemptId,
          attemptIntentRevision: intentRevision,
          logicalEffectName: "preview_publish",
          effectType: "web_preview_publish",
          fence: defaultFence,
          payload: { build: 1 },
        });
        assert.strictEqual(first._tag, "Dispatched");

        const conflict = yield* Effect.exit(
          replay.executeEffect({
            runId,
            requestId,
            stepId,
            attemptId,
            attemptIntentRevision: intentRevision,
            logicalEffectName: "preview_publish",
            effectType: "web_preview_publish",
            fence: defaultFence,
            payload: { build: 2 },
          }),
        );
        assert.isTrue(Exit.isFailure(conflict));
      }).pipe(Effect.provide(env.layer));
    },
  );
});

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
} from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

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

const makeEnv = (beforeSend: Effect.Effect<void> = Effect.void) => {
  let sendCount = 0;
  const sentKeys: Array<string> = [];

  const senderLayer = Layer.succeed(
    OutboundEffectSender.OutboundEffectSender,
    OutboundEffectSender.OutboundEffectSender.of({
      capabilities: () => ({ readback: false, idempotent: true }),
      send: (effect) =>
        Effect.gen(function* () {
          yield* beforeSend;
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
    "reports an in-flight send as a duplicate when recovery loses the dispatch race",
    () => {
      const started = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const env = makeEnv(
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      const input = {
        runId: FactoryRunId.make("run:concurrent"),
        requestId,
        stepId,
        attemptId,
        attemptIntentRevision: intentRevision,
        logicalEffectName: "preview_publish",
        effectType: "web_preview_publish",
        fence: defaultFence,
        payload: { build: 1 },
      };

      return Effect.gen(function* () {
        const replay = yield* ReplaySafeEffect.ReplaySafeEffect;
        const first = yield* replay.executeEffect(input).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const duplicate = yield* replay.executeEffect(input);
        yield* Deferred.succeed(release, undefined);
        const original = yield* Fiber.join(first);
        assert.strictEqual(original._tag, "Dispatched");
        assert.deepStrictEqual(duplicate, {
          _tag: "ReplayedDuplicate",
          effectKey: original.effectKey,
          newClaimsCreated: 0,
          existingState: "claimed",
          remoteRef: null,
        });
        assert.strictEqual(env.getSendCount(), 1);
      }).pipe(Effect.provide(env.layer));
    },
  );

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

  it.effect("rejects changed payloads and revision drift even after lifting a freeze", () => {
    const env = makeEnv();
    const runId = FactoryRunId.make("run:conflict-1");

    return Effect.gen(function* () {
      const replay = yield* ReplaySafeEffect.ReplaySafeEffect;

      const input = {
        runId,
        requestId,
        stepId,
        attemptId,
        attemptIntentRevision: intentRevision,
        logicalEffectName: "preview_publish",
        effectType: "web_preview_publish",
        fence: defaultFence,
        payload: { build: 1 },
      };
      const invalid = yield* Effect.flip(
        replay.executeEffect({ ...input, payload: { build: NaN } }),
      );
      assert.strictEqual(invalid.reason, "invalid_input");
      const badName = yield* Effect.flip(
        replay.executeEffect({ ...input, logicalEffectName: "publish-\ud800" }),
      );
      assert.strictEqual(badName.reason, "invalid_input");
      const badRun = yield* Effect.flip(replay.inspectRunClaims([FactoryRunId.make("run:\ud800")]));
      assert.strictEqual(badRun.reason, "invalid_input");
      assert.strictEqual(env.getSendCount(), 0);
      assert.strictEqual((yield* replay.inspectRunClaims([runId])).totalRows, 0);
      const first = yield* replay.executeEffect(input);
      assert.strictEqual(first._tag, "Dispatched");

      const conflict = yield* Effect.exit(
        replay.executeEffect({ ...input, payload: { build: 2 } }),
      );
      assert.isTrue(Exit.isFailure(conflict));
      const changedRevision = {
        ...input,
        attemptIntentRevision: FactoryIntentRevision.make(1),
      };
      const control = yield* FactoryDrainControl.FactoryDrainControl;
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* control.set({ mode: "freeze", setBy: pm, role: "owner", reason: "drill" });
      const held = yield* replay.executeEffect(changedRevision);
      yield* control.set({ mode: "open", setBy: pm, role: "owner", reason: "drill" });
      assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), [
        { effectKey: held.effectKey, outcome: { _tag: "Refused", reason: "stale_intent" } },
      ]);

      const mismatched = yield* replay.executeEffect(changedRevision);
      assert.strictEqual(env.getSendCount(), 1);
      assert.strictEqual(mismatched._tag, "Refused");
      if (mismatched._tag === "Refused") assert.strictEqual(mismatched.reason, "stale_intent");
      assert.strictEqual((yield* replay.inspectRunClaims([runId])).totalClaims, 1);

      yield* control.set({ mode: "freeze", setBy: pm, role: "owner", reason: "drill" });
      const next = {
        ...input,
        logicalEffectName: "review_publish",
        readbackKey: "review-42",
      };
      const frozen = yield* replay.executeEffect(next);
      yield* control.set({ mode: "open", setBy: pm, role: "owner", reason: "drill" });
      yield* dispatcher.releaseFrozen();
      const released = Option.getOrThrow(yield* dispatcher.getEffect(frozen.effectKey));
      assert.strictEqual(released.readbackKey, next.readbackKey);
    }).pipe(Effect.provide(env.layer));
  });
});

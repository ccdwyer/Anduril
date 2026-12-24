import type { FactoryEvent } from "@t3tools/contracts/factory";
import { emptyFactoryActivityProjection } from "@t3tools/shared/factoryActivity";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import { applyFactoryActivityItem, retryFactoryActivity } from "./factoryActivity.ts";

const action = (seq: number, label: string) =>
  ({
    eventId: `e${seq}`,
    requestId: "r",
    runId: null,
    stepId: null,
    attemptId: null,
    turnEpoch: null,
    leaseFence: null,
    emitterId: "coordinator:test",
    emitterEpoch: 1,
    sourceSeq: seq,
    observedAt: 1_000 + seq,
    replayed: false,
    kind: "decision",
    label,
    payload: { type: "decision.opened", decisionId: `d${seq}` },
    seq,
    receivedAt: 1_000 + seq,
    intentRevision: 0,
    late: false,
  }) as unknown as FactoryEvent;

describe("applyFactoryActivityItem", () => {
  it("restarts from each snapshot and folds later event batches onto it", () => {
    const snapshot = applyFactoryActivityItem(
      null,
      {
        type: "snapshot",
        projection: { ...emptyFactoryActivityProjection, cursor: 4 },
        serverNow: 10_000,
      },
      9_000,
    );
    expect(snapshot.projection.cursor).toBe(4);
    expect(snapshot.serverOffsetMs).toBe(1_000);

    const folded = applyFactoryActivityItem(
      snapshot,
      { type: "events", events: [action(5, "Choose a database")], serverNow: 10_500 },
      9_600,
    );
    expect(folded.projection.cursor).toBe(5);
    expect(folded.projection.lastDecision?.label).toBe("Choose a database");
    expect(folded.serverOffsetMs).toBe(900);
    expect(folded.receivedAt).toBe(9_600);

    // A reconnect's snapshot replaces whatever was folded before it.
    const reconnected = applyFactoryActivityItem(
      folded,
      {
        type: "snapshot",
        projection: { ...emptyFactoryActivityProjection, cursor: 7 },
        serverNow: 20_000,
      },
      19_000,
    );
    expect(reconnected.projection.cursor).toBe(7);
    expect(reconnected.projection.lastDecision).toBeNull();
  });
});

describe("retryFactoryActivity", () => {
  const source = (failures: ReadonlyArray<{ readonly message: string }>) => {
    let attempts = 0;
    const stream = Stream.suspend(() => {
      const failure = failures[attempts++];
      return failure ? Stream.fail(failure) : Stream.make("snapshot");
    });
    return { stream, attempts: () => attempts };
  };

  effectIt.effect("resubscribes after a dropped stream with growing delays", () =>
    Effect.gen(function* () {
      const drop = { message: "Stream closed" };
      const { stream, attempts } = source([drop, drop]);
      const fiber = yield* Stream.runCollect(retryFactoryActivity(stream)).pipe(Effect.forkChild);
      yield* TestClock.adjust("999 millis");
      expect(attempts()).toBe(1);
      yield* TestClock.adjust("1 milli");
      expect(attempts()).toBe(2);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(fiber)).toEqual(["snapshot"]);
      expect(attempts()).toBe(3);
    }),
  );

  effectIt.effect("reports a refusal at once without retrying", () =>
    Effect.gen(function* () {
      const refusal = {
        message: "not_permitted: Principal pm is not permitted to read request r.",
      };
      const { stream, attempts } = source([refusal]);
      const exit = yield* Stream.runCollect(retryFactoryActivity(stream)).pipe(Effect.exit);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(attempts()).toBe(1);
    }),
  );
});

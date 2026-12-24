import { assert, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  type FactoryEventInput,
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
  FactoryWaitId,
} from "@t3tools/contracts/factory";
import {
  SteeringAuthorId,
  SteeringEffectKey,
  SteeringHoldId,
} from "@t3tools/contracts/factorySteering";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import * as SteeringCoordinatorAdapter from "./SteeringCoordinatorAdapter.ts";
import * as SteeringIdentity from "./SteeringIdentity.ts";
import { SteeringCoordinatorPort } from "./SteeringCoordinatorPort.ts";

const REVISION_NOT_DELIVERED =
  "Correction not confirmed: it reached the agent, which may have acted on it, but the changed plan did not reach it. Check its work before resending.";

const requestId = FactoryRequestId.make("thread-pm");
const stepId = FactoryStepId.make("step:thread-child");
const attempt1 = FactoryAttemptId.make("attempt-1");
const attempt2 = FactoryAttemptId.make("attempt-2");

// The memory database runs every migrator, steering's included.
const layer = SteeringCoordinatorAdapter.layer.pipe(
  Layer.provideMerge(SteeringIdentity.layer),
  Layer.provideMerge(FactoryCoordinator.layer),
  Layer.provideMerge(Sqlite.layerMemory),
);

const register = (attemptId: FactoryAttemptId) =>
  Effect.flatMap(FactoryCoordinator.FactoryCoordinator, (coordinator) =>
    coordinator.registerAttempt({
      requestId,
      runId: FactoryRunId.make(`run-${attemptId}`),
      stepId,
      parentStepId: null,
      attemptId,
      label: "Child",
    }),
  );

let seq = 0;
const openWait = (
  attemptId: FactoryAttemptId,
  waitClass: "approval" | "build_link" | "tool",
  deadlineMs: number | null,
) =>
  Effect.flatMap(FactoryCoordinator.FactoryCoordinator, (coordinator) => {
    seq += 1;
    return coordinator.appendEvent({
      eventId: FactoryEventId.make(`wait-${seq}`),
      requestId,
      runId: null,
      stepId,
      attemptId,
      turnEpoch: null,
      leaseFence: null,
      emitterId: FactoryEmitterId.make("coordinator:test:thread-pm"),
      emitterEpoch: FactoryEmitterEpoch.make(1),
      sourceSeq: seq,
      observedAt: 1_000,
      replayed: false,
      kind: "wait_opened",
      label: `Waiting ${seq}`,
      payload: {
        type: "wait_opened",
        waitId: FactoryWaitId.make(`item:wait-${seq}`),
        waitClass,
        unblocker: "the tool",
        warnMs: 1_000,
        deadlineMs,
      },
    } satisfies FactoryEventInput);
  });

it.layer(layer)("SteeringCoordinatorAdapter", (it) => {
  it.effect("reads the step's current attempt, its open turn and the active requests", () =>
    Effect.gen(function* () {
      const port = yield* SteeringCoordinatorPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      assert.deepEqual(yield* port.stepTarget({ requestId, stepId }), { _tag: "Unknown" });
      yield* register(attempt1);
      assert.deepEqual(yield* port.stepTarget({ requestId, stepId }), {
        _tag: "Active",
        currentAttemptId: attempt1,
      });
      assert.deepEqual(yield* port.activeRequests(), [{ requestId, attemptId: attempt1 }]);
      assert.isNull(yield* port.openTurnEpoch(attempt1));
      const epoch = yield* coordinator.beginTurn(attempt1, "turn-a");
      assert.equal(yield* port.openTurnEpoch(attempt1), epoch);
      yield* coordinator.endTurn({ attemptId: attempt1, turnEpoch: epoch, reason: "completed" });
      assert.isNull(yield* port.openTurnEpoch(attempt1));
      yield* coordinator.endAttempt(attempt1);
      assert.deepEqual(yield* port.stepTarget({ requestId, stepId }), {
        _tag: "Ended",
        lastAttemptId: attempt1,
      });
      assert.deepEqual(yield* port.activeRequests(), []);
    }),
  );

  it.effect(
    "takes the attempt's tool waits only, latest deadline first, unknown counted last",
    () =>
      Effect.gen(function* () {
        const port = yield* SteeringCoordinatorPort;
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        yield* register(attempt2);
        assert.isNull(yield* port.openToolWait(attempt2));
        yield* openWait(attempt2, "approval", null);
        yield* openWait(attempt1, "build_link", 900_000);
        assert.isNull(yield* port.openToolWait(attempt2));
        yield* openWait(attempt2, "build_link", 300_000);
        yield* openWait(attempt2, "build_link", 600_000);
        const projection = yield* coordinator.readProjection(requestId);
        const latest = projection.openWaits[`item:wait-${seq}`]!;
        assert.deepEqual(yield* port.openToolWait(attempt2), {
          waitId: `item:wait-${seq}`,
          waitClass: "build_link",
          label: latest.label,
          deadlineAtMs: latest.openedAt + 600_000,
        });
        // No frozen deadline: routing's own bound applies, so it waits for all of them.
        yield* openWait(attempt2, "tool", null);
        assert.include(yield* port.openToolWait(attempt2), {
          waitId: `item:wait-${seq}`,
          deadlineAtMs: null,
        });
      }),
  );

  it.effect("appends steering events under their kind with a PM-readable label", () =>
    Effect.gen(function* () {
      const port = yield* SteeringCoordinatorPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const before = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).length;
      yield* port.appendSteeringEvent({
        requestId,
        stepId: null,
        attemptId: null,
        sourceSeq: 1,
        payload: {
          type: "control.changed",
          mode: "freeze",
          previousMode: "open",
          setBy: SteeringAuthorId.make("owner:chris"),
          reason: "release",
        },
      });
      yield* port.appendSteeringEvent({
        requestId,
        stepId,
        attemptId: attempt2,
        sourceSeq: 2,
        payload: {
          type: "steer.blocked",
          commandId: CommandId.make("command:a"),
          deliveryState: "blocked",
          reason: "adapter_cannot_deliver",
        },
      });
      yield* port.appendSteeringEvent({
        requestId,
        stepId,
        attemptId: attempt2,
        sourceSeq: 3,
        payload: {
          type: "effect.blocked",
          effectKey: SteeringEffectKey.make("effect:pr"),
          reason: "frozen",
        },
      });
      yield* port.appendSteeringEvent({
        requestId,
        stepId,
        attemptId: attempt2,
        sourceSeq: 5,
        payload: {
          type: "steer.blocked",
          commandId: CommandId.make("command:b"),
          deliveryState: "blocked",
          reason: "no_open_turn",
        },
      });
      yield* port.appendSteeringEvent({
        requestId,
        stepId,
        attemptId: attempt2,
        sourceSeq: 6,
        payload: {
          type: "steer.blocked",
          commandId: CommandId.make("command:c"),
          deliveryState: "blocked",
          reason: "no_next_turn",
        },
      });
      yield* port.appendSteeringEvent({
        requestId,
        stepId,
        attemptId: attempt2,
        sourceSeq: 7,
        payload: {
          type: "steer.routed",
          commandId: CommandId.make("command:d"),
          deliveryState: "routed",
          attemptId: attempt2,
          deliveryId: "command:d#1",
          nextTurn: false,
        },
      });
      const reason = "r".repeat(200);
      yield* port.appendSteeringEvent({
        requestId,
        stepId: null,
        attemptId: null,
        sourceSeq: 4,
        payload: {
          type: "control.changed",
          mode: "drain",
          previousMode: "freeze",
          setBy: SteeringAuthorId.make("owner:chris"),
          reason,
        },
      });
      const events = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).slice(before);
      const long = events.pop()!;
      // Routing is not delivery; the receipt says when it reached the agent (Sol S14).
      assert.equal(events.pop()!.label, "Sending the correction to the agent");
      assert.equal(
        events.pop()!.label,
        "Correction not sent: agents can't carry a correction into their next turn yet",
      );
      // Another harness only had no turn open: not that it can't take corrections at all.
      assert.equal(
        events.pop()!.label,
        "Correction not sent: the agent had no turn open to take it",
      );
      assert.equal(long.label.length, 160);
      assert.isTrue(long.label.startsWith("Factory draining: no new requests start (rrr"));
      assert.notInclude(long.label, "owner:chris");
      assert.equal(JSON.stringify(long.payload).includes(reason), true);
      assert.deepEqual(
        events.map((event) => [event.kind, event.label, event.emitterId]),
        [
          [
            "steer",
            "Factory frozen: no new work starts (release)",
            "coordinator:steering:thread-pm",
          ],
          [
            "steer",
            "Correction not sent: this agent can't take corrections during a run yet",
            "coordinator:steering:thread-pm",
          ],
          ["effect", "Publication refused: frozen", "coordinator:steering:thread-pm"],
        ],
      );
      const projection = yield* coordinator.readProjection(requestId);
      assert.equal(projection.controlMode, "drain");
      assert.equal(
        projection.blocked["command:a"],
        "Correction not sent: this agent can't take corrections during a run yet",
      );
    }),
  );

  it.effect("says plainly that a Stop settled at startup did not take (Fable 03:51 UTC)", () =>
    Effect.gen(function* () {
      const port = yield* SteeringCoordinatorPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const before = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).length;
      const commandId = CommandId.make("command:stop");
      for (const [index, settledBy] of (["startup", "interrupt_requested"] as const).entries()) {
        yield* port.appendSteeringEvent({
          requestId,
          stepId,
          attemptId: attempt2,
          sourceSeq: 150 + index,
          payload: { type: "stop.failed", commandId, settledBy },
        });
      }
      // Fable 04:05 UTC: an accepted request is "sent"; only an ended run is "stopped".
      const payloads = [
        { type: "stop.delivered", commandId, settledBy: "interrupt_requested" },
        { type: "stop.run_ended", commandId, attemptId: attempt2 },
        { type: "stop.delivered", commandId, settledBy: "turn_end" },
      ] as const;
      for (const [index, payload] of payloads.entries()) {
        yield* port.appendSteeringEvent({
          requestId,
          stepId,
          attemptId: attempt2,
          sourceSeq: 160 + index,
          payload,
        });
      }
      const events = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).slice(before);
      assert.deepEqual(
        events.map((event) => event.label),
        [
          "Stop did not take: the server restarted before it reached the run. The step may continue; stop it again if needed",
          "Stop failed",
          "Stop sent: the factory asked the run to stop",
          "Stopped",
          "Stopped",
        ],
      );
    }),
  );

  it.effect("names the level an abandoned hold was escalated to (Fable 03:16 UTC)", () =>
    Effect.gen(function* () {
      const port = yield* SteeringCoordinatorPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const before = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).length;
      const escalations = [
        { level: "author", recipient: SteeringAuthorId.make("pm:alice") },
        { level: "owner", recipient: SteeringAuthorId.make("owner:olga") },
        { level: "owner", recipient: null, recipientMissingReason: "no_project_owner" },
        { level: "author", recipient: null, recipientMissingReason: "no_author" },
      ] as const;
      for (const [index, escalation] of escalations.entries()) {
        yield* port.appendSteeringEvent({
          requestId,
          stepId,
          attemptId: attempt2,
          sourceSeq: 170 + index,
          payload: {
            type: "hold.escalated",
            holdId: SteeringHoldId.make("hold:abandoned"),
            commandId: CommandId.make("command:held"),
            ...escalation,
          },
        });
      }
      const events = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).slice(before);
      assert.deepEqual(
        events.map((event) => event.label),
        [
          "Publication held: needs your decision",
          "Publication held: needs your decision (escalated to the project owner)",
          "Publication held: needs your decision (escalated with no project owner to receive it)",
          "Publication held: needs your decision (escalated with no author to receive it)",
        ],
      );
    }),
  );

  it.effect("labels each Applied outcome by what the factory saw", () =>
    Effect.gen(function* () {
      const port = yield* SteeringCoordinatorPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const before = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).length;
      const commandId = CommandId.make("command:outcome");
      yield* port.appendSteeringEvent({
        requestId,
        stepId,
        attemptId: attempt2,
        sourceSeq: 101,
        payload: {
          type: "steer.applied",
          commandId,
          deliveryState: "delivered",
          deliveryId: "command:outcome#1",
          actionId: "action-1",
          intentRevision: null,
          readOnlySkipped: 0,
        },
      });
      const causes = ["ignored", "speculative", "contradicted", "not_determined"] as const;
      for (const [index, cause] of causes.entries()) {
        yield* port.appendSteeringEvent({
          requestId,
          stepId,
          attemptId: attempt2,
          sourceSeq: 102 + index,
          payload: {
            type: "steer.not_applied",
            commandId,
            deliveryId: "command:outcome#1",
            cause,
            actionId: null,
            readOnlySkipped: 0,
          },
        });
      }
      // Fable, 22:50 UTC: never classified, so the factory could not judge it.
      yield* port.appendSteeringEvent({
        requestId,
        stepId,
        attemptId: attempt2,
        sourceSeq: 102 + causes.length,
        payload: {
          type: "steer.not_applied",
          commandId,
          deliveryId: "command:outcome#1",
          cause: "not_determined",
          blindSource: "unclassified",
          actionId: null,
          readOnlySkipped: 0,
        },
      });
      // Fable 22:19 and 22:24 UTC: stored whole, within the envelope's 160-character label bound.
      yield* port.appendSteeringEvent({
        requestId,
        stepId,
        attemptId: attempt2,
        sourceSeq: 103 + causes.length,
        payload: {
          type: "steer.not_applied",
          commandId,
          deliveryId: "command:outcome#1",
          cause: "revision_not_delivered",
          actionId: null,
          readOnlySkipped: 0,
        },
      });
      const events = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).slice(before);
      assert.deepEqual(
        events.map((event) => event.label),
        [
          "Correction acknowledged by the agent (not proof the work was done)",
          "Correction not acted on: no action after it reached the agent named it",
          "Correction not confirmed: the agent's action did not show it had the changed plan",
          "Correction not followed: the agent's action broke one of its rules",
          "Correction outcome not determined: the factory could not see part of the run",
          "Correction outcome not determined: the correction was never classified",
          REVISION_NOT_DELIVERED,
        ],
      );
      assert.isAtMost(REVISION_NOT_DELIVERED.length, 160);
    }),
  );

  it.effect("labels a withdrawal too late by whether the hand-off reached the agent", () =>
    Effect.gen(function* () {
      const port = yield* SteeringCoordinatorPort;
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const before = (yield* coordinator.readEvents({ requestId, afterSeq: 0 })).length;
      const withdrawn = {
        type: "steer.withdrawn",
        commandId: CommandId.make("command:withdrawn"),
        tooLate: true,
      } as const;
      yield* port.appendSteeringEvent({
        requestId,
        stepId: null,
        attemptId: null,
        sourceSeq: 900,
        payload: withdrawn,
      });
      // Fable 01:00 UTC: a failed hand-off may have reached the agent.
      yield* port.appendSteeringEvent({
        requestId,
        stepId: null,
        attemptId: null,
        sourceSeq: 901,
        payload: withdrawn,
        handOffUnknown: true,
      });
      const labels = (yield* coordinator.readEvents({ requestId, afterSeq: 0 }))
        .slice(before)
        .map((event) => event.label);
      assert.deepEqual(labels, [
        "Correction withdrawn too late: the agent had already received it",
        "Correction withdrawn: it may already have reached the agent. Check its work before resending.",
      ]);
      assert.isTrue(labels.every((label) => label.length <= 160));
    }),
  );

  it.effect("reports a lost revision race as stale", () =>
    Effect.gen(function* () {
      const port = yield* SteeringCoordinatorPort;
      const commandId = CommandId.make("command:revision");
      const current = yield* port.currentIntentRevision(requestId);
      assert.equal(
        yield* port.advanceIntentRevision({ requestId, expected: current, commandId }),
        current + 1,
      );
      const stale = yield* Effect.exit(
        port.advanceIntentRevision({
          requestId,
          expected: FactoryIntentRevision.make(current),
          commandId,
        }),
      );
      assert.isTrue(Exit.isFailure(stale));
      assert.include(JSON.stringify(stale), "SteeringStaleRevision");
    }),
  );
});

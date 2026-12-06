import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryEventId,
  type FactoryEventInput,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";

const requestId = FactoryRequestId.make("thread-pm");
// Coordinator-owned: open on first use and carry targets only for attribution.
const emitterId = FactoryEmitterId.make("coordinator:test:thread-pm");
const runnerId = FactoryEmitterId.make("session:one");
const attemptId = FactoryAttemptId.make("attempt-1");
const epoch = (n: number) => FactoryEmitterEpoch.make(n);

const input = (overrides: Partial<FactoryEventInput> & { readonly sourceSeq: number }) =>
  ({
    eventId: FactoryEventId.make(`event-${overrides.emitterEpoch ?? 1}-${overrides.sourceSeq}`),
    requestId,
    runId: FactoryRunId.make("run-1"),
    stepId: FactoryStepId.make("step:thread-pm"),
    attemptId: null,
    turnEpoch: null,
    leaseFence: null,
    emitterId,
    emitterEpoch: epoch(1),
    observedAt: 1_000,
    replayed: false,
    kind: "action",
    label: "Edited a file",
    payload: { type: "action", itemKind: "file_change" },
    ...overrides,
  }) satisfies FactoryEventInput;

const handshake = (n: number, sourceSeq = 0, overrides: Partial<FactoryEventInput> = {}) =>
  input({
    sourceSeq,
    emitterId: runnerId,
    emitterEpoch: epoch(n),
    kind: "liveness",
    label: "Runner connected",
    payload: { type: "handshake", clockOffsetMs: 0, clockUncertaintyMs: 0 },
    ...overrides,
  });

const layer = FactoryCoordinator.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

it.layer(layer)("FactoryCoordinator", (it) => {
  it.effect("assigns a gapless seq and stores a resend once", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const first = yield* coordinator.appendEvent(input({ sourceSeq: 1 }));
      const resend = yield* coordinator.appendEvent(input({ sourceSeq: 1 }));
      const second = yield* coordinator.appendEvent(input({ sourceSeq: 2 }));
      assert.strictEqual(first.event.seq, 1);
      assert.isTrue(resend.duplicate);
      assert.strictEqual(resend.event.seq, 1);
      assert.strictEqual(second.event.seq, 2);
      const events = yield* coordinator.readEvents({ requestId, afterSeq: 0 });
      assert.deepStrictEqual(
        events.map((event) => event.seq),
        [1, 2],
      );
    }),
  );
});

it.layer(layer)("FactoryCoordinator fencing", (it) => {
  it.effect("stores anything not current under N2 as late", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const stepId = FactoryStepId.make("step:thread-pm");
      const register = (id: FactoryAttemptId) =>
        coordinator.registerAttempt({
          requestId,
          runId: FactoryRunId.make("run-1"),
          stepId,
          parentStepId: null,
          attemptId: id,
          label: "Builder",
        });
      let next = 0;
      const work = (overrides: Partial<FactoryEventInput>) =>
        coordinator
          .appendEvent(input({ sourceSeq: ++next, emitterId: runnerId, attemptId, ...overrides }))
          .pipe(Effect.map(({ event }) => event.late));
      const fence = yield* register(attemptId);
      yield* coordinator.bindEmitter({ attemptId, emitterId: runnerId });
      const bound = { attemptId, leaseFence: fence };
      // An epoch-opening handshake must carry its attempt and fence.
      assert.isTrue((yield* coordinator.appendEvent(handshake(1, 0))).event.late);
      yield* coordinator.appendEvent(handshake(1, 1, bound));
      const turn = yield* coordinator.beginTurn(attemptId, "native-1");
      const tuple = {
        attemptId,
        leaseFence: fence,
        emitterId: runnerId,
        emitterEpoch: epoch(1),
        turnEpoch: turn,
      };
      assert.isFalse(yield* work({ leaseFence: fence, turnEpoch: turn }));
      assert.isTrue(yield* coordinator.isCurrent(tuple));

      // Runner work must name a current attempt, its fence and the emitter bound to it.
      assert.isTrue(yield* work({ attemptId: null }));
      assert.isTrue(
        yield* work({
          attemptId: FactoryAttemptId.make("unknown"),
          leaseFence: fence,
          turnEpoch: turn,
        }),
      );
      assert.isTrue(yield* work({ turnEpoch: turn }));
      // A valid tuple cannot be spent on another request's stream.
      assert.isTrue(
        (yield* coordinator.appendEvent(
          input({
            sourceSeq: ++next,
            emitterId: runnerId,
            requestId: FactoryRequestId.make("other-request"),
            attemptId,
            leaseFence: fence,
            turnEpoch: turn,
          }),
        )).event.late,
      );

      // A new turn may start only after the old one is confirmed ended; then the old one is late.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(coordinator.beginTurn(attemptId))));
      yield* coordinator.endTurn({ attemptId, turnEpoch: turn, reason: "interrupted" });
      assert.isTrue(yield* work({ leaseFence: fence, turnEpoch: turn }));
      assert.isFalse(yield* coordinator.isCurrent(tuple));
      const turn2 = yield* coordinator.beginTurn(attemptId);
      assert.strictEqual(turn2, 2);
      assert.isTrue(yield* work({ leaseFence: fence, turnEpoch: turn }));
      assert.isFalse(
        yield* work({
          leaseFence: fence,
          turnEpoch: turn2,
          label: "Turn started",
          payload: { type: "action", itemKind: "turn.started" },
        }),
      );

      // An epoch opens only through a handshake that passes N2: a fenced-off one changes nothing.
      assert.isTrue(yield* work({ emitterEpoch: epoch(2), leaseFence: fence, turnEpoch: turn2 }));
      const rejected = yield* coordinator.appendEvent(
        handshake(2, 0, { attemptId, leaseFence: FactoryLeaseFence.make(9) }),
      );
      assert.isTrue(rejected.event.late);
      assert.isFalse(yield* work({ leaseFence: fence, turnEpoch: turn2 }));
      const useful = (yield* coordinator.readProjection(requestId)).lastUseful?.seq;
      yield* coordinator.appendEvent(handshake(2, 1, bound));
      assert.isTrue(yield* work({ leaseFence: fence, turnEpoch: turn2 }));

      // Reassignment: the old attempt's own tuple is late, and a mismatched fence is too.
      const reassigned = FactoryAttemptId.make("attempt-2");
      assert.deepStrictEqual(
        Object.keys((yield* coordinator.readProjection(requestId)).activeTurns),
        [attemptId],
      );
      assert.strictEqual(yield* register(reassigned), 2);
      // The superseded attempt's projected turn closes in the same transaction.
      assert.deepStrictEqual((yield* coordinator.readProjection(requestId)).activeTurns, {});
      assert.deepStrictEqual(
        (yield* coordinator.currentTargets(requestId)).map((target) => target.attemptId),
        [reassigned],
      );
      assert.isTrue(yield* work({ emitterEpoch: epoch(2), leaseFence: fence, turnEpoch: turn2 }));
      yield* coordinator.bindEmitter({ attemptId: reassigned, emitterId: runnerId });
      const turn3 = yield* coordinator.beginTurn(reassigned);
      assert.isTrue(
        yield* work({
          emitterEpoch: epoch(2),
          attemptId: reassigned,
          leaseFence: fence,
          turnEpoch: turn3,
        }),
      );

      // Late events never move the projection's last useful action.
      const projection = yield* coordinator.readProjection(requestId);
      assert.strictEqual(projection.lastUseful?.seq, useful);
      // Eleven here; the other-request event is late in that request's own stream.
      assert.strictEqual(projection.lateCount, 11);
    }),
  );

  it.effect("lets a handshake retry through the allocation helpers after a rejection", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const retryEmitter = FactoryEmitterId.make("session:retry");
      const retryAttempt = FactoryAttemptId.make("attempt-retry");
      const leaseFence = yield* coordinator.registerAttempt({
        requestId,
        runId: FactoryRunId.make("run-1"),
        stepId: FactoryStepId.make("step:retry"),
        parentStepId: null,
        attemptId: retryAttempt,
        label: "Retry",
      });
      yield* coordinator.bindEmitter({ attemptId: retryAttempt, emitterId: retryEmitter });
      const shake = (overrides: Partial<FactoryEventInput>) =>
        coordinator.openEmitterEpoch(retryEmitter, (emitterEpoch) =>
          handshake(emitterEpoch, 0, {
            eventId: FactoryEventId.make(`retry-${emitterEpoch}-0`),
            emitterId: retryEmitter,
            stepId: FactoryStepId.make("step:retry"),
            ...overrides,
          }),
        );
      const rejected = yield* shake({});
      assert.isTrue(rejected.event.late);
      const retried = yield* shake({ attemptId: retryAttempt, leaseFence });
      assert.isFalse(retried.duplicate);
      assert.isFalse(retried.event.late);
      assert.strictEqual(retried.event.emitterEpoch, 2);
      // Concurrent openers each get their own epoch; neither sees the other's as a duplicate.
      const racing = yield* Effect.all([shake({}), shake({})], { concurrency: "unbounded" });
      assert.deepStrictEqual(
        racing.map(({ event, duplicate }) => [event.emitterEpoch, duplicate]).sort(),
        [
          [3, false],
          [4, false],
        ],
      );
    }),
  );

  it.effect("binds each attempt to the intent revision it started under", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const bindingRequest = FactoryRequestId.make("thread-binding");
      const stepId = FactoryStepId.make("step:thread-binding");
      const register = (id: string) =>
        coordinator.registerAttempt({
          requestId: bindingRequest,
          runId: FactoryRunId.make("run-binding"),
          stepId,
          parentStepId: null,
          attemptId: FactoryAttemptId.make(id),
          label: "Builder",
        });
      yield* register("attempt-binding-1");
      yield* coordinator.advanceIntentRevision({
        requestId: bindingRequest,
        expected: FactoryIntentRevision.make(0),
        commandId: "command-binding",
      });
      yield* register("attempt-binding-2");
      const first = yield* coordinator.attemptBinding(FactoryAttemptId.make("attempt-binding-1"));
      const second = yield* coordinator.attemptBinding(FactoryAttemptId.make("attempt-binding-2"));
      // The superseded attempt keeps its binding; currency is isCurrent's job.
      assert.deepStrictEqual(first, { requestId: bindingRequest, stepId, intentRevision: 0 });
      assert.deepStrictEqual(second, { requestId: bindingRequest, stepId, intentRevision: 1 });
      assert.strictEqual(
        yield* coordinator.attemptBinding(FactoryAttemptId.make("attempt-unknown")),
        null,
      );
    }),
  );

  it.effect("advances the intent revision only from the expected value", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const zero = FactoryIntentRevision.make(0);
      const advanced = yield* coordinator.advanceIntentRevision({
        requestId,
        expected: zero,
        commandId: "command-1",
      });
      assert.strictEqual(advanced, 1);
      const stale = yield* Effect.flip(
        coordinator.advanceIntentRevision({ requestId, expected: zero, commandId: "command-2" }),
      );
      assert.strictEqual(stale._tag, "FactoryStaleRevision");
      const event = yield* coordinator.appendEvent(input({ sourceSeq: 40 }));
      assert.strictEqual(event.event.intentRevision, 1);
      // A buffered event keeps the revision its producer worked under.
      const buffered = yield* coordinator.appendEvent(
        input({ sourceSeq: 41, intentRevision: zero }),
      );
      assert.strictEqual(buffered.event.intentRevision, 0);
    }),
  );
});

it.layer(layer)("FactoryCoordinator transactions", (it) => {
  it.effect("rolls an append back with its caller's transaction, leaving no gap", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const sql = yield* SqlClient.SqlClient;
      yield* coordinator.appendEvent(input({ sourceSeq: 1 }));
      const aborted = yield* Effect.exit(
        sql.withTransaction(
          coordinator
            .appendEvent(input({ sourceSeq: 2 }))
            .pipe(Effect.andThen(Effect.fail("caller failed after the append"))),
        ),
      );
      assert.isTrue(Exit.isFailure(aborted));
      const retried = yield* coordinator.appendEvent(input({ sourceSeq: 2 }));
      assert.isFalse(retried.duplicate);
      assert.strictEqual(retried.event.seq, 2);
    }),
  );
});

it.layer(layer)("FactoryCoordinator activity stream", (it) => {
  it.effect("replays after a recent cursor and snapshots an expired one", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      for (let sourceSeq = 1; sourceSeq <= FactoryCoordinator.FACTORY_REPLAY_MAX_EVENTS + 4;) {
        yield* coordinator.appendEvent(input({ sourceSeq: sourceSeq++ }));
      }
      const latest = FactoryCoordinator.FACTORY_REPLAY_MAX_EVENTS + 4;
      const recent = yield* coordinator
        .subscribeActivity({ requestId, afterSeq: latest - 2 })
        .pipe(Stream.take(1), Stream.runCollect);
      const [replayed] = recent;
      assert.strictEqual(replayed?.type, "events");
      assert.deepStrictEqual(
        replayed?.type === "events" ? replayed.events.map((event) => event.seq) : [],
        [latest - 1, latest],
      );

      const expired = yield* coordinator
        .subscribeActivity({ requestId, afterSeq: 1 })
        .pipe(Stream.take(1), Stream.runCollect);
      const [snapshot] = expired;
      assert.strictEqual(snapshot?.type, "snapshot");
      assert.strictEqual(snapshot?.type === "snapshot" ? snapshot.projection.cursor : 0, latest);
    }),
  );

  it.effect("refuses a subscription inside a caller's transaction", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const sql = yield* SqlClient.SqlClient;
      const error = yield* sql
        .withTransaction(
          coordinator.subscribeActivity({ requestId, afterSeq: 0 }).pipe(Stream.runCollect),
        )
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "FactoryCoordinatorError");
    }),
  );

  it.effect("delivers events committed after subscribing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
        const latest = (yield* coordinator.readProjection(requestId)).cursor;
        const fiber = yield* coordinator
          .subscribeActivity({ requestId, afterSeq: latest })
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));
        yield* coordinator.appendEvent(input({ sourceSeq: 9_000 }));
        const [item] = yield* Fiber.join(fiber);
        assert.strictEqual(item?.type === "events" ? item.events[0]?.seq : 0, latest + 1);
      }),
    ),
  );
});

it.layer(NodeServices.layer)("FactoryCoordinator restart", (it) => {
  it.effect("restarts after an interrupted write with no duplicate and no gap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-restart-" });
      const coordinatorAt = FactoryCoordinator.layer.pipe(
        Layer.provideMerge(Sqlite.layerFromPath(`${dir}/state.sqlite`)),
      );
      const withCoordinator = <A, E>(
        body: (
          coordinator: FactoryCoordinator.FactoryCoordinatorShape,
          sql: SqlClient.SqlClient,
        ) => Effect.Effect<A, E>,
      ) =>
        Effect.gen(function* () {
          const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
          const sql = yield* SqlClient.SqlClient;
          return yield* body(coordinator, sql);
        }).pipe(Effect.provide(coordinatorAt));

      yield* withCoordinator((coordinator, sql) =>
        Effect.gen(function* () {
          yield* coordinator.appendEvent(input({ sourceSeq: 1 }));
          // The process dies inside the write: the transaction never commits.
          yield* sql
            .withTransaction(
              coordinator
                .appendEvent(input({ sourceSeq: 2 }))
                .pipe(Effect.andThen(Effect.interrupt)),
            )
            .pipe(Effect.exit);
        }),
      );
      const events = yield* withCoordinator((coordinator) =>
        Effect.gen(function* () {
          yield* coordinator.appendEvent(input({ sourceSeq: 2 }));
          yield* coordinator.appendEvent(input({ sourceSeq: 2 }));
          yield* coordinator.appendEvent(input({ sourceSeq: 3 }));
          return yield* coordinator.readEvents({ requestId, afterSeq: 0 });
        }),
      );
      assert.deepStrictEqual(
        events.map((event) => [event.seq, event.sourceSeq]),
        [
          [1, 1],
          [2, 2],
          [3, 3],
        ],
      );
    }),
  );
});

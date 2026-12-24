import { assert, it } from "@effect/vitest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryAttemptId,
  FactoryEmitterEpoch,
  FactoryEmitterId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  FactoryStepId,
  FactoryTurnEpoch,
} from "@t3tools/contracts/factory";
import { SteeringAuthorId, SteeringEffectKey } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import * as OutboundDispatcher from "./OutboundDispatcher.ts";
import * as OutboundEffectSender from "./OutboundEffectSender.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as SteeringReceipts from "./SteeringReceipts.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const requestId = FactoryRequestId.make("request:1");
const stepId = FactoryStepId.make("step:build");
const attempt1 = FactoryAttemptId.make("attempt:1");
const effectKey = SteeringEffectKey.make("push:request:1:step:build:abc123");
const pm = SteeringAuthorId.make("pm:alice");

const request = (
  overrides: Partial<OutboundDispatcher.OutboundEffectRequest> = {},
): OutboundDispatcher.OutboundEffectRequest => ({
  effectKey,
  effectType: "git_push",
  requestId,
  stepId,
  attemptId: attempt1,
  fence: {
    leaseFence: FactoryLeaseFence.make(1),
    emitterId: FactoryEmitterId.make("runner:1"),
    emitterEpoch: FactoryEmitterEpoch.make(1),
    turnEpoch: FactoryTurnEpoch.make(1),
  },
  payload: '{"ref":"refs/heads/factory/step-build","head":"abc123"}',
  ...overrides,
});

type SendResult =
  | { readonly _tag: "Confirmed"; readonly remoteRef: string }
  | { readonly _tag: "Rejected" }
  | "error"
  | "hang";
type ReadbackResult =
  | { readonly _tag: "Sent"; readonly remoteRef: string }
  | { readonly _tag: "NotSent" }
  | { readonly _tag: "Unknown" };

interface FakeSender {
  capabilities: OutboundEffectSender.OutboundEffectCapabilities | null;
  sends: Array<SendResult>;
  readback: ReadbackResult;
  sent: number;
}

const fakeSender = (overrides: Partial<FakeSender> = {}): FakeSender => ({
  capabilities: null,
  sends: [{ _tag: "Confirmed", remoteRef: "abc123" }],
  readback: { _tag: "Unknown" },
  sent: 0,
  ...overrides,
});

const coordinatorState = (
  overrides: Partial<FakeSteeringCoordinator.FakeCoordinatorState> = {},
): FakeSteeringCoordinator.FakeCoordinatorState => ({
  step: { _tag: "Active", currentAttemptId: attempt1 },
  pm,
  attempt: { requestId, stepId, intentRevision: FactoryIntentRevision.make(0) },
  ...overrides,
});

const testLayer = (sender: FakeSender, state = coordinatorState()) =>
  Layer.mergeAll(
    OutboundDispatcher.layerWith({ sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS }),
    SteeringReceipts.layer,
  ).pipe(
    Layer.provideMerge(
      Layer.succeed(
        OutboundEffectSender.OutboundEffectSender,
        OutboundEffectSender.OutboundEffectSender.of({
          capabilities: () => sender.capabilities,
          send: () =>
            Effect.suspend(() => {
              const result = sender.sends[Math.min(sender.sent, sender.sends.length - 1)];
              sender.sent += 1;
              if (result === "hang") return Effect.never;
              if (result === "error" || result === undefined) {
                return Effect.fail(
                  new OutboundEffectSender.OutboundSendError({ operation: "send" }),
                );
              }
              return Effect.succeed(result);
            }),
          readback: () => Effect.sync(() => sender.readback),
        }),
      ),
    ),
    Layer.provideMerge(FactoryDrainControl.layer),
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer(state)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

const effectTypes = Effect.map(FakeSteeringCoordinator.events, (events) =>
  events.map((event) => event.type),
);

const effectState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly state: string;
    readonly claim: number;
    readonly outcome: string | null;
    readonly settled_by: string | null;
  }>`
    SELECT state, claim, outcome, settled_by FROM factory_steering_effects
    WHERE effect_key = ${effectKey}
  `;
  return row;
});

// A Send to the step commits a held hold in the receipt transaction.
const holdTheStep = Effect.flatMap(SteeringReceipts.SteeringReceipts, (receipts) =>
  receipts.receive({
    commandId: CommandId.make("command:hold"),
    author: pm,
    requestId,
    target: { stepId, seenAttemptId: attempt1 },
    expectedIntentRevision: FactoryIntentRevision.make(0),
    kind: "steer",
    content: "Not the old icon.",
  }),
);

// A material change recorded by steering: revision n affects the given steps.
const materialChange = (revision: number, affected: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const commandId = `command:material:${revision}`;
    yield* sql`
      INSERT INTO factory_steering_commands (
        command_id, payload_json, request_id, author, kind, step_id, seen_attempt_id,
        expected_intent_revision, received_at, delivery_state
      ) VALUES (
        ${commandId}, '{}', ${requestId}, 'pm:bob', 'scope_change', ${affected[0]}, 'attempt:1',
        ${revision - 1}, '1970-01-01T00:00:00.000Z', 'received'
      )
    `;
    yield* sql`
      INSERT INTO factory_steering_revisions (
        request_id, intent_revision, command_id, affected_step_ids_json, constraints_json,
        created_at
      ) VALUES (
        ${requestId}, ${revision}, ${commandId}, ${JSON.stringify(affected)}, '[]',
        '1970-01-01T00:00:00.000Z'
      )
    `;
    yield* sql`
      INSERT INTO fake_requests (request_id, revision) VALUES (${requestId}, ${revision})
      ON CONFLICT (request_id) DO UPDATE SET revision = excluded.revision
    `;
  });

it.effect("claims a key once and dispatches it to a confirmed effect", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    assert.deepStrictEqual(yield* dispatcher.claim(request()), { _tag: "Claimed" });
    assert.deepStrictEqual(yield* dispatcher.claim(request()), {
      _tag: "Duplicate",
      state: "claimed",
    });
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), {
      _tag: "Confirmed",
      remoteRef: "abc123",
    });
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), {
      _tag: "NotDispatchable",
      state: "confirmed",
    });
    assert.strictEqual(sender.sent, 1);
    assert.deepStrictEqual(yield* effectTypes, ["effect.claimed", "effect.confirmed"]);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("produces one claim and one send when two dispatchers race on a key", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    const claims = yield* Effect.all([dispatcher.claim(request()), dispatcher.claim(request())], {
      concurrency: "unbounded",
    });
    assert.deepStrictEqual(claims.map((outcome) => outcome._tag).sort(), ["Claimed", "Duplicate"]);
    const sends = yield* Effect.all(
      [dispatcher.dispatch(effectKey), dispatcher.dispatch(effectKey)],
      {
        concurrency: "unbounded",
      },
    );
    assert.deepStrictEqual(sends.map((outcome) => outcome._tag).sort(), [
      "Confirmed",
      "NotDispatchable",
    ]);
    assert.strictEqual(sender.sent, 1);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("refuses a claim while a hold is active on the step, and writes no claim", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* holdTheStep;
    assert.deepStrictEqual(yield* dispatcher.claim(request()), {
      _tag: "Refused",
      reason: "hold_active",
    });
    assert.isUndefined(yield* effectState);
    assert.strictEqual((yield* effectTypes).at(-1), "effect.blocked");
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("authorizes no stale publication when a hold and a claim race", () =>
  Effect.gen(function* () {
    for (let trial = 0; trial < 20; trial += 1) {
      const sender = fakeSender();
      const types = yield* Effect.gen(function* () {
        const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
        const racers = [
          holdTheStep.pipe(Effect.asVoid),
          dispatcher.claim(request()).pipe(Effect.asVoid),
        ];
        yield* Effect.all(trial % 2 === 0 ? racers : racers.reverse(), {
          concurrency: "unbounded",
        });
        return yield* effectTypes;
      }).pipe(Effect.provide(testLayer(sender)));
      // The claim transaction is the linearization point: a claim either committed before the
      // hold (previously authorized) or was refused after it.
      const hold = types.indexOf("steer.received");
      const claimed = types.indexOf("effect.claimed");
      const refused = types.indexOf("effect.blocked");
      assert.isTrue(
        (claimed !== -1 && claimed < hold && refused === -1) ||
          (refused !== -1 && hold < refused && claimed === -1),
        `trial ${trial}: ${types.join(", ")}`,
      );
    }
  }),
);

it.effect("refuses a claim built under an intent revision a later change made stale", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* materialChange(1, ["step:other"]);
    assert.deepStrictEqual(yield* dispatcher.claim(request()), { _tag: "Claimed" });
    yield* materialChange(2, [stepId]);
    assert.deepStrictEqual(
      yield* dispatcher.claim(request({ effectKey: SteeringEffectKey.make("push:second") })),
      { _tag: "Refused", reason: "stale_intent" },
    );
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("refuses a claim whose lease, emitter or turn is no longer current", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    assert.deepStrictEqual(yield* dispatcher.claim(request()), {
      _tag: "Refused",
      reason: "stale_fence",
    });
  }).pipe(Effect.provide(testLayer(sender, coordinatorState({ fenceCurrent: false }))));
});

it.effect("refuses a claim from an attempt that runs a different step", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    assert.deepStrictEqual(yield* dispatcher.claim(request()), {
      _tag: "Refused",
      reason: "attempt_mismatch",
    });
    assert.isUndefined(yield* effectState);
  }).pipe(
    Effect.provide(
      testLayer(
        sender,
        coordinatorState({
          attempt: {
            requestId,
            stepId: FactoryStepId.make("step:other"),
            intentRevision: FactoryIntentRevision.make(0),
          },
        }),
      ),
    ),
  );
});

it.effect("refuses a key already claimed for a different effect", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    assert.deepStrictEqual(yield* dispatcher.claim(request({ payload: '{"ref":"main"}' })), {
      _tag: "KeyConflict",
    });
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("does not send a claimed effect when a hold arrives before the send starts", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    yield* holdTheStep;
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), {
      _tag: "Refused",
      reason: "hold_active",
    });
    assert.strictEqual(sender.sent, 0);
    assert.deepStrictEqual(yield* effectState, {
      state: "reconciled",
      claim: 1,
      outcome: "not_sent",
      settled_by: "send_check",
    });
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("stops visibly on an ambiguous send and never retries it blindly", () => {
  const sender = fakeSender({ sends: ["error"] });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), { _tag: "Ambiguous" });
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), {
      _tag: "NotDispatchable",
      state: "ambiguous",
    });
    // No readback and no idempotency for this type: a person decides.
    assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), {
      _tag: "NeedsPerson",
      refusal: null,
    });
    assert.strictEqual(sender.sent, 1);
    assert.strictEqual((yield* effectState)?.state, "ambiguous");
    assert.deepStrictEqual(yield* effectTypes, ["effect.claimed", "effect.ambiguous"]);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("treats a send with no answer by the timeout as ambiguous", () => {
  const sender = fakeSender({ sends: ["hang"] });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    const fiber = yield* dispatcher.dispatch(effectKey).pipe(Effect.forkChild);
    yield* TestClock.adjust(OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS);
    assert.deepStrictEqual(yield* Fiber.join(fiber), { _tag: "Ambiguous" });
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("settles a definite remote rejection as reconciled, not sent", () => {
  const sender = fakeSender({ sends: [{ _tag: "Rejected" }] });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), { _tag: "Rejected" });
    assert.deepStrictEqual(yield* effectState, {
      state: "reconciled",
      claim: 1,
      outcome: "not_sent",
      settled_by: "remote_rejected",
    });
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect(
  "lets another project owner settle an ambiguous effect without changing the recipient",
  () => {
    const sender = fakeSender({ sends: ["error"] });
    const otherOwner = SteeringAuthorId.make("owner:second");
    const state = coordinatorState({ owner: SteeringAuthorId.make("owner:first"), otherOwner });
    return Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* dispatcher.claim(request());
      yield* dispatcher.dispatch(effectKey);
      assert.deepStrictEqual(
        yield* dispatcher.resolve({ effectKey, outcome: "sent", actor: otherOwner }),
        {
          resolved: true,
        },
      );
      assert.strictEqual((yield* effectState)?.settled_by, "person");
    }).pipe(Effect.provide(testLayer(sender, state)));
  },
);

it.effect("lets the request's PM settle an ambiguous effect, and no one else", () => {
  const sender = fakeSender({ sends: ["error"] });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    yield* dispatcher.dispatch(effectKey);
    const refused = yield* Effect.flip(
      dispatcher.resolve({
        effectKey,
        outcome: "sent",
        actor: SteeringAuthorId.make("pm:mallory"),
      }),
    );
    assert.strictEqual(
      refused._tag === "OutboundResolveRefused" && refused.reason,
      "not_permitted",
    );
    assert.deepStrictEqual(yield* dispatcher.resolve({ effectKey, outcome: "sent", actor: pm }), {
      resolved: true,
    });
    assert.deepStrictEqual(yield* dispatcher.resolve({ effectKey, outcome: "sent", actor: pm }), {
      resolved: false,
    });
    assert.deepStrictEqual(yield* effectState, {
      state: "reconciled",
      claim: 1,
      outcome: "sent",
      settled_by: "person",
    });
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("settles an ambiguous effect from a readback that shows it was sent", () => {
  const sender = fakeSender({
    sends: ["error"],
    capabilities: { idempotent: false, readback: true },
    readback: { _tag: "Sent", remoteRef: "abc123" },
  });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    yield* dispatcher.dispatch(effectKey);
    assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), {
      _tag: "Reconciled",
      outcome: "sent",
    });
    assert.strictEqual(sender.sent, 1);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("claims again after a readback shows nothing was sent, if the checks still pass", () => {
  const sender = fakeSender({
    sends: ["error", { _tag: "Confirmed", remoteRef: "abc123" }],
    capabilities: { idempotent: false, readback: true },
    readback: { _tag: "NotSent" },
  });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    yield* dispatcher.dispatch(effectKey);
    assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), { _tag: "Reclaimed" });
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), {
      _tag: "Confirmed",
      remoteRef: "abc123",
    });
    assert.strictEqual((yield* effectState)?.claim, 2);
    assert.deepStrictEqual(yield* effectTypes, [
      "effect.claimed",
      "effect.ambiguous",
      "effect.claimed",
      "effect.confirmed",
    ]);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("does not send again after a readback when a hold has arrived since", () => {
  const sender = fakeSender({
    sends: ["error"],
    capabilities: { idempotent: false, readback: true },
    readback: { _tag: "NotSent" },
  });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    yield* dispatcher.dispatch(effectKey);
    yield* holdTheStep;
    assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), {
      _tag: "Reconciled",
      outcome: "not_sent",
    });
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), {
      _tag: "NotDispatchable",
      state: "reconciled",
    });
    assert.strictEqual(sender.sent, 1);
    assert.deepStrictEqual((yield* effectTypes).slice(-2), ["effect.reconciled", "effect.blocked"]);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("resends an idempotent effect only while the checks pass", () =>
  Effect.gen(function* () {
    const passing = fakeSender({
      sends: ["error", { _tag: "Confirmed", remoteRef: "abc123" }],
      capabilities: { idempotent: true, readback: false },
    });
    yield* Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* dispatcher.claim(request());
      yield* dispatcher.dispatch(effectKey);
      assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), { _tag: "Reclaimed" });
      assert.strictEqual((yield* dispatcher.dispatch(effectKey))._tag, "Confirmed");
    }).pipe(Effect.provide(testLayer(passing)));

    const held = fakeSender({
      sends: ["error"],
      capabilities: { idempotent: true, readback: false },
    });
    yield* Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* dispatcher.claim(request());
      yield* dispatcher.dispatch(effectKey);
      yield* holdTheStep;
      assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), {
        _tag: "NeedsPerson",
        refusal: "hold_active",
      });
      assert.strictEqual((yield* effectState)?.state, "ambiguous");
      assert.strictEqual(held.sent, 1);
    }).pipe(Effect.provide(testLayer(held)));
  }),
);

it.effect("marks a send as ambiguous when its dispatch is interrupted mid-send", () => {
  const sender = fakeSender({ sends: ["hang"] });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    const fiber = yield* dispatcher.dispatch(effectKey).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(fiber);
    assert.strictEqual(sender.sent, 1);
    assert.strictEqual((yield* effectState)?.state, "ambiguous");
    assert.deepStrictEqual(yield* effectTypes, ["effect.claimed", "effect.ambiguous"]);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("marks a send as ambiguous when interrupted just after its marker commits", () => {
  const sender = fakeSender({ sends: ["hang"] });
  const gate = {
    armed: false,
    committed: Deferred.makeUnsafe<void>(),
    release: Deferred.makeUnsafe<void>(),
  };
  // The dispatcher's client pauses once, right after the next transaction commits.
  const pausingSql = Layer.effect(
    SqlClient.SqlClient,
    Effect.map(
      SqlClient.SqlClient,
      (real) =>
        new Proxy(real, {
          get: (target, property) =>
            property === "withTransaction"
              ? <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  real.withTransaction(effect).pipe(
                    Effect.tap(() => {
                      if (!gate.armed) return Effect.void;
                      gate.armed = false;
                      return Deferred.succeed(gate.committed, undefined).pipe(
                        Effect.andThen(Deferred.await(gate.release)),
                      );
                    }),
                  )
              : Reflect.get(target, property),
        }),
    ),
  );
  const layer = OutboundDispatcher.layerWith({
    sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
  }).pipe(Layer.provide(pausingSql), Layer.provideMerge(testLayer(sender)));
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    gate.armed = true;
    const fiber = yield* dispatcher.dispatch(effectKey).pipe(Effect.forkChild);
    yield* Deferred.await(gate.committed);
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber), {
      startImmediately: true,
    });
    yield* Deferred.succeed(gate.release, undefined);
    yield* Fiber.join(interrupting);
    assert.strictEqual((yield* effectState)?.state, "ambiguous");
  }).pipe(Effect.provide(layer));
});

it.effect("keeps an effect ambiguous when the remote rejects its idempotent resend", () => {
  const sender = fakeSender({
    sends: ["error", { _tag: "Rejected" }],
    capabilities: { idempotent: true, readback: false },
  });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    yield* dispatcher.dispatch(effectKey);
    assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), { _tag: "Reclaimed" });
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), { _tag: "Ambiguous" });
    assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), {
      _tag: "NeedsPerson",
      refusal: null,
    });
    assert.strictEqual(sender.sent, 2);
    assert.strictEqual((yield* effectState)?.state, "ambiguous");
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("keeps an idempotent resend ambiguous when a hold stops it before it starts", () => {
  const sender = fakeSender({
    sends: ["error"],
    capabilities: { idempotent: true, readback: false },
  });
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    yield* dispatcher.dispatch(effectKey);
    assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), { _tag: "Reclaimed" });
    yield* holdTheStep;
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), {
      _tag: "Refused",
      reason: "hold_active",
    });
    assert.strictEqual(sender.sent, 1);
    assert.strictEqual((yield* effectState)?.state, "ambiguous");
    assert.deepStrictEqual(yield* dispatcher.resolve({ effectKey, outcome: "sent", actor: pm }), {
      resolved: true,
    });
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("marks a send that a crash interrupted as ambiguous at startup", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    const sql = yield* SqlClient.SqlClient;
    yield* dispatcher.claim(request());
    yield* dispatcher.claim(request({ effectKey: SteeringEffectKey.make("push:never-sent") }));
    // The process died after the send-start marker committed.
    yield* sql`
      UPDATE factory_steering_effects SET send_started_at = '1970-01-01T00:00:00.000Z'
      WHERE effect_key = ${effectKey}
    `;
    assert.strictEqual(yield* dispatcher.markInterruptedAmbiguous(), 1);
    assert.strictEqual((yield* effectState)?.state, "ambiguous");
    assert.deepStrictEqual(yield* dispatcher.dispatch(SteeringEffectKey.make("push:never-sent")), {
      _tag: "Confirmed",
      remoteRef: "abc123",
    });
  }).pipe(Effect.provide(testLayer(sender)));
});

const setControl = (mode: "open" | "freeze") =>
  Effect.flatMap(FactoryDrainControl.FactoryDrainControl, (control) =>
    control.set({ mode, setBy: pm, role: "owner", reason: "drill" }),
  );

const keptKeys = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly effect_key: string }>`
    SELECT effect_key FROM factory_steering_frozen_effects ORDER BY seq
  `;
  return rows.map((row) => row.effect_key);
});

it.effect(
  "refuses a claim under freeze on the record, keeps it, and claims it after the lift",
  () => {
    const sender = fakeSender();
    const second = SteeringEffectKey.make("push:request:1:step:build:def456");
    return Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* setControl("freeze");
      assert.deepStrictEqual(yield* dispatcher.claim(request()), {
        _tag: "Refused",
        reason: "frozen",
      });
      yield* dispatcher.claim(request({ effectKey: second, payload: '{"head":"def456"}' }));
      assert.isUndefined(yield* effectState);
      assert.deepStrictEqual(yield* keptKeys, [effectKey, second]);
      assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), []);
      yield* setControl("open");
      assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), [
        { effectKey, outcome: { _tag: "Claimed" } },
        { effectKey: second, outcome: { _tag: "Claimed" } },
      ]);
      // Released claims stay listed until their dispatch begins.
      assert.deepStrictEqual(yield* keptKeys, [effectKey, second]);
      assert.strictEqual((yield* dispatcher.dispatch(effectKey))._tag, "Confirmed");
      assert.deepStrictEqual(yield* keptKeys, [second]);
      assert.deepStrictEqual(
        (yield* FakeSteeringCoordinator.events).filter((event) => event.type === "effect.blocked"),
        [
          { type: "effect.blocked", effectKey, reason: "frozen" },
          { type: "effect.blocked", effectKey: second, reason: "frozen" },
        ],
      );
    }).pipe(Effect.provide(testLayer(sender)));
  },
);

it.effect("refuses a kept key reused under freeze for a different effect", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* setControl("freeze");
    yield* dispatcher.claim(request());
    assert.deepStrictEqual(yield* dispatcher.claim(request({ payload: '{"head":"other"}' })), {
      _tag: "KeyConflict",
    });
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect(
  "checks a kept request again on lift: a hold that arrived under freeze refuses it",
  () => {
    const sender = fakeSender();
    return Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* setControl("freeze");
      yield* dispatcher.claim(request());
      yield* holdTheStep;
      yield* setControl("open");
      assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), [
        { effectKey, outcome: { _tag: "Refused", reason: "hold_active" } },
      ]);
      assert.deepStrictEqual(yield* keptKeys, []);
      assert.isUndefined(yield* effectState);
      assert.strictEqual(sender.sent, 0);
    }).pipe(Effect.provide(testLayer(sender)));
  },
);

it.effect("lets an effect claimed before the freeze complete under it", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* dispatcher.claim(request());
    yield* setControl("freeze");
    assert.deepStrictEqual(yield* dispatcher.dispatch(effectKey), {
      _tag: "Confirmed",
      remoteRef: "abc123",
    });
    assert.strictEqual((yield* effectState)?.state, "confirmed");
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("reconciles under freeze by readback only, and claims again only after the lift", () =>
  Effect.gen(function* () {
    const notSent = fakeSender({
      sends: ["error", { _tag: "Confirmed", remoteRef: "abc123" }],
      capabilities: { idempotent: true, readback: true },
      readback: { _tag: "NotSent" },
    });
    yield* Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* dispatcher.claim(request());
      yield* dispatcher.dispatch(effectKey);
      yield* setControl("freeze");
      assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), { _tag: "Frozen" });
      assert.deepStrictEqual(yield* effectState, {
        state: "ambiguous",
        claim: 1,
        outcome: null,
        settled_by: null,
      });
      yield* setControl("open");
      assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), { _tag: "Reclaimed" });
    }).pipe(Effect.provide(testLayer(notSent)));

    const idempotentOnly = fakeSender({
      sends: ["error"],
      capabilities: { idempotent: true, readback: false },
    });
    yield* Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* dispatcher.claim(request());
      yield* dispatcher.dispatch(effectKey);
      yield* setControl("freeze");
      assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), { _tag: "Frozen" });
      assert.strictEqual((yield* effectState)?.claim, 1);
    }).pipe(Effect.provide(testLayer(idempotentOnly)));

    const sent = fakeSender({
      sends: ["error"],
      capabilities: { idempotent: false, readback: true },
      readback: { _tag: "Sent", remoteRef: "abc123" },
    });
    yield* Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      yield* dispatcher.claim(request());
      yield* dispatcher.dispatch(effectKey);
      yield* setControl("freeze");
      assert.deepStrictEqual(yield* dispatcher.reconcile(effectKey), {
        _tag: "Reconciled",
        outcome: "sent",
      });
    }).pipe(Effect.provide(testLayer(sent)));
  }),
);

it.effect("offers a released claim again until it is dispatched, frozen again or not", () => {
  const sender = fakeSender();
  const second = SteeringEffectKey.make("push:request:1:step:build:def456");
  const claimed = { _tag: "Claimed" } as const;
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* setControl("freeze");
    yield* dispatcher.claim(request());
    yield* dispatcher.claim(request({ effectKey: second, payload: '{"head":"def456"}' }));
    yield* setControl("open");
    yield* dispatcher.releaseFrozen();
    // The caller stopped before dispatching either: the next release offers both again.
    assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), [
      { effectKey, outcome: claimed },
      { effectKey: second, outcome: claimed },
    ]);
    yield* dispatcher.dispatch(effectKey);
    yield* setControl("freeze");
    assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), [
      { effectKey: second, outcome: claimed },
    ]);
    assert.strictEqual((yield* dispatcher.dispatch(second))._tag, "Confirmed");
    assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), []);
    assert.deepStrictEqual(yield* keptKeys, []);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect("keeps a queued key for releaseFrozen when it is claimed again after the lift", () => {
  const sender = fakeSender();
  return Effect.gen(function* () {
    const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
    yield* setControl("freeze");
    yield* dispatcher.claim(request());
    yield* setControl("open");
    assert.deepStrictEqual(yield* dispatcher.claim(request({ payload: '{"head":"other"}' })), {
      _tag: "KeyConflict",
    });
    assert.deepStrictEqual(yield* dispatcher.claim(request()), {
      _tag: "Refused",
      reason: "frozen",
    });
    assert.isUndefined(yield* effectState);
    assert.deepStrictEqual(yield* dispatcher.releaseFrozen(), [
      { effectKey, outcome: { _tag: "Claimed" } },
    ]);
  }).pipe(Effect.provide(testLayer(sender)));
});

it.effect(
  "B2-10: persists readback_key on claim, records readback_confirmed_at on readback settle",
  () => {
    const sender = fakeSender({
      capabilities: { idempotent: false, readback: true },
      sends: ["error"],
      readback: { _tag: "Sent", remoteRef: "eas-build-999" },
    });
    return Effect.gen(function* () {
      const dispatcher = yield* OutboundDispatcher.OutboundDispatcher;
      const key = SteeringEffectKey.make("eas:request:1:step:build:abc123");
      assert.deepStrictEqual(
        yield* dispatcher.claim(
          request({
            effectKey: key,
            effectType: "build.eas_submit",
            readbackKey: "factory-effect-0123456789abcdef",
          }),
        ),
        { _tag: "Claimed" },
      );

      const before = Option.getOrThrow(yield* dispatcher.getEffect(key));
      assert.strictEqual(before.readbackKey, "factory-effect-0123456789abcdef");
      assert.isNull(before.readbackConfirmedAt);

      assert.deepStrictEqual(yield* dispatcher.dispatch(key), { _tag: "Ambiguous" });
      assert.isTrue(
        yield* dispatcher.recordReadbackKey({
          effectKey: key,
          readbackKey: "factory-effect-updated-key",
        }),
      );

      assert.deepStrictEqual(yield* dispatcher.reconcile(key), {
        _tag: "Reconciled",
        outcome: "sent",
      });

      const after = Option.getOrThrow(yield* dispatcher.getEffect(key));
      assert.strictEqual(after.state, "reconciled");
      assert.strictEqual(after.remoteRef, "eas-build-999");
      assert.strictEqual(after.readbackKey, "factory-effect-updated-key");
      assert.isNotNull(after.readbackConfirmedAt);
    }).pipe(Effect.provide(testLayer(sender)));
  },
);

it.effect("B2-9/B2-10: CompositeOutboundEffectSender routes per effectType via registry", () =>
  Effect.gen(function* () {
    const composite = new OutboundDispatcher.CompositeOutboundEffectSender();
    yield* composite.register({
      effectType: "preview.web",
      capabilities: { idempotent: true, readback: true },
      send: () => Effect.succeed({ _tag: "Confirmed", remoteRef: "https://preview.example/1" }),
      readback: () => Effect.succeed({ _tag: "Sent", remoteRef: "https://preview.example/1" }),
    });
    yield* composite.register({
      effectType: "build.eas_submit",
      capabilities: { idempotent: false, readback: true },
      send: () => Effect.succeed({ _tag: "Confirmed", remoteRef: "eas-build-1" }),
      readback: () => Effect.succeed({ _tag: "NotSent" }),
    });

    assert.deepStrictEqual(yield* composite.listEffectTypes(), ["build.eas_submit", "preview.web"]);
    assert.deepStrictEqual(composite.sender.capabilities("preview.web"), {
      idempotent: true,
      readback: true,
    });
    assert.isNull(composite.sender.capabilities("unknown.type"));

    const webRes = yield* composite.sender.send({
      effectKey,
      effectType: "preview.web",
      requestId,
      stepId,
      payload: "{}",
    });
    assert.deepStrictEqual(webRes, { _tag: "Confirmed", remoteRef: "https://preview.example/1" });

    const easReadback = yield* composite.sender.readback({
      effectKey,
      effectType: "build.eas_submit",
      requestId,
      stepId,
      payload: "{}",
    });
    assert.deepStrictEqual(easReadback, { _tag: "NotSent" });

    yield* composite.unregister("preview.web");
    assert.isTrue(Option.isNone(yield* composite.get("preview.web")));
    const unknownSend = yield* Effect.flip(
      composite.sender.send({
        effectKey,
        effectType: "preview.web",
        requestId,
        stepId,
        payload: "{}",
      }),
    );
    assert.strictEqual(unknownSend._tag, "OutboundSendError");

    // Verify compositeSenderRegistryLayer + compositeSenderLayer compose cleanly for Wave 2.
    const wiredLayer = OutboundDispatcher.compositeSenderLayer.pipe(
      Layer.provideMerge(
        OutboundDispatcher.compositeSenderRegistryLayer({
          initialHandlers: [
            {
              effectType: "preview.web",
              capabilities: { idempotent: true, readback: true },
              send: () => Effect.succeed({ _tag: "Confirmed", remoteRef: "wired-ref" }),
              readback: () => Effect.succeed({ _tag: "Sent", remoteRef: "wired-ref" }),
            },
          ],
        }),
      ),
    );
    const wired = yield* Effect.flatMap(OutboundEffectSender.OutboundEffectSender, (s) =>
      s.send({
        effectKey,
        effectType: "preview.web",
        requestId,
        stepId,
        payload: "{}",
      }),
    ).pipe(Effect.provide(wiredLayer));
    assert.deepStrictEqual(wired, { _tag: "Confirmed", remoteRef: "wired-ref" });
  }),
);

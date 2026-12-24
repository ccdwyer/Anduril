import { assert, it } from "@effect/vitest";
import { FactoryAttemptId, FactoryRequestId } from "@t3tools/contracts/factory";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import {
  AuditLogPort,
  AuditLogPortError,
  type AppendAuditEventInput,
} from "../ops/audit/AuditLogPort.ts";
import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";
import * as FakeSteeringCoordinator from "./testing/FakeSteeringCoordinator.ts";

const makeLayer = (state: FakeSteeringCoordinator.FakeCoordinatorState) =>
  FactoryDrainControl.layer.pipe(
    Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
    Layer.provideMerge(FakeSteeringCoordinator.layer(state)),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

const testLayer = makeLayer({ step: { _tag: "Unknown" } });

const admits = Effect.gen(function* () {
  const control = yield* FactoryDrainControl.FactoryDrainControl;
  return {
    mode: yield* control.mode,
    newRequest: yield* control.admitsNewRequest,
    newWork: yield* control.admitsNewWork,
  };
});

it.effect("is open until set, then drains and freezes as set", () =>
  Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    assert.deepStrictEqual(yield* admits, { mode: "open", newRequest: true, newWork: true });
    yield* control.set({
      mode: "drain",
      setBy: SteeringAuthorId.make("owner:test"),
      role: "owner",
      reason: "rollback drill",
    });
    assert.deepStrictEqual(yield* admits, { mode: "drain", newRequest: false, newWork: true });
    yield* control.set({
      mode: "freeze",
      setBy: SteeringAuthorId.make("owner:test"),
      role: "owner",
      reason: "rollback drill",
    });
    assert.deepStrictEqual(yield* admits, { mode: "freeze", newRequest: false, newWork: false });
    yield* control.set({
      mode: "open",
      setBy: SteeringAuthorId.make("owner:test"),
      role: "owner",
      reason: "drill over",
    });
    assert.deepStrictEqual(yield* admits, { mode: "open", newRequest: true, newWork: true });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps who changed the control and why, and records no repeat", () =>
  Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      yield* control.set({
        mode: "open",
        setBy: SteeringAuthorId.make("owner:test"),
        role: "owner",
        reason: "already open",
      }),
      { changed: false, previousMode: "open" },
    );
    yield* Effect.all(
      [
        control.set({
          mode: "drain",
          setBy: SteeringAuthorId.make("owner:a"),
          role: "owner",
          reason: "first",
        }),
        control.set({
          mode: "drain",
          setBy: SteeringAuthorId.make("owner:b"),
          role: "owner",
          reason: "second",
        }),
      ],
      { concurrency: "unbounded" },
    );
    assert.deepStrictEqual(
      yield* sql`
        SELECT mode, previous_mode, set_by, reason FROM factory_steering_control_changes
        ORDER BY seq
      `,
      [{ mode: "drain", previous_mode: "open", set_by: "owner:a", reason: "first" }],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("lets the lead tighten the control but only the owner loosen it", () =>
  Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    yield* control.set({
      mode: "freeze",
      setBy: SteeringAuthorId.make("lead:pilot"),
      role: "lead",
      reason: "bad push",
    });
    const refused = yield* control
      .set({
        mode: "drain",
        setBy: SteeringAuthorId.make("lead:pilot"),
        role: "lead",
        reason: "looks fine",
      })
      .pipe(Effect.flip);
    assert.strictEqual(refused._tag, "FactoryDrainControlRefused");
    assert.strictEqual(yield* control.mode, "freeze");
    yield* control.set({
      mode: "open",
      setBy: SteeringAuthorId.make("owner:test"),
      role: "owner",
      reason: "fixed",
    });
    assert.strictEqual(yield* control.mode, "open");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("tells active requests, and on lift also those whose attempt ended under freeze", () => {
  const requestA = FactoryRequestId.make("request:a");
  const requestB = FactoryRequestId.make("request:b");
  const attemptA = FactoryAttemptId.make("attempt:a");
  const attemptB = FactoryAttemptId.make("attempt:b");
  const state: FakeSteeringCoordinator.FakeCoordinatorState = {
    step: { _tag: "Active", currentAttemptId: attemptA },
    active: [
      { requestId: requestA, attemptId: attemptA },
      { requestId: requestB, attemptId: attemptB },
    ],
  };
  const owner = SteeringAuthorId.make("owner:test");
  return Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    const sql = yield* SqlClient.SqlClient;
    yield* control.set({ mode: "freeze", setBy: owner, role: "owner", reason: "bad push" });
    // Request B's attempt ends under freeze; only A is active at lift.
    state.active = [{ requestId: requestA, attemptId: attemptA }];
    yield* control.set({ mode: "open", setBy: owner, role: "owner", reason: "fixed" });
    // After a lift nothing is left to correct: an inactive request hears of no later change.
    state.active = [];
    yield* control.set({ mode: "drain", setBy: owner, role: "owner", reason: "wind down" });
    const rows = yield* sql<{ readonly request_id: string; readonly payload_json: string }>`
      SELECT request_id, payload_json FROM fake_events ORDER BY rowid
    `;
    assert.deepStrictEqual(
      rows.map((row) => {
        const payload = JSON.parse(row.payload_json);
        return [row.request_id, payload.type, payload.previousMode, payload.mode];
      }),
      [
        [requestA, "control.changed", "open", "freeze"],
        [requestB, "control.changed", "open", "freeze"],
        [requestA, "control.changed", "freeze", "open"],
        [requestB, "control.changed", "freeze", "open"],
      ],
    );
  }).pipe(Effect.provide(makeLayer(state)));
});

it.effect("an unknown persisted mode cannot admit work or complete a pending lift", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    yield* sql`INSERT INTO factory_steering_control_changes
      (mode, previous_mode, set_by, role, set_at, reason)
      VALUES ('open','freeze','owner','owner','0','resume'), ('unknown','open','owner','owner','1','future mode')`;
    assert.deepEqual(yield* admits, { mode: "freeze", newRequest: false, newWork: false });
    assert.isNull(yield* control.pendingLift);
    assert.isFalse(yield* control.markLifted(1));
    const refused = yield* Effect.flip(
      control.set({
        mode: "drain",
        role: "lead",
        setBy: SteeringAuthorId.make("lead"),
        reason: "resume",
      }),
    );
    assert.equal(refused._tag, "FactoryDrainControlRefused");
  }).pipe(Effect.provide(testLayer)),
);

const auditPort = (rows: AppendAuditEventInput[], fail = false) =>
  AuditLogPort.of({
    append: (event) =>
      fail
        ? Effect.fail(new AuditLogPortError({ reason: "store", message: "audit store down" }))
        : Effect.sync(() => {
            rows.push(event);
            return { ...event, seq: rows.length, createdAtMs: 0 } as never;
          }),
    query: () => Effect.succeed([]),
    verifyHashChain: () =>
      Effect.succeed({ valid: true, checkedCount: 0, brokenAtSeq: null, reason: null }),
  });

it.effect("audits each control change with the change, and keeps no change it cannot audit", () =>
  Effect.gen(function* () {
    const control = yield* FactoryDrainControl.FactoryDrainControl;
    const sql = yield* SqlClient.SqlClient;
    const rows: AppendAuditEventInput[] = [];
    const set = (mode: "open" | "drain" | "freeze", reason: string) =>
      control.set({ mode, setBy: SteeringAuthorId.make("owner:a"), role: "owner", reason });
    yield* set("drain", "bad deploy").pipe(Effect.provideService(AuditLogPort, auditPort(rows)));
    yield* set("drain", "again").pipe(Effect.provideService(AuditLogPort, auditPort(rows)));
    assert.lengthOf(rows, 1);
    const { actorId, projectId, category, entityId } = rows[0]!;
    assert.deepStrictEqual(
      { actorId, projectId, category, entityId },
      { actorId: "owner:a", projectId: null, category: "command", entityId: "factory-control" },
    );
    assert.include(rows[0]!.summary, "drain");
    assert.match(rows[0]!.payloadSha256, /^[0-9a-f]{64}$/);

    const failed = yield* set("freeze", "audit down").pipe(
      Effect.provideService(AuditLogPort, auditPort(rows, true)),
      Effect.flip,
    );
    assert.strictEqual(failed._tag, "FactoryDrainControlError");
    assert.strictEqual(yield* control.mode, "drain");
    const changes = yield* sql<{ readonly mode: string }>`
      SELECT mode FROM factory_steering_control_changes ORDER BY seq
    `;
    assert.deepStrictEqual(
      changes.map((row) => row.mode),
      ["drain"],
    );
  }).pipe(Effect.provide(testLayer)),
);

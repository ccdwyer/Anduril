import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";
import { runFactorySteeringMigrations } from "./SteeringMigrations.ts";

const testLayer = FactoryDrainControl.layer.pipe(
  Layer.provideMerge(Layer.effectDiscard(runFactorySteeringMigrations())),
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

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
      setBy: "owner:test",
      role: "owner",
      reason: "rollback drill",
    });
    assert.deepStrictEqual(yield* admits, { mode: "drain", newRequest: false, newWork: true });
    yield* control.set({
      mode: "freeze",
      setBy: "owner:test",
      role: "owner",
      reason: "rollback drill",
    });
    assert.deepStrictEqual(yield* admits, { mode: "freeze", newRequest: false, newWork: false });
    yield* control.set({ mode: "open", setBy: "owner:test", role: "owner", reason: "drill over" });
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
        setBy: "owner:test",
        role: "owner",
        reason: "already open",
      }),
      { changed: false },
    );
    yield* Effect.all(
      [
        control.set({ mode: "drain", setBy: "owner:a", role: "owner", reason: "first" }),
        control.set({ mode: "drain", setBy: "owner:b", role: "owner", reason: "second" }),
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
    yield* control.set({ mode: "freeze", setBy: "lead:pilot", role: "lead", reason: "bad push" });
    const refused = yield* control
      .set({ mode: "drain", setBy: "lead:pilot", role: "lead", reason: "looks fine" })
      .pipe(Effect.flip);
    assert.strictEqual(refused._tag, "FactoryDrainControlRefused");
    assert.strictEqual(yield* control.mode, "freeze");
    yield* control.set({ mode: "open", setBy: "owner:test", role: "owner", reason: "fixed" });
    assert.strictEqual(yield* control.mode, "open");
  }).pipe(Effect.provide(testLayer)),
);

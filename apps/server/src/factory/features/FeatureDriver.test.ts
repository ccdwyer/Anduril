import { assert, it } from "@effect/vitest";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as Stream from "effect/Stream";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { saveFeatureProgress } from "./FeatureRuntime.ts";
import { orderedTickets } from "./FeatureAdmission.ts";
import { driveFeatures, FEATURE_DRIVER_INTERVAL_MS } from "./FeatureDriver.ts";
import { FeatureSchedulerError } from "./FeatureScheduler.ts";

it.effect("re-checks waiting children on every tick, and a failed tick does not stop it", () =>
  Effect.gen(function* () {
    let calls = 0;
    const reconcile = () =>
      Effect.suspend(() => {
        calls += 1;
        return calls === 2
          ? Effect.fail(new FeatureSchedulerError({ reason: "store", message: "locked" }))
          : Effect.succeed([]);
      });
    const fiber = yield* Effect.forkChild(driveFeatures({ reconcile, commits: Stream.empty }));
    yield* Effect.yieldNow;
    assert.strictEqual(calls, 1);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    assert.strictEqual(calls, 2);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
    assert.strictEqual(calls, 4);
    yield* Fiber.interrupt(fiber);
  }),
);

it.effect(
  "orders shared paths after their previous owner while keeping independent tickets ready",
  () =>
    Effect.gen(function* () {
      const tickets = yield* orderedTickets(
        [
          { id: "B", title: "Second", dependsOn: ["A"], paths: ["screen"] },
          { id: "A", title: "First", paths: ["screen"] },
          { id: "C", title: "Independent", paths: ["other"] },
          { id: "D", title: "Also edits the screen", paths: ["screen"] },
        ],
        ["A", "B", "C", "D"],
      );
      assert.deepStrictEqual(
        tickets.map((t) => [t.id, t.dependsOn]),
        [
          ["A", []],
          ["C", []],
          ["D", ["A"]],
          ["B", ["A", "D"]],
        ],
      );
    }),
);

it.effect("builds unknown paths on earlier changes and recognizes aliases", () =>
  Effect.gen(function* () {
    const ordered = yield* orderedTickets(
      [
        { id: "A", title: "First", paths: ["./src/../web\\page"] },
        { id: "B", title: "Second", paths: ["web//page"] },
        { id: "C", title: "Third", paths: ["assets/icon"] },
        { id: "D", title: "Fourth" },
        { id: "E", title: "Last", paths: ["other"] },
      ],
      ["A", "B", "C", "D", "E"],
    );
    assert.deepStrictEqual(ordered[1]?.sharedWith, ["A"]);
    assert.deepStrictEqual(ordered[2]?.dependsOn, []);
    assert.deepStrictEqual(ordered[3]?.dependsOn, ["A", "B", "C"]);
    assert.deepStrictEqual(ordered[4]?.dependsOn, ["D"]);
    assert.isTrue(
      yield* Effect.isFailure(
        orderedTickets(
          [
            { id: "A", title: "A" },
            { id: "B", title: "B", dependsOn: ["A"] },
          ],
          ["B"],
        ),
      ),
    );
  }),
);

it.effect("notifies the parent only when its current ticket progress changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO factory_feature_runs
      (feature_id,project_id,request_id,plan_json,active_run_id,generation,base_sha,selected)
      VALUES ('feature','project','parent','[]','run',2,'base',2)`;
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    const seen = yield* coordinator.subscribeCommits.pipe(
      Stream.takeWhile((id) => id !== "end"),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    );
    const run = { feature_id: "feature", active_run_id: "run", generation: 2 };
    const save = (json: string, initial = false, generation = 2) =>
      saveFeatureProgress({ ...run, generation }, json, initial);
    yield* save('[{"state":"queued"}]', true);
    yield* save('[{"state":"building"}]');
    yield* save('[{"state":"queued"}]', true);
    yield* save('[{"state":"building"}]');
    yield* save('[{"state":"verified"}]', false, 1);
    yield* coordinator.notifyStatusChange(FactoryRequestId.make("end"));
    assert.deepStrictEqual(yield* Fiber.join(seen), ["parent", "parent"]);
  }).pipe(Effect.provide(FactoryCoordinator.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect(
  "coalesces ticket commits before the next sweep and keeps sweeping after a failed wake",
  () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const calls: Array<ReadonlyArray<string> | undefined> = [];
      const reconcile = (ids?: ReadonlyArray<string>) =>
        Effect.suspend(() => {
          calls.push(ids);
          return calls.length === 2 ? Effect.fail("locked") : Effect.void;
        });
      const fiber = yield* Effect.forkChild(
        driveFeatures({ reconcile, commits: coordinator.subscribeCommits }),
      );
      yield* TestClock.adjust(0);
      const notify = (id: string) => coordinator.notifyStatusChange(FactoryRequestId.make(id));
      yield* notify("parent");
      yield* notify("freq:a");
      yield* notify("freq:a");
      yield* notify("freq:b");
      yield* TestClock.adjust(500);
      assert.deepStrictEqual(calls, [undefined, ["freq:a", "freq:b"]]);
      yield* notify("freq:c");
      yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS);
      assert.deepStrictEqual(calls, [undefined, ["freq:a", "freq:b"], ["freq:c"], undefined]);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(FactoryCoordinator.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

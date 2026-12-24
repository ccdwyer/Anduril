import { assert, it } from "@effect/vitest";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import { FactoryAuthoringError } from "@t3tools/contracts/factoryAuthoring";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { factoryActivityViewAt } from "@t3tools/shared/factoryActivity";

import { runMigrations } from "../../persistence/Migrations.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { LOCAL_COORDINATOR_WORKER_ID } from "../execution/LocalCoordinatorWorker.ts";
import { runFleetMigrations } from "../fleet/registry/FleetMigrations.ts";
import type { StepHandler } from "../interpreter/ControlFlowExecutor.ts";
import { runFactoryConcurrencyMigrations } from "./ConcurrencyMigrations.ts";
import {
  ConcurrencyGate,
  ConcurrencyWaitEvents,
  layer as gateLayer,
  layerCoordinatorWaitEvents,
  layerFromEnvWhen,
  requestsWaitingOn,
  SLOT_ADMISSION_TTL_MS,
  SLOT_WAITER_STALE_MS,
  type ConcurrencyWaitEvent,
  type GateOutcome,
} from "./ConcurrencyGate.ts";

const recorder = () => {
  const events: Array<ConcurrencyWaitEvent> = [];
  const layer = Layer.succeed(
    ConcurrencyWaitEvents,
    ConcurrencyWaitEvents.of({ emit: (event) => Effect.sync(() => void events.push(event)) }),
  );
  return { events, layer };
};

const withGate = <A, E>(
  body: Effect.Effect<A, E, ConcurrencyGate | SqlClient.SqlClient>,
  options: { readonly events?: ReturnType<typeof recorder> } = {},
) => {
  const disk = NodeSqliteClient.layer({ filename: ":memory:" });
  const events = options.events ?? recorder();
  return Effect.gen(function* () {
    yield* runFactoryExecutionMigrations();
    yield* runFleetMigrations();
    yield* runFactoryConcurrencyMigrations();
    return yield* body;
  }).pipe(
    Effect.provide(
      Layer.merge(gateLayer.pipe(Layer.provide(Layer.merge(disk, events.layer))), disk),
    ),
  );
};

const addRequest = Effect.fn("test.addRequest")(function* (input: {
  readonly requestId: string;
  readonly projectId?: string;
  readonly requester?: string;
  readonly status?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO factory_execution_correlations (
      correlation_id, project_id, request_id, pm_actor_id, interpreted_run_id, status,
      created_at_ms, updated_at_ms
    ) VALUES (
      ${`corr-${input.requestId}`}, ${input.projectId ?? "project-a"}, ${input.requestId},
      ${input.requester ?? "pm-1"}, ${`run-${input.requestId}`}, ${input.status ?? "running"}, 1, 1
    )
  `;
});

const setStatus = Effect.fn("test.setStatus")(function* (requestId: string, status: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE factory_execution_correlations SET status = ${status} WHERE request_id = ${requestId}`;
});

const addManifest = Effect.fn("test.addManifest")(function* (
  requestId: string,
  changedPaths: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO factory_candidate_manifests ${sql.insert({
      candidate_id: `cand-${requestId}`,
      correlation_id: `corr-${requestId}`,
      project_id: "project-a",
      request_id: requestId,
      run_id: `run-${requestId}`,
      step_id: "build",
      attempt_id: `run-${requestId}:build`,
      worker_id: LOCAL_COORDINATOR_WORKER_ID,
      lease_id: "lease",
      lease_fence: 1,
      base_sha: "a".repeat(40),
      head_sha: "b".repeat(40),
      branch_name: `factory/${requestId}`,
      workspace_path: "/tmp/ws",
      build_id: "build-1",
      build_digest: "c".repeat(64),
      changed_paths_json: JSON.stringify(changedPaths),
      status: "candidate",
      created_at_ms: 1,
    })}
  `;
});

const addLease = Effect.fn("test.addLease")(function* (input: {
  readonly requestId: string;
  readonly projectId: string;
  readonly stepId?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const stepId = input.stepId ?? "build";
  yield* sql`
    INSERT OR IGNORE INTO factory_fleet_workers ${sql.insert({
      worker_id: LOCAL_COORDINATOR_WORKER_ID,
      host_name: "local",
      os: "macos",
      labels_json: "{}",
      capabilities_json: "[]",
      isolation_mode: "os_user_and_exclusive_slot",
      interactive_slots_total: 1,
      headless_slots_total: 2,
      status: "active",
      enrolled_at_ms: 1,
      last_check_in_at_ms: 1,
    })}
  `;
  yield* sql`
    INSERT INTO factory_fleet_leases ${sql.insert({
      lease_id: `lease-${input.requestId}-${stepId}`,
      worker_id: LOCAL_COORDINATOR_WORKER_ID,
      project_id: input.projectId,
      request_id: input.requestId,
      run_id: `run-${input.requestId}`,
      step_id: stepId,
      attempt_id: `run-${input.requestId}:${stepId}`,
      slot_id: `slot:local:${input.requestId}:${stepId}`,
      pool_kind: "headless",
      fence_token: 1,
      emitter_id: "emitter",
      emitter_epoch: 1,
      acquired_at_ms: 1,
      expires_at_ms: 10_000_000,
      active: 1,
    })}
  `;
});

const gate = (requestId: string, options: { stepId?: string; nowMs?: number } = {}) =>
  Effect.flatMap(ConcurrencyGate, (service) =>
    service.gateStep({
      runId: FactoryRunId.make(`run-${requestId}`),
      stepId: options.stepId ?? "build",
      poolKind: "headless",
      nowMs: options.nowMs ?? 1_000,
    }),
  );

const declare = (requestId: string, paths: ReadonlyArray<string>) =>
  Effect.flatMap(ConcurrencyGate, (service) => service.declarePaths({ requestId, paths }));

const tag = (outcome: GateOutcome) => (outcome._tag === "Hold" ? outcome.reason : "Proceed");

it.effect("overlapping writers serialize and disjoint work proceeds", () =>
  withGate(
    Effect.gen(function* () {
      for (const id of ["r1", "r2", "r3"]) yield* addRequest({ requestId: id });
      yield* declare("r1", ["src/components"]);
      yield* declare("r2", ["src/components/Button.tsx"]);
      yield* declare("r3", ["docs/guide.md"]);

      assert.strictEqual(tag(yield* gate("r1")), "Proceed");
      const held = yield* gate("r2");
      assert.strictEqual(held._tag, "Hold");
      if (held._tag !== "Hold") return;
      assert.strictEqual(held.waitClass, "path_overlap");
      assert.strictEqual(
        held.reason,
        "Waiting for request r1, which is running and also changes src/components.",
      );
      assert.strictEqual(tag(yield* gate("r3")), "Proceed");

      // r1 is still open until its change lands or stops, even between steps.
      assert.strictEqual(tag(yield* gate("r1", { stepId: "review" })), "Proceed");
      assert.strictEqual((yield* gate("r2"))._tag, "Hold");

      yield* setStatus("r1", "merged");
      assert.strictEqual(tag(yield* gate("r2")), "Proceed");
    }),
  ),
);

it.effect("a queue of three on one file is served oldest first, whatever order they poll in", () =>
  withGate(
    Effect.gen(function* () {
      for (const id of ["first", "second", "third"]) yield* addRequest({ requestId: id });
      for (const id of ["first", "second", "third"]) yield* declare(id, ["src/a.ts"]);
      assert.strictEqual(tag(yield* gate("first")), "Proceed");
      assert.strictEqual((yield* gate("second"))._tag, "Hold");
      assert.strictEqual((yield* gate("third"))._tag, "Hold");

      yield* setStatus("first", "cancelled");
      // `third` asks first, but `second` queued before it and overlaps.
      assert.strictEqual(
        tag(yield* gate("third")),
        "Waiting for request second, which was queued earlier and also changes src/a.ts.",
      );
      assert.strictEqual(tag(yield* gate("second")), "Proceed");
      assert.strictEqual(
        tag(yield* gate("third")),
        "Waiting for request second, which is running and also changes src/a.ts.",
      );
      yield* setStatus("second", "failed");
      assert.strictEqual(tag(yield* gate("third")), "Proceed");
    }),
  ),
);

// Mirrors C2Runtime's restart after a failure or a settle/reopen: same request, new run, running.
const restart = Effect.fn("test.restart")(function* (requestId: string, generation: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE factory_execution_correlations
    SET status = 'running', interpreted_run_id = ${`run-${requestId}#restart-${generation}`},
        outer_run_id = ${`outer-${requestId}#restart-${generation}`}
    WHERE request_id = ${requestId}
  `;
});

const gateRun = (runId: string, options: { stepId?: string; nowMs?: number } = {}) =>
  Effect.flatMap(ConcurrencyGate, (service) =>
    service.gateStep({
      runId: FactoryRunId.make(runId),
      stepId: options.stepId ?? "build",
      poolKind: "headless",
      nowMs: options.nowMs ?? 1_000,
    }),
  );

it.effect("a restarted or reopened request re-enters admission behind the current waiters", () =>
  withGate(
    Effect.gen(function* () {
      for (const id of ["r1", "r2", "r3"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2", "r3"]) yield* declare(id, ["src/a.ts"]);
      assert.strictEqual(tag(yield* gate("r1")), "Proceed");
      yield* setStatus("r1", "failed");
      assert.strictEqual(tag(yield* gate("r2")), "Proceed");
      assert.strictEqual((yield* gate("r3"))._tag, "Hold");

      // r1 starts again while r2 runs and r3 waits: it may not run beside r2 or jump ahead of r3.
      yield* restart("r1", 1);
      assert.strictEqual(
        tag(yield* gateRun("run-r1#restart-1", { nowMs: 2_000 })),
        "Waiting for request r2, which is running and also changes src/a.ts.",
      );
      yield* setStatus("r2", "merged");
      assert.strictEqual(
        tag(yield* gateRun("run-r1#restart-1", { nowMs: 3_000 })),
        "Waiting for request r3, which was queued earlier and also changes src/a.ts.",
      );
      assert.strictEqual(tag(yield* gate("r3", { nowMs: 3_100 })), "Proceed");
      yield* setStatus("r3", "cancelled");
      assert.strictEqual(tag(yield* gateRun("run-r1#restart-1", { nowMs: 4_000 })), "Proceed");
    }),
  ),
);

it.effect("a step of a request that already finished holds nothing and is never admitted", () =>
  withGate(
    Effect.gen(function* () {
      for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      yield* setStatus("r1", "cancelled");
      assert.strictEqual(tag(yield* gate("r1", { stepId: "cleanup" })), "Proceed");
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly state: string; readonly admitted: number | null }>`
        SELECT state, admitted_at_ms AS admitted FROM factory_concurrency_requests
        WHERE request_id = 'r1'
      `;
      assert.deepStrictEqual(rows, [{ state: "released", admitted: null }]);
      assert.strictEqual(tag(yield* gate("r2")), "Proceed");
    }),
  ),
);

it.effect("counts observed changes, and holds a request whose files are unknown", () =>
  withGate(
    Effect.gen(function* () {
      for (const id of ["r1", "r2", "r3"]) yield* addRequest({ requestId: id });
      yield* addManifest("r1", ["src/a.ts"]);
      assert.strictEqual(tag(yield* gate("r1")), "Proceed");
      yield* declare("r2", ["docs/x.md"]);
      assert.strictEqual(tag(yield* gate("r2")), "Proceed");
      assert.strictEqual(
        tag(yield* gate("r3")),
        "Waiting for request r1, which is running. This request has not said which files it changes.",
      );
    }),
  ),
);

it.effect("never holds work in another project", () =>
  withGate(
    Effect.gen(function* () {
      yield* addRequest({ requestId: "a1", projectId: "project-a" });
      yield* addRequest({ requestId: "b1", projectId: "project-b" });
      assert.strictEqual(tag(yield* gate("a1")), "Proceed");
      assert.strictEqual(tag(yield* gate("b1")), "Proceed");
    }),
  ),
);

it.effect("one project cannot keep every local slot from another project's waiting work", () =>
  withGate(
    Effect.gen(function* () {
      for (const id of ["a1", "a2", "a3"]) {
        yield* addRequest({ requestId: id, projectId: "project-a" });
        yield* declare(id, [`src/${id}.ts`]);
      }
      yield* addRequest({ requestId: "b1", projectId: "project-b" });
      yield* declare("b1", ["src/b1.ts"]);
      // The local worker has 2 headless slots, both leased by project A.
      yield* addLease({ requestId: "a1", projectId: "project-a" });
      yield* addLease({ requestId: "a2", projectId: "project-a" });

      const aHeld = yield* gate("a3");
      assert.strictEqual(aHeld._tag === "Hold" && aHeld.waitClass, "scheduler_slot");
      assert.strictEqual(
        tag(aHeld),
        "Waiting for a free slot. All 2 are in use, 2 of them by this project.",
      );
      assert.strictEqual(
        tag(yield* gate("b1", { nowMs: 2_000 })),
        "Waiting for a free slot. All 2 are in use.",
      );

      // A slot frees. Project A's waiter is older, but project B has none running.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_fleet_leases SET active = 0, released_at_ms = 3 WHERE request_id = 'a1'`;
      assert.strictEqual((yield* gate("a3", { nowMs: 3_000 }))._tag, "Hold");
      assert.strictEqual(tag(yield* gate("b1", { nowMs: 3_000 })), "Proceed");
    }),
  ),
);

it.effect(
  "a step admitted to a slot keeps it until its lease appears, so others cannot overbook",
  () =>
    withGate(
      Effect.gen(function* () {
        for (const [id, projectId] of [
          ["a1", "project-a"],
          ["b1", "project-b"],
          ["c1", "project-c"],
        ] as const) {
          yield* addRequest({ requestId: id, projectId });
          yield* declare(id, [`src/${id}.ts`]);
        }
        yield* addLease({ requestId: "a1", projectId: "project-a" });
        assert.strictEqual(tag(yield* gate("b1")), "Proceed");
        // b1 has not leased its slot yet; the last of the 2 slots is still taken.
        assert.strictEqual(
          tag(yield* gate("c1", { nowMs: 1_100 })),
          "Waiting for a free slot. All 2 are in use.",
        );
        yield* addLease({ requestId: "b1", projectId: "project-b" });
        assert.strictEqual((yield* gate("c1", { nowMs: 1_200 }))._tag, "Hold");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE factory_fleet_leases SET active = 0, released_at_ms = 3 WHERE request_id = 'a1'`;
        assert.strictEqual(tag(yield* gate("c1", { nowMs: 1_300 })), "Proceed");
      }),
    ),
);

it.effect(
  "an admitted claimant keeps its slot against a less-loaded project until it leases or times out",
  () =>
    withGate(
      Effect.gen(function* () {
        for (const [id, projectId] of [
          ["a1", "project-a"],
          ["a2", "project-a"],
          ["b1", "project-b"],
        ] as const) {
          yield* addRequest({ requestId: id, projectId });
          yield* declare(id, [`src/${id}.ts`]);
        }
        // Project A already runs a1, so project B is less loaded when it arrives.
        yield* addLease({ requestId: "a1", projectId: "project-a" });
        assert.strictEqual(tag(yield* gate("a2", { nowMs: 1_000 })), "Proceed");
        assert.strictEqual(
          tag(yield* gate("b1", { nowMs: 1_100 })),
          "Waiting for a free slot. All 2 are in use.",
        );
        // a2 asks again before leasing and still has its slot.
        assert.strictEqual(tag(yield* gate("a2", { nowMs: 1_200 })), "Proceed");

        // a2 never leases: past the bound its slot goes back, and a2 queues again behind b1.
        const late = 1_000 + SLOT_ADMISSION_TTL_MS + 1;
        assert.strictEqual(tag(yield* gate("b1", { nowMs: late })), "Proceed");
        assert.strictEqual(
          tag(yield* gate("a2", { nowMs: late + 1 })),
          "Waiting for a free slot. All 2 are in use, 1 of them by this project.",
        );
      }),
    ),
);

it.effect("a slot waiter that stops asking gives up its place", () =>
  withGate(
    Effect.gen(function* () {
      for (const [id, projectId] of [
        ["a1", "project-a"],
        ["a2", "project-a"],
        ["b1", "project-b"],
        ["c1", "project-c"],
      ] as const) {
        yield* addRequest({ requestId: id, projectId });
        yield* declare(id, [`src/${id}.ts`]);
      }
      yield* addLease({ requestId: "a1", projectId: "project-a" });
      yield* addLease({ requestId: "a2", projectId: "project-a" });
      assert.strictEqual((yield* gate("b1", { nowMs: 1_000 }))._tag, "Hold");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_fleet_leases SET active = 0, released_at_ms = 3 WHERE request_id = 'a1'`;
      const later = 1_000 + SLOT_WAITER_STALE_MS + 1;
      assert.strictEqual(tag(yield* gate("c1", { nowMs: later })), "Proceed");
    }),
  ),
);

it.effect("tells the board what it waits for by name, and closes the wait when it starts", () => {
  const events = recorder();
  return withGate(
    Effect.gen(function* () {
      for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      yield* gate("r1");
      yield* gate("r2");
      yield* gate("r2", { nowMs: 1_500 });
      yield* setStatus("r1", "merged");
      yield* gate("r2", { nowMs: 2_000 });
      assert.deepStrictEqual(
        events.events.map((event) => [
          event.kind,
          event.requestId,
          event.waitClass,
          event.unblocker,
        ]),
        [
          ["wait_opened", "r2", "path_overlap", "request r1 (also changes src/a.ts)"],
          ["wait_closed", "r2", "path_overlap", null],
        ],
      );
    }),
    { events },
  );
});

const waitLog = (events: ReadonlyArray<ConcurrencyWaitEvent>) =>
  events.map((event) =>
    event.kind === "wait_opened"
      ? [event.kind, event.requestId, event.waitClass, event.unblocker]
      : [event.kind, event.requestId, event.waitClass, event.outcome ?? "completed"],
  );

it.effect("a request that stops while it waits closes its wait instead of leaving it open", () => {
  const events = recorder();
  return withGate(
    Effect.gen(function* () {
      for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      yield* gate("r1");
      yield* gate("r2");
      yield* setStatus("r2", "cancelled");
      yield* gate("r1", { stepId: "review", nowMs: 2_000 });
      assert.deepStrictEqual(waitLog(events.events), [
        ["wait_opened", "r2", "path_overlap", "request r1 (also changes src/a.ts)"],
        ["wait_closed", "r2", "path_overlap", "cancelled"],
      ]);
    }),
    { events },
  );
});

it.effect(
  "a reworded reason for the same blocker keeps the wait, so its clock keeps running",
  () => {
    const events = recorder();
    return withGate(
      Effect.gen(function* () {
        for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
        for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
        yield* gate("r1");
        yield* gate("r2");
        // r1's run finished and its pull request is open: it still holds src/a.ts.
        yield* setStatus("r1", "pr_opened");
        assert.strictEqual(
          tag(yield* gate("r2", { nowMs: 2_000 })),
          "Waiting for request r1, which also changes src/a.ts and has not landed yet.",
        );
        assert.deepStrictEqual(waitLog(events.events), [
          ["wait_opened", "r2", "path_overlap", "request r1 (also changes src/a.ts)"],
        ]);
      }),
      { events },
    );
  },
);

it.effect("a slot waiter that gives up closes its wait; a recount alone does not reopen it", () => {
  const events = recorder();
  return withGate(
    Effect.gen(function* () {
      for (const [id, projectId] of [
        ["a1", "project-a"],
        ["a2", "project-a"],
        ["a3", "project-a"],
        ["c1", "project-c"],
      ] as const) {
        yield* addRequest({ requestId: id, projectId });
        yield* declare(id, [`src/${id}.ts`]);
      }
      yield* addLease({ requestId: "a1", projectId: "project-a" });
      yield* addLease({ requestId: "a2", projectId: "project-a" });
      assert.strictEqual(
        tag(yield* gate("a3", { nowMs: 1_000 })),
        "Waiting for a free slot. All 2 are in use, 2 of them by this project.",
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_fleet_leases SET request_id = 'c0', project_id = 'project-c' WHERE request_id = 'a2'`;
      assert.strictEqual(
        tag(yield* gate("a3", { nowMs: 1_100 })),
        "Waiting for a free slot. All 2 are in use, 1 of them by this project.",
      );
      yield* gate("c1", { nowMs: 1_100 + SLOT_WAITER_STALE_MS + 1 });
      assert.deepStrictEqual(waitLog(events.events), [
        ["wait_opened", "a3", "scheduler_slot", "a free slot (all 2 in use)"],
        ["wait_closed", "a3", "scheduler_slot", "cancelled"],
        ["wait_opened", "c1", "scheduler_slot", "a free slot (all 2 in use)"],
      ]);
    }),
    { events },
  );
});

it.effect(
  "only ever holds work back: a held step never runs, an admitted one still needs its own lease",
  () =>
    withGate(
      Effect.gen(function* () {
        for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
        for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
        const service = yield* ConcurrencyGate;
        const calls: Array<string> = [];
        const refusesUnleased: StepHandler = (context) =>
          Effect.suspend(() => {
            calls.push(context.runId);
            return Effect.fail(
              new FactoryAuthoringError({ reason: "store", message: "workspace_not_leased" }),
            );
          });
        const wrapped = service.wrapStepHandler(refusesUnleased);
        const context = (id: string) =>
          ({
            runId: FactoryRunId.make(`run-${id}`),
            node: { nodeId: "build" },
          }) as unknown as Parameters<StepHandler>[0];

        const first = yield* Effect.flip(wrapped(context("r1")));
        assert.strictEqual(first.message, "workspace_not_leased");
        const second = yield* Effect.flip(wrapped(context("r2")));
        assert.include(second.message, "Waiting for request r1");
        assert.deepStrictEqual(calls, ["run-r1"]);
      }),
    ),
);

it.effect("lets a step through untouched when the run has no factory request", () =>
  withGate(
    Effect.gen(function* () {
      assert.strictEqual(tag(yield* gate("unknown")), "Proceed");
    }),
  ),
);

it.effect(
  "puts the wait in the request's activity, naming what it waits for, and clears it on start",
  () => {
    const disk = NodeSqliteClient.layer({ filename: ":memory:" });
    const coordinator = FactoryCoordinator.layer.pipe(Layer.provideMerge(disk));
    const gateWithCoordinator = gateLayer.pipe(
      Layer.provideMerge(layerCoordinatorWaitEvents.pipe(Layer.provideMerge(coordinator))),
    );
    return Effect.gen(function* () {
      yield* runFactoryMigrations();
      yield* runFactoryExecutionMigrations();
      yield* runFleetMigrations();
      yield* runFactoryConcurrencyMigrations();
      for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      const events = yield* FactoryCoordinator.FactoryCoordinator;
      yield* gate("r1");
      yield* gate("r2");
      const held = yield* events.readProjection(FactoryRequestId.make("r2"));
      assert.deepStrictEqual(
        Object.values(held.openWaits).map((wait) => [wait.waitClass, wait.unblocker]),
        [["path_overlap", "request r1 (also changes src/a.ts)"]],
      );
      yield* setStatus("r1", "merged");
      yield* gate("r2", { nowMs: 2_000 });
      const started = yield* events.readProjection(FactoryRequestId.make("r2"));
      assert.deepStrictEqual(Object.keys(started.openWaits), []);
    }).pipe(Effect.provide(Layer.merge(gateWithCoordinator, disk)));
  },
);

const gateFromEnv = (settings: Record<string, string>, wired: boolean) => {
  const disk = NodeSqliteClient.layer({ filename: ":memory:" });
  const deps = Layer.mergeAll(disk, FactoryCoordinator.layer.pipe(Layer.provideMerge(disk)));
  const warnings: Array<string> = [];
  return Effect.serviceOption(ConcurrencyGate).pipe(
    Effect.provide(layerFromEnvWhen(wired).pipe(Layer.provide(deps))),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(settings)),
    Effect.provide(
      Logger.layer(
        [Logger.make((entry) => void warnings.push(`${entry.logLevel}: ${String(entry.message)}`))],
        { mergeWithExisting: false },
      ),
    ),
    Effect.map((gate) => ({ on: Option.isSome(gate), warnings })),
  );
};

it.effect("is off unless the server owner sets T3CODE_FACTORY_OVERLAP_ADMISSION=1", () =>
  Effect.gen(function* () {
    assert.isFalse((yield* gateFromEnv({}, true)).on);
    assert.isFalse((yield* gateFromEnv({ T3CODE_FACTORY_OVERLAP_ADMISSION: "true" }, true)).on);
    assert.deepStrictEqual(yield* gateFromEnv({ T3CODE_FACTORY_OVERLAP_ADMISSION: "1" }, true), {
      on: true,
      warnings: [],
    });
  }),
);

it.effect("set but not wired into the step runner, it says so at startup and holds nothing", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* gateFromEnv({}, false), { on: false, warnings: [] });
    assert.deepStrictEqual(yield* gateFromEnv({ T3CODE_FACTORY_OVERLAP_ADMISSION: "1" }, false), {
      on: false,
      warnings: [
        "Warn: Factory overlap admission is set (ANDURIL_FACTORY_OVERLAP_ADMISSION=1) but not active in this build: steps that change the same files are not held back, and no request waits for another.",
      ],
    });
  }),
);

const withCoordinator = <A, E>(
  body: Effect.Effect<
    A,
    E,
    ConcurrencyGate | SqlClient.SqlClient | FactoryCoordinator.FactoryCoordinator
  >,
) => {
  const disk = NodeSqliteClient.layer({ filename: ":memory:" });
  const coordinator = FactoryCoordinator.layer.pipe(Layer.provideMerge(disk));
  const gateWithCoordinator = gateLayer.pipe(
    Layer.provideMerge(layerCoordinatorWaitEvents.pipe(Layer.provideMerge(coordinator))),
  );
  return Effect.gen(function* () {
    yield* runMigrations();
    return yield* body;
  }).pipe(Effect.provide(Layer.merge(gateWithCoordinator, disk)));
};

const addTitle = Effect.fn("test.addTitle")(function* (
  requestId: string,
  projectId: string,
  summary: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_work_items ${sql.insert({
    work_item_id: `wi-${requestId}`,
    project_id: projectId,
    source: "manual",
    incident_key: requestId,
    occurrence_key: requestId,
    trigger_kind: "manual",
    idempotency_key: `idem-${requestId}`,
    redacted_summary: summary,
    payload_digest_sha256: "f".repeat(64),
    redacted_field_count: 0,
    severity: "medium",
    first_seen_at_ms: 1,
    last_seen_at_ms: 1,
    occurrence_count: 1,
    request_id: requestId,
    created_at_ms: 1,
    updated_at_ms: 1,
  })}`;
});

/** What a request's owner sees in its activity line at `nowMs`. */
const toldOwner = (requestId: string, nowMs: number) =>
  Effect.gen(function* () {
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    const projection = yield* coordinator.readProjection(FactoryRequestId.make(requestId));
    if (Object.keys(projection.openWaits).length === 0) return "not waiting";
    const view = factoryActivityViewAt(projection, nowMs);
    return `${view.state}: ${view.detail} for ${(view.waitingForMs ?? 0) / 1000}s`;
  });

const SECOND = 1_000;

it.effect.each([
  { ending: "its run finishes but its pull request stays open", status: "pr_opened" },
  { ending: "it is cancelled (or settled by its owner while running)", status: "cancelled" },
  { ending: "it merges", status: "merged" },
] as const)("three requests, two on the same files, while the first $ending", (walk) =>
  withCoordinator(
    Effect.gen(function* () {
      const requests = [
        ["checkout", "Checkout banner", "pm-ana", ["src/checkout"]],
        ["cart", "Cart badge", "pm-ben", ["src/checkout/Cart.tsx"]],
        ["docs", "Docs typo", "pm-cy", ["docs/setup.md"]],
      ] as const;
      for (const [id, title, owner, paths] of requests) {
        yield* addRequest({ requestId: id, requester: owner });
        yield* addTitle(id, "project-a", title);
        yield* declare(id, paths);
      }
      const round = (nowMs: number, steps: ReadonlyArray<readonly [string, string]>) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(nowMs);
          const outcomes: Record<string, string> = {};
          for (const [id, stepId] of steps) outcomes[id] = tag(yield* gate(id, { stepId, nowMs }));
          const told: Record<string, string> = {};
          for (const [id] of requests) told[id] = yield* toldOwner(id, nowMs);
          return { outcomes, told };
        });
      const waitingOnCheckout = (seconds: number) =>
        `waiting_on: Checkout banner (also changes src/checkout) for ${seconds}s`;

      // 0:10 — the first and the disjoint request start; the overlapping one waits, by name.
      assert.deepStrictEqual(
        yield* round(10 * SECOND, [
          ["checkout", "build"],
          ["cart", "build"],
          ["docs", "build"],
        ]),
        {
          outcomes: {
            checkout: "Proceed",
            cart: "Waiting for Checkout banner, which is running and also changes src/checkout.",
            docs: "Proceed",
          },
          told: { checkout: "not waiting", cart: waitingOnCheckout(0), docs: "not waiting" },
        },
      );

      // 0:40 — the first moves on to review and the disjoint one merges; nothing frees the files.
      yield* setStatus("docs", "merged");
      assert.deepStrictEqual(
        yield* round(40 * SECOND, [
          ["checkout", "review"],
          ["cart", "build"],
        ]),
        {
          outcomes: {
            checkout: "Proceed",
            cart: "Waiting for Checkout banner, which is running and also changes src/checkout.",
          },
          told: { checkout: "not waiting", cart: waitingOnCheckout(30), docs: "not waiting" },
        },
      );

      // 1:10 — the first one ends this walk's way.
      yield* setStatus("checkout", walk.status);
      const afterEnding = yield* round(70 * SECOND, [["cart", "build"]]);
      if (walk.status === "pr_opened") {
        assert.deepStrictEqual(afterEnding, {
          outcomes: {
            cart: "Waiting for Checkout banner, which also changes src/checkout and has not landed yet.",
          },
          // Same blocker, so the owner's wait keeps its clock.
          told: { checkout: "not waiting", cart: waitingOnCheckout(60), docs: "not waiting" },
        });
        // 2:00 — the pull request merges, and the waiting request starts.
        yield* setStatus("checkout", "merged");
        assert.deepStrictEqual(yield* round(120 * SECOND, [["cart", "build"]]), {
          outcomes: { cart: "Proceed" },
          told: { checkout: "not waiting", cart: "not waiting", docs: "not waiting" },
        });
      } else {
        assert.deepStrictEqual(afterEnding, {
          outcomes: { cart: "Proceed" },
          told: { checkout: "not waiting", cart: "not waiting", docs: "not waiting" },
        });
      }
    }),
  ),
);

it.effect(
  "under contention two projects take turns for the 2 local slots, and each waiter is told why",
  () =>
    withCoordinator(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const project = (id: string) => (id.startsWith("a") ? "project-a" : "project-b");
        // Project A floods the queue first; project B arrives after it.
        const ids = ["a1", "a2", "a3", "a4", "b1", "b2"];
        for (const id of ids) {
          yield* addRequest({ requestId: id, projectId: project(id), requester: `pm-${id[0]}` });
          yield* declare(id, [`src/${id}.ts`]);
        }
        const started: Array<string> = [];
        const running = new Set<string>();
        // Every request not yet running asks, oldest first; one let through takes its lease at once.
        const round = (nowMs: number) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(nowMs);
            for (const id of ids.filter((each) => !running.has(each) && !started.includes(each))) {
              if ((yield* gate(id, { nowMs }))._tag === "Hold") continue;
              started.push(id);
              running.add(id);
              yield* addLease({ requestId: id, projectId: project(id) });
            }
          });
        const finish = Effect.fn("test.finish")(function* (id: string) {
          running.delete(id);
          yield* sql`UPDATE factory_fleet_leases SET active = 0, released_at_ms = 1 WHERE request_id = ${id}`;
          yield* setStatus(id, "merged");
        });

        yield* round(10 * SECOND);
        assert.deepStrictEqual(started, ["a1", "a2"]);
        assert.strictEqual(
          yield* toldOwner("b2", 10 * SECOND),
          "waiting_on: a free slot (all 2 in use) for 0s",
        );

        // Each time a slot frees, the project with fewer running gets it, not the oldest waiter.
        const b2Told: Array<string> = [];
        for (const [nowMs, done] of [
          [20 * SECOND, "a1"],
          [30 * SECOND, "a2"],
          [40 * SECOND, "b1"],
          [50 * SECOND, "a3"],
        ] as const) {
          yield* finish(done);
          yield* round(nowMs);
          b2Told.push(yield* toldOwner("b2", nowMs));
          // Project A never holds both slots while project B has work waiting.
          const bWaiting = ids.some((id) => id.startsWith("b") && !started.includes(id));
          if (bWaiting) {
            assert.isFalse(
              [...running].every((id) => id.startsWith("a")),
              `at ${nowMs}ms`,
            );
          }
        }
        assert.deepStrictEqual(started, ["a1", "a2", "b1", "a3", "b2", "a4"]);
        // b2 is told the same thing through each recount, and its clock runs from 0:10 on.
        assert.deepStrictEqual(b2Told, [
          "waiting_on: a free slot (all 2 in use) for 10s",
          "waiting_on: a free slot (all 2 in use) for 20s",
          "not waiting",
          "not waiting",
        ]);
      }),
    ),
);

it.effect("a request settled by its owner after its run finished stops holding its files", () =>
  withCoordinator(
    Effect.gen(function* () {
      for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      assert.strictEqual(tag(yield* gate("r1")), "Proceed");
      yield* setStatus("r1", "completed");
      assert.strictEqual(
        tag(yield* gate("r2", { nowMs: 2_000 })),
        "Waiting for request r1, which also changes src/a.ts and has not landed yet.",
      );
      // Settling leaves a finished run's status alone, and settled requests are never delivered.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_collab_shared (project, request, settled_through)
        VALUES ('project-a', 'r1', 1)`;
      assert.strictEqual(tag(yield* gate("r2", { nowMs: 3_000 })), "Proceed");
    }),
  ),
);

it.effect("a stopped request's slot claim goes away at once, in any project, with its wait", () => {
  const events = recorder();
  return withGate(
    Effect.gen(function* () {
      for (const [id, projectId] of [
        ["a1", "project-a"],
        ["a2", "project-a"],
        ["b1", "project-b"],
        ["c1", "project-c"],
      ] as const) {
        yield* addRequest({ requestId: id, projectId });
        yield* declare(id, [`src/${id}.ts`]);
      }
      yield* addLease({ requestId: "a1", projectId: "project-a" });
      yield* addLease({ requestId: "a2", projectId: "project-a" });
      assert.strictEqual((yield* gate("b1", { nowMs: 1_000 }))._tag, "Hold");
      yield* setStatus("b1", "cancelled");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE factory_fleet_leases SET active = 0, released_at_ms = 3 WHERE request_id = 'a1'`;
      // Well inside the stale bound: b1 stopped, so its place is not kept.
      assert.strictEqual(tag(yield* gate("c1", { nowMs: 1_100 })), "Proceed");
      assert.deepStrictEqual(waitLog(events.events), [
        ["wait_opened", "b1", "scheduler_slot", "a free slot (all 2 in use)"],
        ["wait_closed", "b1", "scheduler_slot", "cancelled"],
      ]);
    }),
    { events },
  );
});

it.effect("a request restarted before anyone noticed it stopped still queues behind waiters", () =>
  withGate(
    Effect.gen(function* () {
      for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      assert.strictEqual(tag(yield* gate("r1")), "Proceed");
      assert.strictEqual((yield* gate("r2"))._tag, "Hold");
      // r1 fails and is started again with no gate call in between, so its row is still admitted.
      yield* restart("r1", 1);
      assert.strictEqual(
        tag(yield* gateRun("run-r1#restart-1", { nowMs: 2_000 })),
        "Waiting for request r2, which was queued earlier and also changes src/a.ts.",
      );
      assert.strictEqual(tag(yield* gate("r2", { nowMs: 2_100 })), "Proceed");
    }),
  ),
);

it.effect(
  "learning which files the same blocker changes rewords the wait without restarting it",
  () => {
    const events = recorder();
    return withGate(
      Effect.gen(function* () {
        for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
        assert.strictEqual(tag(yield* gate("r1")), "Proceed");
        yield* declare("r2", ["src/a.ts"]);
        assert.strictEqual(
          tag(yield* gate("r2")),
          "Waiting for request r1, which is running. That request has not said which files it changes.",
        );
        yield* addManifest("r1", ["src/a.ts"]);
        assert.strictEqual(
          tag(yield* gate("r2", { nowMs: 2_000 })),
          "Waiting for request r1, which is running and also changes src/a.ts.",
        );
        assert.deepStrictEqual(waitLog(events.events), [
          [
            "wait_opened",
            "r2",
            "path_overlap",
            "request r1 (it has not said which files it changes)",
          ],
        ]);
      }),
      { events },
    );
  },
);

it.effect("a settled request's own later steps go through and never queue again", () =>
  withCoordinator(
    Effect.gen(function* () {
      for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      assert.strictEqual(tag(yield* gate("r1")), "Proceed");
      yield* setStatus("r1", "completed");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO factory_collab_shared (project, request, settled_through)
        VALUES ('project-a', 'r1', 1)`;
      assert.strictEqual(tag(yield* gate("r2", { nowMs: 2_000 })), "Proceed");
      assert.strictEqual(tag(yield* gate("r1", { stepId: "deliver", nowMs: 3_000 })), "Proceed");
    }),
  ),
);

it.effect("a restart gives up the old run's slot claim and asks again behind waiters", () =>
  withGate(
    Effect.gen(function* () {
      for (const [id, projectId] of [
        ["x1", "project-x"],
        ["r1", "project-a"],
        ["b1", "project-b"],
      ] as const) {
        yield* addRequest({ requestId: id, projectId });
        yield* declare(id, [`src/${id}.ts`]);
      }
      yield* addLease({ requestId: "x1", projectId: "project-x" });
      assert.strictEqual(tag(yield* gate("r1", { nowMs: 1_000 })), "Proceed");
      assert.strictEqual((yield* gate("b1", { nowMs: 1_100 }))._tag, "Hold");
      // r1 never leased; it fails and starts again well inside the claim's bound.
      yield* restart("r1", 1);
      assert.strictEqual(
        tag(yield* gateRun("run-r1#restart-1", { nowMs: 1_200 })),
        "Waiting for a free slot. All 2 are in use.",
      );
      assert.strictEqual(tag(yield* gate("b1", { nowMs: 1_300 })), "Proceed");
    }),
  ),
);

it.effect("a request shows who waits on it and since when, until it lands or is settled", () =>
  withCoordinator(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const waitingOn = (requestId: string) =>
        Effect.map(requestsWaitingOn(sql, requestId), (rows) =>
          rows.map((row) => `${row.title} since ${row.waitingSinceMs / SECOND}s`),
        );
      for (const id of ["r1", "r2", "r3", "r4"]) yield* addRequest({ requestId: id });
      yield* addTitle("r2", "project-a", "Checkout banner");
      yield* addTitle("r3", "project-a", "Pricing table");
      yield* declare("r1", ["src/a.ts", "src/b.ts"]);
      yield* declare("r2", ["src/a.ts"]);
      yield* declare("r3", ["src/b.ts"]);
      yield* declare("r4", ["docs/guide.md"]);

      assert.strictEqual(tag(yield* gate("r1", { nowMs: 1 * SECOND })), "Proceed");
      assert.strictEqual((yield* gate("r2", { nowMs: 2 * SECOND }))._tag, "Hold");
      assert.strictEqual((yield* gate("r3", { nowMs: 5 * SECOND }))._tag, "Hold");
      assert.strictEqual(tag(yield* gate("r4", { nowMs: 6 * SECOND })), "Proceed");
      assert.deepStrictEqual(yield* waitingOn("r1"), [
        "Checkout banner since 2s",
        "Pricing table since 5s",
      ]);
      for (const id of ["r2", "r3", "r4"]) assert.deepStrictEqual(yield* waitingOn(id), []);

      // Asking again, or the holder finishing without landing, keeps each wait's start.
      assert.strictEqual((yield* gate("r2", { nowMs: 9 * SECOND }))._tag, "Hold");
      yield* setStatus("r1", "completed");
      assert.strictEqual(
        tag(yield* gate("r2", { nowMs: 12 * SECOND })),
        "Waiting for request r1, which also changes src/a.ts and has not landed yet.",
      );
      assert.deepStrictEqual(yield* waitingOn("r1"), [
        "Checkout banner since 2s",
        "Pricing table since 5s",
      ]);

      // A waiter that stopped is gone at once; so is every wait once the holder is settled.
      yield* setStatus("r3", "cancelled");
      assert.deepStrictEqual(yield* waitingOn("r1"), ["Checkout banner since 2s"]);
      yield* sql`INSERT INTO factory_collab_shared (project, request, settled_through)
        VALUES ('project-a', 'r1', 1)`;
      assert.deepStrictEqual(yield* waitingOn("r1"), []);
      assert.strictEqual(tag(yield* gate("r2", { nowMs: 13 * SECOND })), "Proceed");
    }),
  ),
);

it.effect("a request that restarts holds up no one: it queues behind those that waited on it", () =>
  withGate(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const id of ["r1", "r2", "r3"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      yield* declare("r3", ["docs/guide.md"]);
      assert.strictEqual(tag(yield* gate("r1")), "Proceed");
      assert.strictEqual((yield* gate("r2"))._tag, "Hold");
      yield* setStatus("r1", "failed");
      // Another request's step lets the gate notice r1 stopped; r1 restarts before r2 asks again.
      assert.strictEqual(tag(yield* gate("r3", { nowMs: 2_000 })), "Proceed");
      yield* restart("r1", 1);
      assert.deepStrictEqual(yield* requestsWaitingOn(sql, "r1"), []);
    }),
  ),
);

it.effect.each([
  { ending: "merged", status: "merged" },
  { ending: "settled", status: "pr_closed" },
])("a closed pull request keeps its files through a reopen until it is $ending", ({ status }) =>
  withCoordinator(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const id of ["r1", "r2"]) yield* addRequest({ requestId: id });
      for (const id of ["r1", "r2"]) yield* declare(id, ["src/a.ts"]);
      assert.strictEqual(tag(yield* gate("r1")), "Proceed");
      yield* setStatus("r1", "pr_closed");
      const held = "Waiting for request r1, which also changes src/a.ts and has not landed yet.";
      // Closed is not landed: it can be reopened and merged while r2 builds on the old base.
      assert.strictEqual(tag(yield* gate("r2", { nowMs: 2_000 })), held);
      assert.deepStrictEqual(
        (yield* requestsWaitingOn(sql, "r1")).map((row) => row.requestId),
        ["r2"],
      );
      yield* setStatus("r1", "pr_opened");
      assert.strictEqual(tag(yield* gate("r2", { nowMs: 3_000 })), held);
      yield* setStatus("r1", "pr_closed");
      assert.strictEqual(tag(yield* gate("r2", { nowMs: 4_000 })), held);

      yield* setStatus("r1", status);
      if (status === "pr_closed") {
        yield* sql`INSERT INTO factory_collab_shared (project, request, settled_through)
          VALUES ('project-a', 'r1', 1)`;
      }
      assert.strictEqual(tag(yield* gate("r2", { nowMs: 5_000 })), "Proceed");
    }),
  ),
);

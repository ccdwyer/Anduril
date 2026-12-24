import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, type FactoryRunId } from "@t3tools/contracts/factory";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { WorkflowStarterError, WorkflowStarterPort } from "../workflows/WorkflowStarterPort.ts";
import { BudgetEnforcementPort } from "../org/budgets/BudgetEnforcementPort.ts";
import * as ExecutionLedgerStore from "../execution/ExecutionLedgerStore.ts";
import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import * as ProviderMeteredDispatcher from "../execution/ProviderMeteredDispatcher.ts";
import * as BudgetTracker from "../org/budgets/BudgetTracker.ts";
import * as RunOutcomeLedger from "../org/budgets/RunOutcomeLedger.ts";
import { runOrgPolicyMigrations } from "../org/policies/OrgPolicyMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { featureRunsToReconcile } from "./FeatureRuntime.ts";
import { driveFeatures, FEATURE_DRIVER_INTERVAL_MS } from "./FeatureDriver.ts";
import { featureTurnHold } from "./FeatureBudget.ts";
import { runFactoryFeatureMigrations } from "./FeatureMigrations.ts";
import {
  approvalGateLayer,
  FeatureApprovalGate,
  FeatureChildProofPort,
  featureDeliveryHold,
  FeatureScheduler,
  FeatureSchedulerError,
  layer as featureSchedulerLayer,
  type FeatureView,
  type ParentProof,
  type PlanFeatureInput,
  readFeatureMembership,
  type WaitingReason,
} from "./FeatureScheduler.ts";
import type { IntegratedFeature, IntegrationProof } from "./FeatureIntegration.ts";

/**
 * The outside workflow engine, behaving like C2's starter: it survives our restarts, dedupes on
 * (workflow, key), honours a caller-chosen run id, refuses to restart a cancelled run, and answers
 * not_found when asked to cancel a run it never created.
 */
const makeEngine = () => {
  const byKey = new Map<string, { runId: FactoryRunId; cancelled: boolean }>();
  const byRun = new Map<string, { runId: FactoryRunId; cancelled: boolean }>();
  const state = {
    startCalls: [] as Array<{ key: string; input: unknown }>,
    runsCreated: 0,
    cancelled: [] as string[],
    cancelCalls: 0,
    dropStartReply: new Set<string>(),
    failBeforeStart: new Set<string>(),
    refuseStart: new Map<string, WorkflowStarterError["reason"]>(),
    refuseCancel: new Set<string>(),
    dropCancelReply: new Set<string>(),
  };
  const hooks = { onStart: undefined as ((key: string) => Effect.Effect<void>) | undefined };
  const port = WorkflowStarterPort.of({
    startWorkflow: (input) =>
      Effect.gen(function* () {
        state.startCalls.push({ key: input.idempotencyKey, input: input.input });
        if (hooks.onStart !== undefined) yield* hooks.onStart(input.idempotencyKey);
        if (state.failBeforeStart.delete(input.idempotencyKey)) {
          return yield* new WorkflowStarterError({ reason: "engine", message: "engine down" });
        }
        const refusal = state.refuseStart.get(input.idempotencyKey);
        if (refusal !== undefined) {
          return yield* new WorkflowStarterError({ reason: refusal, message: "refused for good" });
        }
        const key = `${input.workflowName}|${input.idempotencyKey}`;
        const existing = byKey.get(key);
        if (existing?.cancelled) {
          return yield* new WorkflowStarterError({ reason: "cancelled", message: "cancelled" });
        }
        if (existing !== undefined && input.runId !== undefined && input.runId !== existing.runId) {
          return yield* new WorkflowStarterError({ reason: "invalid_input", message: "run id" });
        }
        const run = existing ?? {
          runId: input.runId ?? (`run-${state.runsCreated + 1}` as FactoryRunId),
          cancelled: false,
        };
        if (existing === undefined) {
          state.runsCreated += 1;
          byKey.set(key, run);
          byRun.set(run.runId, run);
        }
        if (state.dropStartReply.delete(input.idempotencyKey)) {
          return yield* new WorkflowStarterError({ reason: "timeout", message: "reply lost" });
        }
        return { runId: run.runId, deduplicated: existing !== undefined, version: 1 };
      }),
    invokeChildWorkflow: () => Effect.die("not used"),
    cancelRun: (runId) =>
      Effect.gen(function* () {
        state.cancelCalls += 1;
        const run = byRun.get(runId);
        if (run === undefined) {
          return yield* new WorkflowStarterError({ reason: "not_found", message: "no such run" });
        }
        if (state.refuseCancel.has(runId))
          return yield* new WorkflowStarterError({ reason: "engine", message: "Still running" });
        run.cancelled = true;
        if (!state.cancelled.includes(runId)) state.cancelled.push(runId);
        if (state.dropCancelReply.delete(runId)) {
          return yield* new WorkflowStarterError({ reason: "timeout", message: "reply lost" });
        }
      }),
    getRunStatus: (runId) =>
      Effect.succeed(
        byRun.has(runId)
          ? Option.some({
              runId,
              workflowName: "feature-child",
              version: 1,
              status: byRun.get(runId)!.cancelled ? ("cancelled" as const) : ("running" as const),
              startedAtMs: 0,
              endedAtMs: null,
            })
          : Option.none(),
      ),
  });
  const runOf = (childKey: string) => byKey.get(`feature-child|${childKey}`)?.runId;
  return { state, hooks, port, runOf };
};

const makeProof = () => {
  const byRequest = new Map<string, ParentProof>();
  const hooks = { onProof: undefined as Effect.Effect<void> | undefined };
  const port = FeatureChildProofPort.of({
    proofOf: ({ requestId }) =>
      Effect.gen(function* () {
        if (hooks.onProof !== undefined) yield* hooks.onProof;
        return byRequest.get(requestId) ?? { state: "pending" };
      }),
    // As C2 does: the interpreted run is derived from the run the starter returned.
    buildRunOf: ({ runId }) => Effect.succeed(`interp-run-${runId}`),
  });
  return { byRequest, hooks, port, budget: makeBudget() };
};

/** M2's budget check, as the scheduler sees it: one cap message, or room to spend. */
const makeBudget = () => {
  const state = { cappedWith: undefined as string | undefined, checked: [] as string[] };
  const port = BudgetEnforcementPort.of({
    checkCanProceed: ({ requestId }: { readonly requestId: string }) =>
      Effect.sync(() => {
        state.checked.push(requestId);
        return state.cappedWith === undefined
          ? ({ allowed: true } as const)
          : ({
              allowed: false,
              scopeKind: "request",
              scopeId: requestId,
              reason: "cost_cap",
              message: state.cappedWith,
              usage: {},
            } as never);
      }),
    setBudgetCap: () => Effect.die("not used"),
    // No request cap here; the feature's roll-up runs through the real tracker below.
    getBudgetUsage: () => Effect.succeed({ projectBudget: null, requestBudget: null }),
  } as never);
  return { state, port };
};

type Engine = ReturnType<typeof makeEngine>;
type Proof = ReturnType<typeof makeProof>;

type InProcess = FeatureScheduler | FeatureApprovalGate | SqlClient.SqlClient;

/** One server process: a fresh SQLite connection to the same file and a fresh scheduler. */
const inProcess = <A, E>(
  file: string,
  engine: Engine,
  proof: Proof,
  body: Effect.Effect<A, E, InProcess>,
) => {
  const disk = NodeSqliteClient.layer({ filename: file });
  const deps = Layer.mergeAll(
    disk,
    Layer.succeed(WorkflowStarterPort, engine.port),
    Layer.succeed(FeatureChildProofPort, proof.port),
    Layer.succeed(BudgetEnforcementPort, proof.budget.port),
  );
  return Effect.gen(function* () {
    yield* runFactoryFeatureMigrations();
    return yield* body;
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        featureSchedulerLayer.pipe(Layer.provide(deps)),
        approvalGateLayer.pipe(Layer.provide(deps)),
        disk,
      ),
    ),
  );
};

const tempDb = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "factory-features-" });
  return `${dir}/features.sqlite`;
});

const ticket = (id: string, dependsOn: string[] = [], content: string = `do ${id}`) => ({
  id,
  dependsOn,
  content: { summary: content },
});

const plan = (overrides: Partial<PlanFeatureInput> = {}): PlanFeatureInput => ({
  featureId: "feat-1",
  projectId: "proj-1",
  requestId: "req-pm-1",
  workflowName: "feature-child",
  tickets: [ticket("A"), ticket("B", ["A"]), ticket("C")],
  ...overrides,
});

const child = (view: FeatureView, ticketId: string) => {
  const found = view.children.find((c) => c.ticketId === ticketId);
  assert.isDefined(found, `no child ${ticketId}`);
  return found!;
};

/** Asked as the release gate asks: with the run the build was recorded under. */
const approvalOf = (requestId: string, runId: string, headSha = "unused") =>
  FeatureApprovalGate.use((gate) =>
    gate.approvalBlocker({ requestId, runId: `interp-run-${runId}`, headSha }),
  );

const verified = (runId: string, headSha: string): ParentProof => ({
  state: "verified",
  runId,
  candidateId: `cand-${headSha}`,
  headSha,
});

it.effect("dispatches A and C at once and B only on a verified candidate of A's current run", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    const a = child(first, "A");
    const b = child(first, "B");
    assert.strictEqual(a.status, "dispatched");
    assert.strictEqual(child(first, "C").status, "dispatched");
    assert.strictEqual(b.status, "waiting");
    assert.deepStrictEqual(b.waitingOn, [{ ticketId: "A", reason: "pending" }]);
    assert.strictEqual(a.runId, engine.runOf(a.childKey));
    assert.deepStrictEqual(
      engine.state.startCalls.map((call) => call.key),
      [a.childKey, child(first, "C").childKey],
    );

    const notYet: Array<[ParentProof, WaitingReason]> = [
      [{ state: "unverified" }, "unverified"],
      [{ state: "waived", detail: "check waived by owner" }, "waived"],
      [{ state: "superseded" }, "superseded"],
      [{ state: "stopped", detail: "budget" }, "stopped"],
      // Verified, but for a run that is not A's current run.
      [verified("run-old", "aaa111"), "superseded"],
    ];
    for (const [answer, reason] of notYet) {
      proof.byRequest.set(a.requestId, answer);
      const view = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      assert.strictEqual(child(view, "B").status, "waiting", reason);
      assert.deepStrictEqual(child(view, "B").waitingOn, [{ ticketId: "A", reason }]);
    }
    assert.strictEqual(engine.state.startCalls.length, 2);

    proof.byRequest.set(a.requestId, verified(a.runId!, "aaa222"));
    const ready = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    const dispatchedB = child(ready, "B");
    assert.strictEqual(dispatchedB.status, "dispatched");
    assert.deepStrictEqual(dispatchedB.builtOn, [
      { ticketId: "A", runId: a.runId!, candidateId: "cand-aaa222", headSha: "aaa222" },
    ]);
    const bStart = engine.state.startCalls.at(-1)!;
    assert.strictEqual(bStart.key, dispatchedB.childKey);
    assert.deepInclude(bStart.input as object, {
      featureId: "feat-1",
      ticketId: "B",
      requestId: b.requestId,
      builtOn: [{ ticketId: "A", runId: a.runId!, candidateId: "cand-aaa222", headSha: "aaa222" }],
    });

    yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    assert.strictEqual(engine.state.runsCreated, 3);
    assert.strictEqual(engine.state.startCalls.length, 3);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("selects each notified feature once and leaves unrelated features to the sweep", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    yield* inProcess(
      file,
      makeEngine(),
      makeProof(),
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const scheduler = yield* FeatureScheduler;
        const view = yield* scheduler.plan(plan({ featureId: "one", requestId: "one" }));
        yield* runWorkflowCompositionMigrations();
        for (const id of ["one", "two"]) {
          yield* sql`INSERT INTO factory_workflow_starter_runs
          (run_id,workflow_name,version,idempotency_key,status,started_at_ms)
          VALUES (${id},'parent',1,${id},'pending',0)`;
          yield* sql`INSERT INTO factory_feature_runs
          (feature_id,project_id,request_id,plan_json,active_run_id,base_sha,selected)
          VALUES (${id},'proj-1',${id},'[]',${id},'base',3)`;
        }
        const ids = view.children.map((c) => c.requestId);
        assert.deepStrictEqual(
          (yield* featureRunsToReconcile(ids)).map((r) => r.feature_id),
          ["one"],
        );
        assert.deepStrictEqual(yield* featureRunsToReconcile(["freq:unknown"]), []);
        assert.strictEqual((yield* featureRunsToReconcile()).length, 2);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "serializes two ticket wakes with a sweep and recovers a missed verification on restart",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const commits = yield* Queue.unbounded<string>();
      const finished = yield* Queue.unbounded<FeatureView>();
      let active = 0;
      let peak = 0;
      const start = FeatureScheduler.use((scheduler) =>
        Effect.forkChild(
          driveFeatures({
            commits: Stream.fromQueue(commits),
            reconcile: () =>
              Effect.gen(function* () {
                peak = Math.max(peak, ++active);
                const view = yield* scheduler.advance("feat-1");
                active--;
                yield* Queue.offer(finished, view);
              }),
          }),
        ),
      );
      yield* inProcess(
        file,
        engine,
        proof,
        Effect.gen(function* () {
          const scheduler = yield* FeatureScheduler;
          yield* scheduler.plan(
            plan({ tickets: [ticket("A"), ticket("B", ["A"]), ticket("C", ["B"])] }),
          );
          const driver = yield* start;
          const a = child(yield* Queue.take(finished), "A");
          yield* TestClock.adjust(FEATURE_DRIVER_INTERVAL_MS - 100);
          proof.byRequest.set(a.requestId, verified(a.runId!, "aaa111"));
          engine.hooks.onStart = () => Effect.sleep(200);
          yield* Queue.offer(commits, a.requestId);
          yield* Queue.offer(commits, a.requestId);
          yield* TestClock.adjust(500);
          const b = child(yield* Queue.take(finished), "B");
          assert.strictEqual(b.status, "dispatched");
          assert.strictEqual(child(yield* Queue.take(finished), "B").runId, b.runId);
          assert.strictEqual(peak, 1);
          assert.strictEqual(engine.state.startCalls.length, 2);
          engine.hooks.onStart = undefined;
          proof.byRequest.set(b.requestId, verified(b.runId!, "bbb222"));
          yield* Queue.offer(commits, b.requestId);
          yield* Fiber.interrupt(driver);
          assert.strictEqual(engine.state.startCalls.length, 2);
        }),
      );
      yield* inProcess(
        file,
        engine,
        proof,
        Effect.gen(function* () {
          const driver = yield* start;
          assert.strictEqual(child(yield* Queue.take(finished), "C").status, "dispatched");
          yield* Fiber.interrupt(driver);
        }),
      );
      assert.strictEqual(engine.state.startCalls.length, 3);
      assert.strictEqual(engine.state.runsCreated, 3);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects B alone and schedules nothing", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const error = yield* inProcess(
      file,
      engine,
      proof,
      Effect.flip(FeatureScheduler.use((s) => s.plan(plan({ selectedIds: ["B"] })))),
    );
    assert.strictEqual(error.reason, "invalid_plan");
    assert.deepStrictEqual(error.problems, [
      { kind: "missing_prerequisite", ticketId: "B", prerequisiteId: "A" },
    ]);
    const rows = yield* inProcess(
      file,
      engine,
      proof,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql`SELECT * FROM factory_feature_children`;
      }),
    );
    assert.deepStrictEqual(rows, []);
    assert.strictEqual(engine.state.startCalls.length, 0);

    const partial = yield* inProcess(
      file,
      engine,
      proof,
      FeatureScheduler.use((s) => s.plan(plan({ selectedIds: ["C"] }))),
    );
    assert.deepStrictEqual(
      partial.children.map((c) => [c.ticketId, c.status]),
      [["C", "dispatched"]],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a lost start reply, or a crash before the start, still gives one run per child after restart",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const keys = yield* inProcess(
        file,
        engine,
        proof,
        FeatureScheduler.use((s) => s.preview(plan())),
      );
      engine.state.dropStartReply.add(keys.A!);
      engine.state.failBeforeStart.add(keys.C!);

      const first = yield* inProcess(
        file,
        engine,
        proof,
        FeatureScheduler.use((s) => s.plan(plan())),
      );
      assert.strictEqual(child(first, "A").status, "ready");
      assert.strictEqual(child(first, "A").runId, null);
      assert.match(child(first, "A").lastError ?? "", /reply lost/);
      assert.strictEqual(child(first, "C").status, "ready");
      assert.strictEqual(engine.state.runsCreated, 1);

      // Restart: a new process finds the unfinished children and finishes them.
      const after = yield* inProcess(
        file,
        engine,
        proof,
        FeatureScheduler.use((s) => s.reconcile()),
      );
      const view = after.find((f) => f.featureId === "feat-1")!;
      assert.strictEqual(child(view, "A").status, "dispatched");
      assert.strictEqual(child(view, "A").runId, engine.runOf(keys.A!));
      assert.strictEqual(child(view, "A").lastError, null);
      assert.strictEqual(child(view, "C").status, "dispatched");
      assert.strictEqual(engine.state.runsCreated, 2);

      // Planning the same feature again and reconciling again starts nothing new.
      yield* inProcess(
        file,
        engine,
        proof,
        FeatureScheduler.use((s) => s.plan(plan())),
      );
      yield* inProcess(
        file,
        engine,
        proof,
        FeatureScheduler.use((s) => s.reconcile()),
      );
      assert.strictEqual(engine.state.runsCreated, 2);
      // A's run was adopted by its known id, without sending the start again.
      assert.strictEqual(engine.state.startCalls.filter((call) => call.key === keys.A).length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a changed ticket gets a new key, and its old run is stopped and superseded before the new one starts",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const v1 = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const oldA = child(v1, "A");
      const oldC = child(v1, "C");
      engine.state.dropCancelReply.add(oldA.runId!);

      const changed = plan({
        tickets: [ticket("A", [], "do A, worded better"), ticket("B", ["A"]), ticket("C")],
      });
      const v2 = yield* run(FeatureScheduler.use((s) => s.plan(changed)));
      const newA = child(v2, "A");
      assert.strictEqual(newA.revision, 2);
      assert.notStrictEqual(newA.childKey, oldA.childKey);
      assert.strictEqual(newA.status, "waiting");
      assert.deepStrictEqual(newA.waitingOn, [{ ticketId: "A", reason: "previous_run_stopping" }]);
      assert.deepStrictEqual(v2.superseded, [
        {
          ticketId: "A",
          revision: 1,
          childKey: oldA.childKey,
          runId: oldA.runId,
          status: "superseding",
        },
      ]);
      assert.deepStrictEqual(child(v2, "C"), oldC);

      const v3 = yield* run(FeatureScheduler.use((s) => s.reconcile()));
      const view = v3.find((f) => f.featureId === "feat-1")!;
      assert.deepStrictEqual(view.superseded, [
        {
          ticketId: "A",
          revision: 1,
          childKey: oldA.childKey,
          runId: oldA.runId,
          status: "superseded",
        },
      ]);
      assert.strictEqual(child(view, "A").status, "dispatched");
      assert.notStrictEqual(child(view, "A").runId, oldA.runId);
      assert.deepStrictEqual(engine.state.cancelled, [oldA.runId]);
      assert.strictEqual(engine.state.cancelCalls, 2);
      assert.strictEqual(engine.state.runsCreated, 3);

      // A's old run being verified now does not release B: it is not A's current run.
      proof.byRequest.set(oldA.requestId, verified(oldA.runId!, "old-head"));
      const stillWaiting = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      assert.deepStrictEqual(child(stillWaiting, "B").waitingOn, [
        { ticketId: "A", reason: "superseded" },
      ]);

      // Same content again: nothing moves.
      const again = yield* run(FeatureScheduler.use((s) => s.plan(changed)));
      assert.strictEqual(child(again, "A").revision, 2);
      assert.strictEqual(engine.state.runsCreated, 3);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a budget stop on A keeps B from starting while independent C proceeds", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    proof.byRequest.set(child(first, "A").requestId, {
      state: "stopped",
      detail: "Budget cap reached for this request.",
    });
    proof.byRequest.set(child(first, "C").requestId, verified(child(first, "C").runId!, "ccc"));
    for (let round = 0; round < 3; round += 1) {
      const view = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      assert.strictEqual(child(view, "B").status, "waiting");
      assert.deepStrictEqual(child(view, "B").waitingOn, [{ ticketId: "A", reason: "stopped" }]);
      assert.strictEqual(child(view, "C").status, "dispatched");
    }
    assert.isFalse(engine.state.startCalls.some((call) => call.key === child(first, "B").childKey));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses to drop a ticket or to reuse a feature id in another project", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    const dropped = yield* run(
      Effect.flip(
        FeatureScheduler.use((s) => s.plan(plan({ tickets: [ticket("A"), ticket("C")] }))),
      ),
    );
    assert.strictEqual(dropped.reason, "ticket_removed");
    const otherProject = yield* run(
      Effect.flip(FeatureScheduler.use((s) => s.plan(plan({ projectId: "proj-2" })))),
    );
    assert.strictEqual(otherProject.reason, "invalid_plan");
    assert.strictEqual(
      (yield* run(Effect.flip(FeatureScheduler.use((s) => s.advance("nope"))))).reason,
      "not_found",
    );
    assert.strictEqual(engine.state.runsCreated, 2);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a lost start reply is adopted by its run id even after the parent's proof moved on",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const a = child(first, "A");
      const b = child(first, "B");
      proof.byRequest.set(a.requestId, verified(a.runId!, "head-1"));
      engine.state.dropStartReply.add(b.childKey);
      const lost = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      assert.strictEqual(child(lost, "B").status, "ready");

      // The run exists, so it is adopted as sent; whether B is still current is approval's question.
      proof.byRequest.set(a.requestId, { state: "unverified" });
      const after = yield* run(FeatureScheduler.use((s) => s.reconcile()));
      const adopted = child(after[0]!, "B");
      assert.strictEqual(adopted.status, "dispatched");
      assert.strictEqual(adopted.runId, engine.runOf(b.childKey));
      assert.deepStrictEqual(adopted.builtOn, [
        { ticketId: "A", runId: a.runId!, candidateId: "cand-head-1", headSha: "head-1" },
      ]);
      assert.strictEqual(
        engine.state.startCalls.filter((call) => call.key === b.childKey).length,
        1,
      );
      assert.strictEqual(engine.state.runsCreated, 3);
      assert.deepInclude(yield* run(approvalOf(b.requestId, adopted.runId!)), {
        approvable: false,
        reason: "prerequisite_unverified",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a start that never reached the engine waits on an unverified parent and resumes with its recorded input",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const a = child(first, "A");
      const b = child(first, "B");
      proof.byRequest.set(a.requestId, verified(a.runId!, "head-1"));
      engine.state.failBeforeStart.add(b.childKey);
      yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));

      proof.byRequest.set(a.requestId, { state: "unverified" });
      const held = yield* run(FeatureScheduler.use((s) => s.reconcile()));
      assert.deepStrictEqual(child(held[0]!, "B").waitingOn, [
        { ticketId: "A", reason: "unverified" },
      ]);
      assert.isUndefined(engine.runOf(b.childKey));

      proof.byRequest.set(a.requestId, verified(a.runId!, "head-1"));
      const resumed = yield* run(FeatureScheduler.use((s) => s.reconcile()));
      assert.strictEqual(child(resumed[0]!, "B").status, "dispatched");
      const bStarts = engine.state.startCalls.filter((call) => call.key === b.childKey);
      assert.strictEqual(bStarts.length, 2);
      assert.deepStrictEqual(bStarts[1]!.input, bStarts[0]!.input);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a start that never reached the engine is superseded, not sent, once its parent has changed",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const a = child(first, "A");
      const b = child(first, "B");
      proof.byRequest.set(a.requestId, verified(a.runId!, "head-1"));
      engine.state.failBeforeStart.add(b.childKey);
      yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));

      proof.byRequest.set(a.requestId, verified(a.runId!, "head-2"));
      const view = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      assert.deepStrictEqual(view.superseded, [
        { ticketId: "B", revision: 1, childKey: b.childKey, runId: null, status: "superseded" },
      ]);
      assert.isUndefined(engine.runOf(b.childKey));
      assert.strictEqual(
        engine.state.startCalls.filter((call) => call.key === b.childKey).length,
        1,
      );
      assert.deepStrictEqual(child(view, "B").builtOn, [
        { ticketId: "A", runId: a.runId!, candidateId: "cand-head-2", headSha: "head-2" },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("superseding a revision whose start reply was lost still finds and stops its run", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    const keys = yield* run(FeatureScheduler.use((s) => s.preview(plan())));
    engine.state.dropStartReply.add(keys.A!);
    const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    assert.strictEqual(child(first, "A").runId, null);
    const orphan = engine.runOf(keys.A!);
    assert.isDefined(orphan);

    const changed = plan({
      tickets: [ticket("A", [], "do A differently"), ticket("B", ["A"]), ticket("C")],
    });
    const view = yield* run(FeatureScheduler.use((s) => s.plan(changed)));
    assert.deepStrictEqual(engine.state.cancelled, [orphan]);
    assert.deepStrictEqual(view.superseded, [
      { ticketId: "A", revision: 1, childKey: keys.A!, runId: orphan, status: "superseded" },
    ]);
    assert.strictEqual(child(view, "A").status, "dispatched");
    assert.strictEqual(engine.state.runsCreated, 3);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "when another process claims a key first, this one sends what that process recorded",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const a = child(first, "A");
      const b = child(first, "B");
      proof.byRequest.set(a.requestId, verified(a.runId!, "head-2"));
      const theirs = [
        { ticketId: "A", runId: a.runId!, candidateId: "cand-head-1", headSha: "head-1" },
      ];
      const view = yield* run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          // The other process reads A's proof first, claims B's key and records its input.
          proof.hooks.onProof = sql`
          UPDATE factory_feature_children
          SET start_attempted = 1, built_on_json = ${JSON.stringify(theirs)}
          WHERE child_key = ${b.childKey}
        `.pipe(Effect.asVoid, Effect.orDie);
          return yield* FeatureScheduler.use((s) => s.advance("feat-1"));
        }),
      );
      assert.deepStrictEqual(child(view, "B").builtOn, theirs);
      const bStart = engine.state.startCalls.find((call) => call.key === b.childKey)!;
      assert.deepInclude(bStart.input as object, { builtOn: theirs });
    }).pipe(Effect.provide(NodeServices.layer)),
);

// Step (3): a change to a prerequisite invalidates everything built on it.

const fourTickets = (aWording = "do A") =>
  plan({
    tickets: [ticket("A", [], aWording), ticket("B", ["A"]), ticket("C"), ticket("D", ["B"])],
  });

it.effect(
  "changing A makes B and its dependents unapprovable, leaves C alone, and rebuilds B on A's new head",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const v1 = yield* run(FeatureScheduler.use((s) => s.plan(fourTickets())));
      const a1 = child(v1, "A");
      const c1 = child(v1, "C");
      proof.byRequest.set(a1.requestId, verified(a1.runId!, "a-head-1"));
      const b1 = child(yield* run(FeatureScheduler.use((s) => s.advance("feat-1"))), "B");
      proof.byRequest.set(b1.requestId, verified(b1.runId!, "b-head-1"));
      const d1 = child(yield* run(FeatureScheduler.use((s) => s.advance("feat-1"))), "D");
      assert.strictEqual(d1.status, "dispatched");
      proof.byRequest.set(d1.requestId, verified(d1.runId!, "d-head-1"));
      proof.byRequest.set(c1.requestId, verified(c1.runId!, "c-head-1"));

      for (const c of [a1, b1, c1, d1]) {
        assert.deepStrictEqual(yield* run(approvalOf(c.requestId, c.runId!)), {
          inFeature: true,
          approvable: true,
        });
      }
      assert.deepStrictEqual(yield* run(approvalOf("someone-else", "run-x")), {
        inFeature: false,
      });

      // A's ticket changes. Before anything else runs, B and D can no longer be approved.
      // Record the new revision without advancing, as if the process died right after.
      yield* run(FeatureScheduler.use((s) => s.record(fourTickets("do A, but blue"))));
      assert.deepInclude(yield* run(approvalOf(b1.requestId, b1.runId!)), {
        inFeature: true,
        approvable: false,
        reason: "prerequisite_changed",
        ticketId: "A",
      });
      assert.deepInclude(yield* run(approvalOf(d1.requestId, d1.runId!)), {
        approvable: false,
        reason: "prerequisite_changed",
        ticketId: "B",
      });
      assert.deepInclude(yield* run(approvalOf(a1.requestId, a1.runId!)), {
        approvable: false,
        reason: "superseded",
      });
      assert.deepStrictEqual(yield* run(approvalOf(c1.requestId, c1.runId!)), {
        inFeature: true,
        approvable: true,
      });

      // Advancing stops A's old run and the stale B and D, and leaves C's run alone.
      const v2 = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      assert.sameMembers(engine.state.cancelled, [a1.runId!, b1.runId!, d1.runId!]);
      assert.deepStrictEqual(child(v2, "C"), c1);
      assert.strictEqual(child(v2, "B").revision, 2);
      // A's request still carries the old run's verdict, which does not count for the new run.
      assert.deepStrictEqual(child(v2, "B").waitingOn, [{ ticketId: "A", reason: "superseded" }]);
      assert.deepStrictEqual(child(v2, "D").waitingOn, [{ ticketId: "B", reason: "not_started" }]);
      assert.deepInclude(yield* run(approvalOf(b1.requestId, b1.runId!)), {
        approvable: false,
        reason: "superseded",
      });

      const a2 = child(v2, "A");
      proof.byRequest.set(a2.requestId, verified(a2.runId!, "a-head-2"));
      const v3 = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      const b2 = child(v3, "B");
      assert.strictEqual(b2.status, "dispatched");
      assert.deepStrictEqual(b2.builtOn, [
        { ticketId: "A", runId: a2.runId!, candidateId: "cand-a-head-2", headSha: "a-head-2" },
      ]);
      assert.notStrictEqual(b2.childKey, b1.childKey);
      proof.byRequest.set(b2.requestId, verified(b2.runId!, "b-head-2"));
      assert.deepStrictEqual(yield* run(approvalOf(b2.requestId, b2.runId!)), {
        inFeature: true,
        approvable: true,
      });
      // B's first run stays unapprovable now that a newer run of B exists.
      assert.deepInclude(yield* run(approvalOf(b1.requestId, b1.runId!)), {
        approvable: false,
        reason: "superseded",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a new head on A's same run (a correction) also invalidates B", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    const v1 = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    const a = child(v1, "A");
    proof.byRequest.set(a.requestId, verified(a.runId!, "a-head-1"));
    const b1 = child(yield* run(FeatureScheduler.use((s) => s.advance("feat-1"))), "B");

    for (const [answer, reason] of [
      [{ state: "pending" }, "prerequisite_unverified"],
      [{ state: "waived" }, "prerequisite_unverified"],
      [verified(a.runId!, "a-head-2"), "prerequisite_changed"],
    ] as const) {
      proof.byRequest.set(a.requestId, answer);
      assert.deepInclude(yield* run(approvalOf(b1.requestId, b1.runId!)), {
        approvable: false,
        reason,
        ticketId: "A",
      });
    }

    // An unverified A blocks approval but does not throw B's work away: A may still pass.
    proof.byRequest.set(a.requestId, { state: "pending" });
    const held = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    assert.strictEqual(child(held, "B").revision, 1);
    assert.deepStrictEqual(engine.state.cancelled, []);

    proof.byRequest.set(a.requestId, verified(a.runId!, "a-head-2"));
    const v2 = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    const b2 = child(v2, "B");
    assert.deepStrictEqual(engine.state.cancelled, [b1.runId]);
    assert.strictEqual(b2.revision, 2);
    assert.strictEqual(b2.status, "dispatched");
    assert.deepStrictEqual(b2.builtOn, [
      { ticketId: "A", runId: a.runId!, candidateId: "cand-a-head-2", headSha: "a-head-2" },
    ]);
    assert.deepStrictEqual(child(v2, "A").revision, 1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a plan that supersedes a child while advance is deciding stops it from starting", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    const a = child(first, "A");
    const b1 = child(first, "B");
    proof.byRequest.set(a.requestId, verified(a.runId!, "head-1"));
    const changedB = plan({
      tickets: [ticket("A"), ticket("B", ["A"], "do B another way"), ticket("C")],
    });
    yield* run(
      Effect.gen(function* () {
        const scheduler = yield* FeatureScheduler;
        let once = true;
        proof.hooks.onProof = Effect.suspend(() => {
          if (!once) return Effect.void;
          once = false;
          return scheduler.record(changedB).pipe(Effect.orDie);
        });
        return yield* scheduler.advance("feat-1");
      }),
    );
    proof.hooks.onProof = undefined;
    assert.isUndefined(engine.runOf(b1.childKey));
    const view = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    assert.strictEqual(child(view, "B").revision, 2);
    assert.strictEqual(child(view, "B").status, "dispatched");
    assert.deepStrictEqual(
      view.superseded.map((row) => [row.childKey, row.status]),
      [[b1.childKey, "superseded"]],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a start that lands after another process already stopped its superseded revision is cancelled",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const keys = yield* run(FeatureScheduler.use((s) => s.preview(plan())));
      const changedA = plan({
        tickets: [ticket("A", [], "do A again"), ticket("B", ["A"]), ticket("C")],
      });
      // A's start hangs past the advance hold; A changes and another advance finds no run to cancel.
      const view = yield* run(
        Effect.gen(function* () {
          const scheduler = yield* FeatureScheduler;
          engine.hooks.onStart = (key) =>
            key === keys.A
              ? Effect.suspend(() => {
                  engine.hooks.onStart = undefined;
                  return Effect.gen(function* () {
                    yield* TestClock.adjust("1 hour");
                    yield* scheduler.record(changedA);
                    const meanwhile = yield* scheduler.advance("feat-1");
                    assert.strictEqual(meanwhile.superseded[0]!.status, "superseded");
                  }).pipe(Effect.orDie);
                })
              : Effect.void;
          return yield* scheduler.plan(plan());
        }),
      );
      const late = engine.runOf(keys.A!);
      assert.isDefined(late);
      assert.include(engine.state.cancelled, late);
      assert.deepStrictEqual(view.superseded, [
        { ticketId: "A", revision: 1, childKey: keys.A!, runId: late, status: "superseded" },
      ]);
      assert.strictEqual(child(view, "A").revision, 2);
      assert.strictEqual(child(view, "A").status, "dispatched");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "two servers advancing one feature at once start each child once and cancel nothing",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const keys = yield* run(FeatureScheduler.use((s) => s.preview(plan())));
      const withD = plan({ tickets: [ticket("A"), ticket("B", ["A"]), ticket("C"), ticket("D")] });
      let meanwhile: FeatureView | undefined;
      // While the first server is starting A, a second server adds D and advances the same feature.
      engine.hooks.onStart = (key) =>
        key === keys.A
          ? Effect.suspend(() => {
              engine.hooks.onStart = undefined;
              return run(
                Effect.gen(function* () {
                  const scheduler = yield* FeatureScheduler;
                  yield* scheduler.record(withD);
                  meanwhile = yield* scheduler.advance("feat-1");
                }),
              ).pipe(Effect.orDie);
            })
          : Effect.void;
      const view = yield* run(FeatureScheduler.use((s) => s.plan(plan())));

      assert.isDefined(meanwhile);
      assert.notStrictEqual(child(meanwhile!, "D").status, "dispatched");
      // The first server picks up what the second asked for before it lets go of the feature.
      for (const ticketId of ["A", "C", "D"]) {
        assert.strictEqual(child(view, ticketId).status, "dispatched", ticketId);
      }
      assert.deepStrictEqual(
        engine.state.startCalls.map((call) => call.key),
        [keys.A, keys.C, child(view, "D").childKey],
      );
      assert.deepStrictEqual(engine.state.cancelled, []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "without the feature gate, delivery holds only feature builds, never an ordinary one",
  () =>
    Effect.gen(function* () {
      const hold = (requestId: string, sql: Option.Option<SqlClient.SqlClient>) =>
        featureDeliveryHold(Option.none(), sql, { requestId, runId: "interp-run-x", headSha: "h" });
      const reasonOf = (requestId: string) =>
        Effect.gen(function* () {
          const held = yield* hold(requestId, Option.some(yield* SqlClient.SqlClient));
          return held?.reason;
        });

      // A server where features were never set up.
      const bare = yield* reasonOf("req-ordinary").pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: yield* tempDb })),
      );
      assert.isUndefined(bare);
      assert.isUndefined(yield* hold("req-ordinary", Option.none()));
      assert.strictEqual(
        (yield* hold("freq:child-a", Option.none()))?.reason,
        "feature_check_unavailable",
      );

      const file = yield* tempDb;
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, makeEngine(), makeProof(), body);
      const view = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const live = yield* run(
        Effect.all([
          reasonOf("req-ordinary"),
          reasonOf(child(view, "A").requestId),
          reasonOf("req-pm-1"),
        ]),
      );
      assert.deepStrictEqual(live, [
        undefined,
        "feature_check_unavailable",
        "feature_check_unavailable",
      ]);
      yield* run(FeatureScheduler.use((s) => s.retire("feat-1")));
      assert.isUndefined(yield* run(reasonOf("req-pm-1")));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("an advance that fails lets go of the feature, so the next one acts at once", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    const a = child(first, "A");
    proof.hooks.onProof = Effect.suspend(() => {
      proof.hooks.onProof = undefined;
      return Effect.die("proof store down");
    });
    const failed = yield* Effect.exit(run(FeatureScheduler.use((s) => s.advance("feat-1"))));
    assert.strictEqual(failed._tag, "Failure");

    proof.byRequest.set(a.requestId, verified(a.runId!, "aaa222"));
    const next = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    assert.strictEqual(child(next, "B").status, "dispatched");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a server that outlives its hold on a feature keeps the run another server adopted meanwhile",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const keys = yield* run(FeatureScheduler.use((s) => s.preview(plan())));
      // A's start hangs past the hold, as a server that stopped would; another server takes over.
      engine.hooks.onStart = (key) =>
        key === keys.A
          ? Effect.suspend(() => {
              engine.hooks.onStart = undefined;
              return Effect.gen(function* () {
                yield* TestClock.adjust("1 hour");
                yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
              }).pipe(Effect.orDie);
            })
          : Effect.void;
      const view = yield* run(FeatureScheduler.use((s) => s.plan(plan())));

      assert.strictEqual(child(view, "A").status, "dispatched");
      assert.strictEqual(child(view, "A").runId, engine.runOf(keys.A!));
      assert.strictEqual(child(view, "C").status, "dispatched");
      assert.strictEqual(engine.state.runsCreated, 2);
      assert.deepStrictEqual(engine.state.cancelled, []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a start the engine refuses for good marks the child failed, and retry recovers it", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    const keys = yield* run(FeatureScheduler.use((s) => s.preview(plan())));
    engine.state.refuseStart.set(keys.A!, "invalid_input");
    const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    assert.strictEqual(child(first, "A").status, "failed");
    assert.match(child(first, "A").lastError ?? "", /invalid_input/);
    assert.deepStrictEqual(child(first, "B").waitingOn, [{ ticketId: "A", reason: "failed" }]);
    assert.strictEqual(child(first, "C").status, "dispatched");

    // Advancing again does not hammer the engine with the refused key.
    yield* run(FeatureScheduler.use((s) => s.reconcile()));
    assert.strictEqual(engine.state.startCalls.filter((call) => call.key === keys.A).length, 1);

    const retried = yield* run(FeatureScheduler.use((s) => s.retry("feat-1", "A")));
    assert.strictEqual(child(retried, "A").revision, 2);
    assert.strictEqual(child(retried, "A").status, "dispatched");
    assert.deepStrictEqual(retried.superseded, [
      { ticketId: "A", revision: 1, childKey: keys.A!, runId: null, status: "superseded" },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a child merged on GitHub before the combined build passed is shown as such, and can be rebuilt",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);
      const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const a = child(first, "A");
      proof.byRequest.set(a.requestId, {
        state: "unverified",
        detail: "This child was merged on GitHub on its own, outside the feature.",
        mergedEarly: true,
      });
      const view = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      assert.strictEqual(
        child(view, "A").notice,
        "Ticket A was merged on GitHub before the feature's combined build passed, so it does not count toward the feature. Roll the merge back, or rebuild the ticket as part of the feature.",
      );
      assert.strictEqual(child(view, "C").notice, null);
      // It is not a verified prerequisite: B still waits on it.
      assert.deepStrictEqual(child(view, "B").waitingOn, [{ ticketId: "A", reason: "unverified" }]);

      const rebuilt = yield* run(FeatureScheduler.use((s) => s.retry("feat-1", "A")));
      assert.strictEqual(child(rebuilt, "A").revision, 2);
      assert.strictEqual(
        child(rebuilt, "A").rebuiltBecause,
        "Retried after A was merged on GitHub before the feature's combined build passed.",
      );
      // The rebuilt run has its own build; the earlier merge no longer marks the ticket.
      proof.byRequest.delete(a.requestId);
      const after = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      assert.strictEqual(child(after, "A").notice, null);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("retry runs a budget-stopped ticket again, but refuses one that is still in play", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    const a1 = child(first, "A");
    for (const answer of [{ state: "pending" }, verified(a1.runId!, "h")] as const) {
      proof.byRequest.set(a1.requestId, answer);
      const refused = yield* run(Effect.flip(FeatureScheduler.use((s) => s.retry("feat-1", "A"))));
      assert.strictEqual(refused.reason, "invalid_state");
    }
    assert.strictEqual(
      (yield* run(Effect.flip(FeatureScheduler.use((s) => s.retry("feat-1", "Z"))))).reason,
      "not_found",
    );

    proof.byRequest.set(a1.requestId, { state: "stopped", detail: "Budget cap reached." });
    const retried = yield* run(FeatureScheduler.use((s) => s.retry("feat-1", "A")));
    const a2 = child(retried, "A");
    assert.strictEqual(a2.revision, 2);
    assert.notStrictEqual(a2.runId, a1.runId);
    assert.deepStrictEqual(engine.state.cancelled, [a1.runId]);

    proof.byRequest.set(a2.requestId, verified(a2.runId!, "a-head"));
    const view = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    assert.strictEqual(child(view, "B").status, "dispatched");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a failing proof lookup holds only the child that asked", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const failing = makeProof();
    const proof = {
      ...failing,
      port: FeatureChildProofPort.of({
        proofOf: () =>
          Effect.fail(new FeatureSchedulerError({ reason: "store", message: "proof store down" })),
        buildRunOf: () =>
          Effect.fail(new FeatureSchedulerError({ reason: "store", message: "proof store down" })),
      }),
    };
    const view = yield* inProcess(
      file,
      engine,
      proof,
      FeatureScheduler.use((s) =>
        s.plan(
          plan({ tickets: [ticket("A"), ticket("B", ["A"]), ticket("C"), ticket("D", ["C"])] }),
        ),
      ),
    );
    assert.deepStrictEqual(child(view, "B").waitingOn, [
      { ticketId: "A", reason: "proof_unavailable" },
    ]);
    assert.strictEqual(child(view, "C").status, "dispatched");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("refuses to move a scheduled feature to another workflow", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    yield* inProcess(
      file,
      engine,
      proof,
      FeatureScheduler.use((s) => s.plan(plan())),
    );
    const error = yield* inProcess(
      file,
      engine,
      proof,
      Effect.flip(FeatureScheduler.use((s) => s.plan(plan({ workflowName: "other-flow" })))),
    );
    assert.strictEqual(error.reason, "invalid_plan");
    assert.match(error.message, /feature-child/);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "a parent that changes while advance is deciding keeps the child from being claimed",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const a = child(first, "A");
      const b1 = child(first, "B");
      proof.byRequest.set(a.requestId, verified(a.runId!, "head-1"));
      const changedA = plan({
        tickets: [ticket("A", [], "do A another way"), ticket("B", ["A"]), ticket("C")],
      });
      const view = yield* run(
        Effect.gen(function* () {
          const scheduler = yield* FeatureScheduler;
          let once = true;
          proof.hooks.onProof = Effect.suspend(() => {
            if (!once) return Effect.void;
            once = false;
            return scheduler.record(changedA).pipe(Effect.orDie);
          });
          return yield* scheduler.advance("feat-1");
        }),
      );
      proof.hooks.onProof = undefined;
      assert.isUndefined(engine.runOf(b1.childKey));
      assert.strictEqual(child(view, "B").revision, 1);
      assert.strictEqual(child(view, "B").runId, null);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "an automatic rebuild waits at the budget cap with a plain reason, and says why it was rebuilt",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);

      const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const a = child(first, "A");
      assert.strictEqual(child(first, "A").rebuiltBecause, null);
      proof.byRequest.set(a.requestId, verified(a.runId!, "a-head-1"));
      const b1 = child(yield* run(FeatureScheduler.use((s) => s.advance("feat-1"))), "B");
      assert.strictEqual(b1.status, "dispatched");
      assert.include(proof.budget.state.checked, "req-pm-1");

      proof.byRequest.set(a.requestId, verified(a.runId!, "a-head-2"));
      proof.budget.state.cappedWith = "This request has reached its $5.00 budget.";
      const held = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
      const b2 = child(held, "B");
      assert.strictEqual(b2.revision, 2);
      assert.strictEqual(b2.status, "waiting");
      assert.deepStrictEqual(b2.waitingOn, [
        {
          ticketId: "B",
          reason: "budget_cap_reached",
          detail: "This request has reached its $5.00 budget.",
        },
      ]);
      assert.strictEqual(b2.rebuiltBecause, "Rebuilt because A changed.");
      assert.isFalse(engine.state.startCalls.some((call) => call.key === b2.childKey));

      proof.budget.state.cappedWith = undefined;
      const resumed = child(yield* run(FeatureScheduler.use((s) => s.advance("feat-1"))), "B");
      assert.strictEqual(resumed.status, "dispatched");
      assert.strictEqual(resumed.rebuiltBecause, "Rebuilt because A changed.");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a budget cap holds first starts too, and a retry says it was a retry", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);

    proof.budget.state.cappedWith = "The project has reached its monthly budget.";
    const capped = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    assert.deepStrictEqual(
      capped.children.map((c) => [c.ticketId, c.status, c.waitingOn[0]?.reason]),
      [
        ["A", "waiting", "budget_cap_reached"],
        ["B", "waiting", "not_started"],
        ["C", "waiting", "budget_cap_reached"],
      ],
    );
    assert.strictEqual(engine.state.startCalls.length, 0);

    proof.budget.state.cappedWith = undefined;
    const first = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    const a = child(first, "A");
    proof.byRequest.set(a.requestId, { state: "stopped", detail: "Budget cap reached." });
    const retried = yield* run(FeatureScheduler.use((s) => s.retry("feat-1", "A")));
    assert.strictEqual(child(retried, "A").rebuiltBecause, "Retried after A stopped.");
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** The integration A, C, B on top of `base`, with one head per child. */
const integrationOf = (heads: Record<string, string>, tag = ""): IntegratedFeature => {
  const steps = (["A", "C", "B"] as const).map((ticketId) => ({
    ticketId,
    childHead: heads[ticketId]!,
    head: `int-${ticketId}${tag}`,
    treeSha: `tree-${ticketId}${tag}`,
  }));
  return { ok: true, branch: "factory/feature-x", baseSha: "base", head: steps[2]!.head, steps };
};

const proofOf = (
  integration: IntegratedFeature,
  verdicts: Record<string, "passed" | "failed"> = {},
  reused: ReadonlyArray<string> = [],
): IntegrationProof => {
  const steps = integration.steps.map((step) => {
    const verdict = verdicts[step.ticketId] ?? "passed";
    return {
      ticketId: step.ticketId,
      head: step.head,
      treeSha: step.treeSha,
      reused: reused.includes(step.ticketId),
      ...(verdict === "passed"
        ? { verdict }
        : { verdict, detail: `${step.ticketId} broke the build` }),
    };
  });
  const failure = steps.find((step) => step.verdict !== "passed");
  return {
    head: integration.head,
    verified: failure === undefined,
    steps,
    firstFailure:
      failure === undefined
        ? null
        : {
            ticketId: failure.ticketId,
            head: failure.head,
            verdict: "failed",
            detail: failure.detail!,
          },
  };
};

it.effect(
  "the feature's own approval needs every intermediate head of its current integration to pass",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);
      const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const [a, c] = [child(first, "A"), child(first, "C")];
      proof.byRequest.set(a.requestId, verified(a.runId!, "a1"));
      proof.byRequest.set(c.requestId, verified(c.runId!, "c1"));
      const b = child(yield* run(FeatureScheduler.use((s) => s.advance("feat-1"))), "B");
      proof.byRequest.set(b.requestId, verified(b.runId!, "b1"));
      const heads = { A: "a1", C: "c1", B: "b1" };
      const pmApproval = (headSha: string) => run(approvalOf("req-pm-1", "run-pm", headSha));

      // Nothing integrated yet: the feature's build cannot be approved.
      assert.deepInclude(yield* pmApproval("int-B"), {
        inFeature: true,
        approvable: false,
        reason: "integration_unverified",
        ticketId: null,
      });

      // B's intermediate head failed: the final head is not enough.
      const broken = integrationOf(heads);
      yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({
            featureId: "feat-1",
            integration: broken,
            proof: proofOf(broken, { B: "failed" }),
          }),
        ),
      );
      assert.deepInclude(yield* pmApproval("int-B"), {
        approvable: false,
        reason: "integration_unverified",
        ticketId: "B",
      });
      // A proof that claims success over a failed head is not believed.
      const lying = { ...proofOf(broken, { B: "failed" }), verified: true, firstFailure: null };
      yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({ featureId: "feat-1", integration: broken, proof: lying }),
        ),
      );
      assert.deepInclude(yield* pmApproval("int-B"), {
        reason: "integration_unverified",
        ticketId: "B",
      });

      // Every head passed: only the integration's own head is approvable.
      const good = integrationOf(heads, "-2");
      yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({ featureId: "feat-1", integration: good, proof: proofOf(good) }),
        ),
      );
      assert.deepStrictEqual(yield* pmApproval("int-B-2"), { inFeature: true, approvable: true });
      assert.deepInclude(yield* pmApproval("int-B"), {
        approvable: false,
        reason: "integration_changed",
        ticketId: null,
      });

      // An integration that leaves a scheduled ticket out is not the feature's build.
      const partial: IntegratedFeature = {
        ...good,
        head: "int-C-2",
        steps: good.steps.slice(0, 2),
      };
      yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({
            featureId: "feat-1",
            integration: partial,
            proof: proofOf(partial),
          }),
        ),
      );
      assert.deepInclude(yield* pmApproval("int-C-2"), {
        approvable: false,
        reason: "integration_changed",
        ticketId: "B",
      });
      yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({ featureId: "feat-1", integration: good, proof: proofOf(good) }),
        ),
      );

      // A child's verified head moves on: the recorded integration no longer contains its build.
      proof.byRequest.set(c.requestId, verified(c.runId!, "c2"));
      assert.deepInclude(yield* pmApproval("int-B-2"), {
        approvable: false,
        reason: "integration_changed",
        ticketId: "C",
      });
      proof.byRequest.set(c.requestId, { state: "unverified" });
      assert.deepInclude(yield* pmApproval("int-B-2"), {
        approvable: false,
        reason: "prerequisite_unverified",
        ticketId: "C",
      });
      proof.byRequest.set(c.requestId, verified(c.runId!, "c1"));
      assert.deepStrictEqual(yield* pmApproval("int-B-2"), { inFeature: true, approvable: true });

      // A ticket changes: its new revision is not in the integration.
      yield* run(
        FeatureScheduler.use((s) =>
          s.plan(
            plan({ tickets: [ticket("A", [], "do A better"), ticket("B", ["A"]), ticket("C")] }),
          ),
        ),
      );
      assert.deepInclude(yield* pmApproval("int-B-2"), {
        approvable: false,
        reason: "integration_changed",
        ticketId: "A",
      });

      // A request that owns no feature and is no child is not the scheduler's business.
      assert.deepStrictEqual(yield* run(approvalOf("req-other", "run-x", "int-B-2")), {
        inFeature: false,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "passed intermediate heads are remembered across restarts; failed ones and bad records are not",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
        inProcess(file, engine, proof, body);
      yield* run(FeatureScheduler.use((s) => s.plan(plan())));
      const integration = integrationOf({ A: "a1", C: "c1", B: "b1" });
      yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({
            featureId: "feat-1",
            integration,
            proof: proofOf(integration, { B: "failed" }),
          }),
        ),
      );
      const known = yield* run(
        FeatureScheduler.use((s) =>
          s.knownIntegrationVerdicts("proj-1", ["int-A", "int-C", "int-B", "int-zzz"]),
        ),
      );
      assert.deepStrictEqual([...known.keys()].sort(), ["int-A", "int-C"]);
      assert.deepInclude(known.get("int-A"), {
        verdict: "passed",
        treeSha: "tree-A",
        ticketId: "A",
      });
      const elsewhere = yield* run(
        FeatureScheduler.use((s) => s.knownIntegrationVerdicts("proj-2", ["int-A"])),
      );
      assert.strictEqual(elsewhere.size, 0);

      const mismatched = { ...proofOf(integration), head: "int-other" };
      const refused = yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({ featureId: "feat-1", integration, proof: mismatched }),
        ).pipe(Effect.flip),
      );
      assert.strictEqual(refused.reason, "invalid_state");
      const unknown = yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({ featureId: "feat-nope", integration, proof: proofOf(integration) }),
        ).pipe(Effect.flip),
      );
      assert.strictEqual(unknown.reason, "not_found");
      const stranger: IntegratedFeature = {
        ...integration,
        steps: integration.steps.map((step) =>
          step.ticketId === "C" ? { ...step, ticketId: "Z" } : step,
        ),
      };
      const unscheduled = yield* run(
        FeatureScheduler.use((s) =>
          s.recordIntegration({
            featureId: "feat-1",
            integration: stranger,
            proof: proofOf(stranger),
          }),
        ).pipe(Effect.flip),
      );
      assert.strictEqual(unscheduled.reason, "invalid_state");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "membership names a child, a feature's owner, or neither, even with no feature ledger",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const view = yield* inProcess(
        file,
        engine,
        proof,
        FeatureScheduler.use((s) => s.plan(plan())),
      );
      const membershipOf = (requestId: string) =>
        inProcess(file, engine, proof, readFeatureMembership(requestId));
      assert.strictEqual(yield* membershipOf(child(view, "B").requestId), "child");
      assert.strictEqual(yield* membershipOf("req-pm-1"), "aggregate");
      assert.strictEqual(yield* membershipOf("req-other"), "none");
      const bare = yield* readFeatureMembership("req-pm-1").pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
      );
      assert.strictEqual(bare, "none");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a PM request has one live feature; a second plan must name the one it replaces", () =>
  Effect.gen(function* () {
    const file = yield* tempDb;
    const engine = makeEngine();
    const proof = makeProof();
    const run = <A, E>(body: Effect.Effect<A, E, InProcess>) =>
      inProcess(file, engine, proof, body);
    // Naming a feature to replace when there is none records nothing.
    const phantom = yield* run(
      Effect.flip(FeatureScheduler.use((s) => s.plan(plan({ replacesFeatureId: "feat-nope" })))),
    );
    assert.strictEqual(phantom.reason, "invalid_plan");
    assert.strictEqual(yield* run(readFeatureMembership("req-pm-1")), "none");

    const first = yield* run(FeatureScheduler.use((s) => s.plan(plan())));
    const [a, c] = [child(first, "A"), child(first, "C")];
    proof.byRequest.set(a.requestId, verified(a.runId!, "a1"));
    proof.byRequest.set(c.requestId, verified(c.runId!, "c1"));
    const b = child(yield* run(FeatureScheduler.use((s) => s.advance("feat-1"))), "B");
    proof.byRequest.set(b.requestId, verified(b.runId!, "b1"));
    const firstRuns = [a.runId!, c.runId!, b.runId!];
    const good = integrationOf({ A: "a1", C: "c1", B: "b1" }, "-2");
    yield* run(
      FeatureScheduler.use((s) =>
        s.recordIntegration({ featureId: "feat-1", integration: good, proof: proofOf(good) }),
      ),
    );
    assert.deepStrictEqual(yield* run(approvalOf("req-pm-1", "run-pm", "int-B-2")), {
      inFeature: true,
      approvable: true,
    });
    const second = plan({ featureId: "feat-2", tickets: [ticket("X")] });

    const refused = yield* run(Effect.flip(FeatureScheduler.use((s) => s.plan(second))));
    assert.strictEqual(refused.reason, "invalid_plan");
    assert.include(refused.message, "feat-1");
    assert.strictEqual(yield* run(readFeatureMembership("req-pm-1")), "aggregate");

    const wrong = yield* run(
      Effect.flip(
        FeatureScheduler.use((s) => s.plan({ ...second, replacesFeatureId: "feat-nope" })),
      ),
    );
    assert.strictEqual(wrong.reason, "invalid_plan");

    const replaced = yield* run(
      FeatureScheduler.use((s) => s.plan({ ...second, replacesFeatureId: "feat-1" })),
    );
    assert.strictEqual(child(replaced, "X").status, "dispatched");
    assert.includeMembers(engine.state.cancelled, firstRuns);
    const old = yield* run(FeatureScheduler.use((s) => s.advance("feat-1")));
    assert.deepStrictEqual(old.children, []);

    // The replaced feature's passing combined build no longer approves the request.
    assert.deepInclude(yield* run(approvalOf("req-pm-1", "run-pm", "int-B-2")), {
      approvable: false,
      reason: "integration_unverified",
      ticketId: null,
    });
    // The retired feature cannot come back under the same id.
    const revived = yield* run(Effect.flip(FeatureScheduler.use((s) => s.plan(plan()))));
    assert.strictEqual(revived.reason, "invalid_plan");
    assert.include(revived.message, "new feature");

    // Retiring the live feature leaves an ordinary request: its builds are not feature builds.
    yield* run(FeatureScheduler.use((s) => s.retire("feat-2")));
    assert.strictEqual(yield* run(readFeatureMembership("req-pm-1")), "none");
    assert.deepStrictEqual(yield* run(approvalOf("req-pm-1", "run-pm", "int-B")), {
      inFeature: false,
    });
    const again = yield* run(Effect.flip(FeatureScheduler.use((s) => s.retire("feat-2"))));
    assert.strictEqual(again.reason, "invalid_state");
    // A retired feature's child builds stay refused.
    const x = child(replaced, "X");
    assert.deepInclude(yield* run(approvalOf(x.requestId, x.runId!)), {
      approvable: false,
      reason: "superseded",
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "what the dispatcher charges a feature's children counts against the PM request's cap",
  () =>
    Effect.gen(function* () {
      const file = yield* tempDb;
      const engine = makeEngine();
      const proof = makeProof();
      const disk = NodeSqliteClient.layer({ filename: file });
      const outcomes = RunOutcomeLedger.layer.pipe(Layer.provide(disk));
      const budget = BudgetTracker.layer.pipe(Layer.provide(Layer.mergeAll(disk, outcomes)));
      const ledger = ExecutionLedgerStore.layerWith({ checkBuilds: false }).pipe(
        Layer.provide(disk),
      );
      const transport = Layer.succeed(ProviderMeteredDispatcher.AgentTurnTransportPort, {
        dispatchTurn: (req) =>
          Effect.succeed({
            threadId: "thread",
            turnId: req.stepId,
            status: "completed" as const,
            text: "ok",
            usage: {
              inputTokens: 1,
              outputTokens: 0,
              providerReportedCostUsd: req.stepId.startsWith("pm-") ? 0.5 : 4,
            },
          }),
      });
      const dispatcher = ProviderMeteredDispatcher.layer.pipe(
        Layer.provide(Layer.mergeAll(ledger, budget, transport)),
      );
      const scheduler = featureSchedulerLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            disk,
            budget,
            Layer.succeed(WorkflowStarterPort, engine.port),
            Layer.succeed(FeatureChildProofPort, proof.port),
          ),
        ),
      );
      const projectId = ProjectId.make("proj-1");
      // One turn of a child's build, charged as C2 binds it: to the child's own request id.
      const chargeTurn = (requestId: string, stepId: string) =>
        ProviderMeteredDispatcher.ProviderMeteredDispatcher.use((d) =>
          d.dispatchStep({
            correlationId: `corr-${stepId}`,
            projectId,
            requestId: FactoryRequestId.make(requestId),
            nodeId: "build",
            stepId,
            attemptId: "attempt-1",
            providerFamily: "claude",
            model: "fixture-model",
            prompt: "build",
            extraTariffs: [
              {
                providerFamily: "claude",
                modelPrefix: "fixture-model",
                inputUsdPer1M: 1,
                cachedInputUsdPer1M: 1,
                outputUsdPer1M: 1,
                fallbackTurnEstimateUsd: 0.000001,
              },
            ],
          }),
        );
      yield* Effect.gen(function* () {
        yield* runFactoryFeatureMigrations();
        yield* runFactoryExecutionMigrations();
        yield* runOrgPolicyMigrations();
        yield* runWorkflowCompositionMigrations();
        const tracker = yield* BudgetEnforcementPort;
        yield* tracker.setBudgetCap({
          scopeKind: "request",
          scopeId: "req-pm-1",
          projectId,
          requestId: FactoryRequestId.make("req-pm-1"),
          cap: { maxCostUsd: 5 },
        });
        const first = yield* FeatureScheduler.use((s) => s.plan(plan()));
        const [a, c] = [child(first, "A"), child(first, "C")];
        const ledgerStore = yield* ExecutionLedgerStore.ExecutionLedgerStore;
        const sql = yield* SqlClient.SqlClient;
        // A sent task is charged under its own run id, linked through the sender's correlation.
        const sendTask = (fromRequest: string, fromRun: string, sentRun: string) =>
          Effect.gen(function* () {
            const { correlationId } = yield* ledgerStore.createCorrelation({
              projectId,
              requestId: fromRequest,
              interpretedRunId: fromRun,
            });
            yield* sql`
              INSERT INTO factory_workflow_detached_tasks (
                task_id, edge_id, parent_run_id, parent_step_id, project_id,
                parent_correlation_id, dedup_key, child_run_id, target_workflow_name,
                target_version, input_json, cancellation_policy, status, started_at_ms
              ) VALUES (
                ${`task-${sentRun}`}, ${`edge-${sentRun}`}, ${fromRun}, 'build', ${projectId},
                ${correlationId}, ${`dedup-${sentRun}`}, ${sentRun}, 'helper', 1, '{}',
                'independent', 'running', 0
              )
            `;
          });
        const capped =
          "The feature has spent $8.50 of its $5.00 budget, so nothing more was started.";
        const held = (requestId: string, stepId: string) =>
          Effect.flip(chargeTurn(requestId, stepId)).pipe(
            Effect.tap((refusal) =>
              Effect.sync(() => {
                assert.strictEqual(refusal.reason, "budget_cap_reached", requestId);
                assert.include(refusal.message, capped, requestId);
              }),
            ),
          );

        // Under the cap: the PM request's own turn, a child's, and a task that child sent.
        yield* chargeTurn("req-pm-1", "pm-1");
        yield* chargeTurn(a.requestId, "a-1");
        yield* sendTask(a.requestId, `interp-run-${a.runId}`, "frun:sent-1");
        yield* chargeTurn("frun:sent-1", "sent-1");
        // The tracker alone sees only the PM request's own $0.50 and would let everything go.
        assert.isTrue(
          (yield* tracker.checkCanProceed({
            projectId,
            requestId: FactoryRequestId.make("req-pm-1"),
          })).allowed,
        );
        // Past it, every next turn of the feature is held: another child, a task sent from a sent
        // task, and the PM request itself.
        yield* held(c.requestId, "c-1");
        yield* sendTask("frun:sent-1", "interp-run-frun:sent-1", "frun:sent-2");
        yield* held("frun:sent-2", "sent-2");
        yield* held("req-pm-1", "pm-2");
        assert.isUndefined(
          yield* featureTurnHold(sql, tracker, { projectId, requestId: "req-unrelated" }),
        );

        proof.byRequest.set(a.requestId, verified(a.runId!, "a1"));
        const view = yield* FeatureScheduler.use((s) => s.advance("feat-1"));
        assert.deepStrictEqual(child(view, "B").waitingOn, [
          { ticketId: "B", reason: "budget_cap_reached", detail: capped },
        ]);
        assert.strictEqual(child(view, "B").runId, null);
        assert.strictEqual(engine.state.startCalls.length, 2);
        assert.deepInclude(view.spend, { costUsd: 8.5, turns: 3, cap: { maxCostUsd: 5 } });
        assert.strictEqual(
          view.spend?.limits,
          "This budget stops new tickets from starting, and stops running tickets and the tasks they sent at their next step, once the feature's total reaches it. Each one already running may finish the step it is on, so the total can go over by up to one step for each.",
        );
      }).pipe(Effect.provide(Layer.mergeAll(scheduler, budget, dispatcher, ledger, disk)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

const replacement = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO factory_feature_runs(feature_id,active_run_id,project_id,request_id,plan_json,base_sha,selected,generation,ready_head)
    VALUES('feat-1','replacement','proj-1','req-pm-1','[]','base',1,1,'int-B')`;
  return sql;
});
const staleOwner = { activeRunId: "original", generation: 0 };

it.effect("a stale pass cannot retire the replacement or cancel its tickets", () =>
  inProcess(
    ":memory:",
    makeEngine(),
    makeProof(),
    Effect.gen(function* () {
      const scheduler = yield* FeatureScheduler;
      yield* scheduler.record(plan());
      const sql = yield* replacement;
      assert.isTrue(yield* Effect.isFailure(scheduler.retire("feat-1", staleOwner)));
      assert.lengthOf(yield* sql`SELECT * FROM factory_feature_children WHERE status='planned'`, 3);
      assert.isTrue(
        yield* Effect.isFailure(
          scheduler.retire("feat-1", { activeRunId: "replacement", generation: 0 }),
        ),
      );
      yield* sql`UPDATE factory_feature_runs SET restart_key='restarting'`;
      assert.isTrue(
        yield* Effect.isFailure(
          scheduler.retire("feat-1", { activeRunId: "replacement", generation: 1 }),
        ),
      );
      yield* sql`UPDATE factory_feature_runs SET restart_key=NULL`;
      yield* scheduler.retire("feat-1", { activeRunId: "replacement", generation: 1 });
      assert.lengthOf(yield* sql`SELECT * FROM factory_feature_runs WHERE retired=1`, 1);
      assert.lengthOf(
        yield* sql`SELECT * FROM factory_feature_children WHERE status='superseded'`,
        3,
      );
    }),
  ),
);

it.effect("a stale pass cannot record another revision over a confirmed correction", () =>
  inProcess(
    ":memory:",
    makeEngine(),
    makeProof(),
    Effect.gen(function* () {
      const scheduler = yield* FeatureScheduler;
      yield* scheduler.record(plan({ tickets: [ticket("A", [], "corrected")] }));
      const sql = yield* replacement;
      const attempt = (owner: typeof staleOwner) =>
        Effect.isFailure(scheduler.record(plan({ tickets: [ticket("A")], owner })));
      assert.isTrue(yield* attempt(staleOwner));
      assert.isTrue(yield* attempt({ activeRunId: "replacement", generation: 0 }));
      assert.isTrue(yield* attempt({ activeRunId: "original", generation: 1 }));
      yield* sql`UPDATE factory_feature_runs SET restart_key='restarting'`;
      assert.isTrue(yield* attempt({ activeRunId: "replacement", generation: 1 }));
      yield* sql`UPDATE factory_feature_runs SET retired=1,restart_key=NULL`;
      assert.isTrue(yield* attempt({ activeRunId: "replacement", generation: 1 }));
      assert.lengthOf(yield* sql`SELECT * FROM factory_feature_children`, 1);
    }),
  ),
);

it.effect("an unstarted ticket releases its reservation when prerequisite proof goes away", () => {
  const engine = makeEngine();
  const proof = makeProof();
  return inProcess(
    ":memory:",
    engine,
    proof,
    Effect.gen(function* () {
      const scheduler = yield* FeatureScheduler;
      const first = yield* scheduler.plan(plan());
      const a = child(first, "A");
      const b = child(first, "B");
      proof.byRequest.set(a.requestId, verified(a.runId!, "head-1"));
      engine.state.failBeforeStart.add(b.childKey);
      yield* scheduler.advance("feat-1");
      proof.byRequest.set(a.requestId, { state: "unverified" });
      yield* scheduler.advance("feat-1");
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(
        yield* sql`SELECT * FROM factory_feature_children WHERE status='planned' AND start_attempted=1`,
        0,
      );
      assert.strictEqual(engine.state.runsCreated, 2);
    }),
  );
});

it.effect("managed approval refuses the wrong run, restart, stale head and retired request", () => {
  const proof = makeProof();
  return inProcess(
    ":memory:",
    makeEngine(),
    proof,
    Effect.gen(function* () {
      const scheduler = yield* FeatureScheduler;
      const first = yield* scheduler.plan(plan());
      for (const id of ["A", "C"]) {
        const t = child(first, id);
        proof.byRequest.set(t.requestId, verified(t.runId!, id));
      }
      const b = child(yield* scheduler.advance("feat-1"), "B");
      proof.byRequest.set(b.requestId, verified(b.runId!, "B"));
      const integration = integrationOf({ A: "A", B: "B", C: "C" });
      yield* scheduler.recordIntegration({
        featureId: "feat-1",
        integration,
        proof: proofOf(integration),
      });
      const sql = yield* replacement;
      yield* sql`CREATE TABLE factory_execution_correlations(outer_run_id,interpreted_run_id,project_id,request_id)`;
      yield* sql`INSERT INTO factory_execution_correlations VALUES('replacement','interp-run-current','proj-1','req-pm-1')`;
      const save = (owner: typeof staleOwner) =>
        scheduler.recordIntegration({
          featureId: "feat-1",
          integration,
          proof: proofOf(integration),
          owner,
        });
      const current = { activeRunId: "replacement", generation: 1 };
      assert.isTrue(yield* Effect.isFailure(save(current)));
      yield* sql`UPDATE factory_feature_runs SET intended_head=ready_head`;
      assert.isTrue(yield* Effect.isFailure(save(staleOwner)));
      yield* save(current);
      const check = (runId = "current") => approvalOf("req-pm-1", runId, integration.head);
      assert.deepInclude(yield* check(), { approvable: true });
      const refused = { inFeature: true, approvable: false } as const;
      assert.deepInclude(yield* check("previous"), refused);
      yield* sql`UPDATE factory_feature_runs SET ready_head='other'`;
      assert.deepInclude(yield* check(), refused);
      yield* sql`UPDATE factory_feature_runs SET ready_head='int-B',restart_key='restarting'`;
      assert.deepInclude(yield* check(), refused);
      yield* sql`UPDATE factory_feature_runs SET restart_key=NULL`;
      yield* sql`UPDATE factory_feature_children SET status='superseded'`;
      assert.deepInclude(yield* check(), refused);
      yield* sql`UPDATE factory_feature_runs SET retired=1`;
      assert.deepInclude(yield* check(), refused);
    }),
  );
});

it.effect(
  "a replacement waits for the running dependent to stop even after its new parent passes",
  () => {
    const engine = makeEngine();
    const proof = makeProof();
    return inProcess(
      ":memory:",
      engine,
      proof,
      Effect.gen(function* () {
        const scheduler = yield* FeatureScheduler;
        const a = child(yield* scheduler.plan(plan()), "A");
        proof.byRequest.set(a.requestId, verified(a.runId!, "first"));
        const b = child(yield* scheduler.advance("feat-1"), "B");
        assert.isDefined(b.runId);
        engine.state.refuseCancel.add(b.runId!);
        const changed = yield* scheduler.plan(
          plan({ tickets: [ticket("A", [], "corrected"), ticket("B", ["A"]), ticket("C")] }),
        );
        const nextA = child(changed, "A");
        proof.byRequest.set(a.requestId, verified(nextA.runId!, "second"));
        const waiting = child(yield* scheduler.advance("feat-1"), "B");
        assert.deepInclude(waiting.waitingOn, { ticketId: "B", reason: "previous_run_stopping" });
        assert.isFalse(engine.state.startCalls.some((c) => c.key === waiting.childKey));
        engine.state.refuseCancel.clear();
        engine.hooks.onStart = (key) =>
          Effect.sync(() => {
            assert.strictEqual(key, waiting.childKey);
            assert.include(engine.state.cancelled, b.runId!);
          });
        const nextB = child(yield* scheduler.advance("feat-1"), "B");
        assert.strictEqual(nextB.status, "dispatched");
        assert.notStrictEqual(nextB.runId, b.runId);
      }),
    );
  },
);

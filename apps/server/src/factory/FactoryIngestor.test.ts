import { assert, it } from "@effect/vitest";
import { type FactoryRequestId, type OrchestrationV2StoredEvent } from "@t3tools/contracts";
import { factoryActivityViewAt } from "@t3tools/shared/factoryActivity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import { BudgetEnforcementPort } from "./e/ports/BudgetEnforcementPort.ts";
import { CredentialStatusPort } from "./e/ports/CredentialStatusPort.ts";
import * as FactoryAdmission from "./FactoryAdmission.ts";
import * as FactoryCoordinator from "./FactoryCoordinator.ts";
import { ingestStoredEvent, readIngestCursor, runIngestFollowLoop } from "./FactoryIngestor.ts";
import * as FactoryTurnHooks from "./FactoryTurnHooks.ts";

const T0 = 1_800_000_000_000;
let sequence = 0;

/** A stored upstream event with only the fields the mapping reads. */
const stored = (type: string, threadId: string, payload: unknown, atMs = T0) =>
  ({
    sequence: ++sequence,
    commandId: null,
    event: { type, threadId, occurredAt: DateTime.makeUnsafe(atMs), payload },
  }) as unknown as OrchestrationV2StoredEvent;

const thread = (id: string, lineage: Record<string, unknown> = {}) =>
  stored("thread.created", id, {
    id,
    title: `Thread ${id}`,
    lineage: {
      parentThreadId: null,
      rootThreadId: id,
      relationshipToParent: null,
      workflowStep: false,
      ...lineage,
    },
  });
const attempt = (threadId: string, id: string, status = "running", runId = `run-${threadId}`) =>
  stored("run-attempt.created", threadId, { id, runId, status });
const session = (threadId: string, id: string) =>
  stored("provider-session.attached", threadId, { id });
const turn = (
  threadId: string,
  id: string,
  runAttemptId: string,
  status: string,
  times: { readonly startedAt?: number; readonly completedAt?: number } = {},
) =>
  stored("provider-turn.updated", threadId, {
    id,
    runAttemptId,
    status,
    startedAt: times.startedAt === undefined ? null : DateTime.makeUnsafe(times.startedAt),
    completedAt: times.completedAt === undefined ? null : DateTime.makeUnsafe(times.completedAt),
  });
const item = (threadId: string, providerTurnId: string, fields: Record<string, unknown>) =>
  stored("turn-item.updated", threadId, {
    threadId,
    providerTurnId,
    updatedAt: DateTime.makeUnsafe(T0 + 1_000),
    ...fields,
  });

const ingest = (event: OrchestrationV2StoredEvent) => ingestStoredEvent(event, { replayed: false });
const labels = (requestId: string) =>
  Effect.gen(function* () {
    const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
    const events = yield* coordinator.readEvents({
      requestId: requestId as FactoryRequestId,
      afterSeq: 0,
    });
    return events.map((event) => [event.label, event.late]) as unknown[];
  });

const layer = Layer.mergeAll(
  FactoryCoordinator.layer,
  FactoryTurnHooks.layerNoop,
  FactoryAdmission.layerAdmitAll,
).pipe(Layer.provideMerge(Sqlite.layerMemory));

type TurnEnded = Parameters<FactoryTurnHooks.FactoryTurnHooksShape["turnEnded"]>[0];

/** The hooks these tests do not watch. */
const otherHooks = {
  turnStarted: () => Effect.void,
  attemptEnded: () => Effect.void,
  attemptRegistered: () => Effect.void,
};

it.layer(layer)("FactoryIngestor", (it) => {
  it.effect("maps a chat turn from the upstream event path onto current factory events", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const command = (status: string, exitCode?: number) =>
        item("t1", "p1", {
          id: "cmd-1",
          type: "command_execution",
          status,
          input: "vp test run --reporter=dot",
          ...(exitCode === undefined ? {} : { exitCode }),
        });
      const events = [
        thread("t1"),
        attempt("t1", "a1"),
        session("t1", "s1"),
        turn("t1", "p1", "a1", "running"),
        turn("t1", "p1", "a1", "running"),
        command("running"),
        command("running"),
        command("completed", 0),
        item("t1", "p1", {
          id: "file-1",
          type: "file_change",
          status: "completed",
          fileName: "src/App.tsx",
        }),
        stored("thread.archived", "t1", {}),
        stored("x.unmapped", "t1", { note: "private body text" }),
        turn("t1", "p1", "a1", "completed"),
      ];
      for (const event of events) yield* ingest(event);

      const requestId = "t1" as FactoryRequestId;
      const factoryEvents = yield* coordinator.readEvents({ requestId, afterSeq: 0 });
      assert.deepStrictEqual(
        factoryEvents.map((event) => [event.kind, event.label, event.late]) as unknown[],
        [
          ["liveness", "Runner connected", false],
          ["action", "Turn started", false],
          ["wait_opened", "vp test run", false],
          ["wait_closed", "vp test run", false],
          ["action", "Ran vp test run", false],
          ["action", "Edited App.tsx", false],
          ["unknown", "Unmapped upstream event", false],
          ["action", "Turn finished", false],
        ],
      );
      // The unmapped payload keeps only its type and size.
      assert.notInclude(JSON.stringify(factoryEvents), "private body text");
      const projection = yield* coordinator.readProjection(requestId);
      const view = factoryActivityViewAt(projection, T0 + 5_000);
      assert.strictEqual(view.state, "idle");
      assert.strictEqual(view.lastAction, "Turn finished");
      assert.strictEqual(projection.unknownCount, 1);
      assert.deepStrictEqual(projection.openWaits, {});
      assert.strictEqual(yield* readIngestCursor(), events.at(-1)?.sequence);
    }),
  );

  it.effect("puts a subagent's events in its root request under its own step", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      for (const event of [
        thread("root"),
        thread("child", {
          parentThreadId: "root",
          rootThreadId: "root",
          relationshipToParent: "subagent",
        }),
        attempt("child", "child-a1"),
        session("child", "child-s1"),
        turn("child", "child-p1", "child-a1", "running"),
      ]) {
        yield* ingest(event);
      }
      const events = yield* coordinator.readEvents({
        requestId: "root" as FactoryRequestId,
        afterSeq: 0,
      });
      assert.deepStrictEqual(
        events.map((event) => [event.stepId, event.kind, event.late]) as unknown[],
        [
          ["step:child", "liveness", false],
          ["step:child", "action", false],
        ],
      );
      const targets = yield* coordinator.currentTargets("root" as FactoryRequestId);
      assert.deepStrictEqual(
        targets.map((target) => [target.stepId, target.parentStepId, target.turnOpen]) as unknown[],
        [["step:child", "step:root", true]],
      );
    }),
  );

  it.effect("ends an open turn before a new one starts, and fences the old turn's items", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      for (const event of [
        thread("t2"),
        attempt("t2", "t2-a1"),
        session("t2", "t2-s1"),
        turn("t2", "t2-p1", "t2-a1", "running"),
        turn("t2", "t2-p2", "t2-a1", "running"),
        item("t2", "t2-p1", { id: "old", type: "assistant_message", status: "completed" }),
      ]) {
        yield* ingest(event);
      }
      const events = yield* coordinator.readEvents({
        requestId: "t2" as FactoryRequestId,
        afterSeq: 0,
      });
      assert.deepStrictEqual(
        events.map((event) => [event.label, event.turnEpoch, event.late]) as unknown[],
        [
          ["Runner connected", null, false],
          ["Turn started", 1, false],
          ["Turn interrupted", 1, false],
          ["Turn started", 2, false],
          ["Replied", 1, true],
        ],
      );
    }),
  );

  it.effect("keeps a queued follow-up from taking the lease while the previous turn runs", () =>
    Effect.gen(function* () {
      for (const event of [
        thread("q"),
        attempt("q", "q-a1"),
        session("q", "q-s1"),
        turn("q", "q-p1", "q-a1", "running"),
        attempt("q", "q-a2", "pending", "run-q-2"),
        item("q", "q-p1", { id: "q-msg", type: "assistant_message", status: "completed" }),
        turn("q", "q-p1", "q-a1", "completed"),
        attempt("q", "q-a1", "completed"),
        stored("run-attempt.updated", "q", { id: "q-a2", runId: "run-q-2", status: "running" }),
        turn("q", "q-p2", "q-a2", "running"),
      ]) {
        yield* ingest(event);
      }
      assert.deepStrictEqual(yield* labels("q"), [
        ["Runner connected", false],
        ["Turn started", false],
        ["Replied", false],
        ["Turn finished", false],
        ["Attempt ended", false],
        ["Runner connected", false],
        ["Turn started", false],
      ]);
    }),
  );

  it.effect("stores a superseded attempt's or unknown turn's item as late", () =>
    Effect.gen(function* () {
      for (const event of [
        thread("d"),
        attempt("d", "d-a1"),
        session("d", "d-s1"),
        turn("d", "d-p1", "d-a1", "running"),
        attempt("d", "d-a2", "running", "run-d-2"),
        turn("d", "d-p2", "d-a2", "running"),
        item("d", "d-p1", { id: "d-old", type: "assistant_message", status: "completed" }),
        item("d", "d-unknown", { id: "d-other", type: "assistant_message", status: "completed" }),
      ]) {
        yield* ingest(event);
      }
      assert.deepStrictEqual((yield* labels("d")).slice(-2), [
        ["Replied", true],
        ["Replied", true],
      ]);
    }),
  );

  it.effect("gives threads that share a provider session their own emitters", () =>
    Effect.gen(function* () {
      for (const event of [
        thread("sa"),
        thread("sb"),
        attempt("sa", "sa-a1"),
        attempt("sb", "sb-a1"),
        session("sa", "shared"),
        turn("sa", "sa-p1", "sa-a1", "running"),
        session("sb", "shared"),
        turn("sb", "sb-p1", "sb-a1", "running"),
        item("sa", "sa-p1", { id: "sa-msg", type: "assistant_message", status: "completed" }),
      ]) {
        yield* ingest(event);
      }
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const events = yield* coordinator.readEvents({
        requestId: "sa" as FactoryRequestId,
        afterSeq: 0,
      });
      // The other thread's handshake leaves this thread's emitter epoch alone.
      assert.deepStrictEqual(
        events.map((event) => [event.label, event.emitterEpoch, event.late]) as unknown[],
        [
          ["Runner connected", 1, false],
          ["Turn started", 1, false],
          ["Replied", 1, false],
        ],
      );
    }),
  );

  it.effect("stamps replayed turn markers with upstream's turn times", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      for (const event of [
        thread("h"),
        attempt("h", "h-a1"),
        session("h", "h-s1"),
        turn("h", "h-p1", "h-a1", "running", { startedAt: T0 + 2_000 }),
        turn("h", "h-p1", "h-a1", "completed", { startedAt: T0 + 2_000, completedAt: T0 + 9_000 }),
      ]) {
        yield* ingestStoredEvent(event, { replayed: true });
      }
      const events = yield* coordinator.readEvents({
        requestId: "h" as FactoryRequestId,
        afterSeq: 0,
      });
      assert.deepStrictEqual(
        events.slice(1).map((event) => [event.label, event.observedAt]) as unknown[],
        [
          ["Turn started", T0 + 2_000],
          ["Turn finished", T0 + 9_000],
        ],
      );
    }),
  );

  it.effect("puts a workflow run's steps in one request, with their subagents", () =>
    Effect.gen(function* () {
      const step = (id: string) =>
        stored("thread.created", id, {
          id,
          title: `Step ${id}`,
          workflowRun: { environmentId: "env", runId: "wf-1", workflow: "w", step: id },
          lineage: {
            parentThreadId: null,
            rootThreadId: id,
            relationshipToParent: null,
            workflowStep: true,
          },
        });
      for (const event of [
        step("w1"),
        step("w2"),
        thread("w1-sub", {
          parentThreadId: "w1",
          rootThreadId: "w1",
          relationshipToParent: "subagent",
        }),
        attempt("w2", "w2-a1"),
        attempt("w1-sub", "w1-sub-a1"),
      ]) {
        yield* ingest(event);
      }
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const targets = yield* coordinator.currentTargets("workflow:wf-1" as FactoryRequestId);
      assert.deepStrictEqual(
        targets.map((target) => [target.stepId, target.parentStepId]).toSorted() as unknown[],
        [
          ["step:w1-sub", "step:w1"],
          ["step:w2", null],
        ],
      );
    }),
  );

  it.effect("runs the turn hook in the ingest step for both ways a turn ends", () =>
    Effect.gen(function* () {
      const ended: TurnEnded[] = [];
      const recording = {
        ...otherHooks,
        turnEnded: (input: TurnEnded) => Effect.sync(() => void ended.push(input)),
      };
      const failing = {
        ...otherHooks,
        turnEnded: () => Effect.fail(new FactoryTurnHooks.FactoryTurnHookError({ hook: "test" })),
      };
      const ingestWith =
        (hooks: FactoryTurnHooks.FactoryTurnHooksShape) => (event: OrchestrationV2StoredEvent) =>
          ingest(event).pipe(Effect.provideService(FactoryTurnHooks.FactoryTurnHooks, hooks));
      for (const event of [
        thread("hook"),
        attempt("hook", "hook-a1"),
        session("hook", "hook-s1"),
        turn("hook", "hook-p1", "hook-a1", "running"),
        turn("hook", "hook-p2", "hook-a1", "running"),
      ]) {
        yield* ingestWith(recording)(event);
      }
      assert.deepStrictEqual(
        ended.map(({ turnEpoch, reason }) => [turnEpoch, reason]),
        [[1, "interrupted"]],
      );

      // A failing hook rolls the turn's end back with the step; the retry ends it once.
      const before = yield* readIngestCursor();
      const beforeLabels = yield* labels("hook");
      const completed = turn("hook", "hook-p2", "hook-a1", "completed");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(ingestWith(failing)(completed))));
      assert.strictEqual(yield* readIngestCursor(), before);
      assert.deepStrictEqual(yield* labels("hook"), beforeLabels);
      yield* ingestWith(recording)(completed);
      assert.deepStrictEqual(
        ended.map(({ turnEpoch, reason }) => [turnEpoch, reason]),
        [
          [1, "interrupted"],
          [2, "completed"],
        ],
      );
      assert.strictEqual((yield* labels("hook")).length, beforeLabels.length + 1);
    }),
  );

  it.effect("tells steering when a turn starts and an attempt registers or ends (B1-14)", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const recording: FactoryTurnHooks.FactoryTurnHooksShape = {
        turnEnded: (input) =>
          Effect.sync(() => void calls.push(`turnEnded ${input.attemptId} ${input.turnEpoch}`)),
        turnStarted: (input) =>
          Effect.sync(() => void calls.push(`turnStarted ${input.attemptId} ${input.turnEpoch}`)),
        attemptEnded: (input) =>
          Effect.sync(() => void calls.push(`attemptEnded ${input.attemptId}`)),
        attemptRegistered: (input) =>
          Effect.sync(() => void calls.push(`attemptRegistered ${input.attemptId} ${input.runId}`)),
      };
      for (const event of [
        thread("hooks"),
        attempt("hooks", "hooks-a1", "running", "run-1"),
        session("hooks", "hooks-s1"),
        turn("hooks", "hooks-p1", "hooks-a1", "running"),
        turn("hooks", "hooks-p1", "hooks-a1", "completed"),
        attempt("hooks", "hooks-a1", "completed", "run-1"),
        // The continuation's run, then one that supersedes it while it still runs.
        attempt("hooks", "hooks-a2", "running", "run-2"),
        turn("hooks", "hooks-p2", "hooks-a2", "running"),
        attempt("hooks", "hooks-a3", "running", "run-3"),
        // A replayed registration changes nothing.
        attempt("hooks", "hooks-a3", "running", "run-3"),
      ]) {
        yield* ingest(event).pipe(
          Effect.provideService(FactoryTurnHooks.FactoryTurnHooks, recording),
        );
      }
      assert.deepStrictEqual(calls, [
        "attemptRegistered hooks-a1 run-1",
        "turnStarted hooks-a1 1",
        "turnEnded hooks-a1 1",
        "attemptEnded hooks-a1",
        "attemptRegistered hooks-a2 run-2",
        "turnStarted hooks-a2 1",
        "turnEnded hooks-a2 1",
        "attemptEnded hooks-a2",
        "attemptRegistered hooks-a3 run-3",
      ]);
    }),
  );

  it.effect("ends an open turn, hook included, when its attempt is cancelled first", () =>
    Effect.gen(function* () {
      const ended: TurnEnded[] = [];
      const recording = {
        ...otherHooks,
        turnEnded: (input: TurnEnded) => Effect.sync(() => void ended.push(input)),
      };
      // Startup recovery publishes the attempt's cancellation before its turn's.
      for (const event of [
        thread("recover"),
        attempt("recover", "recover-a1"),
        session("recover", "recover-s1"),
        turn("recover", "recover-p1", "recover-a1", "running"),
        attempt("recover", "recover-a1", "cancelled"),
        turn("recover", "recover-p1", "recover-a1", "cancelled"),
      ]) {
        yield* ingest(event).pipe(
          Effect.provideService(FactoryTurnHooks.FactoryTurnHooks, recording),
        );
      }
      assert.deepStrictEqual(
        ended.map(({ attemptId, turnEpoch, reason }) => [attemptId, turnEpoch, reason]),
        [["recover-a1", 1, "interrupted"]],
      );
    }),
  );

  it.effect("ends the superseded attempt's open turn, hook included, before its replacement", () =>
    Effect.gen(function* () {
      const ended: TurnEnded[] = [];
      const recording = {
        ...otherHooks,
        turnEnded: (input: TurnEnded) => Effect.sync(() => void ended.push(input)),
      };
      for (const event of [
        thread("replace"),
        attempt("replace", "replace-a1"),
        session("replace", "replace-s1"),
        turn("replace", "replace-p1", "replace-a1", "running"),
        attempt("replace", "replace-a2", "running", "run-replace-2"),
        // The old turn's own end arrives after the replacement and is ignored.
        turn("replace", "replace-p1", "replace-a1", "completed"),
        turn("replace", "replace-p2", "replace-a2", "running"),
        // A replay of the superseded attempt changes nothing: a2's turn stays open.
        attempt("replace", "replace-a1"),
      ]) {
        yield* ingest(event).pipe(
          Effect.provideService(FactoryTurnHooks.FactoryTurnHooks, recording),
        );
      }
      assert.deepStrictEqual(
        ended.map(({ attemptId, turnEpoch, reason }) => [attemptId, turnEpoch, reason]),
        [["replace-a1", 1, "interrupted"]],
      );
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const [target] = yield* coordinator.currentTargets("replace" as FactoryRequestId);
      assert.deepStrictEqual([target?.attemptId, target?.turnOpen], ["replace-a2", true]);
    }),
  );

  it.effect("keeps a thread stock when draining refuses its new request, even after a lift", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const mode = { admits: true };
      const ingestUnder = (event: OrchestrationV2StoredEvent) =>
        ingest(event).pipe(
          Effect.provideService(FactoryAdmission.FactoryAdmission, {
            admitsNewRequest: Effect.sync(() => mode.admits),
          }),
        );
      const subagentOf = (id: string, root: string) =>
        thread(id, { parentThreadId: root, rootThreadId: root, relationshipToParent: "subagent" });
      // An existing request, placed while open.
      for (const event of [
        thread("kept"),
        attempt("kept", "kept-a1"),
        session("kept", "kept-s1"),
      ]) {
        yield* ingestUnder(event);
      }
      mode.admits = false;
      for (const event of [
        // A new root, its subagent, and a thread first seen through a later event: all stock.
        thread("drained"),
        attempt("drained", "drained-a1"),
        subagentOf("drained-sub", "drained"),
        attempt("drained-sub", "drained-sub-a1"),
        attempt("unseen", "unseen-a1"),
        // The existing request keeps working, and its new subagent joins it.
        subagentOf("kept-sub", "kept"),
        attempt("kept-sub", "kept-sub-a1"),
        turn("kept", "kept-p1", "kept-a1", "running"),
      ]) {
        yield* ingestUnder(event);
      }
      mode.admits = true;
      yield* ingestUnder(session("drained", "drained-s1"));

      const stock = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM factory_stock_threads ORDER BY thread_id
      `;
      assert.deepStrictEqual(
        stock.map((row) => row.thread_id),
        ["drained", "drained-sub", "unseen"],
      );
      const placed = yield* sql<{ readonly thread_id: string; readonly request_id: string }>`
        SELECT thread_id, request_id FROM factory_threads
        WHERE thread_id IN ('drained', 'drained-sub', 'unseen', 'kept', 'kept-sub')
        ORDER BY thread_id
      `;
      assert.deepStrictEqual(
        placed.map((row) => [row.thread_id, row.request_id]),
        [
          ["kept", "kept"],
          ["kept-sub", "kept"],
        ],
      );
      for (const requestId of ["drained", "unseen"]) {
        assert.deepStrictEqual(yield* labels(requestId), []);
      }
      assert.deepStrictEqual((yield* labels("kept")).at(-1), ["Turn started", false]);
    }),
  );

  it.effect("places a thread whose role committed at creation where the role row says (Q7)", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const role = (threadId: string, requestKey: string) => sql`
        INSERT INTO factory_thread_roles (
          thread_id, role, request_key, root_thread_id, creation_path, written_by, written_at
        ) VALUES (${threadId}, 'builder', ${requestKey}, ${threadId}, 'web/root', 'test', 0)
      `;
      const drained = (event: OrchestrationV2StoredEvent) =>
        ingest(event).pipe(
          Effect.provideService(FactoryAdmission.FactoryAdmission, {
            admitsNewRequest: Effect.succeed(false),
          }),
        );
      // Admitted at creation; the drain began before the ingestor saw it.
      yield* role("q7-root", "q7-root");
      yield* drained(thread("q7-root"));
      // A fork admitted at creation, and its subagent whose lineage root the drain refused.
      yield* role("q7-fork", "q7-fork");
      yield* drained(
        thread("q7-fork", { parentThreadId: "q7-root", relationshipToParent: "fork" }),
      );
      yield* drained(thread("q7-refused"));
      yield* role("q7-fork-sub", "q7-fork");
      yield* drained(
        thread("q7-fork-sub", {
          parentThreadId: "q7-fork",
          rootThreadId: "q7-refused",
          relationshipToParent: "subagent",
        }),
      );
      const placed = yield* sql<{ readonly thread_id: string; readonly request_id: string }>`
        SELECT thread_id, request_id FROM factory_threads
        WHERE thread_id LIKE 'q7-%' ORDER BY thread_id
      `;
      assert.deepStrictEqual(
        placed.map((row) => [row.thread_id, row.request_id]),
        [
          ["q7-fork", "q7-fork"],
          ["q7-fork-sub", "q7-fork"],
          ["q7-root", "q7-root"],
        ],
      );
      const stock = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM factory_stock_threads WHERE thread_id LIKE 'q7-%'
      `;
      assert.deepStrictEqual(
        stock.map((row) => row.thread_id),
        ["q7-refused"],
      );
    }),
  );

  it.effect("keeps a request started through the fallback when draining begins after it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const mode = { admits: true };
      const ingestUnder = (event: OrchestrationV2StoredEvent) =>
        ingest(event).pipe(
          Effect.provideService(FactoryAdmission.FactoryAdmission, {
            admitsNewRequest: Effect.sync(() => mode.admits),
          }),
        );
      // Queued attempts do no factory work, so they never ask admission.
      mode.admits = false;
      yield* ingestUnder(attempt("early", "early-a0", "queued"));
      mode.admits = true;
      yield* ingestUnder(attempt("early", "early-a1"));
      mode.admits = false;
      yield* ingestUnder(session("early", "early-s1"));
      const stock = yield* sql`SELECT 1 FROM factory_stock_threads WHERE thread_id = 'early'`;
      assert.strictEqual(stock.length, 0);
      assert.deepStrictEqual(yield* labels("early"), [["Runner connected", false]]);
    }),
  );

  it.effect("rolls the step back when admission cannot be read", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const before = yield* readIngestCursor();
      const failed = yield* Effect.exit(
        ingest(thread("unreadable")).pipe(
          Effect.provideService(FactoryAdmission.FactoryAdmission, {
            admitsNewRequest: Effect.fail(new FactoryAdmission.FactoryAdmissionError({})),
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(failed));
      assert.strictEqual(yield* readIngestCursor(), before);
      const stock = yield* sql`SELECT 1 FROM factory_stock_threads WHERE thread_id = 'unreadable'`;
      assert.strictEqual(stock.length, 0);
    }),
  );

  it.effect("rolls a failed event back with its cursor, so a retry ingests it once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const event of [
        thread("r"),
        attempt("r", "r-a1"),
        session("r", "r-s1"),
        turn("r", "r-p1", "r-a1", "running"),
      ]) {
        yield* ingest(event);
      }
      const before = yield* readIngestCursor();
      const reply = item("r", "r-p1", {
        id: "r-msg",
        type: "assistant_message",
        status: "completed",
      });
      yield* sql`ALTER TABLE factory_ingest_cursor RENAME TO away_cursor`;
      const failed = yield* Effect.exit(ingest(reply));
      yield* sql`ALTER TABLE away_cursor RENAME TO factory_ingest_cursor`;
      assert.isTrue(Exit.isFailure(failed));
      assert.strictEqual(yield* readIngestCursor(), before);
      const beforeFailure = [
        ["Runner connected", false],
        ["Turn started", false],
      ];
      assert.deepStrictEqual(yield* labels("r"), beforeFailure);

      yield* ingest(reply);
      assert.strictEqual(yield* readIngestCursor(), reply.sequence);
      assert.deepStrictEqual(yield* labels("r"), [...beforeFailure, ["Replied", false]]);
    }),
  );

  it.effect("keys repeated failures on an HMAC of the command, never its text (Fable 15:55)", () =>
    Effect.gen(function* () {
      const coordinator = yield* FactoryCoordinator.FactoryCoordinator;
      const sql = yield* SqlClient.SqlClient;
      const run = (threadId: string, id: string, input: string) =>
        item(threadId, `p-${threadId}`, {
          id,
          type: "command_execution",
          status: "completed",
          input,
          exitCode: 1,
        });
      for (const threadId of ["hk1", "hk2"]) {
        yield* ingest(thread(threadId));
        yield* ingest(attempt(threadId, `a-${threadId}`));
        yield* ingest(session(threadId, `s-${threadId}`));
        yield* ingest(turn(threadId, `p-${threadId}`, `a-${threadId}`, "running"));
      }
      yield* ingest(run("hk1", "c1", "npm run verify"));
      yield* ingest(run("hk1", "c2", "/bin/zsh -lc '  npm run verify  '"));
      yield* ingest(run("hk1", "c3", "npm run build:link"));
      yield* ingest(run("hk2", "c4", "npm run verify"));

      const keys = (requestId: string) =>
        coordinator
          .readEvents({ requestId: requestId as FactoryRequestId, afterSeq: 0 })
          .pipe(
            Effect.map((events) =>
              events
                .filter((event) => event.kind === "wait_closed")
                .map((event) => [
                  event.label,
                  (event.payload as { commandKey?: string }).commandKey,
                ]),
            ),
          );
      const [verify, wrapped, build] = yield* keys("hk1");
      // The label stays coarse; the key tells the commands apart and matches after trimming.
      assert.deepStrictEqual(
        [verify?.[0], wrapped?.[0], build?.[0]],
        ["npm run", "npm run", "npm run"],
      );
      assert.match(String(verify?.[1]), /^[0-9a-f]{64}$/);
      assert.strictEqual(wrapped?.[1], verify?.[1]);
      assert.notStrictEqual(build?.[1], verify?.[1]);
      // Another request has its own secret, so the same command gets a different key.
      const [other] = yield* keys("hk2");
      assert.notStrictEqual(other?.[1], verify?.[1]);
      // Neither the command text nor the secret reaches a stored event.
      const secrets = yield* sql<{ readonly secret: string }>`
        SELECT secret FROM factory_request_secrets WHERE request_id IN ('hk1', 'hk2')
      `;
      assert.strictEqual(secrets.length, 2);
      const stored = JSON.stringify(
        yield* sql`SELECT event_json FROM factory_events WHERE request_id IN ('hk1', 'hk2')`,
      );
      for (const text of ["verify", "build:link", ...secrets.map((row) => row.secret)]) {
        assert.notInclude(stored, text);
      }
    }),
  );

  it.effect(
    "R2-S1-07: budget_cap_reached and credential_revoked on registerAttempt record refusal outcomes and advance cursor",
    () =>
      Effect.gen(function* () {
        yield* ingest(thread("guard-budget"));
        const budgetAttempt = attempt("guard-budget", "att-budget-1");
        yield* ingest(budgetAttempt).pipe(
          Effect.provide(
            Layer.mock(BudgetEnforcementPort, {
              checkCanProceed: () =>
                Effect.succeed({
                  allowed: false as const,
                  scopeKind: "request" as const,
                  scopeId: "guard-budget",
                  reason: "max_turns" as const,
                  message: "Turn cap reached for request",
                  usage: {
                    budgetId: "budget:guard" as never,
                    scopeKind: "request" as const,
                    scopeId: "guard-budget" as never,
                    projectId: "proj:guard-budget" as never,
                    cap: {
                      maxTurns: 1,
                      maxDurationMs: null,
                      maxCostUsd: null,
                    } as never,
                    spentTurns: 1,
                    spentDurationMs: 0,
                    spentCostUsd: 0,
                    exceeded: true,
                    exceededReason: "max_turns" as const,
                    updatedAtMs: 0,
                  },
                }),
              recordUsage: () =>
                Effect.succeed({
                  projectBudget: null,
                  requestBudget: null,
                  breached: false,
                  breachReason: null,
                }),
            }),
          ),
        );
        // Cursor advanced instead of rolling back and crashing the ingestor!
        assert.strictEqual(yield* readIngestCursor(), budgetAttempt.sequence);
        const budgetLabels = (yield* labels("guard-budget")) as Array<[string, boolean]>;
        assert.isTrue(
          budgetLabels.some(([label]) => label === "Attempt refused (budget cap reached)"),
        );

        yield* ingest(thread("guard-cred"));
        const credAttempt = attempt("guard-cred", "att-cred-1");
        yield* ingest(credAttempt).pipe(
          Effect.provide(
            Layer.mock(CredentialStatusPort, {
              assertNotRevokedForEffect: () =>
                Effect.succeed({
                  allowed: false,
                  credentialId: null,
                  reason: "Credential revoked",
                }),
            }),
          ),
        );
        assert.strictEqual(yield* readIngestCursor(), credAttempt.sequence);
        const credLabels = (yield* labels("guard-cred")) as Array<[string, boolean]>;
        assert.isTrue(
          credLabels.some(([label]) => label === "Attempt refused (credential revoked)"),
        );
      }),
  );

  it.effect(
    "R2-S1-07: runIngestFollowLoop backs off indefinitely on read_only_recovery and resumes once recovery ends",
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        // Fail 8 times (> maxNonRecoveryRetries=2) with read_only_recovery, then succeed.
        const fiber = yield* Effect.forkChild(
          runIngestFollowLoop(
            Effect.suspend(() => {
              attempts += 1;
              if (attempts <= 8) {
                return Effect.fail(
                  new FactoryCoordinator.FactoryCoordinatorError({
                    operation: "registerAttempt:read_only_recovery",
                    cause: "Coordinator in read-only recovery mode",
                  }),
                );
              }
              return Effect.void;
            }),
            {
              maxNonRecoveryRetries: 2,
              baseRetryDelayMs: 10,
              maxRecoveryDelayMs: 20,
            },
          ),
        );
        for (let i = 0; i < 10; i += 1) {
          yield* TestClock.adjust("50 millis");
        }
        yield* Fiber.join(fiber);
        assert.strictEqual(attempts, 9);
      }),
  );
});

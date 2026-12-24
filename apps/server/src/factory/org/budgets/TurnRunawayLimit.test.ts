import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { OperatorAlertInput } from "../../notifications/OperatorAlerts.ts";
import {
  DEFAULT_TURN_RUNAWAY_LIMITS,
  type TurnRunawayLimits,
  handleTurnRunawayTrip,
  makeTurnRunawayFollower,
  makeTurnRunawayTracker,
  TurnRunawayHandlingError,
} from "./TurnRunawayLimit.ts";

const limits: TurnRunawayLimits = {
  mode: "report",
  maxTokens: 1_000,
  maxToolCalls: 5,
  maxRepeatedToolCalls: 3,
};

// Only the fields the tracker reads; the full upstream shapes carry far more.
const turnEvent = (status: string, turnTokenUsage?: object, turnId = "turn-1") =>
  ({
    event: {
      type: "provider-turn.updated",
      threadId: "thread-1",
      payload: { id: turnId, runAttemptId: "attempt-1", status, turnTokenUsage },
    },
  }) as unknown as OrchestrationV2StoredEvent;

const commandEvent = (
  itemId: string,
  input: string,
  result: { readonly status?: string; readonly output?: string; readonly turnId?: string } = {},
) =>
  ({
    event: {
      type: "turn-item.updated",
      threadId: "thread-1",
      payload: {
        id: itemId,
        threadId: "thread-1",
        providerTurnId: result.turnId ?? "turn-1",
        type: "command_execution",
        status: result.status ?? "completed",
        input,
        exitCode: 1,
        output: result.output ?? "1 failed: cart total is wrong",
      },
    },
  }) as unknown as OrchestrationV2StoredEvent;

describe("TurnRunawayLimit tracker", () => {
  it("trips when one turn repeats the same call with the same result in a row", () => {
    const tracker = makeTurnRunawayTracker(limits);
    tracker.observe(turnEvent("running"));
    assert.isUndefined(tracker.observe(commandEvent("item-1", "pnpm test", { status: "running" })));
    assert.isUndefined(tracker.observe(commandEvent("item-1", "pnpm test")));
    // One call updated many times is still one call; timings in the output do not count.
    assert.isUndefined(tracker.observe(commandEvent("item-1", "pnpm test")));
    assert.isUndefined(
      tracker.observe(
        commandEvent("item-2", " pnpm test ", { output: "2 failed: cart total is wrong" }),
      ),
    );
    const trip = tracker.observe(commandEvent("item-3", "pnpm test"));
    assert.deepInclude(trip, {
      reason: "repeated_tool_call",
      maxRepeats: 3,
      toolCalls: 3,
      runAttemptId: "attempt-1",
    });
    tracker.markHandled("turn-1");
    assert.isUndefined(tracker.observe(commandEvent("item-4", "pnpm test")));
  });

  it("lets a test loop run while its result changes or other calls come between", () => {
    const tracker = makeTurnRunawayTracker({ ...limits, maxToolCalls: 100 });
    const outputs = ["3 failed", "2 failed", "2 failed", "1 failed", "0 failed", "0 failed"];
    for (const [index, output] of outputs.entries()) {
      assert.isUndefined(tracker.observe(commandEvent(`run-${index}`, "pnpm test", { output })));
      assert.isUndefined(
        tracker.observe(commandEvent(`edit-${index}`, `sed -i s/a/b/ cart.ts`, {})),
      );
    }
  });

  it("keeps the busiest turns when it must forget one", () => {
    const tracker = makeTurnRunawayTracker({ ...limits, maxRepeatedToolCalls: 1_000 });
    tracker.observe(commandEvent("busy-0", "pnpm test", { turnId: "busy" }));
    for (let turn = 0; turn < 1_000; turn++) {
      tracker.observe(commandEvent(`item-${turn}`, "ls", { turnId: `quiet-${turn}` }));
      if (turn % 100 === 0)
        tracker.observe(commandEvent(`busy-${turn + 1}`, "pnpm test", { turnId: "busy" }));
    }
    assert.strictEqual(tracker.trackedTurns(), 1_000);
    const calls = [1, 2, 3].map((n) =>
      tracker.observe(commandEvent(`more-${n}`, `cat ${n}`, { turnId: "busy" })),
    );
    // The busy turn kept its count of 11 calls, so it crosses the limit of 5.
    assert.deepInclude(calls[0], { reason: "tool_calls", toolCalls: 12 });
  });

  it("trips on many different tool calls and on tokens", () => {
    const calls = makeTurnRunawayTracker(limits);
    const trips = ["a", "b", "c", "d", "e"].map((name) =>
      calls.observe(commandEvent(`item-${name}`, `cat ${name}.txt`)),
    );
    assert.deepInclude(trips[4], { reason: "tool_calls", toolCalls: 5 });

    const tokens = makeTurnRunawayTracker(limits);
    assert.isUndefined(
      tokens.observe(
        turnEvent("running", {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          // Cached reads weigh a tenth: 100 fresh + 500 cached + 300 output = 900.
          inputTokens: 5_100,
          cachedInputTokens: 5_000,
          outputTokens: 300,
        }),
      ),
    );
    const trip = tokens.observe(
      turnEvent("running", {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 900,
        outputTokens: 200,
      }),
    );
    assert.deepInclude(trip, { reason: "tokens", tokens: 1_100 });
  });

  it("forgets a turn when it ends", () => {
    const tracker = makeTurnRunawayTracker(limits);
    tracker.observe(commandEvent("item-1", "ls"));
    assert.strictEqual(tracker.trackedTurns(), 1);
    tracker.observe(turnEvent("completed"));
    assert.strictEqual(tracker.trackedTurns(), 0);
  });

  it("defaults to report only", () => {
    assert.strictEqual(DEFAULT_TURN_RUNAWAY_LIMITS.mode, "report");
  });
});

describe("TurnRunawayLimit trip handling", () => {
  const trip = {
    providerTurnId: "turn-1",
    threadId: "thread-1" as never,
    runAttemptId: "attempt-1",
    reason: "repeated_tool_call" as const,
    tokens: 0,
    toolCalls: 30,
    maxRepeats: 10,
  };
  const recorder = () => {
    const alerts: Array<OperatorAlertInput> = [];
    const interrupts: Array<{ readonly runId: string; readonly commandId: string }> = [];
    return {
      alerts,
      interrupts,
      deps: {
        resolveOwner: (attemptId: string) =>
          Effect.succeed(
            attemptId === "attempt-1"
              ? { projectId: "proj-1", requestId: "req-1", runId: "run-1" }
              : undefined,
          ),
        alert: (input: OperatorAlertInput) => Effect.sync(() => alerts.push(input)),
        interruptRun: (input: { readonly runId: string; readonly commandId: string }) =>
          Effect.sync(() => interrupts.push({ runId: input.runId, commandId: input.commandId })),
      },
    };
  };

  it.effect("report mode alerts and lets the turn run", () =>
    Effect.gen(function* () {
      const { alerts, interrupts, deps } = recorder();
      const outcome = yield* handleTurnRunawayTrip(trip, { ...limits, mode: "report" }, deps);
      assert.strictEqual(outcome, "reported");
      assert.deepStrictEqual(interrupts, []);
      assert.deepStrictEqual(alerts, [
        {
          projectId: "proj-1",
          kind: "turn_runaway",
          subject: "run run-1",
          reason:
            "One turn made the same tool call with the same result 10 times in a row (limit 3). Report only: the turn kept running.",
          requestId: "req-1",
          runId: "run-1",
        },
      ]);
    }),
  );

  it.effect("enforce mode interrupts the run and says so", () =>
    Effect.gen(function* () {
      const { alerts, interrupts, deps } = recorder();
      const outcome = yield* handleTurnRunawayTrip(trip, { ...limits, mode: "enforce" }, deps);
      assert.strictEqual(outcome, "stopped");
      assert.deepStrictEqual(interrupts, [
        { runId: "run-1", commandId: "factory:turn-limit:turn-1" },
      ]);
      assert.strictEqual(
        alerts[0]?.reason,
        "One turn made the same tool call with the same result 10 times in a row (limit 3). Factory stopped the turn.",
      );
    }),
  );

  it.effect("a failed stop gets its own subject so earlier alerts cannot suppress it", () =>
    Effect.gen(function* () {
      const { alerts, deps } = recorder();
      const outcome = yield* handleTurnRunawayTrip(
        trip,
        { ...limits, mode: "enforce" },
        { ...deps, interruptRun: () => Effect.die("orchestrator unavailable") },
      );
      assert.strictEqual(outcome, "reported");
      assert.deepInclude(alerts[0], { subject: "run run-1 (not stopped)" });
      assert.include(alerts[0]?.reason, "Factory could not stop the turn; check it now.");
    }),
  );

  it.effect("ignores a turn outside the factory", () =>
    Effect.gen(function* () {
      const { alerts, interrupts, deps } = recorder();
      const outcome = yield* handleTurnRunawayTrip(
        { ...trip, runAttemptId: "someone-else" },
        { ...limits, mode: "enforce" },
        deps,
      );
      assert.strictEqual(outcome, "not_factory");
      assert.deepStrictEqual([alerts, interrupts], [[], []]);
    }),
  );

  it.effect("keeps a trip it could not handle and handles it on the turn's next event", () =>
    Effect.gen(function* () {
      const { alerts, interrupts, deps } = recorder();
      let lookups = 0;
      const flaky = {
        ...deps,
        resolveOwner: (attemptId: string) =>
          ++lookups === 1
            ? Effect.fail(
                new TurnRunawayHandlingError({
                  operation: "resolve_owner",
                  cause: "database is locked",
                }),
              )
            : deps.resolveOwner(attemptId),
      };
      const follower = makeTurnRunawayFollower({ ...limits, mode: "enforce" }, flaky);
      yield* follower.onEvent(turnEvent("running"));
      for (const n of [1, 2, 3]) yield* follower.onEvent(commandEvent(`item-${n}`, "pnpm test"));
      assert.deepStrictEqual([alerts.length, interrupts.length], [0, 0]);
      yield* follower.onEvent(commandEvent("item-4", "pnpm test"));
      assert.deepStrictEqual([alerts.length, interrupts.length], [1, 1]);
      yield* follower.onEvent(commandEvent("item-5", "pnpm test"));
      assert.deepStrictEqual([alerts.length, interrupts.length], [1, 1]);
    }),
  );
});

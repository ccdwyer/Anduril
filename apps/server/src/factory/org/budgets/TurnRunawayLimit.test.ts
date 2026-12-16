import type { OrchestrationV2StoredEvent } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { OperatorAlertInput } from "../../notifications/OperatorAlerts.ts";
import {
  DEFAULT_TURN_RUNAWAY_LIMITS,
  type TurnRunawayLimits,
  handleTurnRunawayTrip,
  makeTurnRunawayTracker,
} from "./TurnRunawayLimit.ts";

const limits: TurnRunawayLimits = {
  mode: "report",
  maxTokens: 1_000,
  maxToolCalls: 5,
  maxRepeatedToolCalls: 3,
};

// Only the fields the tracker reads; the full upstream shapes carry far more.
const turnEvent = (status: string, turnTokenUsage?: object) =>
  ({
    event: {
      type: "provider-turn.updated",
      threadId: "thread-1",
      payload: { id: "turn-1", runAttemptId: "attempt-1", status, turnTokenUsage },
    },
  }) as unknown as OrchestrationV2StoredEvent;

const commandEvent = (itemId: string, input: string) =>
  ({
    event: {
      type: "turn-item.updated",
      threadId: "thread-1",
      payload: {
        id: itemId,
        threadId: "thread-1",
        providerTurnId: "turn-1",
        type: "command_execution",
        status: "running",
        input,
      },
    },
  }) as unknown as OrchestrationV2StoredEvent;

describe("TurnRunawayLimit tracker", () => {
  it("trips once when one turn repeats the same tool call", () => {
    const tracker = makeTurnRunawayTracker(limits);
    tracker.observe(turnEvent("running"));
    assert.isUndefined(tracker.observe(commandEvent("item-1", "pnpm test")));
    // One call updated many times is still one call.
    assert.isUndefined(tracker.observe(commandEvent("item-1", "pnpm test")));
    assert.isUndefined(tracker.observe(commandEvent("item-2", " pnpm test ")));
    const trip = tracker.observe(commandEvent("item-3", "pnpm test"));
    assert.deepInclude(trip, {
      reason: "repeated_tool_call",
      maxRepeats: 3,
      toolCalls: 3,
      runAttemptId: "attempt-1",
    });
    assert.isUndefined(tracker.observe(commandEvent("item-4", "pnpm test")));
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
    maxRepeats: 25,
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
          subject: "turn turn-1",
          reason:
            "One turn made the same tool call 25 times (limit 3). Report only: the turn kept running.",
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
        "One turn made the same tool call 25 times (limit 3). Factory stopped the turn.",
      );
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
});

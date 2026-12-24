// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes tool-call signatures so a turn's repeat counts never hold command text.
import * as NodeCrypto from "node:crypto";

import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import {
  OrchestratorV2,
  type OrchestratorV2Error,
} from "../../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../../serverActivation.ts";
import { raiseOperatorAlert, type OperatorAlertInput } from "../../notifications/OperatorAlerts.ts";

/**
 * Cost caps bound a request or a project, not one turn. This catches a single factory turn that
 * loops: the same tool call with the same result, over and over in a row, or tool calls or tokens
 * far past any normal turn.
 * `report` records and alerts and lets the turn run; `enforce` also interrupts its run.
 */

export type TurnRunawayMode = "off" | "report" | "enforce";
export type TurnRunawayReason = "tokens" | "tool_calls" | "repeated_tool_call";

export interface TurnRunawayLimits {
  readonly mode: TurnRunawayMode;
  readonly maxTokens: number;
  readonly maxToolCalls: number;
  readonly maxRepeatedToolCalls: number;
}

export const DEFAULT_TURN_RUNAWAY_LIMITS: TurnRunawayLimits = {
  mode: "report",
  maxTokens: 5_000_000,
  maxToolCalls: 400,
  // In a row with the same result: a test loop whose output changes resets the count.
  maxRepeatedToolCalls: 10,
};

// Cache reads cost about a tenth of fresh input, so a long cached turn is not mistaken for a loop.
const CACHE_READ_WEIGHT = 0.1;

/** Input-equivalent tokens a turn has spent so far. Provider usage is cumulative for the turn. */
const weightedTurnTokens = (usage: TurnTokenUsage): number => {
  const input = usage.inputTokens ?? 0;
  const cached = Math.min(usage.cachedInputTokens ?? 0, input);
  const other = usage.otherUsage ? usage.otherUsage.inputTokens + usage.otherUsage.outputTokens : 0;
  return input - cached + cached * CACHE_READ_WEIGHT + (usage.outputTokens ?? 0) + other;
};

/** Tokens first, then repeats, then volume: the most specific evidence of a loop names the trip. */
const exceedsTurnRunawayLimit = (
  observed: {
    readonly tokens: number;
    readonly toolCalls: number;
    readonly maxRepeats: number;
  },
  limits: TurnRunawayLimits,
): TurnRunawayReason | null => {
  if (observed.tokens >= limits.maxTokens) return "tokens";
  if (observed.maxRepeats >= limits.maxRepeatedToolCalls) return "repeated_tool_call";
  if (observed.toolCalls >= limits.maxToolCalls) return "tool_calls";
  return null;
};

export interface TurnRunawayTrip {
  readonly providerTurnId: string;
  readonly threadId: ThreadId;
  /** The run attempt, which names the factory attempt; null when the turn did not say. */
  readonly runAttemptId: string | null;
  readonly reason: TurnRunawayReason;
  readonly tokens: number;
  readonly toolCalls: number;
  readonly maxRepeats: number;
}

interface TurnState {
  threadId: ThreadId;
  runAttemptId: string | null;
  tokens: number;
  readonly toolItems: Set<string>;
  readonly finishedItems: Set<string>;
  lastCall: string | null;
  streak: number;
  maxRepeats: number;
  handled: boolean;
}

const FINISHED = new Set(["completed", "failed", "cancelled", "interrupted"]);

const MAX_TRACKED_TURNS = 1_000;

// Numbers in output are mostly timings and counts; a loop repeats the rest.
const resultOf = (output: unknown, omitted: boolean | undefined) =>
  output === undefined || omitted === true
    ? ""
    : (typeof output === "string" ? output : JSON.stringify(output)).replace(/\d+/g, "#");

const signatureOf = (
  item: Extract<OrchestrationV2StoredEvent["event"], { type: "turn-item.updated" }>["payload"],
) => {
  switch (item.type) {
    case "command_execution":
      return `command\0${item.input.trim()}\0${item.exitCode ?? ""}\0${resultOf(item.output, item.outputOmitted)}`;
    case "dynamic_tool":
      return `tool\0${item.toolName ?? ""}\0${JSON.stringify(item.input ?? null)}\0${resultOf(item.output, item.outputOmitted)}`;
    case "web_search":
      return `web\0${(item.patterns ?? []).join("\0")}`;
    case "file_search":
      return `files\0${item.pattern ?? ""}`;
    default:
      return undefined;
  }
};

/**
 * Counts each live turn from upstream events: distinct tool calls, the longest run of finished
 * calls identical in input and result (by hash), and weighted tokens. A turn past a limit returns
 * a trip on each event until `markHandled`, so a trip that could not be handled is tried again.
 */
export const makeTurnRunawayTracker = (limits: TurnRunawayLimits) => {
  const turns = new Map<string, TurnState>();
  // Map order is last activity: a busy turn, which a runaway is, is never the one evicted.
  const stateFor = (providerTurnId: string, threadId: ThreadId) => {
    let state = turns.get(providerTurnId);
    if (state === undefined) {
      if (turns.size >= MAX_TRACKED_TURNS) {
        const idlest = turns.keys().next();
        if (!idlest.done) turns.delete(idlest.value);
      }
      state = {
        threadId,
        runAttemptId: null,
        tokens: 0,
        toolItems: new Set(),
        finishedItems: new Set(),
        lastCall: null,
        streak: 0,
        maxRepeats: 0,
        handled: false,
      };
    } else {
      turns.delete(providerTurnId);
    }
    turns.set(providerTurnId, state);
    return state;
  };

  const check = (providerTurnId: string, state: TurnState): TurnRunawayTrip | undefined => {
    if (state.handled) return undefined;
    const observed = {
      tokens: state.tokens,
      toolCalls: state.toolItems.size,
      maxRepeats: state.maxRepeats,
    };
    const reason = exceedsTurnRunawayLimit(observed, limits);
    if (reason === null) return undefined;
    return {
      providerTurnId,
      threadId: state.threadId,
      runAttemptId: state.runAttemptId,
      reason,
      ...observed,
    };
  };

  const observe = (stored: OrchestrationV2StoredEvent): TurnRunawayTrip | undefined => {
    const event = stored.event;
    if (event.type === "provider-turn.updated") {
      const turn = event.payload;
      if (turn.status !== "running" && turn.status !== "pending") {
        turns.delete(turn.id);
        return undefined;
      }
      const state = stateFor(turn.id, event.threadId);
      state.runAttemptId = turn.runAttemptId ?? state.runAttemptId;
      // A lower re-report never refunds what the turn already spent.
      if (turn.turnTokenUsage) {
        state.tokens = Math.max(state.tokens, weightedTurnTokens(turn.turnTokenUsage));
      }
      return check(turn.id, state);
    }
    if (event.type === "turn-item.updated") {
      const item = event.payload;
      const providerTurnId = item.providerTurnId;
      if (providerTurnId == null) return undefined;
      const signature = signatureOf(item);
      if (signature === undefined) return undefined;
      const state = stateFor(providerTurnId, item.threadId);
      // An item is updated many times as it runs; it is one call, compared once it finishes.
      state.toolItems.add(item.id);
      if (FINISHED.has(item.status) && !state.finishedItems.has(item.id)) {
        state.finishedItems.add(item.id);
        const call = NodeCrypto.createHash("sha256").update(signature).digest("hex");
        state.streak = call === state.lastCall ? state.streak + 1 : 1;
        state.lastCall = call;
        state.maxRepeats = Math.max(state.maxRepeats, state.streak);
      }
      return check(providerTurnId, state);
    }
    return undefined;
  };

  const markHandled = (providerTurnId: string) => {
    const state = turns.get(providerTurnId);
    if (state !== undefined) state.handled = true;
  };

  return { observe, markHandled, trackedTurns: () => turns.size };
};

const tripSummary = (trip: TurnRunawayTrip, limits: TurnRunawayLimits) => {
  switch (trip.reason) {
    case "tokens":
      return `One turn spent about ${Math.round(trip.tokens).toLocaleString("en-US")} tokens (limit ${limits.maxTokens.toLocaleString("en-US")})`;
    case "repeated_tool_call":
      return `One turn made the same tool call with the same result ${trip.maxRepeats} times in a row (limit ${limits.maxRepeatedToolCalls})`;
    case "tool_calls":
      return `One turn made ${trip.toolCalls} tool calls (limit ${limits.maxToolCalls})`;
  }
};

export interface FactoryTurnOwner {
  readonly projectId: string;
  readonly requestId: string;
  readonly runId: string;
}

/** Looking up the turn's owner or recording its alert failed; the trip is tried again. */
export class TurnRunawayHandlingError extends Schema.TaggedError<TurnRunawayHandlingError>()(
  "TurnRunawayHandlingError",
  { operation: Schema.Literals(["resolve_owner", "alert"]), cause: Schema.Defect() },
) {}

export interface TurnRunawayDeps {
  /** The factory request and run behind a run attempt; undefined for a turn outside the factory. */
  readonly resolveOwner: (
    runAttemptId: string,
  ) => Effect.Effect<FactoryTurnOwner | undefined, TurnRunawayHandlingError>;
  readonly alert: (input: OperatorAlertInput) => Effect.Effect<unknown, TurnRunawayHandlingError>;
  /** Present only when something can stop a run. */
  readonly interruptRun?: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly reason: string;
  }) => Effect.Effect<unknown, OrchestratorV2Error>;
}

/** Alerts on a trip and, in enforce mode, interrupts the turn's run. Fails when it could not tell. */
export const handleTurnRunawayTrip = Effect.fn("TurnRunawayLimit.handleTrip")(function* (
  trip: TurnRunawayTrip,
  limits: TurnRunawayLimits,
  deps: TurnRunawayDeps,
) {
  if (trip.runAttemptId === null) return "not_factory" as const;
  const owner = yield* deps.resolveOwner(trip.runAttemptId);
  if (owner === undefined) return "not_factory" as const;
  const summary = tripSummary(trip, limits);
  const enforcing = limits.mode === "enforce" && deps.interruptRun !== undefined;
  let stopped = false;
  if (enforcing) {
    stopped = yield* deps.interruptRun!({
      commandId: CommandId.make(`factory:turn-limit:${trip.providerTurnId}`),
      threadId: trip.threadId,
      runId: owner.runId as RunId,
      reason: `${summary}.`,
    }).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logError("Factory could not stop a runaway turn", {
          providerTurnId: trip.providerTurnId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
  }
  const outcome =
    limits.mode === "enforce"
      ? stopped
        ? "Factory stopped the turn."
        : "Factory could not stop the turn; check it now."
      : "Report only: the turn kept running.";
  yield* deps.alert({
    projectId: owner.projectId,
    kind: "turn_runaway",
    // A failed stop needs someone now: its own subject keeps earlier alerts from suppressing it.
    subject:
      limits.mode === "enforce" && !stopped
        ? `run ${owner.runId} (not stopped)`
        : `run ${owner.runId}`,
    reason: `${summary}. ${outcome}`,
    requestId: owner.requestId,
    runId: owner.runId,
  });
  return stopped ? ("stopped" as const) : ("reported" as const);
});

const positiveInt = (name: string, fallback: number) =>
  Config.Int(name).pipe(
    Config.withDefault(fallback),
    Config.map((value) => (value > 0 ? value : fallback)),
  );

/** `T3CODE_FACTORY_TURN_LIMIT` picks the mode; enforce mode is never the default. */
const readTurnRunawayLimits = Effect.gen(function* () {
  return {
    mode: yield* Config.Literals(["off", "report", "enforce"], "T3CODE_FACTORY_TURN_LIMIT").pipe(
      Config.withDefault(DEFAULT_TURN_RUNAWAY_LIMITS.mode),
    ),
    maxTokens: yield* positiveInt(
      "T3CODE_FACTORY_TURN_MAX_TOKENS",
      DEFAULT_TURN_RUNAWAY_LIMITS.maxTokens,
    ),
    maxToolCalls: yield* positiveInt(
      "T3CODE_FACTORY_TURN_MAX_TOOL_CALLS",
      DEFAULT_TURN_RUNAWAY_LIMITS.maxToolCalls,
    ),
    maxRepeatedToolCalls: yield* positiveInt(
      "T3CODE_FACTORY_TURN_MAX_REPEATED_TOOL_CALLS",
      DEFAULT_TURN_RUNAWAY_LIMITS.maxRepeatedToolCalls,
    ),
  } satisfies TurnRunawayLimits;
});

const resolveOwnerFromStore = (sql: SqlClient.SqlClient) => (runAttemptId: string) =>
  sql<{ project_id: string; request_id: string; run_id: string }>`
    SELECT m.project_id, a.request_id, a.run_id FROM factory_attempts a
    JOIN factory_request_project_map m ON m.request_id = a.request_id
    WHERE a.attempt_id = ${runAttemptId} LIMIT 1`.pipe(
    Effect.map(([row]) =>
      row === undefined
        ? undefined
        : { projectId: row.project_id, requestId: row.request_id, runId: row.run_id },
    ),
    Effect.mapError((cause) => new TurnRunawayHandlingError({ operation: "resolve_owner", cause })),
  );

/** Feeds one event to the tracker and handles a trip; an unhandled trip waits for the next event. */
export const makeTurnRunawayFollower = (limits: TurnRunawayLimits, deps: TurnRunawayDeps) => {
  const tracker = makeTurnRunawayTracker(limits);
  const onEvent = (stored: OrchestrationV2StoredEvent) => {
    const trip = tracker.observe(stored);
    if (trip === undefined) return Effect.void;
    return handleTurnRunawayTrip(trip, limits, deps).pipe(
      Effect.tap(() => Effect.sync(() => tracker.markHandled(trip.providerTurnId))),
      Effect.catchCause((cause) =>
        Effect.logWarning("Factory turn limit will retry a runaway turn on its next event", {
          providerTurnId: trip.providerTurnId,
          cause,
        }),
      ),
    );
  };
  return { onEvent, trackedTurns: tracker.trackedTurns };
};

const followBackoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
);

/** Follows live events only: a restart does not re-alert on turns that already ended. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    const limits = yield* readTurnRunawayLimits;
    if (!enabled || limits.mode === "off") return;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Effect.serviceOption(OrchestratorV2);
    if (limits.mode === "enforce" && Option.isNone(orchestrator)) {
      yield* Effect.logError("Factory turn limit is set to enforce but cannot stop runs here");
    }
    const deps: TurnRunawayDeps = {
      resolveOwner: resolveOwnerFromStore(sql),
      alert: (input) =>
        raiseOperatorAlert(input).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError((cause) => new TurnRunawayHandlingError({ operation: "alert", cause })),
        ),
      ...(Option.isSome(orchestrator)
        ? {
            interruptRun: (input) =>
              orchestrator.value.dispatch({ type: "run.interrupt", ...input }),
          }
        : {}),
    };
    const follower = makeTurnRunawayFollower(limits, deps);
    const follow = Effect.gen(function* () {
      const from = yield* eventSink.latestSequence();
      yield* Stream.runForEach(eventSink.stream({ afterSequence: from }), follower.onEvent);
    }).pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("Factory turn limit lost the event stream; following again", { cause }),
      ),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- background follower: the event stream must come back; the capped backoff runs until the server's fiber is interrupted
      Effect.retry(followBackoff),
    );
    yield* forkParked(follow);
  }),
);

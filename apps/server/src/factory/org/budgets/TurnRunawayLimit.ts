// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes tool-call signatures so a turn's repeat counts never hold command text.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  type OrchestrationV2StoredEvent,
  type RunId,
  type ThreadId,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import {
  OrchestratorV2,
  type OrchestratorV2Error,
} from "../../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../../serverActivation.ts";
import {
  raiseOperatorAlertLogged,
  type OperatorAlertInput,
} from "../../notifications/OperatorAlerts.ts";

/**
 * Cost caps bound a request or a project, not one turn. This catches a single factory turn that
 * loops: the same tool call over and over, or tool calls or tokens far past any normal turn.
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
  maxRepeatedToolCalls: 25,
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
  readonly repeats: Map<string, number>;
  maxRepeats: number;
  tripped: boolean;
}

const MAX_TRACKED_TURNS = 1_000;

const signatureOf = (
  item: Extract<OrchestrationV2StoredEvent["event"], { type: "turn-item.updated" }>["payload"],
) => {
  switch (item.type) {
    case "command_execution":
      return `command\0${item.input.trim()}`;
    case "dynamic_tool":
      return `tool\0${item.toolName ?? ""}\0${JSON.stringify(item.input ?? null)}`;
    case "web_search":
      return `web\0${(item.patterns ?? []).join("\0")}`;
    case "file_search":
      return `files\0${item.pattern ?? ""}`;
    default:
      return undefined;
  }
};

/**
 * Counts each live turn from upstream events: distinct tool calls, identical calls (by a hash of
 * their input), and weighted tokens. Returns a trip the first time a turn crosses a limit.
 */
export const makeTurnRunawayTracker = (limits: TurnRunawayLimits) => {
  const turns = new Map<string, TurnState>();
  const stateFor = (providerTurnId: string, threadId: ThreadId) => {
    let state = turns.get(providerTurnId);
    if (state === undefined) {
      if (turns.size >= MAX_TRACKED_TURNS) {
        const oldest = turns.keys().next();
        if (!oldest.done) turns.delete(oldest.value);
      }
      state = {
        threadId,
        runAttemptId: null,
        tokens: 0,
        toolItems: new Set(),
        repeats: new Map(),
        maxRepeats: 0,
        tripped: false,
      };
      turns.set(providerTurnId, state);
    }
    return state;
  };

  const check = (providerTurnId: string, state: TurnState): TurnRunawayTrip | undefined => {
    if (state.tripped) return undefined;
    const observed = {
      tokens: state.tokens,
      toolCalls: state.toolItems.size,
      maxRepeats: state.maxRepeats,
    };
    const reason = exceedsTurnRunawayLimit(observed, limits);
    if (reason === null) return undefined;
    state.tripped = true;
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
      // An item is updated many times as it runs; it is one call.
      if (state.toolItems.has(item.id)) return undefined;
      state.toolItems.add(item.id);
      const key = NodeCrypto.createHash("sha256").update(signature).digest("hex");
      const count = (state.repeats.get(key) ?? 0) + 1;
      state.repeats.set(key, count);
      state.maxRepeats = Math.max(state.maxRepeats, count);
      return check(providerTurnId, state);
    }
    return undefined;
  };

  return { observe, trackedTurns: () => turns.size };
};

const tripSummary = (trip: TurnRunawayTrip, limits: TurnRunawayLimits) => {
  switch (trip.reason) {
    case "tokens":
      return `One turn spent about ${Math.round(trip.tokens).toLocaleString("en-US")} tokens (limit ${limits.maxTokens.toLocaleString("en-US")})`;
    case "repeated_tool_call":
      return `One turn made the same tool call ${trip.maxRepeats} times (limit ${limits.maxRepeatedToolCalls})`;
    case "tool_calls":
      return `One turn made ${trip.toolCalls} tool calls (limit ${limits.maxToolCalls})`;
  }
};

export interface FactoryTurnOwner {
  readonly projectId: string;
  readonly requestId: string;
  readonly runId: string;
}

export interface TurnRunawayDeps {
  /** The factory request and run behind a run attempt; undefined for a turn outside the factory. */
  readonly resolveOwner: (runAttemptId: string) => Effect.Effect<FactoryTurnOwner | undefined>;
  readonly alert: (input: OperatorAlertInput) => Effect.Effect<unknown>;
  /** Present only when something can stop a run. */
  readonly interruptRun?: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly reason: string;
  }) => Effect.Effect<unknown, OrchestratorV2Error>;
}

/** Alerts on a trip and, in enforce mode, interrupts the turn's run. Never fails its caller. */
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
    subject: `turn ${trip.providerTurnId}`,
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
    Effect.catchCause((cause) =>
      Effect.logWarning("Factory turn limit could not read the turn's request", { cause }).pipe(
        Effect.as(undefined),
      ),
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
        raiseOperatorAlertLogged(input).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      ...(Option.isSome(orchestrator)
        ? {
            interruptRun: (input) =>
              orchestrator.value.dispatch({ type: "run.interrupt", ...input }),
          }
        : {}),
    };
    const tracker = makeTurnRunawayTracker(limits);
    const follow = Effect.gen(function* () {
      const from = yield* eventSink.latestSequence();
      yield* Stream.runForEach(eventSink.stream({ afterSequence: from }), (stored) => {
        const trip = tracker.observe(stored);
        return trip === undefined ? Effect.void : handleTurnRunawayTrip(trip, limits, deps);
      });
    }).pipe(
      Effect.tapCause((cause) =>
        Effect.logWarning("Factory turn limit lost the event stream; following again", { cause }),
      ),
      Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 20 }),
      Effect.catchCause((cause) =>
        Effect.logError("Factory turn limit stopped following turns", { cause }),
      ),
    );
    yield* forkParked(follow);
  }),
);

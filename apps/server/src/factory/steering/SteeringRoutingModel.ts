import { CommandId, RunId } from "@t3tools/contracts/baseSchemas";
import { FactoryAttemptId, FactoryRequestId, FactoryStepId } from "@t3tools/contracts/factory";
import {
  SteeringSend,
  SteeringStop,
  type SteeringBlockedReason,
  type SteeringDeliveryLevel,
} from "@t3tools/contracts/factorySteering";

import * as Context from "effect/Context";

import * as DateTime from "effect/DateTime";

import * as Deferred from "effect/Deferred";

import * as Effect from "effect/Effect";

import * as Schema from "effect/Schema";

import type { StepTargetView } from "./conflictRules.ts";

import * as FactoryDrainControl from "./FactoryDrainControl.ts";

import * as SteeringCoordinatorPort from "./SteeringCoordinatorPort.ts";

import * as SteeringDeliveryAdapter from "./SteeringDeliveryAdapter.ts";

export const DEFAULT_TOOL_WAIT_BOUND_MS = 600_000;

/**
 * Fable 22:16 UTC condition 1: the longest a continuation waits for the Sends it carries to be
 * classified. It covers the classifier's version check (5 s) and its call (8 s), with 1 s to
 * record and apply the verdict. Past it, or once each is classified, the continuation starts.
 */
export const CONTINUATION_CLASSIFICATION_WAIT_MS = 14_000;
/** How often a waiting continuation checks whether its Sends are classified. */
export const CONTINUATION_CLASSIFICATION_POLL = "100 millis";
/**
 * Fable 2026-12-08 22:32 UTC § 2 (conditions 1–2): bounded offer hold during Claude's open
 * tool-wait window so the single `#1` message carries the committed intent revision when
 * classification settles before the tool returns. Matches the 8 s classifier timeout.
 */
export const OFFER_HOLD_BOUND_MS = 8_000;
/** How often a held Claude offer checks verdict settlement, tool close, or cancellation. */
export const OFFER_HOLD_POLL_MS = 50;
/** Fable 23:13 UTC (condition 5): how soon upstream is asked again when it could not answer. */
export const CONTINUATION_CHECK_RETRY = "10 seconds";

/** Fable 2026-12-08 22:32 UTC § 2 & condition 7: which offer path delivered a steer. */
export type SteeringDeliveryPath =
  | "direct"
  | "single_message_with_revision"
  | "single_message_no_revision"
  | "fallback_tool_returned"
  | "fallback_bound_expired";

export class SteeringRoutingStoreError extends Schema.TaggedError<SteeringRoutingStoreError>()(
  "SteeringRoutingStoreError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Steering routing store failed.";
  }
}

export type RoutingError =
  | SteeringRoutingStoreError
  | SteeringCoordinatorPort.SteeringCoordinatorError
  | FactoryDrainControl.FactoryDrainControlError;

export type SteeringRouteOutcome =
  /** Not in `received`: already routed, waiting on confirmation, or finished. */
  | { readonly _tag: "NotRoutable"; readonly deliveryState: string | null }
  | { readonly _tag: "Delivered"; readonly level: SteeringDeliveryLevel }
  /** Handed off; the adapter's acknowledgment has not arrived yet. */
  | { readonly _tag: "Offered"; readonly nextTurn: boolean }
  | { readonly _tag: "WaitingOnTool"; readonly waitId: string; readonly deadlineAtMs: number }
  | { readonly _tag: "Blocked"; readonly reason: SteeringBlockedReason }
  /** B1-18 freeze: it would start a new turn, so it stays received until the control lifts. */
  | { readonly _tag: "Frozen" }
  /** A verdict or withdrawal moved the command while it was being handed off. */
  | { readonly _tag: "Moved"; readonly deliveryState: string };

/**
 * B1-13 delivery track: `received → routed → (delivered | waiting_on_tool | blocked)`. Routing
 * runs beside classification; every write is guarded on the state it expects, so a verdict that
 * moves the command to `needs_confirmation` is never overwritten. Nothing is retried blindly.
 */
/** The Blocked reasons the Claude observer reports; it refuses an offer with no turn open. */
export type SteeringLateReason = Extract<
  SteeringBlockedReason,
  "queued_after_turn" | "ran_after_turn" | "session_ended_unrun" | "adapter_refused"
>;

export const AFTER_TURN: ReadonlyArray<SteeringLateReason> = [
  "queued_after_turn",
  "ran_after_turn",
  "session_ended_unrun",
];

/**
 * Which Blocked reason each may replace; a hand-off still in flight may take any of them. A tool
 * wait's deadline gives way to what Claude did with the steer it was already offered (Sol S4).
 */
export const LATE_FROM: Record<SteeringLateReason, ReadonlyArray<SteeringBlockedReason>> = {
  // An offer that failed after its turn's result was never queued (Sol S2). A drop is what
  // happened to a steer whose tool wait ran out, too.
  adapter_refused: ["tool_wait_deadline", "queued_after_turn"],
  queued_after_turn: ["tool_wait_deadline"],
  // A resumed session might still run it (Fable, 18:08 UTC, condition 1).
  ran_after_turn: ["tool_wait_deadline", "queued_after_turn", "session_ended_unrun"],
  session_ended_unrun: ["tool_wait_deadline", "queued_after_turn"],
};

export class SteeringRouting extends Context.Service<
  SteeringRouting,
  {
    readonly route: (commandId: CommandId) => Effect.Effect<SteeringRouteOutcome, RoutingError>;
    /** An adapter's later proof of receipt, for the hand-off it names. */
    readonly acknowledge: (input: {
      readonly commandId: CommandId;
      readonly deliveryId: string;
      readonly level: SteeringDeliveryLevel;
      /** When the receipt was seen; the delivery time. Defaults to now. */
      readonly observedAtMs?: number | undefined;
      /**
       * Sol R3: set only by the turn-end hook draining receipts observed before `coordinator.endTurn`
       * closed this exact turn, ahead of `routing.turnEnded`.
       */
      readonly closingTurn?:
        | { readonly attemptId: FactoryAttemptId; readonly turnEpoch: number }
        | undefined;
    }) => Effect.Effect<{ readonly recorded: boolean }, RoutingError>;
    /**
     * Claude (Fable Q8, 18:08 UTC): what the observer saw of a hand-off after its native turn
     * ended. Blocked, never delivered; the reason only moves forward. Same turn-end path as a
     * receipt, so it lands before the turn's end can continue the hand-off.
     */
    readonly observeLate: (input: {
      readonly commandId: CommandId;
      readonly deliveryId: string;
      readonly reason: SteeringLateReason;
    }) => Effect.Effect<{ readonly recorded: boolean }, RoutingError>;
    /** Blocks tool waits past their deadline, offering Stop and escalation. Returns the count. */
    readonly expireToolWaits: () => Effect.Effect<number, RoutingError>;
    /** Q4 4b: sends each due revision follow-up once. Returns how many it settled or sent. */
    readonly followUpRevisions: () => Effect.Effect<number, RoutingError>;
    /**
     * B1-14: call in the same transaction as the coordinator's endTurn for this turn. Hand-offs
     * bound to it that the agent never read move to one checkpointed continuation in the same step
     * and attempt, started once that transaction commits; an acknowledgment for a replaced hand-off
     * is stored late. Repeating the call for the same turn does nothing.
     */
    readonly turnEnded: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
    }) => Effect.Effect<{ readonly continued: number }, RoutingError>;
    /**
     * At startup, and when a freeze lifts: starts each recorded continuation not yet started.
     * Returns the count.
     */
    /**
     * `liftThrough`: the lift's own step, for the control changes through that seq; it may start
     * one while that lift is owed, never while a newer one is.
     */
    readonly resumeContinuations: (liftThrough?: number) => Effect.Effect<number, RoutingError>;
    /**
     * B1-14 condition (i)4, in the ingest transaction after the turn begins. A turn the attempt
     * opened itself takes the hand-offs still waiting for its continuation, as ordinary steers;
     * a continuation's first turn delivers the hand-offs it carried.
     */
    readonly turnStarted: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly turnEpoch: number;
      /** When upstream saw the turn begin: a continuation's hand-offs are delivered then. */
      readonly observedAtMs: number;
    }) => Effect.Effect<void, RoutingError>;
    /** B1-14, in the ingest transaction: the attempt's run ended, so its continuation may start. */
    readonly attemptEnded: (input: {
      readonly attemptId: FactoryAttemptId;
    }) => Effect.Effect<void, RoutingError>;
    /**
     * B1-14 sweep: a continuation whose run ended upstream before any turn read its hand-offs
     * (cancelled while queued, say) Blocks them `no_open_turn`. Returns the count.
     */
    readonly settleEndedContinuations: () => Effect.Effect<number, RoutingError>;
    /**
     * B1-14 section 3 sweep: a hand-off whose Claude tie was dropped or ended unrun, but whose
     * report never reached routing (a restart), is handled as that report. Returns the count.
     */
    readonly carryReleased: () => Effect.Effect<number, RoutingError>;
    /**
     * At startup: a tie still offered or queued from before this process belongs to a session
     * that died with it (a hard crash skips the session's end). Ends them, so the sweep above
     * carries their Sends on. Returns the count.
     */
    readonly endDeadSessionTies: (startedAt: DateTime.Utc) => Effect.Effect<number, RoutingError>;
    /** B1-14, in the ingest transaction: links the attempt to the continuation that started it. */
    readonly attemptRegistered: (input: {
      readonly attemptId: FactoryAttemptId;
      readonly runId: string;
    }) => Effect.Effect<void, RoutingError>;
    /**
     * After a freeze lifts: routes the Sends it held, in receipt order. Returns the count. It starts
     * no continuation; the lift's `resumeContinuations` does.
     */
    readonly releaseFrozen: () => Effect.Effect<number, RoutingError>;
    /**
     * Plan 3.4 again before routing: the step may have changed attempt since the receipt. Checks
     * the attempt is still current where it claims or blocks; Blocked if it never settles.
     */
    readonly routeToCurrent: (
      commandId: CommandId,
    ) => Effect.Effect<SteeringRouteOutcome, RoutingError>;
    /**
     * Sends each `target_kept_changing` Send back to routing, at most `MAX_AUTO_REROUTES` times,
     * unless it was sent again. It waits while frozen. Returns how many it sent back.
     */
    readonly rerouteKeptChanging: () => Effect.Effect<number, RoutingError>;
  }
>()("t3/factory/steering/SteeringRoutingModel/SteeringRouting") {}

export interface CommandRow {
  readonly command_id: string;
  readonly request_id: string;
  readonly step_id: string;
  readonly kind: string;
  readonly target_attempt_id: string | null;
  readonly payload_json: string;
  readonly delivery_state: string;
  readonly delivered_at: string | null;
  readonly delivery_level: SteeringDeliveryLevel | null;
  readonly delivery_id: string | null;
  readonly wait_deadline_ms: number | null;
  readonly wait_class: string | null;
  readonly wait_started_ms: number | null;
}

export const decodeSendJson = Schema.decodeSync(Schema.fromJsonString(SteeringSend));

/** routeToCurrent: how many times to re-resolve when the attempt moves before the claim. */
export const CURRENT_ATTEMPT_TRIES = 3;

/** rerouteKeptChanging: a step that keeps changing attempt is left to its author after this. */
export const MAX_AUTO_REROUTES = 3;
/** A Send whose routing fails this many times in a row (about a minute) shows Blocked routing_failed. */
export const MAX_ROUTE_FAILURES = 6;

export const decodeStopJson = Schema.decodeUnknownSync(Schema.fromJsonString(SteeringStop));

const ContinuationDeliveries = Schema.Array(
  Schema.Struct({ commandId: Schema.String, deliveryId: Schema.String }),
);
export const encodeDeliveriesJson = Schema.encodeSync(
  Schema.fromJsonString(ContinuationDeliveries),
);
export const decodeDeliveriesJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(ContinuationDeliveries),
);
const StartingContinuation = Schema.Struct({
  deliveries: ContinuationDeliveries,
  textSha256: Schema.String,
});
export const encodeStarting = Schema.encodeSync(Schema.fromJsonString(StartingContinuation));
const decodeStarting = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([StartingContinuation, ContinuationDeliveries])),
);
export const startingSet = (json: string) => {
  const saved = decodeStarting(json);
  return "deliveries" in saved ? saved : { deliveries: saved };
};
export const encodeRunIdsJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** What starting a continuation found; the hand-offs are read once it is authorized. */
export type ContinuationGate =
  | { readonly _tag: "None" }
  | { readonly _tag: "Waiting" }
  | { readonly _tag: "Moved" | "Refuse"; readonly moved: ReadonlyArray<CommandRow> }
  | {
      readonly _tag: "Start";
      readonly moved: ReadonlyArray<CommandRow>;
      readonly deliveries: ReadonlyArray<{
        commandId: CommandId;
        deliveryId: string;
        content: string;
      }>;
      readonly textSha256: string;
    }
  // A `starting` continuation upstream holds: recorded from its run, never sent again (R3-1).
  | {
      readonly _tag: "Held";
      readonly moved: ReadonlyArray<CommandRow>;
      readonly run: { readonly runId: RunId; readonly queuedAheadRunIds: ReadonlyArray<RunId> };
    }
  // Became `starting` after upstream was asked: ask again.
  | { readonly _tag: "Recheck" };

// The fiber starting one continuation; `again` and `liftThrough` are what later triggers asked.
export interface ContinuationOwner {
  readonly done: Deferred.Deferred<boolean>;
  again: boolean;
  liftThrough: number | undefined;
  // Its own wait and any lift's that joined it (Sol R3-6).
  readonly waits: Array<WaitInterval>;
  // When its verdict wait ends, from the first wait's start; a lift's finished wait brings it
  // forward (Sol R4-4). Null until it first waits.
  deadlineMs: number | null;
}

export interface WaitInterval {
  readonly fromMs: number;
  readonly toMs: number;
}

/** Milliseconds covered by the intervals, each moment counted once. */
export const waitedMsOf = (intervals: ReadonlyArray<WaitInterval>): number | null => {
  if (intervals.length === 0) return null;
  let total = 0;
  let until = -Infinity;
  for (const { fromMs, toMs } of [...intervals].sort((a, b) => a.fromMs - b.fromMs)) {
    total += Math.max(0, toMs - Math.max(fromMs, until));
    until = Math.max(until, toMs);
  }
  return total;
};

export interface HeldOffer {
  readonly commandId: string;
  readonly attemptId: FactoryAttemptId;
  readonly turnEpoch: number;
  wake: Deferred.Deferred<void>;
}

export type HeldOfferInput = {
  readonly entry: HeldOffer;
  readonly row: CommandRow;
  readonly target: {
    readonly requestId: FactoryRequestId;
    readonly stepId: FactoryStepId;
    readonly attemptId: FactoryAttemptId;
  };
  readonly turnEpoch: number;
  readonly deliveryId: string;
  readonly capabilities: SteeringDeliveryAdapter.SteeringDeliveryCapabilities;
  readonly waitId: string;
  readonly holdDeadlineMs: number;
};

export type HeldOfferDecision =
  | { readonly _tag: "Cancel" }
  | { readonly _tag: "Stopped" }
  | {
      readonly _tag: "Release";
      readonly path: Exclude<SteeringDeliveryPath, "direct">;
    }
  | { readonly _tag: "Wait"; readonly remainingMs: number };

/**
 * Whether a Send for `attemptId` still has it as its target: the step's current attempt, or the
 * latest attempt of an ended step, whose continuation may still carry it on (B1-14 Change A).
 */
export const stillTargets = (step: StepTargetView, attemptId: FactoryAttemptId): boolean =>
  step._tag === "Active"
    ? step.currentAttemptId === attemptId
    : step._tag === "Ended" && step.lastAttemptId === attemptId;

/** Why a Send with no turn to go into is not sent; each reads differently to the PM. */
export const cannotDeliverReason = (
  kind: string,
  capabilities: SteeringDeliveryAdapter.SteeringDeliveryCapabilities | null,
): SteeringBlockedReason =>
  kind === "queue"
    ? "no_next_turn"
    : capabilities?.sameTurn === true
      ? "no_open_turn"
      : "adapter_cannot_deliver";

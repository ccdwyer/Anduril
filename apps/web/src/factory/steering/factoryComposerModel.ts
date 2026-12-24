import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FactoryIntentRevision } from "@t3tools/contracts/factory";
import type {
  FactoryControlMode,
  SteeringComposerTarget,
  SteeringSend,
} from "@t3tools/contracts/factorySteering";
import type {
  SteeringDetectionGap,
  SteeringFailedStopView,
  SteeringStopHoldView,
  SteeringUnheldMessage,
} from "@t3tools/contracts/factorySteeringRpc";

import type { SteeringCommandRecord } from "./steeringCommandView";
import type { SteeringComposerState } from "./steeringComposer.logic";

/** What the server's routing says this target can take right now (B1-13 capability detection). */
export interface FactoryTargetCapabilities {
  readonly sameTurn: boolean;
  readonly nextTurn: boolean;
}

/**
 * Why the server says a target cannot take a correction; null when its capabilities decide.
 * `not_running`: only the root is listed without an active run; children are listed while active.
 */
export type FactoryTargetUnavailable = "harness_cannot_take_corrections" | "not_running";

export type FactoryComposerTarget = SteeringComposerTarget & {
  /** The thread that shows this step; the viewed one is the only default target. */
  readonly threadId: ThreadId;
  readonly role: "root" | "child";
  /** The provider driver id, e.g. "claudeAgent". Wording only, never what is offered. */
  readonly harness: string;
  readonly capabilities: FactoryTargetCapabilities;
  readonly unavailable: FactoryTargetUnavailable | null;
};

/**
 * A command as the server records it, with its original Send. After a step ends, `send.target`
 * still names the old step: it is what the Send said, never the current target.
 */
export type FactoryComposerRecord = SteeringCommandRecord & { readonly send: SteeringSend };

/**
 * One request's composer state from the server (`factory.steering.getComposerState`). `active`
 * alone decides whether the factory composer replaces the stock one: a request whose children
 * cannot take a steer still closes the hold-free stock path (Fable, 2026-12-06).
 */
export interface FactoryComposerSnapshot {
  readonly canStop?: boolean;
  readonly active: boolean;
  readonly intentRevision: FactoryIntentRevision;
  readonly controlMode: FactoryControlMode;
  /** Fable Q5 (b): why the current mode was set; null when no mode was ever set. */
  readonly controlReason: string | null;
  /** When the current mode was set, on the server clock; null when no mode was ever set. */
  readonly controlSetAtMs: number | null;
  /**
   * Fable 06:08 UTC: a lift from freeze that has not finished, with what this request still has
   * held by it (both may be 0). Null when none is owed, and always null while frozen.
   */
  readonly liftIncomplete: { readonly sends: number; readonly continuations: number } | null;
  /** Fable 23:13 UTC: continuations upstream could not yet confirm, retried by the server. */
  readonly unconfirmedContinuations: {
    readonly continuations: number;
    readonly failedChecks: number;
  } | null;
  /** Threads with an active attempt, the root's included while its agent runs. */
  readonly targets: ReadonlyArray<FactoryComposerTarget>;
  /** The root's agent is not running, so it cannot be named; the composer says so. */
  readonly rootNotRunning: boolean;
  readonly records: ReadonlyArray<FactoryComposerRecord>;
  /** Q10 (Fable): a person's stock Sends that went in while the request ran. Oldest first. */
  readonly unheldSends: ReadonlyArray<SteeringUnheldMessage>;
  /** Q10 agent rule: agent messages with no send on record; empty when the gate held. */
  readonly unrecordedAgentMessages: ReadonlyArray<SteeringUnheldMessage>;
  /** Periods the check could not see (Fable, 17:17 UTC); permanent, never a fault in the run. */
  readonly detectionGaps: ReadonlyArray<SteeringDetectionGap>;
  /** Each stopped step's latest Stop, also while nothing runs (Fable 02:47 UTC, Q1 C7). */
  readonly stopHolds: ReadonlyArray<SteeringStopHoldView>;
  /** Each step's latest Stop that did not take, oldest first (Fable 04:19 UTC). */
  readonly failedStops: ReadonlyArray<SteeringFailedStopView>;
}

/** Each held step's Stop, holding or not: a released hold no longer holds its step. */
export const holdingStops = (
  stopHolds: ReadonlyArray<SteeringStopHoldView>,
): ReadonlyMap<string, CommandId> =>
  new Map(
    stopHolds
      .filter((hold) => hold.state !== "released")
      .map((hold) => [hold.stepId, hold.commandId] as const),
  );

/** The Stop holding a step now: a released hold no longer holds it. */
export const currentStopHold = (
  stopHolds: ReadonlyArray<SteeringStopHoldView>,
  stepId: SteeringStopHoldView["stepId"],
): SteeringStopHoldView | null =>
  stopHolds.find((hold) => hold.stepId === stepId && hold.state !== "released") ?? null;

export interface FactorySendOptions {
  readonly steer: boolean;
  readonly queue: boolean;
  /** The resolved target takes neither: shown before the author types. */
  readonly limitation: {
    readonly harness: string;
    readonly unavailable: FactoryTargetUnavailable | null;
  } | null;
}

/** Steer and Queue follow the target's reported capabilities; nothing is offered without one. */
export const factorySendOptions = (
  state: SteeringComposerState<FactoryComposerTarget>,
): FactorySendOptions => {
  if (state.kind !== "ready") return { steer: false, queue: false, limitation: null };
  const { capabilities, harness, unavailable } = state.target;
  const steer = capabilities.sameTurn && unavailable === null;
  const queue = capabilities.nextTurn && unavailable === null;
  return {
    steer,
    queue,
    limitation: steer || queue ? null : { harness, unavailable },
  };
};

/** The driver id as a PM reads it. */
export const harnessDisplayName = (harness: string): string => {
  switch (harness) {
    case "claudeAgent":
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    default:
      return harness;
  }
};

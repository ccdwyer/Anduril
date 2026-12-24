import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { SteeringReceipt } from "@t3tools/contracts/factorySteering";
import type {
  SteeringComposerState,
  SteeringReleaseStopResult,
  SteeringStopResult,
} from "@t3tools/contracts/factorySteeringRpc";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

import type { FactoryComposerSnapshot, FactoryComposerTarget } from "./factoryComposerModel";
import type { SteeringCommandStatus } from "./steeringCommandView";
import type { SteeringSendOutcome } from "./steeringOutbox";

const snapshots = new WeakMap<SteeringComposerState, FactoryComposerSnapshot>();

/**
 * The server's composer state as the composer reads it. A root with no active run cannot be named,
 * so it is left out and reported as `rootNotRunning`. Cached per server answer, so the records the
 * composer folds into its outbox keep their identity between renders.
 */
export const composerSnapshot = (state: SteeringComposerState): FactoryComposerSnapshot => {
  const cached = snapshots.get(state);
  if (cached !== undefined) return cached;
  const targets: Array<FactoryComposerTarget> = [];
  let rootNotRunning = false;
  for (const target of state.targets) {
    if (target.attemptId === null) {
      if (target.role === "root") rootNotRunning = true;
      continue;
    }
    targets.push({ ...target, attemptId: target.attemptId, harness: target.harness ?? "" });
  }
  const snapshot: FactoryComposerSnapshot = {
    canStop: state.canStop ?? state.author !== null,
    active: state.active,
    intentRevision: state.intentRevision,
    controlMode: state.controlMode,
    controlReason: state.controlReason,
    controlSetAtMs: state.controlSetAtMs,
    liftIncomplete: state.liftIncomplete,
    unconfirmedContinuations: state.unconfirmedContinuations,
    targets,
    rootNotRunning,
    // The Send carries `resendOf` too; the record keeps the receipt's own fields only.
    records: state.receipts.map(
      ({ status, send, confirmation, frozen, holdFrozen, resendOf: _, ...receipt }) => ({
        receipt,
        status,
        send,
        confirmation,
        frozen,
        holdFrozen,
      }),
    ),
    unheldSends: state.unheldSends,
    unrecordedAgentMessages: state.unrecordedAgentMessages,
    detectionGaps: state.detectionGaps,
    stopHolds: state.stopHolds,
    failedStops: state.failedStops,
  };
  snapshots.set(state, snapshot);
  return snapshot;
};

/** The Send's own reply has no status; the next composer state brings the server's. */
const NO_STATUS: SteeringCommandStatus = {
  blockedReason: null,
  toolWait: null,
  deliveryLevel: null,
  continued: false,
  notApplied: null,
  verified: null,
  escalation: null,
  escalationRecipient: null,
  escalationRecipientMissingReason: null,
  blockedEscalation: null,
  duplicateAtMs: null,
  stoppedBy: null,
  withdrawnTooLate: false,
};

const typedFailure = (result: AtomCommandResult<unknown, unknown>) =>
  result._tag === "Failure" ? Option.getOrNull(Cause.findErrorOption(result.cause)) : null;

const tagOf = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : null;

/**
 * B1-9: only a refusal the server decided is final. A store error, a lost connection or any other
 * failure leaves it unknown whether the server committed the Send, so it stays unsent and goes
 * again under the same command id.
 */
export const sendOutcome = (
  result: AtomCommandResult<SteeringReceipt, unknown>,
): SteeringSendOutcome => {
  if (result._tag === "Success") {
    return {
      type: "received",
      record: { receipt: result.value, status: NO_STATUS, confirmation: null },
    };
  }
  const error = typedFailure(result);
  switch (tagOf(error)) {
    case "FactorySteeringSendRefused": {
      const { reason } = error as { readonly reason: string };
      switch (reason) {
        case "command_id_reused":
        case "future_revision":
        case "not_permitted":
        case "resend_not_blocked":
        case "resend_not_allowed":
        case "resend_exists":
          return { type: "rejected", reason };
        default:
          return { type: "unknown" };
      }
    }
    case "EnvironmentAuthorizationError":
      return { type: "rejected", reason: "not_permitted" };
    default:
      return { type: "unknown" };
  }
};

/**
 * Why the factory refused a Stop, Confirm, Withdraw, Clarify or Escalate; `no_answer` when it
 * never said.
 */
const SteeringRefusalReason = Schema.Literals([
  "not_found",
  "not_blocked",
  "not_permitted",
  "wrong_state",
  "revision_moved",
  "step_not_active",
  "command_id_reused",
  "store",
  "no_answer",
]);
export type SteeringRefusalReason = typeof SteeringRefusalReason.Type;

/** Thrown to the composer, which shows the reason in the author's language. */
export class SteeringRefusal extends Schema.TaggedError<SteeringRefusal>()("SteeringRefusal", {
  reason: SteeringRefusalReason,
}) {}

const refusalReason = (error: unknown): SteeringRefusalReason => {
  if (tagOf(error) === "EnvironmentAuthorizationError") return "not_permitted";
  const reason =
    typeof error === "object" && error !== null && "reason" in error ? error.reason : null;
  switch (reason) {
    case "not_found":
    case "not_permitted":
    case "wrong_state":
    case "revision_moved":
    case "step_not_active":
    case "command_id_reused":
    case "store":
    // Escalate (B1-13): the command is not Blocked now.
    case "not_blocked":
      return reason;
    case "unknown_command":
      return "not_found";
    default:
      return "no_answer";
  }
};

/**
 * How a Stop ended: `failed`, the interrupt did not reach the agent; `unanswered`, no reply, so it
 * may have; `not_saved`, the factory could not record it. The composer retries an unanswered or
 * unsaved Stop under its command id; after `failed` the next press is a new Stop (Steering H4).
 */
export type SteeringStopOutcome = "delivered" | "failed" | "unanswered" | "not_saved";

export const stopOutcome = (
  result: AtomCommandResult<typeof SteeringStopResult.Type, unknown>,
): SteeringStopOutcome => {
  if (result._tag === "Success") return result.value.state;
  const reason = refusalReason(typedFailure(result));
  if (reason === "store") return "not_saved";
  if (reason === "no_answer") return "unanswered";
  throw new SteeringRefusal({ reason });
};

/**
 * Let a stopped step run again (Fable 02:47 UTC). A Stop a newer one replaced, or an id that is no
 * Stop, comes back as an outcome; only a refusal is thrown.
 */
export const releaseStopOutcome = (
  result: AtomCommandResult<SteeringReleaseStopResult, unknown>,
): SteeringReleaseStopResult["outcome"] => {
  if (result._tag === "Success") return result.value.outcome;
  throw new SteeringRefusal({ reason: refusalReason(typedFailure(result)) });
};

/** Confirm, Withdraw, Clarify and Escalate: any failure is reported to the author. */
export const resolutionOutcome = (result: AtomCommandResult<unknown, unknown>): void => {
  if (result._tag === "Success") return;
  throw new SteeringRefusal({ reason: refusalReason(typedFailure(result)) });
};

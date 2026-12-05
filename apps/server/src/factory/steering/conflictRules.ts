import type {
  FactoryAttemptId,
  FactoryIntentRevision,
  SteeringSend,
  SteeringUndeliverableReason,
} from "@t3tools/contracts";

/** The coordinator's view of the targeted logical step, read in the receipt transaction. */
export type StepTargetView =
  | { readonly _tag: "Active"; readonly currentAttemptId: FactoryAttemptId }
  | { readonly _tag: "Ended" }
  | { readonly _tag: "Unknown" };

export type ReceiptRouting =
  | {
      readonly _tag: "Route";
      readonly attemptId: FactoryAttemptId;
      readonly retargetedFromAttemptId: FactoryAttemptId | null;
    }
  | {
      readonly _tag: "NeedsConfirmation";
      readonly attemptId: FactoryAttemptId;
      readonly retargetedFromAttemptId: FactoryAttemptId | null;
      readonly currentIntentRevision: FactoryIntentRevision;
    }
  | { readonly _tag: "Undeliverable"; readonly reason: SteeringUndeliverableReason }
  | { readonly _tag: "FutureRevision"; readonly currentIntentRevision: FactoryIntentRevision };

/**
 * Plan 3.4 receipt rules. Only a material command advances the revision, so a stale expectation
 * always has one in between and waits for the author's confirmation. An ended step is never sent
 * to another child; a replaced attempt of an active step is re-targeted.
 */
export const decideReceiptRouting = (input: {
  readonly send: Pick<SteeringSend, "target" | "expectedIntentRevision">;
  readonly currentIntentRevision: FactoryIntentRevision;
  readonly step: StepTargetView;
}): ReceiptRouting => {
  const { send, currentIntentRevision, step } = input;
  if (send.expectedIntentRevision > currentIntentRevision) {
    return { _tag: "FutureRevision", currentIntentRevision };
  }
  if (step._tag === "Ended") return { _tag: "Undeliverable", reason: "step_ended" };
  if (step._tag === "Unknown") return { _tag: "Undeliverable", reason: "unknown_step" };
  const retargetedFromAttemptId =
    step.currentAttemptId === send.target.seenAttemptId ? null : send.target.seenAttemptId;
  if (send.expectedIntentRevision < currentIntentRevision) {
    return {
      _tag: "NeedsConfirmation",
      attemptId: step.currentAttemptId,
      retargetedFromAttemptId,
      currentIntentRevision,
    };
  }
  return { _tag: "Route", attemptId: step.currentAttemptId, retargetedFromAttemptId };
};

export type HoldEscalation = "none" | "author" | "owner";

/** Frozen defaults (register 3.7, D8): author at 10 min, project owner at 30 min from receipt. */
const DEFAULT_HOLD_ESCALATION = {
  authorAfterMs: 10 * 60 * 1000,
  ownerAfterMs: 30 * 60 * 1000,
} as const;

/** An unresolved hold escalates by age and is never released by time. */
export const holdEscalation = (input: {
  readonly receivedAtMs: number;
  readonly nowMs: number;
  readonly config?: { readonly authorAfterMs: number; readonly ownerAfterMs: number };
}): HoldEscalation => {
  const config = input.config ?? DEFAULT_HOLD_ESCALATION;
  const age = input.nowMs - input.receivedAtMs;
  if (age >= config.ownerAfterMs) return "owner";
  if (age >= config.authorAfterMs) return "author";
  return "none";
};

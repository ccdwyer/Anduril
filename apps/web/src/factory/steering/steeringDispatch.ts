import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type { SteeringSend } from "@t3tools/contracts/factorySteering";

import {
  claimSteeringResend,
  settleSteeringSend,
  type SteeringSendOutcome,
  unsentSteeringCommands,
} from "./steeringOutbox";
import {
  selectSteeringOutbox,
  steeringOutboxEnvironment,
  useSteeringOutboxStore,
} from "./steeringOutboxStore";

/** A Send with no reply by then is aborted; once the abort settles, the next retry sends it again. */
const SEND_REPLY_TIMEOUT_MS = 15_000;

/**
 * Starts one request for an unsent command. Claimed synchronously against the store's latest
 * state, so two callers (the composer and the app-wide retry) never both send it.
 */
export const dispatchSteeringSend = (
  key: string,
  commandId: CommandId,
  send: (send: SteeringSend, signal: AbortSignal) => Promise<SteeringSendOutcome>,
): void => {
  const store = useSteeringOutboxStore.getState();
  const claim = claimSteeringResend(selectSteeringOutbox(key)(store), commandId);
  if (claim.send === null) return;
  store.update(key, () => claim.outbox);
  // A receipt or refusal from any attempt counts; an older attempt's silence does not.
  const settle = (outcome: SteeringSendOutcome) =>
    useSteeringOutboxStore
      .getState()
      .update(key, (current) =>
        settleSteeringSend(
          current,
          commandId,
          outcome.type === "unknown" ? { type: "unknown", attempt: claim.attempt } : outcome,
        ),
      );
  // The claim holds until this request settles, so one command never has two requests in flight;
  // at the deadline the request is aborted, which settles it as unanswered.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SEND_REPLY_TIMEOUT_MS);
  void send(claim.send, deadline.signal)
    .catch((): SteeringSendOutcome => ({ type: "unknown" }))
    .then((outcome) => {
      clearTimeout(timer);
      settle(outcome);
    });
};

/**
 * B1-9 and S4: every Send without a known receipt goes again under its own command id, whichever
 * thread the PM is on, so a lost reply or an unmounted composer never leaves it behind.
 */
export const resendUnsentSteering = (
  send: (
    environmentId: ReturnType<typeof steeringOutboxEnvironment>,
    send: SteeringSend,
    signal: AbortSignal,
  ) => Promise<SteeringSendOutcome>,
): void => {
  for (const [key, outbox] of Object.entries(useSteeringOutboxStore.getState().outboxes)) {
    const environmentId = steeringOutboxEnvironment(key);
    for (const commandId of unsentSteeringCommands(outbox)) {
      dispatchSteeringSend(key, commandId, (request, signal) =>
        send(environmentId, request, signal),
      );
    }
  }
};

import type { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  SteeringFailedStopView,
  SteeringStopHoldView,
} from "@t3tools/contracts/factorySteeringRpc";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { currentStopHold, holdingStops } from "./factoryComposerModel";
import type { FactoryComposerConnection } from "./FactoryComposerSlot";
import { stoppedText, WithdrawUnconfirmedText } from "./FactorySteeringComposerView";
import { refusalText, useStopCommand } from "./FactorySteeringComposer";
import { SteeringRefusal } from "./steeringConnection";
import { dispatchSteeringSend } from "./steeringDispatch";
import { presentSteeringCommand, type SteeringOutboxEntry } from "./steeringCommandView";
import {
  beginSteeringWithdrawal,
  discardSteeringSend,
  endSteeringWithdrawal,
  mergeSteeringRecords,
  nextSteeringWithdrawal,
  parkSteeringSends,
  sendParkedSteering,
} from "./steeringOutbox";
import {
  selectSteeringOutbox,
  steeringOutboxKey,
  useSteeringOutboxStore,
} from "./steeringOutboxStore";

type Translate = ReturnType<typeof useGT>;

/** The server's author id for the environment's own session. */
const ENVIRONMENT_OWNER = "environment-owner";
const isSteeringRefusal = Schema.is(SteeringRefusal);
/** A withdrawal with no reply by then reads as not confirmed (Sol S5). */
const WITHDRAW_REPLY_TIMEOUT_MS = 15_000;

/**
 * Fable 02:47 and 04:19 UTC (Q1): every thread of the request lists each stopped step's latest
 * Stop, also while nothing runs and with either composer, so a stopped step can always be let run
 * again. "Stopped" is said only once no run of the step is live (`runLive`); until then the
 * factory has only asked it to stop.
 */
export function FactoryStopHolds(props: {
  readonly connection: FactoryComposerConnection;
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
}) {
  const gt = useGT();
  const { connection } = props;
  const canStop = connection.author !== null && connection.snapshot.canStop !== false;
  const stop = useStopCommand(props.environmentId, props.requestId, connection);
  const { stopHolds, failedStops, controlMode, controlReason, controlSetAtMs, liftIncomplete } =
    connection.snapshot;
  const key = steeringOutboxKey(props.environmentId, props.requestId);
  const outbox = useSteeringOutboxStore(selectSteeringOutbox(key));
  const updateOutbox = useSteeringOutboxStore((store) => store.update);
  // Condition 7 (Fable 02:44 UTC): an unsent Send to a stopped step stops going on its own, here
  // with either composer, also one that comes back unanswered later. Off the request's threads the
  // app-wide retry still sends it; the server blocks it as step_stopped and the Stop stands.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- parks unsent Sends to a stopped step in the outbox store
  useEffect(() => {
    const holding = holdingStops(stopHolds);
    if (parkSteeringSends(outbox, holding) !== outbox) {
      updateOutbox(key, (current) => parkSteeringSends(current, holding));
    }
  }, [key, outbox, stopHolds, updateOutbox]);
  // While the stock composer is shown nothing else folds the server's records in, so a parked
  // Send the server already has settles here before it offers Withdraw it (Sol confirm S9).
  const { active, records, targets } = connection.snapshot;
  const mergeRecords = useEffectEvent(
    (outboxKey: string, current: FactoryComposerConnection["snapshot"]["records"]) =>
      updateOutbox(outboxKey, (outboxNow) =>
        mergeSteeringRecords(outboxNow, current, {
          now: Date.now(),
          labelFor: (send) =>
            targets.find((target) => target.stepId === send.target.stepId)?.label ??
            send.target.stepId,
        }),
      ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- folds the server's command records into the outbox store under the stock composer
  useEffect(() => {
    if (!active) mergeRecords(key, records);
  }, [active, key, records]);
  // Fable 04:47 UTC: parked corrections (S9), and under the stock composer corrections blocked on
  // the stopped step (S1), are listed here so they keep their actions with either composer.
  const parked = outbox.filter(
    (entry) => entry.transport === "parked" && entry.send.author === connection.author,
  );
  const blocked = active
    ? []
    : outbox.filter((entry) => {
        const headline = presentSteeringCommand(entry).headline;
        return headline.kind === "blocked" && headline.reason === "step_stopped";
      });
  // Only the server can settle a tool wait. A local clock passing its deadline is not proof.
  const expired = active
    ? []
    : outbox.filter((entry) => {
        const headline = presentSteeringCommand(entry).headline;
        return headline.kind === "blocked" && headline.reason === "tool_wait_deadline";
      });
  // Fable 05:48 UTC (observation b): under the stock composer, corrections a Stop caught on their
  // way to the agent are listed with their step's Stop, so the stock notice is not all the PM sees.
  const caught = active
    ? []
    : outbox.filter(
        (entry) =>
          entry.record !== null &&
          entry.record.status.stoppedBy !== null &&
          entry.record.receipt.deliveryState !== "withdrawn",
      );
  if (
    stopHolds.length === 0 &&
    failedStops.length === 0 &&
    parked.length === 0 &&
    blocked.length === 0 &&
    expired.length === 0 &&
    (active || (controlMode === "open" && liftIncomplete === null))
  ) {
    return null;
  }

  const failed = (error: unknown) =>
    toastManager.add({
      type: "error",
      title: gt`The factory did not accept that`,
      description: isSteeringRefusal(error)
        ? refusalText(error.reason, gt)
        : error instanceof Error
          ? error.message
          : String(error),
    });

  const discard = (commandId: CommandId) =>
    updateOutbox(key, (current) => discardSteeringSend(current, commandId));
  // F3/F4 (Fable 05:00 UTC): only a Send never attempted is dropped here alone. One that went out
  // may be on record although no reply came, so it is withdrawn on the server first; the server
  // not knowing it means it never arrived.
  const withdrawParked = (entry: SteeringOutboxEntry) => {
    const { commandId } = entry.send;
    if (entry.attempt === 0) {
      discard(commandId);
      return;
    }
    const withdrawal = nextSteeringWithdrawal();
    updateOutbox(key, (current) => beginSteeringWithdrawal(current, commandId, withdrawal));
    // Read from the shared outbox, so a strip mounted again still knows which attempt is latest.
    const latest = () =>
      selectSteeringOutbox(key)(useSteeringOutboxStore.getState()).some(
        (candidate) =>
          candidate.send.commandId === commandId && candidate.withdrawing === withdrawal,
      );
    const end = (unconfirmed: boolean) =>
      updateOutbox(key, (current) =>
        endSteeringWithdrawal(current, commandId, withdrawal, unconfirmed),
      );
    // Sol S5: with no reply by the deadline it reads as not confirmed and both actions come back;
    // a late reply still settles it.
    const deadline = setTimeout(() => end(true), WITHDRAW_REPLY_TIMEOUT_MS);
    void connection.transport.withdraw(commandId).then(
      () => {
        clearTimeout(deadline);
        discard(commandId);
        end(false);
      },
      (error: unknown) => {
        clearTimeout(deadline);
        if (isSteeringRefusal(error) && error.reason === "not_found") {
          discard(commandId);
          end(false);
          return;
        }
        if (latest()) failed(error);
        end(true);
      },
    );
  };

  const hasStops = stopHolds.length + failedStops.length + parked.length + blocked.length > 0;
  const heading = hasStops
    ? gt`Stopped steps`
    : expired.length > 0
      ? gt`Blocked corrections`
      : gt`Factory controls`;
  const restriction =
    controlMode === "freeze"
      ? gt`Factory frozen. New builds, workflows and tasks due on a schedule wait until a global operator lifts the freeze, or the environment owner where project roles are off. Chats you start during a freeze still run and cost money. Chats from before wait. After a restart, a running build may start another paid turn.`
      : controlMode === "drain"
        ? gt`Factory draining. Existing requests can continue. New requests cannot start.`
        : null;

  return (
    <section
      aria-label={heading}
      className="mb-2 space-y-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs wrap-anywhere"
    >
      <p className="font-medium">{heading}</p>
      {!active && restriction !== null ? (
        <div role="status" className="border-l-2 border-warning pl-2">
          <p className="font-medium">{restriction}</p>
          {controlReason !== null && controlSetAtMs !== null ? (
            <p className="text-muted-foreground">{gt`Since ${{ time: connection.formatServerDateTime(controlSetAtMs) }}: ${{ reason: controlReason }}`}</p>
          ) : null}
        </div>
      ) : null}
      {!active && liftIncomplete !== null && controlMode !== "freeze" ? (
        <p role="status">{gt`Recovery is still in progress. Corrections waiting: ${{ sends: liftIncomplete.sends }}. Continuations waiting: ${{ count: liftIncomplete.continuations }}. The factory will retry automatically.`}</p>
      ) : null}
      {failedStops.length === 0 ? null : (
        <ul aria-label={gt`Stops that did not take`} className="space-y-2">
          {failedStops.map((failedStop) => (
            <li
              key={failedStop.commandId}
              data-stop-command-id={failedStop.commandId}
              data-testid="factory-failed-stop"
            >
              <p className="font-medium">{failedStop.label}</p>
              <FailedStopText failedStop={failedStop} format={connection.formatServerDateTime} />
              {!canStop ? null : (
                <Button
                  className="mt-1"
                  size="xs"
                  variant="outline"
                  onClick={() => void stop(failedStop.stepId).catch(failed)}
                >
                  {gt`Stop again`}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <ul className="space-y-2">
        {stopHolds.map((hold) => (
          <li key={hold.commandId} data-stop-command-id={hold.commandId}>
            <p className="font-medium">{hold.label}</p>
            <StopHoldText
              hold={hold}
              author={connection.author}
              frozen={controlMode === "freeze"}
              format={connection.formatServerDateTime}
            />
            {connection.author === null ||
            hold.state === "released" ||
            (!canStop && !hold.canEscalate) ? null : (
              <div className="mt-1 flex flex-wrap gap-1.5">
                {canStop ? (
                  <ReleaseStop
                    key={JSON.stringify([
                      key,
                      connection.author,
                      controlMode,
                      hold.state,
                      hold.runLive,
                    ])}
                    hold={hold}
                    connection={connection}
                    restriction={restriction}
                  />
                ) : null}
                {hold.state === "not_holding" &&
                hold.escalation === null &&
                (hold.canEscalate ?? canStop) ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => void connection.transport.escalate(hold.commandId).catch(failed)}
                  >
                    {gt`Escalate to the project owner`}
                  </Button>
                ) : null}
              </div>
            )}
            {caught
              .filter((entry) => entry.send.target.stepId === hold.stepId)
              .map((entry) => (
                <CaughtSend
                  key={entry.send.commandId}
                  entry={entry}
                  hold={hold}
                  format={connection.formatServerDateTime}
                />
              ))}
          </li>
        ))}
      </ul>
      {parked.length + blocked.length + expired.length === 0 ? null : (
        <ul aria-label={gt`Corrections not sent`} className="space-y-2">
          {expired.map(({ send, targetLabel }) => (
            <li key={send.commandId} data-command-id={send.commandId}>
              <p className="truncate">{gt`To ${{ label: targetLabel }}: ${{ content: send.content }}`}</p>
              <p role="status">{gt`Not sent. The wait for a running tool expired. Review the step before sending this correction again.`}</p>
            </li>
          ))}
          {blocked.map((entry) => {
            const { commandId } = entry.send;
            const label = entry.targetLabel;
            const content = entry.send.content;
            return (
              <li key={commandId} data-command-id={commandId} data-testid="factory-blocked-send">
                <p className="truncate">{gt`To ${{ label }}: ${{ content }}`}</p>
                <p className="font-medium">
                  {currentStopHold(stopHolds, entry.send.target.stepId) === null
                    ? gt`The step was stopped. This correction was blocked and will not be sent automatically.`
                    : gt`Blocked, not sent: the step is stopped`}
                </p>
                {entry.withdrawUnconfirmed ? <WithdrawUnconfirmedText /> : null}
                {connection.author === null ? null : (
                  <Button
                    className="mt-1"
                    size="xs"
                    variant="outline"
                    onClick={() => void connection.transport.withdraw(commandId).catch(failed)}
                  >
                    {gt`Withdraw`}
                  </Button>
                )}
              </li>
            );
          })}
          {parked.map((entry) => {
            const { commandId } = entry.send;
            const hold = currentStopHold(stopHolds, entry.send.target.stepId);
            const label = entry.targetLabel;
            const content = entry.send.content;
            return (
              <li key={commandId} data-command-id={commandId} data-testid="factory-parked-send">
                <p className="truncate">{gt`To ${{ label }}: ${{ content }}`}</p>
                <p className="font-medium">{gt`Not sent: you stopped this step after writing it`}</p>
                {entry.withdrawUnconfirmed ? <WithdrawUnconfirmedText /> : null}
                {connection.author === null ? null : (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {hold !== null && !canStop ? null : (
                      <Button
                        size="xs"
                        variant="outline"
                        // A withdrawal under way settles the row first (Sol S2).
                        disabled={entry.withdrawing !== undefined}
                        onClick={() => {
                          // The same command id, naming the Stop holding the step now, if any.
                          updateOutbox(key, (current) =>
                            sendParkedSteering(current, commandId, hold?.commandId ?? null),
                          );
                          dispatchSteeringSend(key, commandId, connection.transport.send);
                        }}
                      >
                        {hold === null
                          ? gt`Send it anyway`
                          : gt`Send it anyway and let the step run again`}
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={entry.withdrawing !== undefined}
                      onClick={() => withdrawParked(entry)}
                    >
                      {gt`Withdraw it`}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** A correction a Stop caught on its way to the agent; the server never sends it again. */
function CaughtSend(props: {
  readonly entry: SteeringOutboxEntry;
  readonly hold: SteeringStopHoldView;
  readonly format: (serverMs: number) => string;
}) {
  const gt = useGT();
  const { entry, hold } = props;
  const label = entry.targetLabel;
  const content = entry.send.content;
  let known: string;
  if (entry.record?.status.blockedReason !== "ran_after_turn") {
    // Sol S1: routed or waiting on a tool is not proof it reached the agent; the factory
    // composer's own words for a caught correction are.
    known = stoppedText(hold.stepId, [hold], gt);
  } else {
    // `ran_after_turn`: the agent took it up in a run that started after the Stop. Sol S2: "stopped
    // again" only from this Stop's own record of stopping that restart, and only once no run is
    // live and the Stop still holds; whether the agent acted on it first is not known here.
    const restop =
      hold.commandId === entry.record.status.stoppedBy
        ? hold.reapplied.reduce<(typeof hold.reapplied)[number] | null>(
            (latest, next) => (latest === null || next.atMs > latest.atMs ? next : latest),
            null,
          )
        : null;
    if (restop === null) {
      known = gt`It reached the agent as the step was being stopped, and the step restarted with it`;
    } else {
      const time = props.format(restop.atMs);
      known =
        !hold.runLive && hold.state === "holding"
          ? gt`It reached the agent as the step was being stopped. The step restarted with it, and the factory stopped it again at ${{ time }}`
          : gt`It reached the agent as the step was being stopped. The step restarted with it, and the factory asked it to stop again at ${{ time }}`;
    }
  }
  return (
    <div
      className="mt-1 border-l-2 border-border pl-2"
      data-command-id={entry.send.commandId}
      data-testid="factory-caught-send"
    >
      <p className="truncate">{gt`To ${{ label }}: ${{ content }}`}</p>
      <p className="text-muted-foreground">{known}</p>
      {hold.state === "released" ? null : (
        <p className="text-muted-foreground">{gt`Sending it again needs the step released first: let this step run again, then send it`}</p>
      )}
    </div>
  );
}

function FailedStopText(props: {
  readonly failedStop: SteeringFailedStopView;
  readonly format: (serverMs: number) => string;
}) {
  const gt = useGT();
  const time = props.format(props.failedStop.failedAtMs);
  return (
    <div className="text-muted-foreground" data-testid="factory-failed-stop-text">
      <p>{gt`The Stop did not take at ${{ time }}: the step may still be running`}</p>
      {props.failedStop.settledBy === "startup" ? (
        <p>{gt`The factory restarted before the Stop reached the run`}</p>
      ) : null}
    </div>
  );
}

function StopHoldText(props: {
  readonly hold: SteeringStopHoldView;
  readonly author: string | null;
  readonly frozen: boolean;
  readonly format: (serverMs: number) => string;
}) {
  const gt = useGT();
  const { hold } = props;
  const time = props.format(hold.stoppedAtMs);
  const lines: Array<{ readonly key: string; readonly text: string }> = [];
  switch (hold.state) {
    case "holding":
      lines.push({
        key: "state",
        text: hold.runLive
          ? gt`Stop sent at ${{ time }}: the factory asked the run to stop. Corrections to this step are held`
          : gt`Stopped. The Stop was sent at ${{ time }}; it stays stopped until it is released`,
      });
      break;
    case "not_holding":
      lines.push({
        key: "state",
        text: gt`Stop is not holding: the run restarted, or kept running, after the factory asked it to stop`,
      });
      break;
    case "released":
      if (hold.released !== null) {
        lines.push({ key: "state", text: releasedText(hold.released, props, gt) });
      }
      break;
  }
  // Information only (Fable 04:19 UTC): how the Stop reached the step.
  if (hold.settledBy === "startup") {
    lines.push({
      key: "settled",
      text: gt`The factory restarted while this Stop was in progress and completed it as it started`,
    });
  } else if (hold.settledBy === "no_open_turn") {
    lines.push({ key: "settled", text: gt`The agent had no turn open when the Stop arrived` });
  } else if (hold.settledBy === "no_live_run") {
    lines.push({
      key: "settled",
      text: gt`The step's run had ended and its next run had not started when the Stop arrived`,
    });
  }
  for (const reapplied of hold.reapplied) {
    const at = props.format(reapplied.atMs);
    lines.push({
      key: reapplied.attemptId,
      // A release does not cancel an interrupt already under way (Fable 02:47 UTC, known limit).
      text:
        hold.released !== null && reapplied.atMs > hold.released.atMs
          ? gt`The factory had already asked it to stop at ${{ time: at }}`
          : reapplied.inferredInFlight
            ? gt`A message sent before the Stop likely restarted the step; the factory asked it to stop again at ${{ time: at }}`
            : gt`A run restarted after the Stop; the factory asked it to stop again at ${{ time: at }}`,
    });
  }
  if (hold.escalation !== null) {
    const at = props.format(hold.escalation.atMs);
    const recipient = hold.escalation.recipient;
    lines.push({
      key: "escalation",
      text:
        recipient === ENVIRONMENT_OWNER
          ? gt`Escalated to the project owner at ${{ time: at }}`
          : gt`Escalated to the project owner, ${{ recipient }}, at ${{ time: at }}`,
    });
  }
  return (
    <div role="status" className="text-muted-foreground" data-testid="factory-stop-hold">
      {lines.map((line) => (
        <p key={line.key}>{line.text}</p>
      ))}
    </div>
  );
}

function releasedText(
  released: NonNullable<SteeringStopHoldView["released"]>,
  props: {
    readonly author: string | null;
    readonly frozen: boolean;
    readonly format: (serverMs: number) => string;
  },
  gt: Translate,
): string {
  const time = props.format(released.atMs);
  if (props.frozen) {
    const who =
      released.by === props.author
        ? gt`you`
        : released.by === ENVIRONMENT_OWNER
          ? gt`the project owner`
          : released.by;
    return gt`Released by ${{ who }} at ${{ time }}. New turns still wait for the freeze to lift.`;
  }
  if (released.by === props.author) {
    return gt`Released by you at ${{ time }}; the step can run again`;
  }
  if (released.by === ENVIRONMENT_OWNER) {
    return gt`Released by the project owner at ${{ time }}; the step can run again`;
  }
  const who = released.by;
  return gt`Released by ${{ who }} at ${{ time }}; the step can run again`;
}

function ReleaseStop({
  hold,
  connection,
  restriction,
}: {
  readonly hold: SteeringStopHoldView;
  readonly connection: FactoryComposerConnection;
  readonly restriction: string | null;
}) {
  const gt = useGT();
  const [review, setReview] = useState(false);
  const [state, setState] = useState<"ready" | "pending" | "waiting" | "stale" | "unknown">(
    "ready",
  );
  const release = async () => {
    setReview(false);
    setState("pending");
    try {
      const result = await connection.transport.releaseStop(hold.commandId);
      setState(result === "released" || result === "already_released" ? "waiting" : "stale");
    } catch (error) {
      setState("unknown");
      if (isSteeringRefusal(error))
        toastManager.add({
          type: "error",
          title: gt`Release not confirmed`,
          description: refusalText(error.reason, gt),
        });
    }
  };
  return (
    <>
      <Button
        size="xs"
        variant="outline"
        disabled={state !== "ready" && state !== "unknown"}
        onClick={() => setReview(true)}
      >
        {connection.snapshot.controlMode === "freeze"
          ? gt`Review step release`
          : gt`Let this step run again`}
      </Button>
      {state === "ready" ? null : (
        <p role="status" className="basis-full text-muted-foreground">
          {state === "pending"
            ? gt`Requesting release…`
            : state === "waiting"
              ? gt`Release accepted. Waiting for the latest step status.`
              : state === "stale"
                ? gt`This Stop is no longer current. Refresh and review the latest Stop before releasing it.`
                : gt`Release not confirmed. Check the latest step status before retrying.`}
        </p>
      )}
      <AlertDialog open={review} onOpenChange={setReview}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Release the Stop on ${{ label: hold.label }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`This removes the block on future work. It starts no run and sends no parked correction.`}
              {hold.runLive ? (
                <> {gt`A stop request already in flight can still interrupt the current run.`}</>
              ) : null}
              {restriction !== null ? <> {restriction}</> : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" type="button" />}
            >{gt`Keep Stop`}</AlertDialogClose>
            <Button type="button" onClick={() => void release()}>{gt`Release Stop`}</Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

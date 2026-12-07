import type {
  CommandId,
  EnvironmentId,
  FactoryRequestId,
  SteeringStopHoldView,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { currentStopHold, holdingStops } from "./factoryComposerModel";
import type { FactoryComposerConnection } from "./FactoryComposerSlot";
import { refusalText } from "./FactorySteeringComposer";
import { SteeringRefusal } from "./steeringConnection";
import { dispatchSteeringSend } from "./steeringDispatch";
import { presentSteeringCommand } from "./steeringCommandView";
import {
  discardSteeringSend,
  mergeSteeringRecords,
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
  const { stopHolds } = connection.snapshot;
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
  const parked = outbox.filter((entry) => entry.transport === "parked");
  const blocked = active
    ? []
    : outbox.filter((entry) => {
        const headline = presentSteeringCommand(entry).headline;
        return headline.kind === "blocked" && headline.reason === "step_stopped";
      });
  if (stopHolds.length === 0 && parked.length === 0 && blocked.length === 0) return null;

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

  const release = (stopCommandId: CommandId) =>
    void connection.transport.releaseStop(stopCommandId).then((outcome) => {
      // Released, now or already: the hold's new state arrives with the composer state.
      if (outcome === "released" || outcome === "already_released") return;
      toastManager.add({
        type: "error",
        title: gt`Nothing was released`,
        description:
          outcome === "stale"
            ? gt`A newer Stop holds this step now. Release that one instead.`
            : gt`The factory has no Stop to release here.`,
      });
    }, failed);

  return (
    <section
      aria-label={gt`Stopped steps`}
      className="mb-2 space-y-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs wrap-anywhere"
    >
      <p className="font-medium">{gt`Stopped steps`}</p>
      <ul className="space-y-2">
        {stopHolds.map((hold) => (
          <li key={hold.commandId} data-stop-command-id={hold.commandId}>
            <p className="font-medium">{hold.label}</p>
            <StopHoldText
              hold={hold}
              author={connection.author}
              format={connection.formatServerDateTime}
            />
            {connection.author === null || hold.state === "released" ? null : (
              <div className="mt-1 flex flex-wrap gap-1.5">
                <Button size="xs" variant="outline" onClick={() => release(hold.commandId)}>
                  {gt`Let this step run again`}
                </Button>
                {hold.state === "not_holding" && hold.escalation === null ? (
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
          </li>
        ))}
      </ul>
      {parked.length + blocked.length === 0 ? null : (
        <ul aria-label={gt`Corrections not sent`} className="space-y-2">
          {blocked.map((entry) => {
            const { commandId } = entry.send;
            const label = entry.targetLabel;
            const content = entry.send.content;
            return (
              <li key={commandId} data-command-id={commandId} data-testid="factory-blocked-send">
                <p className="truncate">{gt`To ${{ label }}: ${{ content }}`}</p>
                <p className="font-medium">{gt`Blocked, not sent: the step is stopped`}</p>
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
                {connection.author === null ? null : (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    <Button
                      size="xs"
                      variant="outline"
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
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        updateOutbox(key, (current) => discardSteeringSend(current, commandId))
                      }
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

function StopHoldText(props: {
  readonly hold: SteeringStopHoldView;
  readonly author: string | null;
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
    <div className="text-muted-foreground" data-testid="factory-stop-hold">
      {lines.map((line) => (
        <p key={line.key}>{line.text}</p>
      ))}
    </div>
  );
}

function releasedText(
  released: NonNullable<SteeringStopHoldView["released"]>,
  props: { readonly author: string | null; readonly format: (serverMs: number) => string },
  gt: Translate,
): string {
  const time = props.format(released.atMs);
  if (released.by === props.author) {
    return gt`Released by you at ${{ time }}; the step can run again`;
  }
  if (released.by === ENVIRONMENT_OWNER) {
    return gt`Released by the project owner at ${{ time }}; the step can run again`;
  }
  const who = released.by;
  return gt`Released by ${{ who }} at ${{ time }}; the step can run again`;
}

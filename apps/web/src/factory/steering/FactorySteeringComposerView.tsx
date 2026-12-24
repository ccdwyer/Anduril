import type { CommandId } from "@t3tools/contracts/baseSchemas";
import type { FactoryIntentRevision, FactoryStepId } from "@t3tools/contracts/factory";
import type {
  FactoryControlMode,
  SteeringAuthorId,
  SteeringBlockedReason,
  SteeringStopRelease,
} from "@t3tools/contracts/factorySteering";
import type {
  SteeringBlockedEscalation,
  SteeringConfirmation,
  SteeringStopHoldView,
} from "@t3tools/contracts/factorySteeringRpc";
import { part, plural, T, useGT } from "gt-react";
import { useId, useState } from "react";

import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Radio, RadioGroup } from "../../components/ui/radio-group";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../../components/ui/tooltip";
import { Textarea } from "../../components/ui/textarea";
import {
  currentStopHold,
  type FactoryComposerTarget,
  type FactorySendOptions,
  factorySendOptions,
  harnessDisplayName,
} from "./factoryComposerModel";
import {
  presentSteeringCommand,
  type SteeringCommandHeadline,
  type SteeringCommandPresentation,
  type SteeringHoldLine,
  type SteeringOutboxEntry,
  type SteeringSendRejection,
} from "./steeringCommandView";
import type { SteeringComposerState } from "./steeringComposer.logic";

type Translate = ReturnType<typeof useGT>;

export interface FactorySteeringComposerViewProps {
  readonly state: SteeringComposerState<FactoryComposerTarget>;
  /** Every active target, for the picker and for Stop. */
  readonly targets: ReadonlyArray<FactoryComposerTarget>;
  readonly rootTargetable: boolean;
  /**
   * B1-18: Sends are still received under freeze or drain. Under freeze one that needs a new turn
   * waits for the lift; drain never holds a Send (it only starts no new requests).
   */
  readonly controlMode: FactoryControlMode;
  /** Fable Q5 (b): why the current mode was set, and when (server clock); null if never set. */
  readonly controlReason: string | null;
  readonly controlSetAtMs: number | null;
  readonly text: string;
  /** Attachments and context already in the shared draft; kept, never sent during a run. */
  readonly heldAttachmentCount: number;
  readonly offline: boolean;
  /** Null when the server has not said who this author is: nothing can be sent. */
  readonly canSend: boolean;
  readonly canStop?: boolean;
  /** Q8: only this author may send a correction again; omitted, nobody is excluded. */
  readonly author?: SteeringAuthorId | null;
  readonly entries: ReadonlyArray<SteeringOutboxEntry>;
  /** Each stopped step's latest Stop (Fable 02:47 UTC); a Send to a held step lifts its Stop. */
  readonly stopHolds: ReadonlyArray<SteeringStopHoldView>;
  /** Q8: the newer command sent again for this one, looked up across the whole outbox. */
  readonly resentAsFor?: (commandId: CommandId) => SteeringOutboxEntry | null;
  readonly formatServerTime: (serverMs: number) => string;
  readonly formatServerDateTime: (serverMs: number) => string;
  readonly onTextChange: (text: string) => void;
  readonly onPick: (target: FactoryComposerTarget) => void;
  readonly onChangeTarget: () => void;
  readonly onSend: (kind: "steer" | "queue") => void;
  readonly onStop: (stepId: FactoryStepId) => void;
  readonly onConfirm: (commandId: CommandId, seen: FactoryIntentRevision) => void;
  readonly onWithdraw: (commandId: CommandId) => void;
  readonly onEscalate: (commandId: CommandId) => void;
  readonly onClarify: (commandId: CommandId, classification: "immaterial" | "material") => void;
  readonly onQueueNextTurn: (commandId: CommandId) => void;
  readonly onResend: (commandId: CommandId) => void;
  /** Send again naming the Stop holding the step, so it runs again (Fable 02:44 UTC). */
  readonly onResendRelease: (commandId: CommandId) => void;
  readonly onChooseTarget: (commandId: CommandId) => void;
}

function targetName(target: FactoryComposerTarget, targets: readonly FactoryComposerTarget[]) {
  const same = targets.filter((other) => other.label === target.label);
  const index = same.findIndex((other) => other.stepId === target.stepId);
  return same.length > 1 && index >= 0 ? `${target.label} ${index + 1}` : target.label;
}

/**
 * B1-12: the PM's composer while the request has an active factory run. It replaces the stock
 * composer (Fable, 2026-12-06), so every Send gets a receipt and a hold. Steer is the default and
 * names its target; Queue is a separate, deliberate button; Stop is always reachable.
 */
export function FactorySteeringComposerView(props: FactorySteeringComposerViewProps) {
  const gt = useGT();
  const inputId = useId();
  const options = factorySendOptions(props.state);
  const hasText = props.text.trim().length > 0;
  const ready = props.state.kind === "ready" ? props.state.target : null;
  // Condition 6 (Fable 02:44 UTC): a Send to a stopped step lets it run again, so the person
  // confirms that as they send, and the buttons say it.
  const readyHold = ready === null ? null : currentStopHold(props.stopHolds, ready.stepId);
  const canStop = props.canStop ?? props.canSend;
  const canSend = props.canSend && hasText && (readyHold === null || canStop);
  const steerEnabled = canSend && options.steer;
  const queueEnabled = canSend && options.queue;
  const canQueueFor = (entry: SteeringOutboxEntry) =>
    props.targets.some(
      (target) =>
        target.stepId === entry.send.target.stepId &&
        target.unavailable === null &&
        target.capabilities.nextTurn,
    );

  return (
    <section
      aria-label={gt`Factory steering`}
      data-factory-composer="true"
      className="rounded-lg border border-border bg-background p-3 text-sm"
    >
      {props.controlMode === "open" ? null : (
        <div className="mb-2 text-xs text-warning" data-testid="factory-control-banner">
          <p className="font-medium">
            {props.controlMode === "freeze"
              ? gt`Factory frozen: a correction still reaches a turn that is open. One that needs a new turn is held during the freeze`
              : gt`Factory draining: corrections are received; no new requests start`}
          </p>
          {/* Fable Q5 (b): the mode in force, with why and since when it was set. */}
          {props.controlReason === null || props.controlSetAtMs === null ? null : (
            <p>
              {gt`Since ${{ time: props.formatServerDateTime(props.controlSetAtMs) }}: ${{ reason: props.controlReason }}`}
            </p>
          )}
        </div>
      )}
      <TargetRow {...props} />
      {props.canSend ? null : (
        <p
          role="status"
          className="mt-1 text-xs text-warning"
        >{gt`You can edit this draft. Sending requires an authorized factory session.`}</p>
      )}
      {props.rootTargetable ? null : (
        <p className="mt-1 text-xs text-muted-foreground">
          <T>The request's own agent isn't running, so it can't receive a correction.</T>
        </p>
      )}
      <Limitation options={options} canStop={canStop} />
      {ready === null || readyHold === null ? null : (
        <p className="mt-1 text-xs font-medium text-warning" data-testid="factory-send-releases">
          {/* Fable 04:19 UTC: "stopped" only once no run of the step is live (S12). */}
          {readyHold.runLive
            ? gt`A Stop was sent to ${{ label: targetName(ready, props.targets) }}.`
            : gt`${{ label: targetName(ready, props.targets) }} is stopped.`}{" "}
          {canStop
            ? releaseNotice(props.controlMode, gt)
            : readyHold.runLive
              ? null
              : gt`Only the request's PM or the project owner can let the step run again, so it is still stopped`}
        </p>
      )}
      <label htmlFor={inputId} className="sr-only">
        {ready === null
          ? gt`Correction`
          : gt`Correction for ${{ label: targetName(ready, props.targets) }}`}
      </label>
      <Textarea
        id={inputId}
        className="mt-2"
        value={props.text}
        placeholder={gt`Tell the agent what to change`}
        onChange={(event) => props.onTextChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          // Enter only ever Steers; Queue is never the result of a keystroke. Nor is letting a
          // stopped step run again: only its labelled button does that (condition 6, S2).
          if (steerEnabled && readyHold === null) props.onSend("steer");
        }}
      />
      <p className="mt-1 text-xs text-muted-foreground">
        <T>Text only during a factory run: attachments and voice are off.</T>
      </p>
      {props.heldAttachmentCount === 0 ? null : (
        <p className="mt-1 text-xs text-warning">
          {gt`${plural(
            { count: props.heldAttachmentCount },
            {
              one: part`${{ count: props.heldAttachmentCount }} attached item stays in your draft. It can't be sent during a run.`,
              other: part`${{ count: props.heldAttachmentCount }} attached items stay in your draft. They can't be sent during a run.`,
            },
          )}`}
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={!steerEnabled} onClick={() => props.onSend("steer")}>
          {ready === null
            ? gt`Steer`
            : readyHold === null || !canStop
              ? gt`Steer ${{ label: targetName(ready, props.targets) }}`
              : gt`Steer ${{ label: targetName(ready, props.targets) }} and let it run again`}
        </Button>
        {options.queue ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!queueEnabled}
            onClick={() => props.onSend("queue")}
          >
            {readyHold === null || !canStop
              ? gt`Queue for next turn`
              : gt`Queue and let it run again`}
          </Button>
        ) : null}
        {ready === null || !canStop ? null : (
          <Button
            size="sm"
            variant="destructive"
            className="ms-auto"
            onClick={() => props.onStop(ready.stepId)}
          >
            {gt`Stop ${{ label: targetName(ready, props.targets) }}`}
          </Button>
        )}
      </div>
      {props.offline ? (
        <p className="mt-2 text-xs font-medium text-warning">
          <T>You are offline. Unsent corrections are sent again when you reconnect.</T>
        </p>
      ) : null}
      <CommandList {...props} canQueueFor={canQueueFor} />
    </section>
  );
}

// Condition 5: lifting the Stop never lifts a freeze or a drain.
function releaseNotice(controlMode: FactoryControlMode, gt: Translate): string {
  switch (controlMode) {
    case "open":
      return gt`Sending this lets it run again.`;
    case "freeze":
      return gt`Sending this lets it run again; the freeze still applies.`;
    case "drain":
      return gt`Sending this lets it run again; the drain still applies.`;
  }
}

function Limitation({
  options,
  canStop,
}: {
  readonly options: FactorySendOptions;
  readonly canStop: boolean;
}) {
  const gt = useGT();
  if (options.limitation === null) return null;
  const harness = harnessDisplayName(options.limitation.harness);
  return (
    <p className="mt-1 text-xs font-medium text-warning">
      {!canStop
        ? harness + gt` · Unavailable`
        : options.limitation.unavailable === "harness_cannot_take_corrections"
          ? gt`${{ harness }} can't take a correction during a run yet. Stop is still available.`
          : gt`This step can't take a correction right now. Stop is still available.`}
    </p>
  );
}

function TargetRow(props: FactorySteeringComposerViewProps) {
  const gt = useGT();
  const { state } = props;
  if (state.kind === "idle") {
    return (
      <p className="text-xs text-muted-foreground">
        <T>No step can receive a correction right now.</T>
      </p>
    );
  }
  if (state.kind === "ready") {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs wrap-anywhere">
        <span className="text-muted-foreground">{gt`Recipient:`}</span>
        <span className="font-medium" data-testid="factory-steer-target">
          {targetName(state.target, props.targets)}
        </span>
        <Tooltip>
          <TooltipTrigger render={<span className="text-muted-foreground" />}>
            {harnessDisplayName(state.target.harness)}
          </TooltipTrigger>
          <TooltipPopup>{state.target.stepId}</TooltipPopup>
        </Tooltip>
        {props.targets.length > 1 ? (
          <Button size="xs" variant="ghost" onClick={props.onChangeTarget}>
            {gt`Change`}
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="text-xs">
      {state.ended === null ? null : (
        <p className="mb-1 font-medium text-warning">
          {gt`${{ label: state.ended.label }} has ended. Choose who receives this instead.`}
        </p>
      )}
      {state.restarted ? (
        <p
          role="alert"
          className="mb-2 border-s-2 border-warning ps-2 font-medium text-foreground wrap-anywhere"
        >
          {gt`${{ label: state.restarted.label }} restarted. Review your draft and choose a recipient again.`}{" "}
          <bdi>{state.restarted.attemptId}</bdi> →{" "}
          <bdi>
            {state.options.find((option) => option.stepId === state.restarted?.stepId)?.attemptId}
          </bdi>
        </p>
      ) : state.ended === null ? (
        <p className="mb-1 font-medium">{gt`Choose who receives this correction`}</p>
      ) : null}
      <RadioGroup
        aria-label={gt`Who receives this correction`}
        value={null}
        onValueChange={(value) => {
          const picked = state.options.find((option) => option.stepId === value);
          if (picked !== undefined) props.onPick(picked);
        }}
      >
        {state.options.map((option) => (
          <div key={option.stepId} className="flex items-center gap-2">
            <label className="relative flex flex-1 cursor-pointer items-center gap-2">
              <Radio value={option.stepId} />
              <span className="min-w-0 wrap-anywhere">
                <Tooltip>
                  <TooltipTrigger render={<bdi />}>
                    {targetName(option, props.targets)}
                  </TooltipTrigger>
                  <TooltipPopup>{option.stepId}</TooltipPopup>
                </Tooltip>{" "}
                <span className="block text-muted-foreground">
                  {harnessDisplayName(option.harness)}
                  {option.unavailable !== null ||
                  (!option.capabilities.sameTurn && !option.capabilities.nextTurn)
                    ? gt` · Unavailable`
                    : !option.capabilities.sameTurn
                      ? gt` · Next turn only`
                      : null}
                </span>
              </span>
            </label>
            {(props.canStop ?? props.canSend) ? (
              <Button size="xs" variant="ghost" onClick={() => props.onStop(option.stepId)}>
                {gt`Stop ${{ label: targetName(option, props.targets) }}`}
              </Button>
            ) : null}
          </div>
        ))}
      </RadioGroup>
    </div>
  );
}

function CommandList(
  props: FactorySteeringComposerViewProps & {
    readonly canQueueFor: (entry: SteeringOutboxEntry) => boolean;
  },
) {
  const gt = useGT();
  if (props.entries.length === 0) return null;
  return (
    <ol
      aria-label={gt`Your corrections`}
      className="mt-3 max-h-[35vh] space-y-2 overflow-y-auto border-t border-border pt-2 wrap-anywhere"
    >
      {props.entries.toReversed().map((entry) => {
        const view = presentSteeringCommand(
          entry,
          {
            canQueue: props.canQueueFor(entry),
            author: props.author,
            stepHeld: currentStopHold(props.stopHolds, entry.send.target.stepId) !== null,
          },
          props.resentAsFor?.(entry.send.commandId) ?? null,
        );
        return (
          <li key={view.commandId} className="text-xs" data-command-id={view.commandId}>
            <p className="max-h-24 overflow-y-auto whitespace-pre-wrap text-foreground">
              {view.kind === "queue"
                ? gt`Next turn for ${{ label: view.targetLabel }}: ${{ content: view.content }}`
                : gt`To ${{ label: view.targetLabel }}: ${{ content: view.content }}`}
            </p>
            <p role="status" className="font-medium" data-testid="factory-command-status">
              {headlineText(view.headline, props.formatServerTime, gt, props.stopHolds)}
            </p>
            <details className="text-muted-foreground">
              <summary className="cursor-pointer">
                {entry.record === null
                  ? gt`Command details`
                  : gt`Factory receipt #${{ order: entry.record.receipt.receiptOrder }}`}
              </summary>
              <p>
                {gt`Command`} <bdi>{view.commandId}</bdi>
              </p>
              <p>
                {gt`Step`} <bdi>{entry.send.target.stepId}</bdi>
              </p>
              <p>
                {gt`Selected attempt`} <bdi>{entry.send.target.seenAttemptId}</bdi>
              </p>
              {entry.record?.receipt.targetAttemptId == null ? null : (
                <p>
                  {gt`Receipt attempt`} <bdi>{entry.record.receipt.targetAttemptId}</bdi>
                </p>
              )}
            </details>
            {view.stopRelease === null ? null : <StopReleaseText release={view.stopRelease} />}
            {view.releaseDuplicate ? (
              <p className="text-muted-foreground" data-testid="factory-command-release-duplicate">
                <T>The factory already had this correction, so sending it again changed nothing</T>
              </p>
            ) : null}
            {entry.withdrawUnconfirmed ? <WithdrawUnconfirmedText /> : null}
            {view.headline.kind === "needs_confirmation" && view.headline.confirmation !== null ? (
              <ConfirmationChanges
                confirmation={view.headline.confirmation}
                formatServerTime={props.formatServerTime}
              />
            ) : null}
            <HoldText hold={view.hold} holdFrozen={view.holdFrozen} />
            {/* Sol S3: a continuation the freeze holds has not started yet. */}
            {view.continued && !view.frozen ? (
              <p className="text-muted-foreground">
                <T>The turn ended before the agent read it, so it continued in a new turn.</T>
              </p>
            ) : null}
            {view.frozen ? (
              <p className="text-muted-foreground" data-testid="factory-command-frozen">
                <T>Held by the freeze: it goes to the agent when the freeze lifts</T>
              </p>
            ) : null}
            {view.retargeted === null ? null : (
              <p className="text-muted-foreground">
                <T>
                  The factory redirected this correction to a new attempt after the step restarted.
                </T>
              </p>
            )}
            {view.resendOfEarlier && entry.record !== null ? (
              <p className="text-muted-foreground">
                <T>Sent again for an earlier correction</T>
              </p>
            ) : null}
            {view.resentAs === null ? null : (
              <p className="text-muted-foreground" data-testid="factory-command-resent">
                {resentText(view.resentAs, props.formatServerTime, gt, props.stopHolds)}
              </p>
            )}
            {view.duplicateAtMs === null ? null : (
              <p className="text-muted-foreground" data-testid="factory-command-duplicate">
                {duplicateText(props.formatServerTime(view.duplicateAtMs), gt)}
              </p>
            )}
            {view.withdrawnTooLate ? (
              <p className="text-muted-foreground" data-testid="factory-command-withdrawn-too-late">
                {/* Fable 00:55 UTC: an adapter error's delivery is unknown, so never "received". */}
                {view.headline.kind === "blocked" && view.headline.reason === "adapter_error"
                  ? gt`Withdrawn: it may already have reached the agent. Check the agent's work`
                  : gt`Withdrawn too late: the agent had already received it`}
              </p>
            ) : null}
            {view.escalated === null ? null : (
              <EscalatedText
                escalated={view.escalated}
                headline={view.headline}
                formatServerTime={props.formatServerTime}
              />
            )}
            <Actions
              key={
                props.targets.find((target) => target.stepId === entry.send.target.stepId)
                  ?.attemptId
              }
              view={view}
              {...props}
              entry={entry}
            />
          </li>
        );
      })}
    </ol>
  );
}

function headlineText(
  headline: SteeringCommandHeadline,
  formatServerTime: (serverMs: number) => string,
  gt: Translate,
  stopHolds: ReadonlyArray<SteeringStopHoldView>,
): string {
  switch (headline.kind) {
    case "unsent":
      return gt`No receipt yet. The factory may already have this correction.`;
    // Condition 7: written before the person stopped its step, so it is no longer sent on its own.
    case "parked":
      return gt`Not sent: you stopped this step after writing it`;
    case "stopped":
      return stoppedText(headline.stepId, stopHolds, gt);
    case "sending":
      return gt`Sending…`;
    case "rejected":
      return rejectedText(headline.reason, gt);
    case "received":
      return gt`Received by the factory`;
    case "routed":
      return gt`Received, sending it to the agent`;
    case "needs_confirmation":
      return gt`Needs you: the plan changed after you wrote this. Confirm it still applies or withdraw it`;
    case "delivered":
      return gt`Delivered to the agent`;
    case "waiting_on_tool":
      return toolWaitText(headline, formatServerTime, gt);
    case "blocked":
      return blockedText(headline, gt);
    case "undeliverable":
      return gt`Not delivered: that step has ended. Choose who receives it`;
    // Fable Q4 (20:45 UTC): with no checkable constraints yet, Applied is an acknowledgement.
    case "applied":
      return gt`Applied: the agent said it is acting on this. That acknowledges it; it does not prove the work was done`;
    case "not_applied":
      return notAppliedText(headline, gt);
    case "verified":
      return headline.passed ? gt`Applied and verified` : gt`Applied, but its check failed`;
    case "withdrawn":
      return gt`Withdrawn`;
  }
}

function rejectedText(reason: SteeringSendRejection, gt: Translate): string {
  switch (reason) {
    case "not_permitted":
      return gt`Not sent: you can't steer this request`;
    case "future_revision":
      return gt`Not sent: this page is ahead of the server. Save your text before reloading.`;
    case "command_id_reused":
      return gt`Not sent: this correction conflicts with an earlier one`;
    case "resend_not_blocked":
      return gt`Not sent: the earlier correction is no longer blocked`;
    case "resend_not_allowed":
      return gt`Not sent: the earlier correction may still run, so it can't be sent again`;
    case "resend_exists":
      return gt`Not sent: the earlier correction was already sent again`;
  }
}

// Q8: the server only knows of a re-send once its receipt exists; a refusal may name one.
function resentText(
  resentAs: SteeringCommandHeadline,
  formatServerTime: (serverMs: number) => string,
  gt: Translate,
  stopHolds: ReadonlyArray<SteeringStopHoldView>,
): string {
  const status = headlineText(resentAs, formatServerTime, gt, stopHolds);
  switch (resentAs.kind) {
    case "unsent":
    case "sending":
      return gt`Sending it again. The new one: ${{ status }}`;
    case "parked":
      return gt`It was sent again, but the new one was not sent: you stopped this step after writing it`;
    case "rejected":
      return gt`It was already sent again`;
    default:
      return gt`Sent again. The new one: ${{ status }}`;
  }
}

// Q8: the server marks a command that still reached the agent after it was sent again.
function duplicateText(time: string, gt: Translate): string {
  return gt`It also reached the agent at ${{ time }}, after it was sent again, so the agent may act on it twice`;
}

function blockedText(
  headline: Extract<SteeringCommandHeadline, { kind: "blocked" }>,
  gt: Translate,
): string {
  switch (headline.reason) {
    case "adapter_cannot_deliver":
      return gt`Blocked, not sent: this agent can't take a correction during a run yet`;
    case "no_open_turn":
      return gt`Blocked, not sent: the agent had no turn open to take it`;
    case "no_next_turn":
      return gt`Blocked, not sent: it can't be carried into the agent's next turn yet`;
    case "adapter_refused":
      return gt`Blocked, not sent: the agent's turn would not take it`;
    case "target_kept_changing":
      // Sol B4: Send again, when offered, reaches the current run; the copy never asks for it.
      return gt`Blocked, not sent: the step kept restarting`;
    case "tool_wait_deadline":
      return toolDeadlineText(headline.waitClass, headline.label, gt);
    // Fable 00:44 UTC: the hand-off may have reached the agent, so never "not sent".
    case "adapter_error":
      return gt`Blocked: the hand-off to the agent did not complete, and it may or may not have reached the agent. Check the agent's work before you send it again.`;
    // The Send's own reply has no status, and a late Claude receipt may still run (Q8).
    case null:
      return gt`Blocked: loading the reason`;
    // Q8 (Fable 17:46 and 18:08 UTC): a Claude correction that missed its turn. It may still run,
    // so the copy never says "not sent".
    case "queued_after_turn":
      return gt`Blocked: the agent's turn ended before it took this. It is still in the agent's queue and will probably run as new work. Stop the agent if that work should not go on`;
    case "ran_after_turn":
      return gt`Blocked: it reached the agent after its turn ended, and the agent started acting on it as new work. Stop the agent if that work should not go on`;
    case "session_ended_unrun":
      return gt`Blocked: the agent's session ended with this still queued, and it has not run`;
    case "step_stopped":
      return gt`Blocked, not sent: the step is stopped`;
    case "routing_failed":
      return gt`Blocked, not sent: it could not be routed to the agent`;
  }
}

// The wait's class names what the agent is doing; its label is the harness's own word for the
// tool ("command", "node"), so it is shown only for a class the copy cannot name. Each sentence is
// whole so a translation can inflect the noun.
function toolWaitText(
  headline: Extract<SteeringCommandHeadline, { kind: "waiting_on_tool" }>,
  formatServerTime: (serverMs: number) => string,
  gt: Translate,
): string {
  const label = headline.label;
  // The server sends the wait with its deadline; a Send's own reply has neither yet.
  if (headline.deadlineAtMs === null) return gt`Delivers after the running tool`;
  const deadline = formatServerTime(headline.deadlineAtMs);
  switch (headline.waitClass) {
    case "build_link":
      return gt`Delivers after the build, or is blocked at ${{ deadline }}`;
    case "test_run":
      return gt`Delivers after the tests, or is blocked at ${{ deadline }}`;
    case "lint":
      return gt`Delivers after the lint run, or is blocked at ${{ deadline }}`;
    case "dependency_install":
      return gt`Delivers after the dependency install, or is blocked at ${{ deadline }}`;
    default:
      return gt`Delivers after the running tool (${{ label }}), or is blocked at ${{ deadline }}`;
  }
}

function toolDeadlineText(waitClass: string | null, label: string | null, gt: Translate): string {
  switch (waitClass) {
    case "build_link":
      return gt`Blocked, not sent: waited past the deadline for the build`;
    case "test_run":
      return gt`Blocked, not sent: waited past the deadline for the tests`;
    case "lint":
      return gt`Blocked, not sent: waited past the deadline for the lint run`;
    case "dependency_install":
      return gt`Blocked, not sent: waited past the deadline for the dependency install`;
    default:
      return label === null
        ? gt`Blocked, not sent: waited past the deadline for the running tool`
        : gt`Blocked, not sent: waited past the deadline for the running tool (${{ label }})`;
  }
}

function notAppliedText(
  { cause, blindSource, delivered }: Extract<SteeringCommandHeadline, { kind: "not_applied" }>,
  gt: Translate,
): string {
  switch (cause) {
    case "ignored":
      return gt`Not applied: the agent's next action did not follow it`;
    case "speculative":
      return gt`Not applied yet: the agent acted before the plan change was bound`;
    case "contradicted":
      return gt`Not applied: the agent's next action contradicts it`;
    // Fable 05:14 UTC: the changed plan it was bound to never reached the agent, so never Ignored.
    // Fable 22:19 UTC: the correction itself did, and may have been acted on, so a person checks
    // before resending. Only a receipt that says it was delivered claims that it reached the agent.
    case "revision_not_delivered":
      return delivered
        ? gt`Not confirmed: your correction reached the agent, which may already have acted on it, but the changed plan did not reach it before its turn ended. Check the agent's work before you send it again.`
        : gt`Not confirmed: the changed plan did not reach the agent before its turn ended. Check the agent's work before you send it again.`;
    // Fable Q4: the action scan was blind for part of the window, so this is never "ignored".
    case "not_determined":
      switch (blindSource) {
        // Fable 22:50 UTC: never classified, so no action could be judged against it.
        case "unclassified":
          return gt`Not determined: this correction was never classified, so the factory could not judge the agent's response`;
        case "start":
        case "prune":
        case "deletion":
        case null:
          return gt`Not determined: the factory could not see all of the agent's work after this reached it`;
      }
  }
}

/**
 * Condition 4 and Fable 04:19 UTC: a hand-off the Stop caught reads "Stopped" only once no run of
 * its step is live; until then the factory has only asked it to stop. `runLive` is the step's, so
 * it holds also after a newer Stop replaced the one that caught it (S4).
 */
export function stoppedText(
  stepId: string,
  stopHolds: ReadonlyArray<SteeringStopHoldView>,
  gt: Translate,
): string {
  const hold = stopHolds.find((candidate) => candidate.stepId === stepId);
  return hold !== undefined && !hold.runLive
    ? gt`Stopped: your Stop caught this on its way to the agent. It is not sent again`
    : gt`Stop sent: your Stop caught this on its way to the agent. It is not sent again`;
}

/** Condition 2: what the Send did to the Stop holding its step, from its receipt. */
/** F3/F4 (Fable 05:00 UTC): never shown as withdrawn until the server confirms it. */
export function WithdrawUnconfirmedText() {
  const gt = useGT();
  return (
    <p className="text-muted-foreground" data-testid="factory-command-withdraw-unconfirmed">
      {gt`Not withdrawn yet: the factory did not confirm the withdrawal, so it may still have this correction`}
    </p>
  );
}

function StopReleaseText({ release }: { readonly release: SteeringStopRelease }) {
  const gt = useGT();
  let text: string | null;
  if (release.outcome === "released") {
    text = gt`This let the stopped step run again`;
  } else if (release.heldBy === null || release.outcome === "missing") {
    // Not held, or the Blocked headline already says the step is stopped.
    text = null;
  } else if (release.outcome === "stale") {
    text = gt`The step was stopped again after you wrote this, so it is still stopped`;
  } else if (release.outcome === "not_permitted") {
    text = gt`Only the request's PM or the project owner can let the step run again, so it is still stopped`;
  } else {
    text = gt`The step is still stopped`;
  }
  return text === null ? null : (
    <p className="text-muted-foreground" data-testid="factory-command-stop-release">
      {text}
    </p>
  );
}

/** The server's author id for the environment's own session; any other id is shown as it is. */
const ENVIRONMENT_OWNER = "environment-owner";

// Past tense and with no instruction: the command may have moved on since (Sol S4).
function escalatedReasonText(reason: SteeringBlockedReason, gt: Translate): string {
  switch (reason) {
    case "adapter_cannot_deliver":
      return gt`It was escalated because this agent could not take a correction during a run`;
    case "no_open_turn":
      return gt`It was escalated because the agent had no turn open to take it`;
    case "no_next_turn":
      return gt`It was escalated because it could not be carried into the agent's next turn`;
    case "adapter_refused":
      return gt`It was escalated because the agent's turn would not take it`;
    case "target_kept_changing":
      return gt`It was escalated because the step kept restarting`;
    case "tool_wait_deadline":
      return gt`It was escalated because it waited past the deadline for a running tool`;
    case "adapter_error":
      return gt`It was escalated because the hand-off to the agent did not go through`;
    case "queued_after_turn":
      return gt`It was escalated because the agent's turn ended before it took this`;
    case "ran_after_turn":
      return gt`It was escalated because it reached the agent after its turn ended`;
    case "session_ended_unrun":
      return gt`It was escalated because the agent's session ended with this still queued`;
    case "step_stopped":
      return gt`It was escalated because the step was stopped`;
    case "routing_failed":
      return gt`It was escalated because it could not be routed to the agent`;
  }
}

/**
 * B1-13: an escalation only records and shows (Fable 06:16 UTC). It keeps the Blocked reason it
 * was made with, shown once the row no longer reads that reason.
 */
function EscalatedText(props: {
  readonly escalated: SteeringBlockedEscalation;
  readonly headline: SteeringCommandHeadline;
  readonly formatServerTime: (serverMs: number) => string;
}) {
  const gt = useGT();
  const { escalated, headline } = props;
  const time = props.formatServerTime(escalated.atMs);
  const recipient = escalated.recipient;
  const sameReason = headline.kind === "blocked" && headline.reason === escalated.reason;
  return (
    <div className="text-muted-foreground" data-testid="factory-command-escalated">
      <p>
        {recipient === ENVIRONMENT_OWNER
          ? gt`Escalated to the project owner at ${{ time }}`
          : gt`Escalated to the project owner, ${{ recipient }}, at ${{ time }}`}
      </p>
      {sameReason ? null : <p>{escalatedReasonText(escalated.reason, gt)}</p>}
    </div>
  );
}

/**
 * S5 (Fable Q1): the changes between the revision the Send was written against and the one
 * Confirm binds to, so the author decides with them in view.
 */
function ConfirmationChanges(props: {
  readonly confirmation: SteeringConfirmation;
  readonly formatServerTime: (serverMs: number) => string;
}) {
  const gt = useGT();
  const { changes, omittedCount } = props.confirmation;
  return (
    <div className="mt-1 text-muted-foreground" data-testid="factory-confirmation-changes">
      <p>{gt`What changed since you wrote this:`}</p>
      {/* Sol C1/C2: never capped, so it scrolls within the composer, and long paths wrap. */}
      <ul className="max-h-[30vh] list-disc overflow-y-auto ps-4 wrap-anywhere">
        {changes.map((change) => {
          const author =
            change.author === ENVIRONMENT_OWNER ? gt`the environment owner` : change.author;
          const time = props.formatServerTime(change.atMs);
          return (
            <li key={change.revision}>
              <span className="text-foreground">{change.summary}</span>{" "}
              {gt`(${{ author }}, ${{ time }})`}
            </li>
          );
        })}
      </ul>
      {omittedCount > 0 ? (
        <p>
          {gt`${plural(
            { omittedCount },
            {
              one: part`and ${{ omittedCount }} other change with no record`,
              other: part`and ${{ omittedCount }} other changes with no record`,
            },
          )}`}
        </p>
      ) : null}
    </div>
  );
}

function HoldText({
  hold,
  holdFrozen,
}: {
  readonly hold: SteeringHoldLine;
  readonly holdFrozen: boolean;
}) {
  const gt = useGT();
  let text: string | null;
  switch (hold.kind) {
    case "none":
    case "withdrawn":
      text = null;
      break;
    case "classifying":
      // B1-18 (Sol S1): the verdict is stored and would release publishing, but the freeze keeps
      // the hold pending until it lifts.
      text = holdFrozen
        ? gt`The factory has checked this; publishing stays held until the freeze lifts`
        : gt`Publishing is held while the factory checks whether this changes the plan`;
      break;
    case "ambiguous":
      // Fable 19:59 UTC: an escalation nobody could receive still fired; never say who was asked.
      if (hold.recipientMissing === "no_project_owner") {
        text = gt`Publishing held: unclear whether this changes the plan, escalated with no project owner to receive it`;
      } else if (hold.recipientMissing === "no_author") {
        text = gt`Publishing held: unclear whether this changes the plan, escalated with no author to receive it`;
      } else if (hold.escalation !== "owner") {
        text = gt`Publishing held: unclear whether this changes the plan. Tell the factory which it is`;
      } else if (hold.recipient === null || hold.recipient === ENVIRONMENT_OWNER) {
        text = gt`Publishing held: unclear whether this changes the plan. The project owner was asked`;
      } else {
        const recipient = hold.recipient;
        text = gt`Publishing held: unclear whether this changes the plan. The project owner, ${{ recipient }}, was asked`;
      }
      break;
    case "material":
      text = gt`This changes the plan; earlier proof for the affected steps no longer counts`;
      break;
    case "immaterial":
      text = gt`This does not change the plan; publishing continues`;
      break;
  }
  return text === null ? null : <p className="text-muted-foreground">{text}</p>;
}

function Actions(
  props: FactorySteeringComposerViewProps & {
    readonly view: SteeringCommandPresentation;
    readonly entry: SteeringOutboxEntry;
  },
) {
  const gt = useGT();
  const { view, entry } = props;
  const [reviewed, setReviewed] = useState(false);
  const own = props.author === entry.send.author;
  const recover = own && view.headline.kind === "rejected" && entry.send.resendOf === undefined;
  if (!props.canSend || (view.actions.length === 0 && !recover)) return null;
  const current = props.targets.find((target) => target.stepId === entry.send.target.stepId);
  const changed =
    current !== undefined &&
    current.attemptId !== entry.send.target.seenAttemptId &&
    view.actions.some(
      (action) =>
        action === "resend" ||
        action === "resend_release" ||
        action === "queue_next_turn" ||
        action === "confirm",
    );
  return (
    <div className="mt-1 flex flex-wrap gap-1.5">
      {recover ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() => props.onChooseTarget(view.commandId)}
        >{gt`Restore to draft`}</Button>
      ) : null}
      {changed ? (
        <label className="flex w-full items-center gap-2 text-foreground">
          <Checkbox checked={reviewed} onCheckedChange={setReviewed} />
          <span>
            {gt`Use the restarted step`} <bdi>{entry.send.target.seenAttemptId}</bdi> →{" "}
            <bdi>{current.attemptId}</bdi>
          </span>
        </label>
      ) : null}
      {view.actions.map((action) => {
        switch (action) {
          case "confirm":
            return (
              <Button
                key={action}
                size="xs"
                onClick={() =>
                  view.headline.kind === "needs_confirmation" &&
                  view.headline.currentIntentRevision !== null
                    ? props.onConfirm(view.commandId, view.headline.currentIntentRevision)
                    : undefined
                }
                disabled={
                  (changed && !reviewed) ||
                  view.headline.kind !== "needs_confirmation" ||
                  view.headline.currentIntentRevision === null
                }
              >
                {gt`Confirm`}
              </Button>
            );
          case "withdraw":
            return (
              <Button
                key={action}
                size="xs"
                variant="outline"
                onClick={() => props.onWithdraw(view.commandId)}
              >
                {gt`Withdraw`}
              </Button>
            );
          case "clarify":
            return (
              <span key={action} className="flex gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => props.onClarify(view.commandId, "material")}
                >
                  {gt`It changes the plan`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => props.onClarify(view.commandId, "immaterial")}
                >
                  {gt`It doesn't change the plan`}
                </Button>
              </span>
            );
          case "stop":
            if (props.canStop === false) return null;
            return (
              <Button
                key={action}
                size="xs"
                variant="destructive"
                onClick={() => props.onStop(entry.send.target.stepId)}
              >
                {gt`Stop ${{ label: view.targetLabel }}`}
              </Button>
            );
          case "queue_next_turn":
            return (
              <Button
                key={action}
                size="xs"
                variant="outline"
                disabled={changed && !reviewed}
                onClick={() => props.onQueueNextTurn(view.commandId)}
              >
                {gt`Queue for next turn`}
              </Button>
            );
          case "resend":
            return (
              <Button
                key={action}
                size="xs"
                variant="outline"
                disabled={changed && !reviewed}
                onClick={() => props.onResend(view.commandId)}
              >
                {gt`Send again`}
              </Button>
            );
          case "resend_release":
            if (props.canStop === false) return null;
            return (
              <Button
                key={action}
                size="xs"
                variant="outline"
                disabled={changed && !reviewed}
                onClick={() => props.onResendRelease(view.commandId)}
              >
                {gt`Send it again and let the step run again`}
              </Button>
            );
          case "escalate":
            return (
              <Button
                key={action}
                size="xs"
                variant="outline"
                onClick={() => props.onEscalate(view.commandId)}
              >
                {gt`Escalate to the project owner`}
              </Button>
            );
          case "choose_target":
            if (!own && props.author !== undefined) return null;
            return (
              <Button
                key={action}
                size="xs"
                variant="outline"
                onClick={() => props.onChooseTarget(view.commandId)}
              >
                {gt`Choose who receives it`}
              </Button>
            );
        }
      })}
    </div>
  );
}

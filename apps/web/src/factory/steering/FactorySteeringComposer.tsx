import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FactoryIntentRevision,
  FactoryRequestId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import type { SteeringAuthorId, SteeringSend } from "@t3tools/contracts/factorySteering";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import {
  type ComposerThreadTarget,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../../composerDraftStore";
import { toastManager } from "../../components/ui/toast";
import { randomUUID } from "../../lib/utils";
import {
  currentStopHold,
  factorySendOptions,
  type FactoryComposerSnapshot,
  type FactoryComposerTarget,
} from "./factoryComposerModel";
import { FactorySteeringComposerView } from "./FactorySteeringComposerView";
import { isSteeringCommandOpen } from "./steeringCommandView";
import {
  buildSteeringResend,
  buildSteeringSend,
  joinCorrectionText,
  resolveSteeringComposer,
  selectSteeringTarget,
  splitCorrectionText,
} from "./steeringComposer.logic";
import {
  SteeringRefusal,
  type SteeringRefusalReason,
  type SteeringStopOutcome,
} from "./steeringConnection";
import * as Schema from "effect/Schema";
import { dispatchSteeringSend } from "./steeringDispatch";
import {
  enqueueSteeringSend,
  findSteeringResend,
  mergeSteeringRecords,
  type SteeringSendOutcome,
  unsentSteeringCommands,
} from "./steeringOutbox";
import {
  NO_RECIPIENT,
  selectSteeringOutbox,
  steeringOutboxKey,
  steeringRecipientKey,
  type SteeringRecipient,
  useSteeringOutboxStore,
} from "./steeringOutboxStore";

/** The steering RPCs, as the composer needs them. Errors other than a send's are toasts. */
export interface FactorySteeringTransport {
  /** `signal` aborts a request that got no reply in time. */
  readonly send: (send: SteeringSend, signal?: AbortSignal) => Promise<SteeringSendOutcome>;
  readonly confirm: (input: {
    readonly commandId: CommandId;
    readonly seenIntentRevision: FactoryIntentRevision;
  }) => Promise<void>;
  readonly withdraw: (commandId: CommandId) => Promise<void>;
  readonly clarify: (
    commandId: CommandId,
    classification: "immaterial" | "material",
  ) => Promise<void>;
  /** Never classified or held. A resend with the same command id retries a failed interrupt. */
  readonly stop: (
    input: {
      readonly commandId: CommandId;
      readonly requestId: FactoryRequestId;
      readonly stepId: FactoryStepId;
    },
    /** Aborts a Stop with no reply in time, which then ends as `unanswered`. */
    signal?: AbortSignal,
  ) => Promise<SteeringStopOutcome>;
  /** B1-13: records and shows the escalation of a Blocked command; nothing is resent. */
  readonly escalate: (commandId: CommandId) => Promise<void>;
  /** Lets a stopped step run again without a Send (Fable 02:47 UTC); it starts nothing. */
  readonly releaseStop: (
    stopCommandId: CommandId,
  ) => Promise<"released" | "already_released" | "stale" | "not_a_stop">;
}

const newCommandId = () => CommandId.make(randomUUID());
/** A Stop with no reply by then is aborted and reported as unanswered. */
const STOP_REPLY_TIMEOUT_MS = 15_000;
const isSteeringRefusal = Schema.is(SteeringRefusal);

/** Sends a Stop; one with no reply in time is aborted and comes back `unanswered`. */
const sendStop = (
  transport: FactorySteeringTransport,
  input: Parameters<FactorySteeringTransport["stop"]>[0],
): Promise<SteeringStopOutcome> => {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), STOP_REPLY_TIMEOUT_MS);
  return transport.stop(input, deadline.signal).finally(() => clearTimeout(timer));
};

/** Tells the PM a Stop did not go through; nothing for one that was delivered. */
const reportStopOutcome = (result: SteeringStopOutcome, gt: ReturnType<typeof useGT>): void => {
  if (result === "delivered") return;
  toastManager.add({
    type: "error",
    title:
      result === "failed"
        ? gt`Stop did not reach the agent`
        : result === "unanswered"
          ? gt`The factory did not answer the Stop`
          : gt`The factory could not save the Stop`,
    description:
      result === "unanswered"
        ? gt`The agent may have stopped. Press Stop again to make sure.`
        : gt`Press Stop again to retry.`,
  });
};

// Both Stop controls can retry the same command, even after switching threads.
// The server binds a command ID to the attempt it first stopped.
const pendingStops = new Map<
  string,
  { commandId: CommandId; attemptId: FactoryComposerTarget["attemptId"] | undefined }
>();

export function useStopCommand(
  environmentId: EnvironmentId,
  requestId: FactoryRequestId,
  {
    transport,
    snapshot,
    author,
  }: {
    readonly transport: FactorySteeringTransport;
    readonly snapshot: FactoryComposerSnapshot;
    readonly author: SteeringAuthorId | null;
  },
) {
  const gt = useGT();
  const scope = JSON.stringify([environmentId, requestId, author]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a server receipt can settle a Stop whose RPC reply was lost
  useEffect(() => {
    if (pendingStops.size === 0) return;
    for (const stop of [...snapshot.stopHolds, ...snapshot.failedStops]) {
      const key = scope + stop.stepId;
      if (pendingStops.get(key)?.commandId === stop.commandId) pendingStops.delete(key);
    }
  }, [scope, snapshot.stopHolds, snapshot.failedStops]);

  return async (stepId: FactoryStepId) => {
    const key = scope + stepId;
    const attemptId = snapshot.targets.find((target) => target.stepId === stepId)?.attemptId;
    const prior = pendingStops.get(key);
    const commandId = prior && prior.attemptId === attemptId ? prior.commandId : newCommandId();
    pendingStops.set(key, { commandId, attemptId });
    const pending = () => pendingStops.get(key)?.commandId === commandId;
    let result: SteeringStopOutcome;
    try {
      result = await sendStop(transport, { commandId, requestId, stepId });
    } catch (error) {
      if (pending()) throw error;
      return;
    }
    if (!pending()) return;
    // A failed Stop is listed under its ID. Reusing it would leave the notice open.
    if (result === "delivered" || result === "failed") pendingStops.delete(key);
    reportStopOutcome(result, gt);
  };
}

export function FactorySteeringComposer(props: {
  readonly environmentId: EnvironmentId;
  readonly requestId: FactoryRequestId;
  readonly viewedThreadId: ThreadId | null;
  /** The stock composer's draft: text carries over in both directions on the swap. */
  readonly draftTarget: ComposerThreadTarget;
  readonly snapshot: FactoryComposerSnapshot;
  readonly author: SteeringAuthorId | null;
  readonly offline: boolean;
  readonly transport: FactorySteeringTransport;
  readonly formatServerTime: (serverMs: number) => string;
  readonly formatServerDateTime: (serverMs: number) => string;
}) {
  const gt = useGT();
  const { snapshot, transport, requestId } = props;
  const key = steeringOutboxKey(props.environmentId, requestId);
  const outbox = useSteeringOutboxStore(selectSteeringOutbox(key));
  const updateOutbox = useSteeringOutboxStore((state) => state.update);
  const draft = useComposerThreadDraft(props.draftTarget);
  const setPrompt = useComposerDraftStore((state) => state.setPrompt);
  const recipientKey = steeringRecipientKey(props.environmentId, requestId, props.viewedThreadId);
  const { selection, autoPinned, picking } = useSteeringOutboxStore(
    (store) => store.recipients[recipientKey] ?? NO_RECIPIENT,
  );
  const setRecipientFor = useSteeringOutboxStore((store) => store.setRecipient);
  const setRecipient = (change: Partial<SteeringRecipient>) =>
    setRecipientFor(recipientKey, change);
  const stop = useStopCommand(props.environmentId, requestId, props);

  const targets = snapshot.targets;
  // Fable: the only default is the viewed child; the root and anything else wait for a pick.
  const viewedStepId =
    targets.find((target) => target.role === "child" && target.threadId === props.viewedThreadId)
      ?.stepId ?? null;
  const heldAttachmentCount =
    draft.images.length +
    draft.files.length +
    draft.persistedAttachments.length +
    draft.terminalContexts.length +
    draft.previewAnnotations.length +
    draft.reviewComments.length +
    draft.threadContexts.length +
    draft.environmentContexts.length;

  const { text: correctionText, references: contextReferences } = splitCorrectionText(draft.prompt);
  const withContextReferences = (text: string) => joinCorrectionText(text, contextReferences);
  // Draft text survives reloads, but the in-memory recipient does not. Never infer a
  // recipient for carried-over text. Pin new text synchronously on the first edit.
  const state = resolveSteeringComposer({
    targets,
    selection,
    defaultStepId: picking || correctionText.trim() ? null : viewedStepId,
  });

  const labelFor = (send: SteeringSend) =>
    targets.find((target) => target.stepId === send.target.stepId)?.label ?? send.target.stepId;

  const mergeRecords = useEffectEvent(
    (outboxKey: string, records: FactoryComposerSnapshot["records"]) =>
      updateOutbox(outboxKey, (current) =>
        mergeSteeringRecords(current, records, { now: Date.now(), labelFor }),
      ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- folds the server's command records into the outbox store
  useEffect(() => {
    mergeRecords(key, snapshot.records);
  }, [key, snapshot.records]);

  const holdFor = (stepId: FactoryStepId) => currentStopHold(snapshot.stopHolds, stepId);

  const dispatch = (commandId: CommandId) => dispatchSteeringSend(key, commandId, transport.send);

  // B1-9: every Send without a known receipt goes again under its own command id. The app-wide
  // retry (SteeringOutboxCoordinator) covers every thread; this one only adds the reconnect.
  const resendUnsent = useEffectEvent((outboxKey: string) => {
    const current = selectSteeringOutbox(outboxKey)(useSteeringOutboxStore.getState());
    for (const commandId of unsentSteeringCommands(current)) dispatch(commandId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resends unsent commands once the connection is back
  useEffect(() => {
    if (props.offline) return;
    resendUnsent(key);
  }, [props.offline, key]);

  const enqueue = (send: SteeringSend, targetLabel: string) => {
    updateOutbox(key, (current) =>
      enqueueSteeringSend(current, { send, targetLabel, now: Date.now() }),
    );
    if (!props.offline) dispatch(send.commandId);
  };

  const report = (promise: Promise<void>) =>
    void promise.catch((error: unknown) =>
      toastManager.add({
        type: "error",
        title: gt`The factory did not accept that`,
        description: isSteeringRefusal(error)
          ? refusalText(error.reason, gt)
          : error instanceof Error
            ? error.message
            : String(error),
      }),
    );

  const entryFor = (commandId: CommandId) =>
    outbox.find((entry) => entry.send.commandId === commandId);

  // A new, deliberate Send to the same step against what the author sees now, its current attempt
  // included; the blocked one stays as it is. A step that has ended comes back undeliverable,
  // never re-targeted elsewhere.
  const resendAs = (commandId: CommandId, kind: "steer" | "queue", release = false) => {
    const entry = entryFor(commandId);
    if (entry === undefined || props.author === null) return;
    // Q8: only the author may send it again, and only once.
    if (entry.send.author !== props.author || findSteeringResend(outbox, commandId) !== null)
      return;
    const current = targets.find((target) => target.stepId === entry.send.target.stepId);
    // The person chose to let the step run again: name the Stop holding it now, never an older one.
    const hold = release ? holdFor(entry.send.target.stepId) : null;
    enqueue(
      buildSteeringResend({
        blocked: entry.send,
        commandId: newCommandId(),
        author: props.author,
        kind,
        expectedIntentRevision: snapshot.intentRevision,
        currentAttemptId: current?.attemptId ?? null,
        releasesStop: hold?.commandId ?? null,
      }),
      entry.targetLabel,
    );
  };

  const lastClosed = outbox.findLast(
    (entry) => entry.send.author === props.author && !isSteeringCommandOpen(entry),
  );
  return (
    <FactorySteeringComposerView
      state={state}
      targets={targets}
      rootTargetable={!snapshot.rootNotRunning}
      controlMode={snapshot.controlMode}
      controlReason={snapshot.controlReason}
      controlSetAtMs={snapshot.controlSetAtMs}
      text={correctionText}
      heldAttachmentCount={heldAttachmentCount}
      offline={props.offline}
      canSend={props.author !== null}
      canStop={props.author !== null && snapshot.canStop !== false}
      // A parked Send is listed with the request's Stopped steps, under either composer (S9).
      entries={outbox.filter(
        (entry) =>
          entry.transport !== "parked" &&
          (entry.record !== null || entry.send.author === props.author) &&
          (entry === lastClosed || isSteeringCommandOpen(entry)),
      )}
      stopHolds={snapshot.stopHolds}
      author={props.author}
      resentAsFor={(commandId) => findSteeringResend(outbox, commandId)}
      formatServerTime={props.formatServerTime}
      formatServerDateTime={props.formatServerDateTime}
      onTextChange={(text) => {
        if (selection === null && state.kind === "ready" && text.trim()) {
          setRecipient({ selection: selectSteeringTarget(state.target), autoPinned: true });
        } else if (autoPinned && !text.trim()) {
          setRecipient(NO_RECIPIENT);
        }
        setPrompt(props.draftTarget, withContextReferences(text));
      }}
      onPick={(target: FactoryComposerTarget) => {
        setRecipient({
          selection: selectSteeringTarget(target),
          autoPinned: false,
          picking: false,
        });
      }}
      onChangeTarget={() => {
        setRecipient({ selection: null, autoPinned: false, picking: true });
      }}
      onSend={(kind) => {
        if (props.author === null || state.kind !== "ready") return;
        if (!factorySendOptions(state)[kind]) return;
        const send = buildSteeringSend({
          state,
          kind,
          commandId: newCommandId(),
          author: props.author,
          requestId,
          expectedIntentRevision: snapshot.intentRevision,
          content: correctionText.trim(),
          // Condition 6: the buttons said this Send lets the stopped step run again.
          releasesStop: holdFor(state.target.stepId)?.commandId ?? null,
        });
        if (send === null) return;
        enqueue(send, state.target.label);
        setPrompt(props.draftTarget, withContextReferences(""));
        // The recipient belonged to the sent draft; the next draft resolves its own.
        setRecipient(NO_RECIPIENT);
      }}
      onStop={(stepId) => report(stop(stepId))}
      onConfirm={(commandId, seenIntentRevision) =>
        report(transport.confirm({ commandId, seenIntentRevision }))
      }
      onWithdraw={(commandId) => report(transport.withdraw(commandId))}
      onEscalate={(commandId) => report(transport.escalate(commandId))}
      onClarify={(commandId, classification) =>
        report(transport.clarify(commandId, classification))
      }
      onQueueNextTurn={(commandId) => resendAs(commandId, "queue")}
      onResend={(commandId) => resendAs(commandId, "steer")}
      onResendRelease={(commandId) => resendAs(commandId, "steer", true)}
      onChooseTarget={(commandId) => {
        const entry = entryFor(commandId);
        if (
          entry === undefined ||
          entry.send.author !== props.author ||
          !(
            entry.record?.receipt.deliveryState === "undeliverable" ||
            (entry.transport === "rejected" && entry.send.resendOf === undefined)
          )
        )
          return;
        // The undeliverable text comes back for a new Send; it is never re-sent to another child.
        // Text already in the box stays; the correction is added below it for the PM to review.
        const draftText = correctionText;
        const recovered = entry.send.content;
        if (draftText !== recovered && !draftText.endsWith(`\n\n${recovered}`)) {
          setPrompt(
            props.draftTarget,
            withContextReferences(
              draftText.length === 0 ? recovered : `${draftText}\n\n${recovered}`,
            ),
          );
        }
        setRecipient({ selection: null, autoPinned: false, picking: true });
      }}
    />
  );
}

export function refusalText(reason: SteeringRefusalReason, gt: ReturnType<typeof useGT>): string {
  switch (reason) {
    case "not_found":
      return gt`The factory has no record of that correction.`;
    case "not_blocked":
      return gt`That correction is no longer blocked.`;
    case "not_permitted":
      return gt`You can't do that on this request.`;
    case "wrong_state":
      return gt`That correction has already moved on.`;
    case "revision_moved":
      return gt`The request changed again. Review the latest change, then confirm.`;
    case "step_not_active":
      return gt`That step is no longer running.`;
    case "command_id_reused":
      return gt`This conflicts with an earlier action.`;
    case "store":
      return gt`The factory could not save that. Try again.`;
    case "no_answer":
      return gt`The factory did not answer. Try again.`;
  }
}

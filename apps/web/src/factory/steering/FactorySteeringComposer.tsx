import {
  CommandId,
  type EnvironmentId,
  type FactoryIntentRevision,
  type FactoryRequestId,
  type FactoryStepId,
  type SteeringAuthorId,
  type SteeringSend,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import {
  type ComposerThreadTarget,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../../composerDraftStore";
import { toastManager } from "../../components/ui/toast";
import { randomUUID } from "../../lib/utils";
import { type FactoryComposerSnapshot, type FactoryComposerTarget } from "./factoryComposerModel";
import { FactorySteeringComposerView } from "./FactorySteeringComposerView";
import { isSteeringCommandOpen } from "./steeringCommandView";
import {
  buildSteeringSend,
  joinCorrectionText,
  resolveSteeringComposer,
  selectSteeringTarget,
  splitCorrectionText,
} from "./steeringComposer.logic";
import {
  claimSteeringResend,
  enqueueSteeringSend,
  mergeSteeringRecords,
  settleSteeringSend,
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
  readonly send: (send: SteeringSend) => Promise<SteeringSendOutcome>;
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
  readonly stop: (input: {
    readonly commandId: CommandId;
    readonly requestId: FactoryRequestId;
    readonly stepId: FactoryStepId;
  }) => Promise<"delivered" | "failed">;
}

const newCommandId = () => CommandId.make(randomUUID());
const RESEND_INTERVAL_MS = 5_000;
/** A Send with no reply by then counts as unanswered, so the retry timer sends it again. */
const SEND_REPLY_TIMEOUT_MS = 15_000;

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
  // A Stop that did not reach the agent keeps its command id, so pressing Stop again retries it.
  const [failedStops, setFailedStops] = useState<ReadonlyMap<FactoryStepId, CommandId>>(
    () => new Map(),
  );

  const targets = snapshot.targets;
  // Fable: the only default is the viewed child; the root and anything else wait for a pick.
  const viewedStepId =
    targets.find((target) => target.role === "child" && target.threadId === props.viewedThreadId)
      ?.stepId ?? null;
  const state = resolveSteeringComposer({
    targets,
    selection,
    defaultStepId: picking ? null : viewedStepId,
  });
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
  // A draft is written for the recipient shown with it, typed here or carried over from the stock
  // composer: pin it, so if that step ends the PM picks again instead of the text moving silently.
  // The pin lasts as long as its draft: once sent or emptied, the next draft resolves afresh.
  const hasDraft = correctionText.trim().length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the draft's recipient in the per-thread store
  useEffect(() => {
    if (selection === null && state.kind === "ready" && hasDraft) {
      setRecipientFor(recipientKey, {
        selection: selectSteeringTarget(state.target),
        autoPinned: true,
      });
    } else if (autoPinned && !hasDraft) {
      setRecipientFor(recipientKey, { selection: null, autoPinned: false });
    }
  }, [autoPinned, hasDraft, recipientKey, selection, setRecipientFor, state]);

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

  const dispatch = (commandId: CommandId) => {
    // Claimed synchronously against the store's latest state, so two callers never both send.
    const claim = claimSteeringResend(
      selectSteeringOutbox(key)(useSteeringOutboxStore.getState()),
      commandId,
    );
    const send = claim.send;
    if (send === null) return;
    updateOutbox(key, () => claim.outbox);
    // A receipt or refusal from any attempt counts; an older attempt's silence does not.
    const settle = (outcome: SteeringSendOutcome) =>
      updateOutbox(key, (current) =>
        settleSteeringSend(
          current,
          commandId,
          outcome.type === "unknown" ? { type: "unknown", attempt: claim.attempt } : outcome,
        ),
      );
    // No reply in time counts as unanswered so the timer retries; a late reply still settles it.
    const timer = setTimeout(() => settle({ type: "unknown" }), SEND_REPLY_TIMEOUT_MS);
    void transport
      .send(send)
      .catch((): SteeringSendOutcome => ({ type: "unknown" }))
      .then((outcome) => {
        clearTimeout(timer);
        settle(outcome);
      });
  };

  // B1-9: every Send without a known receipt goes again under its own command id: on reconnect,
  // and every few seconds while connected, so a lost reply or a store error never loops tightly.
  const hasUnsent = unsentSteeringCommands(outbox).length > 0;
  const resendUnsent = useEffectEvent((outboxKey: string) => {
    const current = selectSteeringOutbox(outboxKey)(useSteeringOutboxStore.getState());
    for (const commandId of unsentSteeringCommands(current)) dispatch(commandId);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a retry timer runs only while a Send is unsent
  useEffect(() => {
    if (props.offline || !hasUnsent) return;
    const timer = setInterval(() => resendUnsent(key), RESEND_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [props.offline, hasUnsent, key]);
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
        description: error instanceof Error ? error.message : String(error),
      }),
    );

  const entryFor = (commandId: CommandId) =>
    outbox.find((entry) => entry.send.commandId === commandId);

  // A new, deliberate Send to the same step against what the author sees now; the blocked one
  // stays as it is. A step that has ended comes back undeliverable, never re-targeted elsewhere.
  const resendAs = (commandId: CommandId, kind: "steer" | "queue") => {
    const entry = entryFor(commandId);
    if (entry === undefined || props.author === null) return;
    enqueue(
      {
        ...entry.send,
        commandId: newCommandId(),
        author: props.author,
        kind,
        expectedIntentRevision: snapshot.intentRevision,
      },
      entry.targetLabel,
    );
  };

  return (
    <FactorySteeringComposerView
      state={state}
      targets={targets}
      rootTargetable={!snapshot.rootNotRunning}
      controlMode={snapshot.controlMode}
      text={correctionText}
      heldAttachmentCount={heldAttachmentCount}
      offline={props.offline}
      canSend={props.author !== null}
      entries={outbox.filter(isSteeringCommandOpen)}
      formatServerTime={props.formatServerTime}
      onTextChange={(text) => setPrompt(props.draftTarget, withContextReferences(text))}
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
        const send = buildSteeringSend({
          state,
          kind,
          commandId: newCommandId(),
          author: props.author,
          requestId,
          expectedIntentRevision: snapshot.intentRevision,
          content: correctionText.trim(),
        });
        if (send === null) return;
        // The text now lives in the outbox entry, shown as unsent until its receipt arrives.
        setPrompt(props.draftTarget, withContextReferences(""));
        // The recipient belonged to the sent draft; the next draft resolves its own.
        setRecipient(NO_RECIPIENT);
        enqueue(send, state.target.label);
      }}
      onStop={(stepId) => {
        const commandId = failedStops.get(stepId) ?? newCommandId();
        report(
          transport.stop({ commandId, requestId, stepId }).then((result) => {
            setFailedStops((current) => {
              const next = new Map(current);
              if (result === "failed") next.set(stepId, commandId);
              else next.delete(stepId);
              return next;
            });
            if (result === "failed") {
              toastManager.add({
                type: "error",
                title: gt`Stop did not reach the agent`,
                description: gt`Press Stop again to retry.`,
              });
            }
          }),
        );
      }}
      onConfirm={(commandId, seenIntentRevision) =>
        report(transport.confirm({ commandId, seenIntentRevision }))
      }
      onWithdraw={(commandId) => report(transport.withdraw(commandId))}
      onClarify={(commandId, classification) =>
        report(transport.clarify(commandId, classification))
      }
      onQueueNextTurn={(commandId) => resendAs(commandId, "queue")}
      onResend={(commandId) => resendAs(commandId, "steer")}
      onChooseTarget={(commandId) => {
        const entry = entryFor(commandId);
        if (entry === undefined) return;
        // The undeliverable text comes back for a new Send; it is never re-sent to another child.
        // Text already in the box stays; the correction is added below it for the PM to review.
        const draftText = correctionText.trimEnd();
        setPrompt(
          props.draftTarget,
          withContextReferences(
            draftText.length === 0 ? entry.send.content : `${draftText}\n\n${entry.send.content}`,
          ),
        );
        setRecipient({ selection: null, autoPinned: false, picking: true });
      }}
    />
  );
}

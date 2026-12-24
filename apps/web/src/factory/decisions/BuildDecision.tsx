import { needsDecisionNote, reviewDecisionText, reviewTicket } from "@t3tools/shared/factoryInbox";
import type { DecisionRecordView } from "@t3tools/contracts/factoryDecisionsRpc";
import type { SteeringDecisionId } from "@t3tools/contracts/factorySteering";
import { useGT } from "gt-react";
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import {
  type DecisionRecordDrawerProps,
  draftKey,
  isPending,
  SendBackDetails,
  UnsentNote,
  useDecisionActions,
} from "./DecisionRecordDrawer";

/** Starts a note for one decision; a note never lands on another. */
export type FillCorrection = (id: SteeringDecisionId, note: string, ticket?: string) => void;

interface BuildDecisionProps {
  readonly rules: Pick<
    DecisionRecordDrawerProps,
    "approvalNote" | "approvalWaits" | "canDecide" | "onDecide"
  >;
  /** The open decision about this build, or its approval once given. */
  readonly decision: DecisionRecordView | undefined;
  /** Which step this is, when the build has more than one. */
  readonly title: string | null;
  readonly fillCorrection: Ref<FillCorrection>;
  /** Leads to a decision that isn't the one shown here. */
  readonly goToDecision: (id: SteeringDecisionId) => void;
  /** What a person confirms before approving. */
  readonly confirmations: ReactNode;
  /** Why the build can't be approved yet. */
  readonly reason: ReactNode;
  /** What comes after the approval, shown above `children`. */
  readonly next: ReactNode;
  readonly nextAction: RefObject<HTMLButtonElement | null>;
  readonly children: ReactNode;
}

/** The one place to approve this build or send it back, and then to deliver it. */
export function BuildDecision(props: BuildDecisionProps) {
  const gt = useGT();
  const text = reviewDecisionText(gt);
  const { decision, next } = props;
  const {
    rationaleById,
    setRationaleById,
    busyDecisionId,
    alternativesById,
    setAlternativesById,
    ticketById,
    setTicketById,
    submitted,
    setSubmitted,
    failure,
    available,
    decide,
  } = useDecisionActions(props.rules);
  const key = decision ? draftKey(decision) : "";
  const [box, setBox] = useState<{ key: string; mode: "approve" | "send" | null } | null>(null);
  const note = useRef<HTMLTextAreaElement>(null);
  const focusNote = useRef(false);
  const nextStatus = useRef<HTMLDivElement>(null);
  const openBox = (target: "approve" | "send") => {
    setBox({ key, mode: target });
    if (note.current) note.current.focus();
    else focusNote.current = true;
  };
  useImperativeHandle(props.fillCorrection, () => (id, value, ticket) => {
    if (id !== decision?.decisionId) return props.goToDecision(id);
    setRationaleById((prev) => ({ ...prev, [key]: value.slice(0, 1000) }));
    setTicketById((prev) => ({ ...prev, [key]: ticket }));
    openBox("send");
    note.current?.scrollIntoView({ block: "center" });
  });

  const canApprove = !!decision && available(decision, "approve");
  const canReject = !!decision && available(decision, "reject");
  const fix = canReject ? decision.sendBack : undefined;
  const ticket = reviewTicket(fix, ticketById[key]);
  const draft = rationaleById[key] ?? "";
  const noted = !!draft.trim();
  // An unfinished note stays in view when the review opens again.
  const mode = box?.key === key ? box.mode : noted ? "send" : null;
  const busy = busyDecisionId !== null;
  const waits = !!decision && !!props.rules.approvalWaits?.(decision);
  const approvalNeedsNote = !!decision && needsDecisionNote(decision, "approve");
  const boxId = `build-decision-note-${decision?.decisionId ?? ""}`;
  const hintId = `${boxId}-hint`;
  const hint = !noted && (mode === "send" || approvalNeedsNote);

  return (
    <section
      aria-label={gt`Your decision`}
      data-testid="build-decision"
      className="flex flex-col gap-3 rounded-lg border bg-background p-3 text-sm wrap-anywhere"
    >
      <h4 className="font-semibold">{gt`Your decision`}</h4>
      {props.confirmations}
      {props.reason}
      {decision && !isPending(decision) && decision.action && !busy && noted && (
        <UnsentNote
          note={draft}
          dismiss={() => setRationaleById((prev) => ({ ...prev, [key]: "" }))}
        />
      )}
      {decision && (canApprove || canReject) && (
        <>
          {props.title && <p className="font-medium">{props.title}</p>}
          {canApprove && props.rules.approvalNote?.(decision)}
          <div className="flex flex-wrap items-center gap-2">
            {canApprove && (
              <Button
                size="sm"
                data-testid={`decision-approve-button-${decision.decisionId}`}
                disabled={busy || waits}
                {...(approvalNeedsNote || noted
                  ? { "aria-expanded": mode === "approve", "aria-controls": boxId }
                  : {})}
                onClick={() => {
                  // A note already written goes along only after the person has seen it here.
                  if (approvalNeedsNote || noted) openBox("approve");
                  else void decide(decision, "approve");
                }}
              >
                {text.approve}
              </Button>
            )}
            {canReject && (
              <Button
                size="sm"
                variant="outline"
                data-testid={`decision-send-back-toggle-${decision.decisionId}`}
                aria-expanded={mode === "send"}
                aria-controls={boxId}
                disabled={busy}
                onClick={() => (mode === "send" ? setBox({ key, mode: null }) : openBox("send"))}
              >
                {fix ? gt`Send back` : gt`Reject`}
              </Button>
            )}
            {busy && <span role="status">{gt`Recording decision…`}</span>}
          </div>
          {failure?.key === key && (
            <p role="alert">
              {failure.message ??
                gt`Could not confirm the decision. Refresh to check its status before trying again.`}
            </p>
          )}
          <div
            id={boxId}
            hidden={mode === null}
            className="space-y-3 rounded-md border bg-muted/30 p-3"
          >
            {mode === "send" && fix && (
              <SendBackDetails
                fix={fix}
                ticketId={ticketById[key]}
                disabled={busy}
                onTicket={(id) => setTicketById((prev) => ({ ...prev, [key]: id }))}
              />
            )}
            {mode && (
              <label className="block space-y-1">
                <span className="text-muted-foreground">
                  {mode === "approve"
                    ? approvalNeedsNote
                      ? gt`Your note: why you approve`
                      : gt`Your note (optional if you approve)`
                    : fix
                      ? gt`Your note: what should change, or why you stop`
                      : gt`Decision rationale (required)`}
                </span>
                <Textarea
                  size="sm"
                  disabled={busy}
                  ref={(node) => {
                    note.current = node;
                    if (node && focusNote.current) {
                      focusNote.current = false;
                      node.focus({ preventScroll: true });
                      node.scrollIntoView({ block: "center" });
                    }
                  }}
                  data-testid={`decision-rationale-input-${decision.decisionId}`}
                  required={mode === "send" || approvalNeedsNote}
                  rows={2}
                  maxLength={decision.sendBack ? 1000 : undefined}
                  value={draft}
                  onChange={(event) => {
                    setBox({ key, mode });
                    setRationaleById((prev) => ({ ...prev, [key]: event.target.value }));
                  }}
                  placeholder={
                    mode === "send" ? gt`For example: make the heading bigger` : undefined
                  }
                />
              </label>
            )}
            {mode && !decision.sendBack && (
              <label className="block space-y-1">
                <span className="text-muted-foreground">{gt`Rejected alternatives (one per line)`}</span>
                <Textarea
                  size="sm"
                  disabled={busy}
                  data-testid={`decision-alternatives-input-${decision.decisionId}`}
                  rows={2}
                  value={alternativesById[key] ?? ""}
                  onChange={(event) =>
                    setAlternativesById((prev) => ({ ...prev, [key]: event.target.value }))
                  }
                  placeholder={gt`Alternative not taken`}
                />
              </label>
            )}
            {hint && (
              <p id={hintId} className="text-muted-foreground">{gt`Write a short note first.`}</p>
            )}
            {mode === "approve" && canApprove && (
              <Button
                size="sm"
                data-testid={`decision-approve-with-note-button-${decision.decisionId}`}
                aria-describedby={hint ? hintId : undefined}
                disabled={busy || waits || (approvalNeedsNote && !noted)}
                onClick={() => void decide(decision, "approve")}
              >{gt`Approve with this note`}</Button>
            )}
            {mode === "send" && fix && (
              <>
                <Button
                  size="sm"
                  aria-describedby={hint ? hintId : undefined}
                  disabled={
                    busy ||
                    !available(decision, "send_back") ||
                    (fix.tickets.length > 0 && !ticket) ||
                    !noted ||
                    draft.length > 1000
                  }
                  onClick={() => void decide(decision, "send_back", ticket?.id)}
                >
                  {text.send}
                </Button>
                <div className="space-y-2 border-t pt-3">
                  <p id={`${boxId}-stop`}>{text.end}</p>
                  <Button
                    size="sm"
                    variant="destructive-outline"
                    data-testid={`decision-reject-button-${decision.decisionId}`}
                    aria-describedby={hint ? `${boxId}-stop ${hintId}` : `${boxId}-stop`}
                    disabled={busy || !noted}
                    onClick={() => void decide(decision, "reject")}
                  >
                    {text.stop}
                  </Button>
                </div>
              </>
            )}
            {mode === "send" && !fix && canReject && (
              <Button
                size="sm"
                variant="destructive-outline"
                data-testid={`decision-reject-button-${decision.decisionId}`}
                aria-describedby={hint ? hintId : undefined}
                disabled={busy || !noted}
                onClick={() => void decide(decision, "reject")}
              >{gt`Reject`}</Button>
            )}
          </div>
        </>
      )}
      {next && (
        <div role="status" tabIndex={-1} ref={nextStatus}>
          {next}
        </div>
      )}
      {props.children}
      {next && (
        // Mounts after the actions above, so the next one can take over the pressed button's focus.
        <span
          hidden
          ref={(node) => {
            if (!node || submitted.current !== key) return;
            setSubmitted(null);
            const target = props.nextAction.current ?? nextStatus.current;
            target?.focus({ preventScroll: true });
            target?.scrollIntoView({ block: "center" });
          }}
        />
      )}
    </section>
  );
}

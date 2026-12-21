import { needsDecisionNote, reviewTicket, reviewDecisionText } from "@t3tools/shared/factoryInbox";
import {
  APPROVED_WITHOUT_NOTE,
  type DecisionRecordView,
  type SteeringDecisionAction,
  type SteeringDecisionBinding,
  type SteeringDecisionId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  createContext,
  useContext,
  type ReactNode,
  type Ref,
  type RefObject,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";

function useDecisionDrafts() {
  const [rationaleById, setRationaleById] = useState<Readonly<Record<string, string>>>({});
  const [busyDecisionId, setBusyDecisionId] = useState<SteeringDecisionId | null>(null);
  const submitted = useRef<string | null>(null);
  const setSubmitted = (key: string | null) => {
    submitted.current = key;
  };
  return {
    rationaleById,
    setRationaleById,
    busyDecisionId,
    setBusyDecisionId,
    submitted,
    setSubmitted,
  };
}

const DraftContext = createContext<ReturnType<typeof useDecisionDrafts> | null>(null);

// A decision can remount the review panel before the drawer sees the result or focuses the next action.
export function DecisionDraftProvider({
  children,
  enabled,
}: {
  children: ReactNode;
  enabled: boolean;
}) {
  const drafts = useDecisionDrafts();
  return <DraftContext value={enabled ? drafts : null}>{children}</DraftContext>;
}

function UnsentNote({ note, dismiss }: { note: string; dismiss: () => void }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <div className="space-y-2 rounded-md border bg-muted p-3 text-sm">
      <p role="status" className="font-medium">{gt`Someone answered while you were writing`}</p>
      <p className="text-muted-foreground">{gt`Your note wasn’t sent.`}</p>
      <p className="whitespace-pre-wrap">{note}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="compact" variant="outline" onClick={() => copyToClipboard(note, undefined)}>
          {isCopied ? gt`Copied` : gt`Copy`}
        </Button>
        <Button size="compact" variant="ghost" onClick={dismiss}>{gt`Dismiss`}</Button>
      </div>
    </div>
  );
}

const isPending = (d: DecisionRecordView) =>
  d.state === "open" && d.action === null && d.supersededBy === null;
const draftKey = (d: DecisionRecordView) =>
  JSON.stringify([d.requestId, d.decisionId, d.intentRevision, d.headRevision, d.build]);

type Translate = ReturnType<typeof useGT>;

export const recordedReason = (rationale: string | null, gt: Translate) =>
  rationale === APPROVED_WITHOUT_NOTE ? gt`Approved without a note` : rationale;

export interface DecisionActionDraft {
  readonly decisionId: SteeringDecisionId;
  readonly action: SteeringDecisionAction | "send_back";
  readonly correction?: { candidateId: string; ticketId?: string };
  readonly seenBinding: SteeringDecisionBinding;
  readonly rationale: string;
  readonly alternativesConsidered: ReadonlyArray<string>;
}

export interface DecisionRecordDrawerProps {
  readonly decisions: ReadonlyArray<DecisionRecordView>;
  readonly fillCorrection?: Ref<
    (decision: DecisionRecordView, note: string, ticket?: string) => void
  >;
  readonly focusReason?: Ref<(id: SteeringDecisionId) => void>;
  /** Approves from outside the drawer, with whatever note is already typed here. */
  readonly approve?: Ref<(id: SteeringDecisionId) => Promise<void>>;
  readonly approvalNote?: (decision: DecisionRecordView) => ReactNode;
  readonly nextStep?:
    | {
        decisionId: SteeringDecisionId;
        content: ReactNode;
        actionRef?: RefObject<HTMLButtonElement | null>;
      }
    | undefined;
  readonly defaultOpen?: boolean;
  readonly canDecide?: (decision: DecisionRecordView, action: SteeringDecisionAction) => boolean;
  readonly onDecide?: (draft: DecisionActionDraft) => void | Promise<void | { error: string }>;
  /** Replaces the read-only line; null hides it while the viewer is unknown. */
  readonly readOnlyNote?: (decision: DecisionRecordView) => string | null | undefined;
}

function decisionStateLabel(
  decision: DecisionRecordView,
  gt: Translate,
  text: ReturnType<typeof reviewDecisionText>,
): string {
  if (decision.supersededBy !== null || decision.action === "superseded") {
    return decision.sentBackNote ? text.sent : gt`Superseded`;
  }
  if (decision.state === "open") {
    return gt`Open`;
  }
  if (decision.action === "approve") {
    return decision.approvalValid ? gt`Approved` : gt`Approved (stale)`;
  }
  if (decision.action === "reject") {
    return text.rejected;
  }
  return gt`Closed`;
}

function decisionBadgeClass(decision: DecisionRecordView): string {
  if (decision.supersededBy !== null || decision.action === "superseded") {
    return "border-warning/40 bg-warning-surface text-warning-foreground";
  }
  if (decision.state === "open") {
    return "border-info/35 bg-info/12 text-info";
  }
  if (decision.action === "approve" && decision.approvalValid) {
    return "border-success/35 bg-success/12 text-success";
  }
  if (decision.action === "reject") {
    return "border-destructive/40 bg-destructive/12 text-destructive";
  }
  return "border-border bg-muted text-muted-foreground";
}

/**
 * B2-11 PM UI: thread-level collapsible decision record list where the PM inspects chosen action,
 * owner, rationale (why chosen), rejected alternatives, scope, intent/head/build binding,
 * superseded-by chain, and typed Approve/Reject buttons calling `factory.decisions.decide`.
 */
export function DecisionRecordDrawer(props: DecisionRecordDrawerProps) {
  const gt = useGT();
  const text = reviewDecisionText(gt);
  const { decisions, defaultOpen = true, onDecide } = props;
  const [drawerOpen, setDrawerOpen] = useState(defaultOpen);
  const [expandedId, setExpandedId] = useState<SteeringDecisionId | null>(
    decisions.find(isPending)?.decisionId ?? decisions[0]?.decisionId ?? null,
  );
  const localDrafts = useDecisionDrafts();
  const {
    rationaleById,
    setRationaleById,
    busyDecisionId,
    setBusyDecisionId,
    submitted,
    setSubmitted,
  } = useContext(DraftContext) ?? localDrafts;
  const [alternativesById, setAlternativesById] = useState<Readonly<Record<string, string>>>({});

  const available = (decision: DecisionRecordView, action: DecisionActionDraft["action"]) => {
    const permission = action === "send_back" ? "reject" : action;
    return (
      isPending(decision) &&
      decision.permittedActions.includes(permission) &&
      (props.canDecide?.(decision, permission) ?? true) &&
      onDecide !== undefined &&
      (action !== "send_back" || (!!decision.sendBack && !decision.sendBack.blocked))
    );
  };
  const openCount = decisions.filter(
    (d) => available(d, "approve") || available(d, "send_back") || available(d, "reject"),
  ).length;
  const byId = new Map(decisions.map((d) => [d.decisionId, d]));
  const [failure, setFailure] = useState<{ key: string; message?: string } | null>(null);

  const reason = useRef<HTMLTextAreaElement>(null);
  const requested = useRef<SteeringDecisionId | null>(null);
  useImperativeHandle(
    props.focusReason,
    () => (id) => {
      if (expandedId === id && reason.current) {
        reason.current.focus();
        reason.current.scrollIntoView({ block: "center" });
      } else {
        requested.current = id;
        setDrawerOpen(true);
        setExpandedId(id);
      }
    },
    [expandedId],
  );

  const [ticketById, setTicketById] = useState<Record<string, string | undefined>>({});
  useImperativeHandle(props.fillCorrection, () => (decision, note, ticket) => {
    const key = draftKey(decision);
    setRationaleById((prev) => ({ ...prev, [key]: note.slice(0, 1000) }));
    setTicketById((prev) => ({ ...prev, [key]: ticket }));
    requested.current = decision.decisionId;
    setDrawerOpen(true);
    setExpandedId(decision.decisionId);
  });
  const shouldFocusLinkedToggle = useRef(false);
  const focusLinkedToggle = (button: HTMLButtonElement | null) => {
    if (button && shouldFocusLinkedToggle.current) {
      shouldFocusLinkedToggle.current = false;
      button.focus();
    }
  };
  const followDecision = (id: SteeringDecisionId | null) => {
    if (id === null || !byId.has(id)) return;
    shouldFocusLinkedToggle.current = true;
    setExpandedId(id);
  };

  const handleDecide = async (
    decision: DecisionRecordView,
    action: DecisionActionDraft["action"],
    ticketId?: string,
  ) => {
    if (!onDecide || busyDecisionId !== null || !isPending(decision)) return;
    const key = draftKey(decision);
    const rationale = (rationaleById[key] ?? "").trim();
    const alternativesConsidered = (alternativesById[key] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (
      (!rationale && needsDecisionNote(decision, action)) ||
      (action === "send_back" && decision.sendBack?.tickets.length && !ticketId)
    )
      return;
    setSubmitted(action === "approve" ? key : null);
    setFailure(null);
    setBusyDecisionId(decision.decisionId);
    try {
      const result = await onDecide({
        decisionId: decision.decisionId,
        action,
        ...(action === "send_back" && decision.sendBack
          ? {
              correction: {
                candidateId: decision.sendBack.candidateId,
                ...(ticketId ? { ticketId } : {}),
              },
            }
          : {}),
        seenBinding: {
          intentRevision: decision.intentRevision,
          headRevision: decision.headRevision,
          build: decision.build,
        },
        rationale,
        alternativesConsidered,
      });
      if (result) {
        setSubmitted(null);
        setFailure({ key, message: result.error });
      } else {
        setRationaleById((prev) => ({ ...prev, [key]: "" }));
      }
    } catch {
      setSubmitted(null);
      setFailure({ key });
    }
    setBusyDecisionId(null);
  };
  const approvedOutside = useRef<string | null>(null);
  useImperativeHandle(props.approve, () => async (id) => {
    const decision = byId.get(id);
    if (!decision || !available(decision, "approve") || needsDecisionNote(decision, "approve"))
      return;
    approvedOutside.current = draftKey(decision);
    setDrawerOpen(true);
    setExpandedId(id);
    await handleDecide(decision, "approve");
  });

  return (
    <section
      aria-label={gt`Decisions`}
      data-testid="decision-record-drawer"
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="decision-drawer-toggle"
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen((prev) => !prev)}
          className="flex items-center gap-2 text-left font-semibold text-foreground"
        >
          <span>{gt`Decisions`}</span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs font-normal text-muted-foreground">
            {decisions.length}
          </span>
          {openCount > 0 ? (
            <span className="rounded border border-info/35 bg-info/12 px-1.5 py-0.5 text-3xs font-medium text-info">
              {gt`${{ count: openCount }} open`}
            </span>
          ) : null}
        </button>
      </div>

      {!drawerOpen ? null : decisions.length === 0 ? (
        <p className="mt-2 text-muted-foreground">
          {gt`No decision records logged for this request yet.`}
        </p>
      ) : (
        <ul className="mt-2 space-y-2">
          {decisions.map((decision) => {
            const isExpanded = expandedId === decision.decisionId;
            const key = draftKey(decision);
            const previous = decision.supersedes ? byId.get(decision.supersedes) : undefined;
            const pending = isPending(decision);
            const note = props.readOnlyNote?.(decision);
            const canApprove = available(decision, "approve");
            const canReject = available(decision, "reject");
            const fix = canReject ? decision.sendBack : undefined;
            const ticket = reviewTicket(fix, ticketById[key]);
            const draft = rationaleById[key] ?? "";
            const noted = !!draft.trim();
            const mayApprove = noted || !needsDecisionNote(decision, "approve");
            const isBusy = busyDecisionId === decision.decisionId;

            return (
              <li
                key={decision.decisionId}
                data-testid={`decision-item-${decision.decisionId}`}
                className="rounded-md border border-border/80 bg-muted/20 p-2.5 wrap-anywhere"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    data-testid={`decision-toggle-${decision.decisionId}`}
                    ref={isExpanded ? focusLinkedToggle : undefined}
                    aria-expanded={isExpanded}
                    onClick={() => setExpandedId(isExpanded ? null : decision.decisionId)}
                    className="flex flex-wrap items-center gap-1.5 text-left"
                  >
                    <span
                      data-testid={`decision-badge-${decision.decisionId}`}
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-3xs font-medium ${decisionBadgeClass(decision)}`}
                    >
                      {decisionStateLabel(decision, gt, text)}
                    </span>
                    <span className="font-medium text-foreground">{decision.title}</span>
                  </button>
                </div>

                <p className="mt-1 text-2xs text-muted-foreground">
                  {decision.owner.startsWith("role:")
                    ? gt`Routed to role ${{ role: decision.owner.slice(5) }}`
                    : gt`Routed to ${{ owner: decision.owner }}`}
                </p>
                {decision.sentBackNote && (
                  <p className="mt-1 whitespace-pre-wrap text-sm">{decision.sentBackNote}</p>
                )}
                {!isExpanded ? null : (
                  <div
                    data-testid={`decision-details-${decision.decisionId}`}
                    className="mt-2 space-y-2 border-t border-border/60 pt-2 text-2xs"
                  >
                    {props.nextStep?.decisionId === decision.decisionId ? (
                      <div
                        role="status"
                        className="space-y-2 text-xs"
                        ref={(node) => {
                          if (node && submitted.current === key) {
                            setSubmitted(null);
                            const action = props.nextStep?.actionRef?.current;
                            action?.focus({ preventScroll: true });
                            (action ?? node).scrollIntoView({ block: "center" });
                          }
                        }}
                      >
                        {props.nextStep.content}
                      </div>
                    ) : null}

                    {decision.action === "approve" &&
                    !decision.approvalValid &&
                    !decision.supersededBy ? (
                      <p className="text-warning-foreground">{gt`This approval no longer applies. Review the latest revision before continuing.`}</p>
                    ) : null}
                    {!pending && decision.action && !isBusy && draft.trim() && (
                      <UnsentNote
                        note={draft}
                        dismiss={() => setRationaleById((prev) => ({ ...prev, [key]: "" }))}
                      />
                    )}
                    {!pending && !decision.sentBackNote ? (
                      <>
                        <div className="rounded bg-background/80 p-2">
                          <p className="font-medium text-muted-foreground">
                            {gt`Decision rationale`}
                          </p>
                          <p
                            data-testid={`decision-rationale-${decision.decisionId}`}
                            className="mt-0.5 whitespace-pre-wrap"
                          >
                            {decision.rationale && decision.rationale.trim().length > 0
                              ? recordedReason(decision.rationale, gt)
                              : gt`No rationale recorded yet.`}
                          </p>
                        </div>

                        <div className="rounded bg-background/80 p-2">
                          <p className="font-medium text-muted-foreground">
                            {gt`Rejected alternatives`}
                          </p>
                          {decision.alternativesConsidered.length === 0 ? (
                            <p className="mt-0.5 text-muted-foreground">{gt`None recorded.`}</p>
                          ) : (
                            <ul
                              data-testid={`decision-alternatives-${decision.decisionId}`}
                              className="mt-0.5 list-disc space-y-0.5 ps-4"
                            >
                              {decision.alternativesConsidered.map((alt) => (
                                <li key={alt}>{alt}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </>
                    ) : null}
                    {decision.supersedes !== null || decision.supersededBy !== null ? (
                      <div
                        data-testid={`decision-chain-${decision.decisionId}`}
                        className="flex flex-wrap items-center gap-2 rounded border border-warning/35 bg-warning-surface px-2 py-1 text-warning-foreground"
                      >
                        {decision.supersedes !== null ? (
                          <button
                            type="button"
                            className="underline underline-offset-2"
                            disabled={!previous}
                            onClick={() => followDecision(decision.supersedes)}
                          >
                            {gt`Supersedes ${{ id: decision.supersedes }}`}
                          </button>
                        ) : null}
                        {decision.supersededBy !== null ? (
                          <button
                            type="button"
                            data-testid={`decision-superseded-link-${decision.decisionId}`}
                            className="underline underline-offset-2"
                            disabled={!byId.has(decision.supersededBy)}
                            onClick={() => followDecision(decision.supersededBy)}
                          >
                            {gt`Superseded by ${{ id: decision.supersededBy }}`}
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {pending && !canApprove && !canReject && note !== null ? (
                      <p className="text-muted-foreground">
                        {note ??
                          gt`Read only. Ask an authorized project approver to review this revision.`}
                      </p>
                    ) : null}
                    {pending && failure?.key === key ? (
                      <p
                        role="alert"
                        ref={(node) => {
                          if (node && approvedOutside.current === key) {
                            approvedOutside.current = null;
                            node.scrollIntoView({ block: "center" });
                          }
                        }}
                      >
                        {failure.message ??
                          gt`Could not confirm the decision. Refresh to check its status before trying again.`}
                      </p>
                    ) : null}
                    {canApprove || canReject ? (
                      <div className="space-y-2 rounded border border-border bg-background p-2">
                        {fix && (
                          <div className="space-y-2 text-sm">
                            {fix.previousNote && (
                              <p className="font-medium">{gt`Version ${{ version: fix.version }}, after your note: ${{ note: fix.previousNote }}`}</p>
                            )}
                            <p>{text.cost}</p>
                            {fix.tickets.length > 0 && (
                              <fieldset className="space-y-1">
                                <legend>{gt`Which ticket needs a fix?`}</legend>
                                {fix.tickets.map((t) => (
                                  <label key={t.id} className="flex items-start gap-2">
                                    <input
                                      type="radio"
                                      checked={ticket?.id === t.id}
                                      disabled={isBusy}
                                      onChange={() =>
                                        setTicketById((prev) => ({ ...prev, [key]: t.id }))
                                      }
                                    />
                                    {t.title}
                                  </label>
                                ))}
                                {ticket && ticket.rebuilds > 1 && (
                                  <p>{gt`This also rebuilds dependent tickets. Total tickets to rebuild: ${{ count: ticket.rebuilds }}.`}</p>
                                )}
                              </fieldset>
                            )}
                            {fix.blocked && <p role="alert">{fix.blocked}</p>}
                            <p>{text.end}</p>
                          </div>
                        )}
                        <label className="block space-y-1">
                          <span className="text-muted-foreground">
                            {canApprove && !needsDecisionNote(decision, "approve")
                              ? gt`Your note (optional if you approve)`
                              : fix
                                ? gt`Your note: what should change, or why you approve or stop`
                                : gt`Decision rationale (required)`}
                          </span>
                          <Textarea
                            size="sm"
                            disabled={isBusy}
                            ref={(node) => {
                              reason.current = node;
                              if (node && requested.current === decision.decisionId) {
                                requested.current = null;
                                node.focus();
                                node.scrollIntoView({ block: "center" });
                              }
                            }}
                            data-testid={`decision-rationale-input-${decision.decisionId}`}
                            required={!canApprove || needsDecisionNote(decision, "approve")}
                            rows={2}
                            maxLength={fix ? 1000 : undefined}
                            value={draft}
                            onChange={(event) =>
                              setRationaleById((prev) => ({
                                ...prev,
                                [key]: event.target.value,
                              }))
                            }
                            placeholder={gt`For example: make the heading bigger`}
                          />
                        </label>
                        {!fix && (
                          <label className="block space-y-1">
                            <span className="text-muted-foreground">
                              {gt`Rejected alternatives (one per line)`}
                            </span>
                            <Textarea
                              size="sm"
                              disabled={isBusy}
                              data-testid={`decision-alternatives-input-${decision.decisionId}`}
                              rows={2}
                              value={alternativesById[key] ?? ""}
                              onChange={(event) =>
                                setAlternativesById((prev) => ({
                                  ...prev,
                                  [key]: event.target.value,
                                }))
                              }
                              placeholder={gt`Alternative not taken`}
                            />
                          </label>
                        )}
                        {canApprove && props.approvalNote?.(decision)}
                        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
                          {isBusy ? <span role="status">{gt`Recording decision…`}</span> : null}
                          {noted || (mayApprove && !canReject) ? null : (
                            <span
                              id={`decision-rationale-hint-${decision.decisionId}`}
                              className="text-muted-foreground"
                            >
                              {canApprove && mayApprove
                                ? gt`Anything other than approving needs a short note first.`
                                : gt`Write a short note first.`}
                            </span>
                          )}
                          {canApprove ? (
                            <Button
                              type="button"
                              size="sm"
                              data-testid={`decision-approve-button-${decision.decisionId}`}
                              aria-describedby={
                                mayApprove
                                  ? undefined
                                  : `decision-rationale-hint-${decision.decisionId}`
                              }
                              disabled={busyDecisionId !== null || !mayApprove}
                              onClick={() => void handleDecide(decision, "approve")}
                            >
                              {decision.build && !decision.decisionId.startsWith("waiver-")
                                ? text.approve
                                : gt`Approve`}
                            </Button>
                          ) : null}
                          {fix && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={
                                busyDecisionId !== null ||
                                !available(decision, "send_back") ||
                                (fix.tickets.length > 0 && !ticket) ||
                                !noted ||
                                draft.length > 1000
                              }
                              onClick={() => void handleDecide(decision, "send_back", ticket?.id)}
                            >
                              {text.send}
                            </Button>
                          )}
                          {canReject ? (
                            <Button
                              type="button"
                              variant="destructive-outline"
                              size="sm"
                              data-testid={`decision-reject-button-${decision.decisionId}`}
                              aria-describedby={
                                noted ? undefined : `decision-rationale-hint-${decision.decisionId}`
                              }
                              disabled={busyDecisionId !== null || !noted}
                              onClick={() => void handleDecide(decision, "reject")}
                            >
                              {fix ? text.stop : gt`Reject`}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                    <details>
                      <summary className="cursor-pointer text-muted-foreground">{gt`Technical details`}</summary>{" "}
                      <span className="font-mono text-3xs text-muted-foreground">
                        {decision.decisionId}
                      </span>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                        {decision.supersededBy &&
                        (decision.action === "approve" || decision.action === "reject") ? (
                          <>
                            <dt className="text-muted-foreground">{gt`Original decision`}</dt>
                            <dd>{decision.action === "approve" ? gt`Approved` : gt`Rejected`}</dd>
                          </>
                        ) : null}
                        <dt className="text-muted-foreground">{gt`Scope`}</dt>
                        <dd>{decision.scopeStepIds.join(", ")}</dd>
                        {(
                          [
                            [gt`Revision`, previous?.intentRevision, decision.intentRevision],
                            [gt`Commit`, previous?.headRevision, decision.headRevision],
                            [gt`Build`, previous?.build, decision.build],
                          ] as const
                        ).map(([label, before, current]) => (
                          <div className="contents" key={label}>
                            <dt className="text-muted-foreground">{label}</dt>
                            <dd className="font-mono">
                              {before !== undefined && before !== current ? (
                                <span className="text-muted-foreground">
                                  <span className="sr-only">{gt`Previously`} </span>
                                  {before ?? gt`None`} <span aria-hidden="true">→ </span>
                                  <span className="sr-only">{gt`Now`} </span>
                                </span>
                              ) : null}
                              <strong>{current ?? gt`None`}</strong>
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </details>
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

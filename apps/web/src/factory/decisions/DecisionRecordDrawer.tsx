import type {
  DecisionRecordView,
  SteeringDecisionAction,
  SteeringDecisionBinding,
  SteeringDecisionId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

type Translate = ReturnType<typeof useGT>;

export interface DecisionActionDraft {
  readonly decisionId: SteeringDecisionId;
  readonly action: SteeringDecisionAction;
  readonly seenBinding: SteeringDecisionBinding;
  readonly rationale: string;
  readonly alternativesConsidered: ReadonlyArray<string>;
}

export interface DecisionRecordDrawerProps {
  readonly decisions: ReadonlyArray<DecisionRecordView>;
  readonly defaultOpen?: boolean;
  readonly onDecide?: (draft: DecisionActionDraft) => void | Promise<void>;
}

function decisionStateLabel(decision: DecisionRecordView, gt: Translate): string {
  if (decision.supersededBy !== null || decision.action === "superseded") {
    return gt`Superseded`;
  }
  if (decision.state === "open") {
    return gt`Open`;
  }
  if (decision.action === "approve") {
    return decision.approvalValid ? gt`Approved` : gt`Approved (stale)`;
  }
  if (decision.action === "reject") {
    return gt`Rejected`;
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
  const { decisions, defaultOpen = true, onDecide } = props;
  const [drawerOpen, setDrawerOpen] = useState(defaultOpen);
  const [expandedId, setExpandedId] = useState<SteeringDecisionId | null>(
    decisions[0]?.decisionId ?? null,
  );
  const [rationaleById, setRationaleById] = useState<Readonly<Record<string, string>>>({});
  const [alternativesById, setAlternativesById] = useState<Readonly<Record<string, string>>>({});
  const [busyDecisionId, setBusyDecisionId] = useState<SteeringDecisionId | null>(null);

  const openCount = decisions.filter((d) => d.state === "open").length;

  const handleDecide = async (decision: DecisionRecordView, action: SteeringDecisionAction) => {
    if (!onDecide) return;
    const rationale = (rationaleById[decision.decisionId] ?? "").trim();
    const alternativesConsidered = (alternativesById[decision.decisionId] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    setBusyDecisionId(decision.decisionId);
    try {
      await onDecide({
        decisionId: decision.decisionId,
        action,
        seenBinding: {
          intentRevision: decision.intentRevision,
          headRevision: decision.headRevision,
          build: decision.build,
        },
        rationale,
        alternativesConsidered,
      });
    } finally {
      setBusyDecisionId(null);
    }
  };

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
            const canApprove =
              decision.state === "open" &&
              decision.permittedActions.includes("approve") &&
              onDecide !== undefined;
            const canReject =
              decision.state === "open" &&
              decision.permittedActions.includes("reject") &&
              onDecide !== undefined;
            const isBusy = busyDecisionId === decision.decisionId;

            return (
              <li
                key={decision.decisionId}
                data-testid={`decision-item-${decision.decisionId}`}
                className="rounded-md border border-border/80 bg-muted/20 p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    data-testid={`decision-toggle-${decision.decisionId}`}
                    aria-expanded={isExpanded}
                    onClick={() => setExpandedId(isExpanded ? null : decision.decisionId)}
                    className="flex flex-wrap items-center gap-1.5 text-left"
                  >
                    <span
                      data-testid={`decision-badge-${decision.decisionId}`}
                      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-3xs font-medium ${decisionBadgeClass(decision)}`}
                    >
                      {decisionStateLabel(decision, gt)}
                    </span>
                    <span className="font-medium text-foreground">{decision.title}</span>
                  </button>
                  <span className="font-mono text-3xs text-muted-foreground">
                    {decision.decisionId}
                  </span>
                </div>

                {!isExpanded ? null : (
                  <div
                    data-testid={`decision-details-${decision.decisionId}`}
                    className="mt-2 space-y-2 border-t border-border/60 pt-2 text-2xs"
                  >
                    <dl className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-2">
                      <div>
                        <dt className="inline font-medium text-muted-foreground">{gt`Action:`} </dt>
                        <dd className="inline font-mono text-foreground">
                          {decision.action ?? gt`pending`}
                        </dd>
                      </div>
                      <div>
                        <dt className="inline font-medium text-muted-foreground">{gt`Owner:`} </dt>
                        <dd className="inline font-mono text-foreground">{decision.owner}</dd>
                      </div>
                      <div>
                        <dt className="inline font-medium text-muted-foreground">{gt`Scope:`} </dt>
                        <dd className="inline font-mono text-foreground">
                          {decision.scopeStepIds.join(", ")}
                        </dd>
                      </div>
                      <div>
                        <dt className="inline font-medium text-muted-foreground">
                          {gt`Binding:`}{" "}
                        </dt>
                        <dd className="inline font-mono text-foreground">
                          {gt`rev ${{ rev: decision.intentRevision }}`}
                          {decision.headRevision
                            ? gt` · head ${{ head: decision.headRevision }}`
                            : ""}
                          {decision.build ? gt` · build ${{ build: decision.build }}` : ""}
                        </dd>
                      </div>
                    </dl>

                    <div className="rounded bg-background/80 p-2">
                      <p className="font-medium text-muted-foreground">
                        {gt`Why chosen (rationale)`}
                      </p>
                      <p
                        data-testid={`decision-rationale-${decision.decisionId}`}
                        className="mt-0.5"
                      >
                        {decision.rationale && decision.rationale.trim().length > 0
                          ? decision.rationale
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

                    {decision.supersedes !== null || decision.supersededBy !== null ? (
                      <div
                        data-testid={`decision-chain-${decision.decisionId}`}
                        className="flex flex-wrap items-center gap-2 rounded border border-warning/35 bg-warning-surface px-2 py-1 text-warning-foreground"
                      >
                        {decision.supersedes !== null ? (
                          <button
                            type="button"
                            className="underline underline-offset-2"
                            onClick={() => setExpandedId(decision.supersedes)}
                          >
                            {gt`Supersedes ${{ id: decision.supersedes }}`}
                          </button>
                        ) : null}
                        {decision.supersededBy !== null ? (
                          <button
                            type="button"
                            data-testid={`decision-superseded-link-${decision.decisionId}`}
                            className="underline underline-offset-2"
                            onClick={() => setExpandedId(decision.supersededBy)}
                          >
                            {gt`Superseded by ${{ id: decision.supersededBy }}`}
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {canApprove || canReject ? (
                      <div className="space-y-2 rounded border border-border bg-background p-2">
                        <label className="block space-y-1">
                          <span className="text-muted-foreground">{gt`Decision rationale`}</span>
                          <textarea
                            data-testid={`decision-rationale-input-${decision.decisionId}`}
                            rows={2}
                            value={rationaleById[decision.decisionId] ?? ""}
                            onChange={(event) =>
                              setRationaleById((prev) => ({
                                ...prev,
                                [decision.decisionId]: event.target.value,
                              }))
                            }
                            placeholder={gt`Record why this action is chosen`}
                            className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="text-muted-foreground">
                            {gt`Rejected alternatives (one per line)`}
                          </span>
                          <textarea
                            data-testid={`decision-alternatives-input-${decision.decisionId}`}
                            rows={2}
                            value={alternativesById[decision.decisionId] ?? ""}
                            onChange={(event) =>
                              setAlternativesById((prev) => ({
                                ...prev,
                                [decision.decisionId]: event.target.value,
                              }))
                            }
                            placeholder={gt`Alternative not taken`}
                            className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
                          />
                        </label>
                        <div className="flex flex-wrap justify-end gap-2">
                          {canReject ? (
                            <button
                              type="button"
                              data-testid={`decision-reject-button-${decision.decisionId}`}
                              disabled={isBusy}
                              onClick={() => void handleDecide(decision, "reject")}
                              className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1 font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50"
                            >
                              {gt`Reject`}
                            </button>
                          ) : null}
                          {canApprove ? (
                            <button
                              type="button"
                              data-testid={`decision-approve-button-${decision.decisionId}`}
                              disabled={isBusy}
                              onClick={() => void handleDecide(decision, "approve")}
                              className="rounded bg-foreground px-2.5 py-1 font-medium text-background disabled:opacity-50"
                            >
                              {gt`Approve`}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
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

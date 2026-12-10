import {
  PositiveInt,
  TrimmedNonEmptyString,
  type AttributableRunOutcome,
  type BudgetScopeKind,
  type BudgetUsageView,
  type FactoryOrgSetBudgetCapInput,
  type FactoryRequestId,
  type ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

export interface BudgetMetersPanelProps {
  readonly projectId: ProjectId;
  readonly requestId?: FactoryRequestId;
  readonly projectBudget: BudgetUsageView | null;
  readonly requestBudget: BudgetUsageView | null;
  readonly outcomes: ReadonlyArray<AttributableRunOutcome>;
  readonly canManageBudgets?: boolean;
  readonly onSetBudgetCap?: (
    input: FactoryOrgSetBudgetCapInput,
  ) => void | Promise<BudgetUsageView | undefined>;
}

function pct(spent: number, cap: number | undefined): number {
  if (cap === undefined) return 0;
  if (cap === 0) return spent > 0 ? 100 : 0;
  return Math.min(100, Math.round((spent / cap) * 100));
}

function BudgetMeterCard(props: {
  readonly title: string;
  readonly testId: string;
  readonly usage: BudgetUsageView | null;
}) {
  const gt = useGT();
  const { title, testId, usage } = props;

  if (!usage) {
    return (
      <div
        data-testid={testId}
        className="rounded border border-border bg-muted/10 p-2.5 text-2xs text-muted-foreground"
      >
        <div className="font-semibold text-foreground">{title}</div>
        <p className="mt-1">{gt`No hard cap configured yet.`}</p>
      </div>
    );
  }

  const costPct = pct(usage.spentCostUsd, usage.cap.maxCostUsd);
  const turnsPct = pct(usage.spentTurns, usage.cap.maxTurns);
  const durationPct = pct(usage.spentDurationMs, usage.cap.maxDurationMs);

  return (
    <div
      data-testid={testId}
      className={`space-y-2 rounded border p-2.5 ${
        usage.exceeded ? "border-destructive/60 bg-destructive/5" : "border-border bg-muted/10"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-foreground">{title}</span>
        {usage.exceeded ? (
          <span
            data-testid={`${testId}-breach-badge`}
            className="rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-3xs font-semibold text-destructive"
          >
            {gt`budget_cap_reached (${usage.exceededReason ?? "unknown"})`}
          </span>
        ) : (
          <span className="rounded bg-success/15 px-1.5 py-0.5 font-mono text-3xs text-success">
            {gt`Within cap`}
          </span>
        )}
      </div>

      <div className="space-y-1.5 font-mono text-3xs">
        <div>
          <div className="flex justify-between">
            <span>{gt`USD Cost`}</span>
            <span>
              ${usage.spentCostUsd.toFixed(2)} / ${usage.cap.maxCostUsd.toFixed(2)} ({costPct}%)
            </span>
          </div>
          <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-muted">
            <div
              className={`h-full ${usage.exceededReason === "max_cost_usd" ? "bg-destructive" : "bg-info"}`}
              style={{ width: `${costPct}%` }}
            />
          </div>
        </div>

        {usage.cap.maxTurns !== undefined ? (
          <div>
            <div className="flex justify-between">
              <span>{gt`Turns`}</span>
              <span>
                {usage.spentTurns} / {usage.cap.maxTurns} ({turnsPct}%)
              </span>
            </div>
            <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-muted">
              <div
                className={`h-full ${usage.exceededReason === "max_turns" ? "bg-destructive" : "bg-info"}`}
                style={{ width: `${turnsPct}%` }}
              />
            </div>
          </div>
        ) : null}

        {usage.cap.maxDurationMs !== undefined ? (
          <div>
            <div className="flex justify-between">
              <span>{gt`Duration (ms)`}</span>
              <span>
                {usage.spentDurationMs} / {usage.cap.maxDurationMs} ({durationPct}%)
              </span>
            </div>
            <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-muted">
              <div
                className={`h-full ${usage.exceededReason === "max_duration_ms" ? "bg-destructive" : "bg-info"}`}
                style={{ width: `${durationPct}%` }}
              />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * E-7 Budget Meters & Attributable Run Outcomes Panel:
 * Displays live per-project and per-request turn/duration/USD budget meters, allows operators/owners
 * to configure hard caps, and lists immutable `AttributableRunOutcome` rows handed off to Milestone F.
 */
export function BudgetMetersPanel(props: BudgetMetersPanelProps) {
  const gt = useGT();
  const {
    projectId,
    requestId,
    projectBudget,
    requestBudget,
    outcomes,
    canManageBudgets = false,
    onSetBudgetCap,
  } = props;

  const [scopeKind, setScopeKind] = useState<BudgetScopeKind>("project");
  const [maxCostUsd, setMaxCostUsd] = useState("25");
  const [maxTurns, setMaxTurns] = useState("20");
  const [maxDurationMs, setMaxDurationMs] = useState("300000");
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const handleSaveCap = async () => {
    if (!canManageBudgets || !onSetBudgetCap) return;
    const parsedCost = Number.parseFloat(maxCostUsd);
    if (!Number.isFinite(parsedCost) || parsedCost < 0) {
      setErrorMessage(gt`Max USD cost must be a non-negative number.`);
      return;
    }
    const parsedTurns = maxTurns.trim().length > 0 ? Number.parseInt(maxTurns, 10) : undefined;
    if (parsedTurns !== undefined && (!Number.isInteger(parsedTurns) || parsedTurns < 1)) {
      setErrorMessage(gt`Max turns must be a positive integer.`);
      return;
    }
    const parsedDuration =
      maxDurationMs.trim().length > 0 ? Number.parseInt(maxDurationMs, 10) : undefined;
    if (parsedDuration !== undefined && (!Number.isInteger(parsedDuration) || parsedDuration < 1)) {
      setErrorMessage(gt`Max duration must be a positive integer in milliseconds.`);
      return;
    }
    if (scopeKind === "request" && !requestId) {
      setErrorMessage(gt`Select an active request to set a per-request cap.`);
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setSaving(true);
    try {
      await onSetBudgetCap({
        scopeKind,
        scopeId: TrimmedNonEmptyString.make(
          scopeKind === "request" && requestId ? requestId : projectId,
        ),
        projectId,
        ...(scopeKind === "request" && requestId ? { requestId } : {}),
        cap: {
          maxCostUsd: parsedCost,
          ...(parsedTurns !== undefined ? { maxTurns: PositiveInt.make(parsedTurns) } : {}),
          ...(parsedDuration !== undefined
            ? { maxDurationMs: PositiveInt.make(parsedDuration) }
            : {}),
        },
      });
      setStatusMessage(gt`Updated hard budget cap.`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      data-testid="org-budget-meters-panel"
      aria-label={gt`Budgets and attributable outcomes`}
      className="space-y-3 rounded-md border border-border bg-background p-3 text-xs"
    >
      <div className="space-y-0.5">
        <h3 className="font-semibold text-foreground">{gt`Per-Project & Per-Request Budgets`}</h3>
        <p className="text-2xs text-muted-foreground">
          {gt`Hard caps halt execution cleanly with budget_cap_reached and feed immutable outcomes to Milestone F.`}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <BudgetMeterCard
          title={gt`Project Budget`}
          testId="org-budget-project-meter"
          usage={projectBudget}
        />
        <BudgetMeterCard
          title={gt`Request Budget`}
          testId="org-budget-request-meter"
          usage={requestBudget}
        />
      </div>

      {canManageBudgets ? (
        <div className="grid grid-cols-1 gap-2 rounded border border-border bg-muted/10 p-2.5 sm:grid-cols-5">
          <select
            value={scopeKind}
            onChange={(event) => setScopeKind(event.target.value as BudgetScopeKind)}
            data-testid="org-budget-scope-select"
            className="rounded border border-border bg-background px-2 py-1 font-mono text-2xs"
          >
            <option value="project">{gt`Project scope`}</option>
            <option value="request" disabled={!requestId}>
              {gt`Request scope`}
            </option>
          </select>
          <input
            type="number"
            min={0}
            step="0.5"
            value={maxCostUsd}
            onChange={(event) => setMaxCostUsd(event.target.value)}
            placeholder={gt`Max USD`}
            data-testid="org-budget-max-cost"
            className="rounded border border-border bg-background px-2 py-1 font-mono text-2xs"
          />
          <input
            type="number"
            min={1}
            value={maxTurns}
            onChange={(event) => setMaxTurns(event.target.value)}
            placeholder={gt`Max turns`}
            data-testid="org-budget-max-turns"
            className="rounded border border-border bg-background px-2 py-1 font-mono text-2xs"
          />
          <input
            type="number"
            min={1}
            value={maxDurationMs}
            onChange={(event) => setMaxDurationMs(event.target.value)}
            placeholder={gt`Max duration ms`}
            data-testid="org-budget-max-duration"
            className="rounded border border-border bg-background px-2 py-1 font-mono text-2xs"
          />
          <button
            type="button"
            disabled={saving || !onSetBudgetCap}
            onClick={() => void handleSaveCap()}
            data-testid="org-budget-save-cap"
            className="rounded border border-info/50 bg-info/15 px-2.5 py-1 text-2xs font-medium text-info hover:bg-info/25 disabled:opacity-50"
          >
            {saving ? gt`Saving…` : gt`Set hard cap`}
          </button>
        </div>
      ) : null}

      {errorMessage ? (
        <p data-testid="org-budget-error" className="text-2xs text-destructive">
          {errorMessage}
        </p>
      ) : null}
      {statusMessage ? (
        <p data-testid="org-budget-status" className="text-2xs text-success">
          {statusMessage}
        </p>
      ) : null}

      <div className="space-y-1.5">
        <h4 className="font-semibold text-foreground">
          {gt`Attributable Run Outcomes (Milestone F Ledger)`}
        </h4>
        {outcomes.length === 0 ? (
          <p data-testid="org-outcomes-empty" className="text-2xs text-muted-foreground">
            {gt`No attributable run outcomes recorded yet.`}
          </p>
        ) : (
          <div className="space-y-1">
            {outcomes.map((item) => (
              <div
                key={item.outcomeId}
                data-testid={`org-outcome-row-${item.runId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-muted/10 px-2.5 py-1.5 font-mono text-3xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-foreground">
                    {item.workflowId}@v{item.workflowVersion}
                  </span>
                  <span className="rounded bg-muted px-1.5 py-0.5">{item.harnessFamily}</span>
                  <span className="text-muted-foreground">{item.modelId}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-success">P:{item.verdictCounts.pass}</span>
                  <span className="text-destructive">F:{item.verdictCounts.fail}</span>
                  <span className="text-warning">B:{item.verdictCounts.blocked}</span>
                  <span>${item.totalCostUsd.toFixed(2)}</span>
                  <span className="text-muted-foreground">{item.totalDurationMs}ms</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

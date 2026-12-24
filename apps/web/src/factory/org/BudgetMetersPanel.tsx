import { PositiveInt, TrimmedNonEmptyString, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type {
  AttributableRunOutcome,
  BudgetScopeKind,
  BudgetUsageView,
  FactoryOrgSetBudgetCapInput,
} from "@t3tools/contracts/factoryOrg";
import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";

export interface BudgetMetersPanelProps {
  readonly outcomesState?: "loading" | "error" | "ready";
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

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});

function pct(spent: number, cap: number | undefined): number {
  if (cap === undefined) return 0;
  if (cap === 0) return 100;
  return Math.floor((spent / cap) * 100);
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
  const zeroCostLimit = usage.cap.maxCostUsd === 0;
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
            {usage.exceededReason === "max_turns"
              ? gt`Turn limit reached`
              : usage.exceededReason === "max_duration_ms"
                ? gt`Time limit reached`
                : gt`Cost limit reached`}
          </span>
        ) : (
          <span className="rounded bg-success/15 px-1.5 py-0.5 font-mono text-3xs text-success">
            {gt`Within cap`}
          </span>
        )}
      </div>

      <div className="space-y-1.5 font-mono text-2xs">
        <div>
          <div className="flex flex-wrap justify-between gap-x-2">
            <span>{gt`Recorded cost`}</span>
            <span>
              {usd.format(usage.spentCostUsd)} / {usd.format(usage.cap.maxCostUsd)}{" "}
              {zeroCostLimit ? gt`(zero cost limit)` : `(${costPct}%)`}
            </span>
          </div>
          <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded bg-muted">
            <div
              className={`h-full ${usage.exceededReason === "max_cost_usd" ? "bg-destructive" : "bg-info"}`}
              style={{ width: `${Math.min(costPct, 100)}%` }}
            />
          </div>
        </div>

        {usage.cap.maxTurns !== undefined ? (
          <div>
            <div className="flex flex-wrap justify-between gap-x-2">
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
            <div className="flex flex-wrap justify-between gap-x-2">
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
      {usage.exceeded ? (
        <p className="text-2xs text-destructive">{gt`Ask an operator or owner to raise the reached limits above recorded usage before retrying.`}</p>
      ) : null}
    </div>
  );
}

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
  const current = scopeKind === "project" ? projectBudget : requestBudget;
  const target = scopeKind === "project" ? projectId : requestId;
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const handleSaveCap = async (form: HTMLFormElement) => {
    setStatusMessage(null);
    const fields = new FormData(form);
    const maxCostUsd = String(fields.get("cost") ?? "").trim();
    const maxTurns = String(fields.get("turns") ?? "").trim();
    const maxDurationMs = String(fields.get("duration") ?? "").trim();
    if (!canManageBudgets || !onSetBudgetCap) return;
    const parsedCost = Number(maxCostUsd);
    if (
      !/^\d+(?:\.\d{1,6})?$/.test(maxCostUsd) ||
      !Number.isSafeInteger(Math.round(parsedCost * 1e6))
    ) {
      setErrorMessage(gt`Enter a non-negative USD amount with up to six decimal places.`);
      return;
    }
    const parsedTurns = maxTurns.length > 0 ? Number(maxTurns) : undefined;
    if (
      parsedTurns !== undefined &&
      (!/^\d+$/.test(maxTurns) || !Number.isSafeInteger(parsedTurns) || parsedTurns < 1)
    ) {
      setErrorMessage(gt`Max turns must be a positive integer.`);
      return;
    }
    const parsedDuration = maxDurationMs.length > 0 ? Number(maxDurationMs) : undefined;
    if (
      parsedDuration !== undefined &&
      (!/^\d+$/.test(maxDurationMs) || !Number.isSafeInteger(parsedDuration) || parsedDuration < 1)
    ) {
      setErrorMessage(gt`Max duration must be a positive integer in milliseconds.`);
      return;
    }
    if (scopeKind === "request" && !requestId) {
      setErrorMessage(gt`Select an active request to set a per-request cap.`);
      return;
    }

    setErrorMessage(null);
    setSaving(true);
    try {
      const saved = await onSetBudgetCap({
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
      if (
        !saved ||
        saved.projectId !== projectId ||
        saved.scopeKind !== scopeKind ||
        saved.scopeId !== target ||
        saved.cap.maxCostUsd !== parsedCost ||
        saved.cap.maxTurns !== parsedTurns ||
        saved.cap.maxDurationMs !== parsedDuration
      ) {
        setErrorMessage(gt`Save unconfirmed. Refresh and check your permissions before retrying.`);
      } else {
        setStatusMessage(
          saved.exceeded
            ? gt`Saved. This scope is still at its limit.`
            : gt`Saved limits for ${saved.scopeId}.`,
        );
      }
    } catch {
      setErrorMessage(gt`Save unconfirmed. Refresh and check your connection before retrying.`);
    }
    setSaving(false);
  };

  return (
    <section
      data-testid="org-budget-meters-panel"
      aria-label={gt`Budgets and attributable outcomes`}
      className="space-y-3 rounded-md wrap-anywhere border border-border bg-background p-3 text-xs"
    >
      <div className="space-y-0.5">
        <h3 className="font-semibold text-foreground">{gt`Budget limits`}</h3>
        <p className="text-2xs text-muted-foreground">
          {gt`Recorded costs can include tariff estimates and provider-reported charges. Check the provider invoice for actual billing.`}
        </p>
        <p className="text-2xs text-muted-foreground">{gt`A turn can exceed a limit. Pending turns can hold the budget without appearing here. If reserved, reconcile the turn before retrying.`}</p>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <BudgetMeterCard
          title={gt`Project budget`}
          testId="org-budget-project-meter"
          usage={projectBudget}
        />
        {requestId ? (
          <BudgetMeterCard
            title={gt`Request · ${requestId}`}
            testId="org-budget-request-meter"
            usage={requestBudget}
          />
        ) : null}
      </div>

      {canManageBudgets ? (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void handleSaveCap(event.currentTarget);
          }}
          onChange={() => {
            setErrorMessage(null);
            setStatusMessage(null);
          }}
        >
          <fieldset
            disabled={saving}
            className="min-w-0 space-y-2 rounded border border-border bg-muted/10 p-2.5"
          >
            <legend className="px-1 font-semibold">{gt`Edit limits`}</legend>
            <div className="flex flex-wrap gap-2" data-testid="org-budget-scope-select">
              <Button
                type="button"
                size="sm"
                variant={scopeKind === "project" ? "default" : "outline"}
                aria-pressed={scopeKind === "project"}
                onClick={() => {
                  setScopeKind("project");
                  setStatusMessage(null);
                  setErrorMessage(null);
                }}
              >{gt`Project`}</Button>
              {requestId ? (
                <Button
                  type="button"
                  size="sm"
                  variant={scopeKind === "request" ? "default" : "outline"}
                  aria-pressed={scopeKind === "request"}
                  onClick={() => {
                    setScopeKind("request");
                    setStatusMessage(null);
                    setErrorMessage(null);
                  }}
                >{gt`Request`}</Button>
              ) : null}
            </div>
            <div key={JSON.stringify([target, current?.cap])} className="grid gap-2 sm:grid-cols-3">
              <label>
                {gt`Cost (USD)`}
                <Input
                  size="compact"
                  name="cost"
                  inputMode="decimal"
                  defaultValue={current?.cap.maxCostUsd ?? ""}
                  data-testid="org-budget-max-cost"
                />
              </label>
              <label>
                {gt`Turns`}
                <Input
                  size="compact"
                  name="turns"
                  inputMode="numeric"
                  defaultValue={current?.cap.maxTurns ?? ""}
                  data-testid="org-budget-max-turns"
                />
              </label>
              <label>
                {gt`Duration (ms)`}
                <Input
                  size="compact"
                  name="duration"
                  inputMode="numeric"
                  defaultValue={current?.cap.maxDurationMs ?? ""}
                  data-testid="org-budget-max-duration"
                />
              </label>
            </div>
            <p className="text-2xs text-muted-foreground">{gt`$0 blocks new turns. Leave turns or duration blank to remove that limit. Saving keeps prior usage.`}</p>
            <Button
              type="submit"
              size="sm"
              disabled={saving || !onSetBudgetCap}
              data-testid="org-budget-save-cap"
            >
              {saving
                ? gt`Saving…`
                : scopeKind === "project"
                  ? gt`Save project limits`
                  : gt`Save request limits`}
            </Button>
          </fieldset>
        </form>
      ) : null}

      {errorMessage ? (
        <p role="alert" data-testid="org-budget-error" className="text-2xs text-destructive">
          {errorMessage}
        </p>
      ) : null}
      {statusMessage ? (
        <p role="status" data-testid="org-budget-status" className="text-2xs text-success">
          {statusMessage}
        </p>
      ) : null}

      <div className="space-y-1.5">
        <h4 className="font-semibold text-foreground">{gt`Project run outcomes`}</h4>
        {props.outcomesState === "error" ? (
          <p role="alert">{gt`Outcomes unavailable. Refresh to retry.`}</p>
        ) : props.outcomesState === "loading" ? (
          <p role="status">{gt`Loading outcomes…`}</p>
        ) : outcomes.length === 0 ? (
          <p data-testid="org-outcomes-empty" className="text-2xs text-muted-foreground">
            {gt`No attributable run outcomes recorded yet.`}
          </p>
        ) : (
          <div className="space-y-1">
            {outcomes.map((item) => (
              <div
                key={item.outcomeId}
                data-testid={`org-outcome-row-${item.runId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-muted/10 px-2.5 py-1.5 text-2xs tabular-nums"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span>{item.runId}</span>
                  <span className="font-semibold text-foreground">
                    {item.workflowId}@v{item.workflowVersion}
                  </span>
                  <span className="rounded bg-muted px-1.5 py-0.5">{item.harnessFamily}</span>
                  <span className="text-muted-foreground">
                    {item.modelId}
                    {item.effortLevel && ` · ${gt`Effort`}: ${item.effortLevel}`}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-success">{gt`Passed ${item.verdictCounts.pass}`}</span>
                  <span className="text-destructive">{gt`Failed ${item.verdictCounts.fail}`}</span>
                  <span className="text-warning">{gt`Blocked ${item.verdictCounts.blocked}`}</span>
                  <span>{gt`Exceptions ${item.verdictCounts.exception}`}</span>
                  <span>{usd.format(item.totalCostUsd)}</span>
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

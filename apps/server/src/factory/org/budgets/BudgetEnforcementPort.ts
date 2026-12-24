import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryRequestId } from "@t3tools/contracts/factory";
import type { WorkflowDefId } from "@t3tools/contracts/factoryAuthoring";
import type {
  AttributableRunOutcome,
  BudgetBreachReason,
  BudgetCapSpec,
  BudgetScopeKind,
  BudgetUsageView,
} from "@t3tools/contracts/factoryOrg";
import type { ProviderFamily } from "@t3tools/contracts/factoryProviders";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class BudgetEnforcementPortError extends Schema.TaggedError<BudgetEnforcementPortError>()(
  "BudgetEnforcementPortError",
  {
    reason: Schema.Literals(["not_found", "invalid_input", "budget_cap_reached", "store"]),
    message: Schema.String,
  },
) {}

export type BudgetProceedDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly scopeKind: BudgetScopeKind;
      readonly scopeId: string;
      readonly reason: BudgetBreachReason;
      readonly message: string;
      readonly usage: BudgetUsageView;
    };

export interface SetBudgetCapInput {
  readonly scopeKind: BudgetScopeKind;
  readonly scopeId: string;
  readonly projectId: ProjectId;
  readonly requestId?: FactoryRequestId;
  readonly cap: BudgetCapSpec;
  readonly nowMs?: number;
}

export interface RecordBudgetUsageDelta {
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly turnsDelta?: number;
  readonly durationMsDelta?: number;
  readonly costUsdDelta?: number;
  readonly nowMs?: number;
}

export interface RecordBudgetUsageResult {
  readonly projectBudget: BudgetUsageView | null;
  readonly requestBudget: BudgetUsageView | null;
  readonly breached: boolean;
  readonly breachReason: BudgetBreachReason | null;
}

export interface ListRunOutcomesFilter {
  readonly projectId?: ProjectId;
  readonly allowedProjectIds?: ReadonlyArray<ProjectId>;
  readonly workflowId?: WorkflowDefId;
  readonly harnessFamily?: ProviderFamily;
  readonly sinceMs?: number;
  readonly limit?: number;
}

/**
 * E-7 port: enforces per-request and per-project turn/duration/USD caps and records immutable
 * `AttributableRunOutcome` rows as the Milestone E -> Milestone F handoff ledger.
 */
export class BudgetEnforcementPort extends Context.Service<
  BudgetEnforcementPort,
  {
    readonly checkCanProceed: (input: {
      readonly projectId?: ProjectId | null;
      readonly requestId: FactoryRequestId;
    }) => Effect.Effect<BudgetProceedDecision, BudgetEnforcementPortError>;
    readonly setBudgetCap: (
      input: SetBudgetCapInput,
    ) => Effect.Effect<BudgetUsageView, BudgetEnforcementPortError>;
    readonly getBudgetUsage: (input: {
      readonly projectId: ProjectId;
      readonly requestId?: FactoryRequestId;
    }) => Effect.Effect<
      {
        readonly projectBudget: BudgetUsageView | null;
        readonly requestBudget: BudgetUsageView | null;
      },
      BudgetEnforcementPortError
    >;
    readonly recordUsage: (
      delta: RecordBudgetUsageDelta,
    ) => Effect.Effect<RecordBudgetUsageResult, BudgetEnforcementPortError>;
    readonly recordRunOutcome: (
      outcome: AttributableRunOutcome,
    ) => Effect.Effect<AttributableRunOutcome, BudgetEnforcementPortError>;
    readonly listRunOutcomes: (
      filter?: ListRunOutcomesFilter,
    ) => Effect.Effect<ReadonlyArray<AttributableRunOutcome>, BudgetEnforcementPortError>;
  }
>()("t3/factory/org/budgets/BudgetEnforcementPort") {}

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import {
  type BudgetBreachReason,
  type BudgetCapSpec,
  type BudgetScopeKind,
  type BudgetUsageView,
  OrgBudgetId,
} from "@t3tools/contracts/factoryOrg";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import {
  BudgetEnforcementPort,
  BudgetEnforcementPortError,
  type BudgetProceedDecision,
  type RecordBudgetUsageDelta,
  type RecordBudgetUsageResult,
  type SetBudgetCapInput,
} from "./BudgetEnforcementPort.ts";
import { raiseOperatorAlertLogged } from "../../notifications/OperatorAlerts.ts";
import { RunOutcomeLedger } from "./RunOutcomeLedger.ts";

const isBudgetError = Schema.is(BudgetEnforcementPortError);

interface ProjectBudgetRow {
  readonly project_id: string;
  readonly budget_id: string;
  readonly scope_id: string;
  readonly max_turns: number | null;
  readonly max_duration_ms: number | null;
  readonly max_cost_usd: number;
  readonly spent_turns: number;
  readonly spent_duration_ms: number;
  readonly spent_cost_usd: number;
  readonly exceeded: number;
  readonly exceeded_reason: BudgetBreachReason | null;
  readonly updated_at_ms: number;
}

interface RequestBudgetRow extends ProjectBudgetRow {
  readonly request_id: string;
}

interface BudgetEventRow {
  readonly event_id: number;
  readonly budget_id: string;
  readonly scope_kind: BudgetScopeKind;
  readonly project_id: string;
  readonly request_id: string | null;
  readonly event_kind: "cap_set" | "usage_recorded" | "budget_cap_reached";
  readonly turns_delta: number;
  readonly duration_ms_delta: number;
  readonly cost_usd_delta: number;
  readonly breach_reason: BudgetBreachReason | null;
  readonly recorded_at_ms: number;
}

export interface BudgetEventRecord {
  readonly eventId: number;
  readonly budgetId: OrgBudgetId;
  readonly scopeKind: BudgetScopeKind;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId | null;
  readonly eventKind: "cap_set" | "usage_recorded" | "budget_cap_reached";
  readonly turnsDelta: number;
  readonly durationMsDelta: number;
  readonly costUsdDelta: number;
  readonly breachReason: BudgetBreachReason | null;
  readonly recordedAtMs: number;
}

export interface BudgetBreachNotification {
  readonly scopeKind: BudgetScopeKind;
  readonly scopeId: string;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId | null;
  readonly breachReason: BudgetBreachReason;
  readonly haltReason: "budget_cap_reached";
  readonly usage: BudgetUsageView;
}

export interface BudgetTrackerOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
  /**
   * Invoked whenever a cap transitions to exceeded. Defaults to alerting the operator; tests
   * pass their own.
   */
  readonly onBudgetBreached?: (notification: BudgetBreachNotification) => Effect.Effect<void>;
}

const breachLimit = (notification: BudgetBreachNotification) => {
  const { cap, spentTurns, spentDurationMs, spentCostUsd } = notification.usage;
  switch (notification.breachReason) {
    case "max_turns":
      return `${spentTurns} of ${cap.maxTurns} turns`;
    case "max_duration_ms":
      return `${Math.round(spentDurationMs / 60_000)} of ${Math.round((cap.maxDurationMs ?? 0) / 60_000)} minutes`;
    case "max_cost_usd":
      return `$${spentCostUsd.toFixed(2)} of $${cap.maxCostUsd.toFixed(2)}`;
  }
};

/** The production hook: a breach goes to the operator through workflow notifications. */
const alertOperatorOfBreach = (notification: BudgetBreachNotification) =>
  raiseOperatorAlertLogged({
    projectId: notification.projectId,
    kind: "budget_breached",
    subject: `${notification.scopeKind} ${notification.scopeId}`,
    reason: `Budget cap reached (${breachLimit(notification)}). Work in this ${notification.scopeKind} is held until someone raises the cap.`,
    requestId: notification.requestId,
    runId: null,
  });

const mapBudgetStoreError =
  (operation: string) =>
  (cause: unknown): BudgetEnforcementPortError =>
    isBudgetError(cause)
      ? cause
      : new BudgetEnforcementPortError({
          reason: "store",
          message: `${operation} failed: ${String(cause)}`,
        });

export const evaluateBudgetBreach = (
  cap: BudgetCapSpec,
  spent: { readonly turns: number; readonly durationMs: number; readonly costUsd: number },
): BudgetBreachReason | null => {
  if (cap.maxTurns !== undefined && spent.turns >= cap.maxTurns) return "max_turns";
  if (cap.maxDurationMs !== undefined && spent.durationMs >= cap.maxDurationMs) {
    return "max_duration_ms";
  }
  if (spent.costUsd >= cap.maxCostUsd) {
    return "max_cost_usd";
  }
  return null;
};

const roundUsd = (value: number): number => Number(value.toFixed(6));

// Older rows allowed one turn at a zero cap. Enforce the cap even before the next write.
function enforceZeroCap<T extends ProjectBudgetRow>(row: T | undefined) {
  return row?.max_cost_usd === 0 && !row.exceeded
    ? { ...row, exceeded: 1, exceeded_reason: "max_cost_usd" as const }
    : row;
}

const projectRowToView = (row: ProjectBudgetRow): BudgetUsageView => ({
  budgetId: OrgBudgetId.make(row.budget_id),
  scopeKind: "project",
  scopeId: TrimmedNonEmptyString.make(row.scope_id),
  projectId: ProjectId.make(row.project_id),
  requestId: null,
  cap: {
    ...(row.max_turns !== null ? { maxTurns: row.max_turns } : {}),
    ...(row.max_duration_ms !== null ? { maxDurationMs: row.max_duration_ms } : {}),
    maxCostUsd: row.max_cost_usd,
  },
  spentTurns: row.spent_turns,
  spentDurationMs: row.spent_duration_ms,
  spentCostUsd: row.spent_cost_usd,
  exceeded: row.exceeded === 1,
  exceededReason: row.exceeded_reason,
  updatedAtMs: row.updated_at_ms,
});

const requestRowToView = (row: RequestBudgetRow): BudgetUsageView => ({
  budgetId: OrgBudgetId.make(row.budget_id),
  scopeKind: "request",
  scopeId: TrimmedNonEmptyString.make(row.scope_id),
  projectId: ProjectId.make(row.project_id),
  requestId: FactoryRequestId.make(row.request_id),
  cap: {
    ...(row.max_turns !== null ? { maxTurns: row.max_turns } : {}),
    ...(row.max_duration_ms !== null ? { maxDurationMs: row.max_duration_ms } : {}),
    maxCostUsd: row.max_cost_usd,
  },
  spentTurns: row.spent_turns,
  spentDurationMs: row.spent_duration_ms,
  spentCostUsd: row.spent_cost_usd,
  exceeded: row.exceeded === 1,
  exceededReason: row.exceeded_reason,
  updatedAtMs: row.updated_at_ms,
});

const isValidUsd = (value: number): boolean =>
  Number.isSafeInteger(Math.round(value * 1e6)) && value >= 0 && roundUsd(value) === value;

const validateCapSpec = (cap: BudgetCapSpec): string | null => {
  if (!isValidUsd(cap.maxCostUsd)) {
    return "cap.maxCostUsd must be a non-negative USD amount with up to six decimal places.";
  }
  if (cap.maxTurns !== undefined && (!Number.isSafeInteger(cap.maxTurns) || cap.maxTurns < 1)) {
    return "cap.maxTurns must be a positive integer.";
  }
  if (
    cap.maxDurationMs !== undefined &&
    (!Number.isSafeInteger(cap.maxDurationMs) || cap.maxDurationMs < 1)
  ) {
    return "cap.maxDurationMs must be a positive integer.";
  }
  return null;
};

/**
 * E-7 SQLite-backed per-request & per-project budget tracker implementing `BudgetEnforcementPort`.
 * Enforces hard caps on turns, duration, and USD cost; halts execution cleanly with
 * `budget_cap_reached` when breached; and delegates immutable attributable run outcomes to
 * `RunOutcomeLedger` for Milestone F.
 */
export class BudgetTracker extends Context.Service<
  BudgetTracker,
  BudgetEnforcementPort["Service"] & {
    readonly assertCanProceedOrFail: (input: {
      readonly projectId?: ProjectId | null;
      readonly requestId: FactoryRequestId;
    }) => Effect.Effect<void, BudgetEnforcementPortError>;
    readonly listBudgetEvents: (input: {
      readonly projectId: ProjectId;
      readonly requestId?: FactoryRequestId;
    }) => Effect.Effect<ReadonlyArray<BudgetEventRecord>, BudgetEnforcementPortError>;
  }
>()("t3/factory/org/budgets/BudgetTracker") {}

const make = Effect.fn("BudgetTracker.make")(function* (options: BudgetTrackerOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const outcomeLedger = yield* RunOutcomeLedger;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveRequestProject = Effect.fn("BudgetTracker.resolveRequestProject")(function* (
    requestId: FactoryRequestId,
  ) {
    const rolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(rolesOpt)) {
      const bound = yield* rolesOpt.value
        .getProjectForRequest(requestId)
        .pipe(Effect.mapError(mapBudgetStoreError("Resolve request project via ProjectRolePort")));
      if (Option.isSome(bound)) return bound;
    }

    const [hasMapTable] = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_request_project_map'
    `.pipe(Effect.mapError(mapBudgetStoreError("Check factory_request_project_map table")));
    if (hasMapTable !== undefined) {
      const [row] = yield* sql<{ readonly project_id: string }>`
        SELECT project_id FROM factory_request_project_map WHERE request_id = ${requestId} LIMIT 1
      `.pipe(Effect.mapError(mapBudgetStoreError("Lookup factory_request_project_map")));
      if (row !== undefined) {
        return Option.some(ProjectId.make(row.project_id));
      }
    }

    return Option.none<ProjectId>();
  });

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const loadProjectBudget = (projectId: ProjectId) =>
    sql<ProjectBudgetRow>`
      SELECT project_id, budget_id, scope_id, max_turns, max_duration_ms, max_cost_usd,
             spent_turns, spent_duration_ms, spent_cost_usd, exceeded, exceeded_reason, updated_at_ms
      FROM factory_org_project_budgets
      WHERE project_id = ${projectId}
      LIMIT 1
    `.pipe(
      Effect.map(([row]) => enforceZeroCap(row)),
      Effect.mapError(mapBudgetStoreError("Load project budget")),
    );

  const loadRequestBudget = (requestId: FactoryRequestId) =>
    sql<RequestBudgetRow>`
      SELECT request_id, project_id, budget_id, scope_id, max_turns, max_duration_ms, max_cost_usd,
             spent_turns, spent_duration_ms, spent_cost_usd, exceeded, exceeded_reason, updated_at_ms
      FROM factory_org_request_budgets
      WHERE request_id = ${requestId}
      LIMIT 1
    `.pipe(
      Effect.map(([row]) => enforceZeroCap(row)),
      Effect.mapError(mapBudgetStoreError("Load request budget")),
    );

  const insertBudgetEvent = (input: {
    readonly budgetId: OrgBudgetId;
    readonly scopeKind: BudgetScopeKind;
    readonly projectId: ProjectId;
    readonly requestId: FactoryRequestId | null;
    readonly eventKind: "cap_set" | "usage_recorded" | "budget_cap_reached";
    readonly turnsDelta: number;
    readonly durationMsDelta: number;
    readonly costUsdDelta: number;
    readonly breachReason: BudgetBreachReason | null;
    readonly recordedAtMs: number;
  }) => sql`
    INSERT INTO factory_org_budget_events (
      budget_id, scope_kind, project_id, request_id, event_kind,
      turns_delta, duration_ms_delta, cost_usd_delta, breach_reason, recorded_at_ms
    ) VALUES (
      ${input.budgetId}, ${input.scopeKind}, ${input.projectId}, ${input.requestId},
      ${input.eventKind}, ${input.turnsDelta}, ${input.durationMsDelta}, ${input.costUsdDelta},
      ${input.breachReason}, ${input.recordedAtMs}
    )
  `;

  const notifyBreach = Effect.fn("BudgetTracker.notifyBreach")(function* (
    notification: BudgetBreachNotification,
  ) {
    const hook =
      options.onBudgetBreached ??
      ((breach: BudgetBreachNotification) =>
        alertOperatorOfBreach(breach).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
    yield* hook(notification).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Budget breach notification failed", {
          projectId: notification.projectId,
          scopeKind: notification.scopeKind,
          scopeId: notification.scopeId,
          cause,
        }),
      ),
    );
  });

  const resolveBudgetProject = Effect.fn("BudgetTracker.resolveBudgetProject")(function* (
    requestId: FactoryRequestId,
    projectId: ProjectId | null | undefined,
    request: RequestBudgetRow | undefined,
  ) {
    const bound = Option.getOrNull(yield* resolveRequestProject(requestId));
    const effective = bound ?? projectId ?? (request ? ProjectId.make(request.project_id) : null);
    if (
      (projectId != null && projectId !== effective) ||
      (request && request.project_id !== effective)
    ) {
      return yield* new BudgetEnforcementPortError({
        reason: "invalid_input",
        message: "Request and budget project do not match.",
      });
    }
    return effective;
  });

  const checkCanProceed: BudgetEnforcementPort["Service"]["checkCanProceed"] = Effect.fn(
    "BudgetTracker.checkCanProceed",
  )(function* ({ projectId, requestId }) {
    const reqRow = yield* loadRequestBudget(requestId);
    const effectiveProjectId = yield* resolveBudgetProject(requestId, projectId, reqRow);
    if (reqRow !== undefined && reqRow.exceeded === 1 && reqRow.exceeded_reason !== null) {
      const usage = requestRowToView(reqRow);
      return {
        allowed: false,
        scopeKind: "request",
        scopeId: usage.scopeId,
        reason: reqRow.exceeded_reason,
        message: `Request ${requestId} exceeded budget cap (${reqRow.exceeded_reason}) [budget_cap_reached].`,
        usage,
      } satisfies BudgetProceedDecision;
    }

    if (effectiveProjectId !== null) {
      const projRow = yield* loadProjectBudget(effectiveProjectId);
      if (projRow !== undefined && projRow.exceeded === 1 && projRow.exceeded_reason !== null) {
        const usage = projectRowToView(projRow);
        return {
          allowed: false,
          scopeKind: "project",
          scopeId: usage.scopeId,
          reason: projRow.exceeded_reason,
          message: `Project ${effectiveProjectId} exceeded budget cap (${projRow.exceeded_reason}) [budget_cap_reached].`,
          usage,
        } satisfies BudgetProceedDecision;
      }
    }

    return { allowed: true } satisfies BudgetProceedDecision;
  });

  const assertCanProceedOrFail: BudgetTracker["Service"]["assertCanProceedOrFail"] = Effect.fn(
    "BudgetTracker.assertCanProceedOrFail",
  )(function* (input) {
    const decision = yield* checkCanProceed(input);
    if (!decision.allowed) {
      return yield* new BudgetEnforcementPortError({
        reason: "budget_cap_reached",
        message: decision.message,
      });
    }
  });

  const setBudgetCap: BudgetEnforcementPort["Service"]["setBudgetCap"] = Effect.fn(
    "BudgetTracker.setBudgetCap",
  )(function* (input: SetBudgetCapInput) {
    const capError = validateCapSpec(input.cap);
    if (capError !== null) {
      return yield* new BudgetEnforcementPortError({
        reason: "invalid_input",
        message: capError,
      });
    }
    const scopeId = input.scopeId.trim();
    if (
      scopeId !== (input.scopeKind === "project" ? input.projectId : input.requestId) ||
      (input.scopeKind === "project" && input.requestId !== undefined)
    ) {
      return yield* new BudgetEnforcementPortError({
        reason: "invalid_input",
        message: "Budget scope must match the selected project or request.",
      });
    }
    const nowMs = yield* currentTimeMs(input.nowMs);
    let newlyBreached: BudgetBreachNotification | null = null;

    const view = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (input.scopeKind === "project") {
            const existingRows = yield* sql<ProjectBudgetRow>`
              SELECT project_id, budget_id, scope_id, max_turns, max_duration_ms, max_cost_usd,
                     spent_turns, spent_duration_ms, spent_cost_usd, exceeded, exceeded_reason, updated_at_ms
              FROM factory_org_project_budgets
              WHERE project_id = ${input.projectId}
              LIMIT 1
            `;
            const existing = existingRows[0];
            const budgetId =
              existing !== undefined
                ? OrgBudgetId.make(existing.budget_id)
                : OrgBudgetId.make(`budget:project:${input.projectId}`);
            let spentTurns = existing?.spent_turns ?? 0;
            let spentDurationMs = existing?.spent_duration_ms ?? 0;
            let spentCostUsd = existing?.spent_cost_usd ?? 0;
            if (existing === undefined) {
              // S3-06: Fold any pre-cap usage accumulated in factory_org_budget_events into the new cap row.
              const [priorSum] = yield* sql<{
                readonly turns: number | null;
                readonly duration_ms: number | null;
                readonly cost_usd: number | null;
              }>`
                SELECT
                  COALESCE(SUM(turns_delta), 0) AS turns,
                  COALESCE(SUM(duration_ms_delta), 0) AS duration_ms,
                  COALESCE(SUM(cost_usd_delta), 0) AS cost_usd
                FROM factory_org_budget_events
                WHERE scope_kind = 'project'
                  AND project_id = ${input.projectId}
                  AND event_kind = 'usage_recorded'
              `;
              spentTurns = priorSum?.turns ?? 0;
              spentDurationMs = priorSum?.duration_ms ?? 0;
              spentCostUsd = roundUsd(priorSum?.cost_usd ?? 0);
            }
            const breach = evaluateBudgetBreach(input.cap, {
              turns: spentTurns,
              durationMs: spentDurationMs,
              costUsd: spentCostUsd,
            });
            const exceeded = breach !== null ? 1 : 0;

            yield* sql`
              INSERT INTO factory_org_project_budgets (
                project_id, budget_id, scope_id, max_turns, max_duration_ms, max_cost_usd,
                spent_turns, spent_duration_ms, spent_cost_usd, exceeded, exceeded_reason, updated_at_ms
              ) VALUES (
                ${input.projectId}, ${budgetId}, ${scopeId}, ${input.cap.maxTurns ?? null},
                ${input.cap.maxDurationMs ?? null}, ${input.cap.maxCostUsd},
                ${spentTurns}, ${spentDurationMs}, ${spentCostUsd}, ${exceeded}, ${breach}, ${nowMs}
              )
              ON CONFLICT (project_id) DO UPDATE SET
                scope_id = excluded.scope_id,
                max_turns = excluded.max_turns,
                max_duration_ms = excluded.max_duration_ms,
                max_cost_usd = excluded.max_cost_usd,
                exceeded = excluded.exceeded,
                exceeded_reason = excluded.exceeded_reason,
                updated_at_ms = excluded.updated_at_ms
            `;

            yield* insertBudgetEvent({
              budgetId,
              scopeKind: "project",
              projectId: input.projectId,
              requestId: null,
              eventKind: "cap_set",
              turnsDelta: 0,
              durationMsDelta: 0,
              costUsdDelta: 0,
              breachReason: breach,
              recordedAtMs: nowMs,
            });

            const nextView: BudgetUsageView = {
              budgetId,
              scopeKind: "project",
              scopeId: TrimmedNonEmptyString.make(scopeId),
              projectId: input.projectId,
              requestId: null,
              cap: input.cap,
              spentTurns,
              spentDurationMs,
              spentCostUsd,
              exceeded: breach !== null,
              exceededReason: breach,
              updatedAtMs: nowMs,
            };

            if (breach !== null && existing?.exceeded !== 1) {
              yield* insertBudgetEvent({
                budgetId,
                scopeKind: "project",
                projectId: input.projectId,
                requestId: null,
                eventKind: "budget_cap_reached",
                turnsDelta: 0,
                durationMsDelta: 0,
                costUsdDelta: 0,
                breachReason: breach,
                recordedAtMs: nowMs,
              });
              newlyBreached = {
                scopeKind: "project",
                scopeId,
                projectId: input.projectId,
                requestId: null,
                breachReason: breach,
                haltReason: "budget_cap_reached",
                usage: nextView,
              };
            }
            return nextView;
          }

          const requestId = input.requestId!;
          // S3-19: Verify request belongs to input.projectId when request->project binding exists, preventing cross-project pre-binding.
          const boundProjectOpt = yield* resolveRequestProject(requestId);
          if (Option.isSome(boundProjectOpt) && boundProjectOpt.value !== input.projectId) {
            return yield* new BudgetEnforcementPortError({
              reason: "invalid_input",
              message: `Request ${requestId} belongs to project ${boundProjectOpt.value}, not ${input.projectId}.`,
            });
          }

          const existingRows = yield* sql<RequestBudgetRow>`
            SELECT request_id, project_id, budget_id, scope_id, max_turns, max_duration_ms, max_cost_usd,
                   spent_turns, spent_duration_ms, spent_cost_usd, exceeded, exceeded_reason, updated_at_ms
            FROM factory_org_request_budgets
            WHERE request_id = ${requestId}
            LIMIT 1
          `;
          const existing = existingRows[0];
          if (existing !== undefined && existing.project_id !== input.projectId) {
            return yield* new BudgetEnforcementPortError({
              reason: "invalid_input",
              message: `Request ${requestId} is already bound to project ${existing.project_id}, not ${input.projectId}.`,
            });
          }

          const budgetId =
            existing !== undefined
              ? OrgBudgetId.make(existing.budget_id)
              : OrgBudgetId.make(`budget:request:${requestId}`);
          let spentTurns = existing?.spent_turns ?? 0;
          let spentDurationMs = existing?.spent_duration_ms ?? 0;
          let spentCostUsd = existing?.spent_cost_usd ?? 0;
          if (existing === undefined) {
            // S3-06: Fold any pre-cap usage accumulated in factory_org_budget_events into the new request cap row.
            const [priorSum] = yield* sql<{
              readonly turns: number | null;
              readonly duration_ms: number | null;
              readonly cost_usd: number | null;
            }>`
              SELECT
                COALESCE(SUM(turns_delta), 0) AS turns,
                COALESCE(SUM(duration_ms_delta), 0) AS duration_ms,
                COALESCE(SUM(cost_usd_delta), 0) AS cost_usd
              FROM factory_org_budget_events
              WHERE scope_kind = 'request'
                AND project_id = ${input.projectId}
                AND request_id = ${requestId}
                AND event_kind = 'usage_recorded'
            `;
            spentTurns = priorSum?.turns ?? 0;
            spentDurationMs = priorSum?.duration_ms ?? 0;
            spentCostUsd = roundUsd(priorSum?.cost_usd ?? 0);
          }
          const breach = evaluateBudgetBreach(input.cap, {
            turns: spentTurns,
            durationMs: spentDurationMs,
            costUsd: spentCostUsd,
          });
          const exceeded = breach !== null ? 1 : 0;

          yield* sql`
            INSERT INTO factory_org_request_budgets (
              request_id, budget_id, project_id, scope_id, max_turns, max_duration_ms, max_cost_usd,
              spent_turns, spent_duration_ms, spent_cost_usd, exceeded, exceeded_reason, updated_at_ms
            ) VALUES (
              ${requestId}, ${budgetId}, ${input.projectId}, ${scopeId}, ${input.cap.maxTurns ?? null},
              ${input.cap.maxDurationMs ?? null}, ${input.cap.maxCostUsd},
              ${spentTurns}, ${spentDurationMs}, ${spentCostUsd}, ${exceeded}, ${breach}, ${nowMs}
            )
            ON CONFLICT (request_id) DO UPDATE SET
              scope_id = excluded.scope_id,
              max_turns = excluded.max_turns,
              max_duration_ms = excluded.max_duration_ms,
              max_cost_usd = excluded.max_cost_usd,
              exceeded = excluded.exceeded,
              exceeded_reason = excluded.exceeded_reason,
              updated_at_ms = excluded.updated_at_ms
          `;

          yield* insertBudgetEvent({
            budgetId,
            scopeKind: "request",
            projectId: input.projectId,
            requestId,
            eventKind: "cap_set",
            turnsDelta: 0,
            durationMsDelta: 0,
            costUsdDelta: 0,
            breachReason: breach,
            recordedAtMs: nowMs,
          });

          const nextView: BudgetUsageView = {
            budgetId,
            scopeKind: "request",
            scopeId: TrimmedNonEmptyString.make(scopeId),
            projectId: input.projectId,
            requestId,
            cap: input.cap,
            spentTurns,
            spentDurationMs,
            spentCostUsd,
            exceeded: breach !== null,
            exceededReason: breach,
            updatedAtMs: nowMs,
          };

          if (breach !== null && existing?.exceeded !== 1) {
            yield* insertBudgetEvent({
              budgetId,
              scopeKind: "request",
              projectId: input.projectId,
              requestId,
              eventKind: "budget_cap_reached",
              turnsDelta: 0,
              durationMsDelta: 0,
              costUsdDelta: 0,
              breachReason: breach,
              recordedAtMs: nowMs,
            });
            newlyBreached = {
              scopeKind: "request",
              scopeId,
              projectId: input.projectId,
              requestId,
              breachReason: breach,
              haltReason: "budget_cap_reached",
              usage: nextView,
            };
          }
          return nextView;
        }),
      )
      .pipe(Effect.mapError(mapBudgetStoreError("Set budget cap")));

    if (newlyBreached !== null) {
      yield* notifyBreach(newlyBreached);
    }

    return view;
  });

  const getBudgetUsage: BudgetEnforcementPort["Service"]["getBudgetUsage"] = Effect.fn(
    "BudgetTracker.getBudgetUsage",
  )(function* ({ projectId, requestId }) {
    const projRow = yield* loadProjectBudget(projectId);
    const reqRow = requestId !== undefined ? yield* loadRequestBudget(requestId) : undefined;
    const scopedReqRow = reqRow !== undefined && reqRow.project_id === projectId ? reqRow : null;

    return {
      projectBudget: projRow !== undefined ? projectRowToView(projRow) : null,
      requestBudget: scopedReqRow !== null ? requestRowToView(scopedReqRow) : null,
    };
  });

  const recordUsage: BudgetEnforcementPort["Service"]["recordUsage"] = Effect.fn(
    "BudgetTracker.recordUsage",
  )(function* (delta: RecordBudgetUsageDelta) {
    const turnsDelta = delta.turnsDelta ?? 0;
    const durationMsDelta = delta.durationMsDelta ?? 0;
    const costUsdDelta = delta.costUsdDelta ?? 0;

    if (
      !Number.isSafeInteger(turnsDelta) ||
      turnsDelta < 0 ||
      !Number.isSafeInteger(durationMsDelta) ||
      durationMsDelta < 0 ||
      !isValidUsd(costUsdDelta)
    ) {
      return yield* new BudgetEnforcementPortError({
        reason: "invalid_input",
        message:
          "Usage requires non-negative integer turns and milliseconds and non-negative USD with up to six decimal places.",
      });
    }

    const nowMs = yield* currentTimeMs(delta.nowMs);
    const notifications: Array<BudgetBreachNotification> = [];

    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          let nextProjectBudget: BudgetUsageView | null = null;
          let nextRequestBudget: BudgetUsageView | null = null;

          const req = yield* loadRequestBudget(delta.requestId);
          yield* resolveBudgetProject(delta.requestId, delta.projectId, req);
          const projRows = yield* sql<ProjectBudgetRow>`
            SELECT project_id, budget_id, scope_id, max_turns, max_duration_ms, max_cost_usd,
                   spent_turns, spent_duration_ms, spent_cost_usd, exceeded, exceeded_reason, updated_at_ms
            FROM factory_org_project_budgets
            WHERE project_id = ${delta.projectId}
            LIMIT 1
          `;
          const proj = projRows[0];
          if (proj !== undefined) {
            const spentTurns = proj.spent_turns + turnsDelta;
            const spentDurationMs = proj.spent_duration_ms + durationMsDelta;
            const spentCostUsd = roundUsd(proj.spent_cost_usd + costUsdDelta);
            const cap: BudgetCapSpec = {
              ...(proj.max_turns !== null ? { maxTurns: proj.max_turns } : {}),
              ...(proj.max_duration_ms !== null ? { maxDurationMs: proj.max_duration_ms } : {}),
              maxCostUsd: proj.max_cost_usd,
            };
            const breach = evaluateBudgetBreach(cap, {
              turns: spentTurns,
              durationMs: spentDurationMs,
              costUsd: spentCostUsd,
            });
            const exceeded = breach !== null ? 1 : 0;

            yield* sql`
              UPDATE factory_org_project_budgets
              SET spent_turns = ${spentTurns},
                  spent_duration_ms = ${spentDurationMs},
                  spent_cost_usd = ${spentCostUsd},
                  exceeded = ${exceeded},
                  exceeded_reason = ${breach},
                  updated_at_ms = ${nowMs}
              WHERE project_id = ${delta.projectId}
            `;

            const budgetId = OrgBudgetId.make(proj.budget_id);
            yield* insertBudgetEvent({
              budgetId,
              scopeKind: "project",
              projectId: delta.projectId,
              requestId: delta.requestId,
              eventKind: "usage_recorded",
              turnsDelta,
              durationMsDelta,
              costUsdDelta,
              breachReason: breach,
              recordedAtMs: nowMs,
            });

            nextProjectBudget = projectRowToView({
              ...proj,
              spent_turns: spentTurns,
              spent_duration_ms: spentDurationMs,
              spent_cost_usd: spentCostUsd,
              exceeded,
              exceeded_reason: breach,
              updated_at_ms: nowMs,
            });

            if (breach !== null && proj.exceeded !== 1) {
              yield* insertBudgetEvent({
                budgetId,
                scopeKind: "project",
                projectId: delta.projectId,
                requestId: delta.requestId,
                eventKind: "budget_cap_reached",
                turnsDelta: 0,
                durationMsDelta: 0,
                costUsdDelta: 0,
                breachReason: breach,
                recordedAtMs: nowMs,
              });
              notifications.push({
                scopeKind: "project",
                scopeId: proj.scope_id,
                projectId: delta.projectId,
                requestId: delta.requestId,
                breachReason: breach,
                haltReason: "budget_cap_reached",
                usage: nextProjectBudget,
              });
            }
          } else {
            // S3-06: Always persist project usage into the durable ledger even before a cap row exists!
            yield* insertBudgetEvent({
              budgetId: OrgBudgetId.make(`budget:project:${delta.projectId}`),
              scopeKind: "project",
              projectId: delta.projectId,
              requestId: delta.requestId,
              eventKind: "usage_recorded",
              turnsDelta,
              durationMsDelta,
              costUsdDelta,
              breachReason: null,
              recordedAtMs: nowMs,
            });
          }

          if (req !== undefined) {
            const spentTurns = req.spent_turns + turnsDelta;
            const spentDurationMs = req.spent_duration_ms + durationMsDelta;
            const spentCostUsd = roundUsd(req.spent_cost_usd + costUsdDelta);
            const cap: BudgetCapSpec = {
              ...(req.max_turns !== null ? { maxTurns: req.max_turns } : {}),
              ...(req.max_duration_ms !== null ? { maxDurationMs: req.max_duration_ms } : {}),
              maxCostUsd: req.max_cost_usd,
            };
            const breach = evaluateBudgetBreach(cap, {
              turns: spentTurns,
              durationMs: spentDurationMs,
              costUsd: spentCostUsd,
            });
            const exceeded = breach !== null ? 1 : 0;

            yield* sql`
              UPDATE factory_org_request_budgets
              SET spent_turns = ${spentTurns},
                  spent_duration_ms = ${spentDurationMs},
                  spent_cost_usd = ${spentCostUsd},
                  exceeded = ${exceeded},
                  exceeded_reason = ${breach},
                  updated_at_ms = ${nowMs}
              WHERE request_id = ${delta.requestId}
            `;

            const budgetId = OrgBudgetId.make(req.budget_id);
            yield* insertBudgetEvent({
              budgetId,
              scopeKind: "request",
              projectId: delta.projectId,
              requestId: delta.requestId,
              eventKind: "usage_recorded",
              turnsDelta,
              durationMsDelta,
              costUsdDelta,
              breachReason: breach,
              recordedAtMs: nowMs,
            });

            nextRequestBudget = requestRowToView({
              ...req,
              spent_turns: spentTurns,
              spent_duration_ms: spentDurationMs,
              spent_cost_usd: spentCostUsd,
              exceeded,
              exceeded_reason: breach,
              updated_at_ms: nowMs,
            });

            if (breach !== null && req.exceeded !== 1) {
              yield* insertBudgetEvent({
                budgetId,
                scopeKind: "request",
                projectId: delta.projectId,
                requestId: delta.requestId,
                eventKind: "budget_cap_reached",
                turnsDelta: 0,
                durationMsDelta: 0,
                costUsdDelta: 0,
                breachReason: breach,
                recordedAtMs: nowMs,
              });
              notifications.push({
                scopeKind: "request",
                scopeId: req.scope_id,
                projectId: delta.projectId,
                requestId: delta.requestId,
                breachReason: breach,
                haltReason: "budget_cap_reached",
                usage: nextRequestBudget,
              });
            }
          } else {
            // S3-06: Always persist request usage into the durable ledger even before a cap row exists!
            yield* insertBudgetEvent({
              budgetId: OrgBudgetId.make(`budget:request:${delta.requestId}`),
              scopeKind: "request",
              projectId: delta.projectId,
              requestId: delta.requestId,
              eventKind: "usage_recorded",
              turnsDelta,
              durationMsDelta,
              costUsdDelta,
              breachReason: null,
              recordedAtMs: nowMs,
            });
          }

          const breachReason =
            nextRequestBudget?.exceededReason ?? nextProjectBudget?.exceededReason ?? null;

          return {
            projectBudget: nextProjectBudget,
            requestBudget: nextRequestBudget,
            breached: breachReason !== null,
            breachReason,
          } satisfies RecordBudgetUsageResult;
        }),
      )
      .pipe(Effect.mapError(mapBudgetStoreError("Record budget usage")));

    for (const notification of notifications) {
      yield* notifyBreach(notification);
    }

    return result;
  });

  const listBudgetEvents: BudgetTracker["Service"]["listBudgetEvents"] = Effect.fn(
    "BudgetTracker.listBudgetEvents",
  )(function* ({ projectId, requestId }) {
    const rows =
      requestId !== undefined
        ? yield* sql<BudgetEventRow>`
            SELECT event_id, budget_id, scope_kind, project_id, request_id, event_kind,
                   turns_delta, duration_ms_delta, cost_usd_delta, breach_reason, recorded_at_ms
            FROM factory_org_budget_events
            WHERE project_id = ${projectId} AND request_id = ${requestId}
            ORDER BY event_id ASC
          `.pipe(Effect.mapError(mapBudgetStoreError("List request budget events")))
        : yield* sql<BudgetEventRow>`
            SELECT event_id, budget_id, scope_kind, project_id, request_id, event_kind,
                   turns_delta, duration_ms_delta, cost_usd_delta, breach_reason, recorded_at_ms
            FROM factory_org_budget_events
            WHERE project_id = ${projectId}
            ORDER BY event_id ASC
          `.pipe(Effect.mapError(mapBudgetStoreError("List project budget events")));

    return rows.map((row) => ({
      eventId: row.event_id,
      budgetId: OrgBudgetId.make(row.budget_id),
      scopeKind: row.scope_kind,
      projectId: ProjectId.make(row.project_id),
      requestId: row.request_id === null ? null : FactoryRequestId.make(row.request_id),
      eventKind: row.event_kind,
      turnsDelta: row.turns_delta,
      durationMsDelta: row.duration_ms_delta,
      costUsdDelta: row.cost_usd_delta,
      breachReason: row.breach_reason,
      recordedAtMs: row.recorded_at_ms,
    }));
  });

  return BudgetTracker.of({
    checkCanProceed,
    assertCanProceedOrFail,
    setBudgetCap,
    getBudgetUsage,
    recordUsage,
    recordRunOutcome: outcomeLedger.recordRunOutcome,
    listRunOutcomes: outcomeLedger.listRunOutcomes,
    listBudgetEvents,
  });
});

export const layerWith = (
  options?: BudgetTrackerOptions,
): Layer.Layer<
  BudgetTracker | BudgetEnforcementPort,
  never,
  SqlClient.SqlClient | RunOutcomeLedger
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const tracker = yield* make(options);
      const port = BudgetEnforcementPort.of({
        checkCanProceed: tracker.checkCanProceed,
        setBudgetCap: tracker.setBudgetCap,
        getBudgetUsage: tracker.getBudgetUsage,
        recordUsage: tracker.recordUsage,
        recordRunOutcome: tracker.recordRunOutcome,
        listRunOutcomes: tracker.listRunOutcomes,
      });
      return Context.make(BudgetTracker, tracker).pipe(Context.add(BudgetEnforcementPort, port));
    }),
  );

export const layer: Layer.Layer<
  BudgetTracker | BudgetEnforcementPort,
  never,
  SqlClient.SqlClient | RunOutcomeLedger
> = layerWith();

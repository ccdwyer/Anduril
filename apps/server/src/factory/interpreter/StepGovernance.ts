import { type ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntentRevision,
  FactoryRequestId,
  type FactoryRunId,
  FactoryStepId,
} from "@t3tools/contracts/factory";
import {
  FactoryAuthoringError,
  type StepBudgetSpec,
  type WorkflowApprovalGateNode,
  type WorkflowGraphNode,
  type WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { SlotPoolKind, WorkerCapability, WorkerOs } from "@t3tools/contracts/factoryFleet";
import { FactoryAgentRole, type ProviderFamily } from "@t3tools/contracts/factoryProviders";
import {
  SteeringAuthorId,
  type SteeringDecisionBinding,
  type SteeringDecisionCard,
  SteeringDecisionId,
} from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { approvalProject, hasGateRole, meetsGateRole } from "../roles/GatePolicy.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import { chatRunDenial } from "../intake/ChatExecutionAccess.ts";
import { HarnessCapabilityPolicyPort } from "../providers/HarnessCapabilityPolicyPort.ts";
import { ExecutionLedgerStore, isExecutionStopped } from "../execution/ExecutionLedgerStore.ts";
import { matchesDecisionReceipt, SteeringDecisions } from "../steering/SteeringDecisions.ts";

const isFactoryAgentRole = Schema.is(FactoryAgentRole);

export interface WorkerCapabilityProfile {
  readonly capabilities: ReadonlyArray<WorkerCapability>;
  readonly pool?: SlotPoolKind;
  /** Optional Milestone E harness context checked when `HarnessCapabilityPolicyPort` is active. */
  readonly os?: WorkerOs;
  readonly harnessFamily?: ProviderFamily;
  readonly harnessName?: string;
}

export type CapabilityCheckResult =
  | { readonly eligible: true }
  | {
      readonly eligible: false;
      readonly nodeId: WorkflowNodeId;
      readonly missingCapabilities: ReadonlyArray<WorkerCapability>;
      readonly requiredPool: SlotPoolKind | null;
      readonly actualPool: SlotPoolKind | null;
      readonly reason: string;
    };

export type BudgetExceededMetric = "max_turns" | "max_duration_ms" | "max_cost_usd";

export interface StepBudgetUsage {
  readonly turnsUsed: number;
  readonly durationMsUsed: number;
  readonly costUsdUsed: number;
}

/** Explicit event & trace emitted when a node exceeds its configured `StepBudgetSpec` (`D-6`). */
export interface StepBudgetExceededEvent {
  readonly type: "step_budget_exceeded";
  readonly runId: FactoryRunId;
  readonly nodeId: WorkflowNodeId;
  readonly exceededMetric: BudgetExceededMetric;
  readonly limit: number;
  readonly observed: number;
  readonly budget: StepBudgetSpec;
  readonly usage: StepBudgetUsage;
  readonly trace: string;
  readonly occurredAtMs: number;
}

export interface RecordStepUsageInput {
  readonly runId: FactoryRunId;
  readonly nodeId: WorkflowNodeId;
  readonly budget: StepBudgetSpec;
  readonly turnsDelta: number;
  readonly durationMsDelta: number;
  readonly costUsdDelta: number;
  readonly nodeCompletion?: boolean;
  readonly nowMs?: number;
}

export type StepBudgetCheckOutcome =
  | {
      readonly status: "within_budget";
      readonly usage: StepBudgetUsage;
    }
  | {
      readonly status: "budget_exceeded";
      readonly usage: StepBudgetUsage;
      readonly event: StepBudgetExceededEvent;
    };

export interface StepBudgetSnapshot {
  readonly runId: FactoryRunId;
  readonly nodeId: WorkflowNodeId;
  readonly budget: StepBudgetSpec;
  readonly usage: StepBudgetUsage;
  readonly exceededReason: BudgetExceededMetric | null;
  readonly exceededEvent: StepBudgetExceededEvent | null;
  readonly updatedAtMs: number;
}

export interface OpenApprovalGateInput {
  readonly runId: FactoryRunId;
  readonly runInput?: Schema.Json;
  readonly projectId: ProjectId;
  readonly node: WorkflowApprovalGateNode;
  readonly requestId?: FactoryRequestId;
  readonly sourceThreadId?: ThreadId;
  readonly owner?: SteeringAuthorId;
  readonly binding?: SteeringDecisionBinding;
}

export interface ApprovalGateOpenResult {
  readonly decisionId: SteeringDecisionId;
  readonly duplicate: boolean;
  readonly card: SteeringDecisionCard;
}

export type ApprovalGateStatus =
  | {
      readonly status: "waiting_approval";
      readonly decisionId: SteeringDecisionId;
      readonly gateId: string;
      readonly requiredRole: WorkflowApprovalGateNode["approvalGate"]["requiredRole"];
    }
  | {
      readonly status: "approved";
      readonly decisionId: SteeringDecisionId;
      readonly actor: SteeringAuthorId;
      readonly rationale: string;
    }
  | {
      readonly status: "rejected";
      readonly decisionId: SteeringDecisionId;
      readonly actor: SteeringAuthorId;
      readonly rationale: string;
    }
  | {
      readonly status: "stale_approval";
      readonly decisionId: SteeringDecisionId;
      readonly reason: string;
    };

/**
 * D-6 service: enforces per-step required worker capabilities, enforces `StepBudgetSpec` limits
 * (emitting explicit `step_budget_exceeded` events & traces persisted in
 * `factory_interpreter_step_budgets`), and opens/evaluates B1 typed `SteeringDecisionCard`s at
 * `approval_gate` nodes so progression blocks until an authorized decision is recorded.
 */
export class StepGovernance extends Context.Service<
  StepGovernance,
  {
    readonly checkCapabilities: (
      node: WorkflowGraphNode,
      worker: WorkerCapabilityProfile,
    ) => Effect.Effect<CapabilityCheckResult>;
    readonly recordAndCheckBudget: (
      input: RecordStepUsageInput,
    ) => Effect.Effect<StepBudgetCheckOutcome, FactoryAuthoringError>;
    readonly getStepBudget: (
      runId: FactoryRunId,
      nodeId: WorkflowNodeId,
    ) => Effect.Effect<Option.Option<StepBudgetSnapshot>, FactoryAuthoringError>;
    readonly listBudgetExceededEvents: (
      runId: FactoryRunId,
    ) => Effect.Effect<ReadonlyArray<StepBudgetExceededEvent>, FactoryAuthoringError>;
    readonly openApprovalGate: (
      input: OpenApprovalGateInput,
    ) => Effect.Effect<ApprovalGateOpenResult, FactoryAuthoringError>;
    readonly checkApprovalGate: (input: {
      readonly decisionId: SteeringDecisionId;
      readonly node: WorkflowApprovalGateNode;
    }) => Effect.Effect<ApprovalGateStatus, FactoryAuthoringError>;
  }
>()("t3/factory/interpreter/StepGovernance") {}

interface BudgetRow {
  readonly run_id: string;
  readonly node_id: string;
  readonly max_turns: number;
  readonly max_duration_ms: number;
  readonly max_cost_usd: number;
  readonly turns_used: number;
  readonly duration_ms_used: number;
  readonly cost_usd_used: number;
  readonly exceeded_reason: BudgetExceededMetric | null;
  readonly exceeded_event_json: string | null;
  readonly updated_at_ms: number;
}

const storeError = (message: string, cause: unknown): FactoryAuthoringError =>
  new FactoryAuthoringError({
    reason: "store",
    message: `${message}: ${String(cause)}`,
  });

const jsonUnknownCodec = Schema.fromJsonString(Schema.Unknown);
const encodeJsonUnknown = Schema.encodeSync(jsonUnknownCodec);
const decodeJsonUnknown = Schema.decodeUnknownSync(jsonUnknownCodec);

export const approvalGateDecisionId = (
  runId: FactoryRunId,
  nodeId: WorkflowNodeId,
  gateId: string,
): SteeringDecisionId => SteeringDecisionId.make(`gate:${runId}:${nodeId}:${gateId}`);

const evaluateBudgetBreach = (
  budget: StepBudgetSpec,
  usage: StepBudgetUsage,
): {
  readonly metric: BudgetExceededMetric;
  readonly limit: number;
  readonly observed: number;
} | null => {
  if (usage.turnsUsed > budget.maxTurns) {
    return { metric: "max_turns", limit: budget.maxTurns, observed: usage.turnsUsed };
  }
  if (usage.durationMsUsed > budget.maxDurationMs) {
    return {
      metric: "max_duration_ms",
      limit: budget.maxDurationMs,
      observed: usage.durationMsUsed,
    };
  }
  if (usage.costUsdUsed > budget.maxCostUsd) {
    return { metric: "max_cost_usd", limit: budget.maxCostUsd, observed: usage.costUsdUsed };
  }
  return null;
};

const makeStepGovernance = Effect.gen(function* () {
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const decisionsOpt = yield* Effect.serviceOption(SteeringDecisions);
  const constructedHarnessPolicy = yield* Effect.serviceOption(HarnessCapabilityPolicyPort);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedExecutionLedger = yield* Effect.serviceOption(ExecutionLedgerStore);

  // In-memory fallback stores used only when SQLite / SteeringDecisions are absent in lightweight tests.
  const memoryBudgets = new Map<string, StepBudgetSnapshot>();
  const memoryCards = new Map<SteeringDecisionId, SteeringDecisionCard>();

  const budgetKey = (runId: FactoryRunId, nodeId: WorkflowNodeId) => `${runId}\0${nodeId}`;

  const checkCapabilities: StepGovernance["Service"]["checkCapabilities"] = Effect.fn(
    "StepGovernance.checkCapabilities",
  )(function* (node, worker) {
    const available = new Set<string>(worker.capabilities);
    const missingCapabilities = (node.requiredCapabilities ?? []).filter(
      (cap) => !available.has(cap),
    );
    const poolMismatch =
      node.requiredPool !== undefined &&
      worker.pool !== undefined &&
      worker.pool !== node.requiredPool;

    const parts: Array<string> = [];
    if (missingCapabilities.length > 0) {
      parts.push(`missing capabilities [${missingCapabilities.join(", ")}]`);
    }
    if (poolMismatch) {
      parts.push(`requires pool "${node.requiredPool}" but worker is in "${worker.pool}"`);
    }

    const harnessPolicy = Option.orElse(
      yield* Effect.serviceOption(HarnessCapabilityPolicyPort),
      () => constructedHarnessPolicy,
    );
    if (
      Option.isSome(harnessPolicy) &&
      worker.harnessFamily !== undefined &&
      node.kind === "step"
    ) {
      const role: FactoryAgentRole =
        node.role !== undefined && isFactoryAgentRole(node.role) ? node.role : "builder";
      const interactiveRequired =
        node.requiredPool === "interactive" || worker.pool === "interactive" || role === "builder";
      const eligibility = yield* harnessPolicy.value
        .assertEligibleForRole({
          family: worker.harnessFamily,
          os: worker.os ?? "macos",
          role,
          interactiveRequired,
          ...(worker.harnessName === undefined ? {} : { harnessName: worker.harnessName }),
        })
        .pipe(
          Effect.map((result) => ({ _tag: "Ok" as const, result })),
          Effect.catch((error) => Effect.succeed({ _tag: "Err" as const, error })),
        );
      if (eligibility._tag === "Err") {
        parts.push(eligibility.error.message);
      } else if (!eligibility.result.eligible) {
        parts.push(eligibility.result.reason ?? "harness ineligible for step role");
      }
    }

    if (parts.length === 0) {
      return { eligible: true as const };
    }

    return {
      eligible: false as const,
      nodeId: node.nodeId,
      missingCapabilities,
      requiredPool: node.requiredPool ?? null,
      actualPool: worker.pool ?? null,
      reason: `Node "${node.nodeId}" cannot be scheduled: ${parts.join("; ")}.`,
    };
  });

  const readBudgetSnapshot = Effect.fn("StepGovernance.readBudgetSnapshot")(function* (
    runId: FactoryRunId,
    nodeId: WorkflowNodeId,
  ) {
    if (Option.isNone(sqlOpt)) {
      const found = memoryBudgets.get(budgetKey(runId, nodeId));
      return found === undefined ? Option.none<StepBudgetSnapshot>() : Option.some(found);
    }
    const sql = sqlOpt.value;
    const [row] = yield* sql<BudgetRow>`
      SELECT run_id, node_id, max_turns, max_duration_ms, max_cost_usd,
             turns_used, duration_ms_used, cost_usd_used,
             exceeded_reason, exceeded_event_json, updated_at_ms
      FROM factory_interpreter_step_budgets
      WHERE run_id = ${runId} AND node_id = ${nodeId}
    `.pipe(Effect.mapError((cause) => storeError("Failed to read step budget", cause)));
    if (row === undefined) return Option.none<StepBudgetSnapshot>();
    return Option.some<StepBudgetSnapshot>({
      runId,
      nodeId,
      budget: {
        maxTurns: row.max_turns,
        maxDurationMs: row.max_duration_ms,
        maxCostUsd: row.max_cost_usd,
      },
      usage: {
        turnsUsed: row.turns_used,
        durationMsUsed: row.duration_ms_used,
        costUsdUsed: row.cost_usd_used,
      },
      exceededReason: row.exceeded_reason,
      exceededEvent:
        row.exceeded_event_json === null
          ? null
          : (decodeJsonUnknown(row.exceeded_event_json) as StepBudgetExceededEvent),
      updatedAtMs: row.updated_at_ms,
    });
  });

  const recordAndCheckBudget: StepGovernance["Service"]["recordAndCheckBudget"] = Effect.fn(
    "StepGovernance.recordAndCheckBudget",
  )(function* (input) {
    if (input.turnsDelta < 0 || input.durationMsDelta < 0 || input.costUsdDelta < 0) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message: "Step budget deltas must be non-negative.",
      });
    }
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const priorOpt = yield* readBudgetSnapshot(input.runId, input.nodeId);
    // Each run completes a graph node once. A crash can leave that completion's
    // usage durable before the cursor advances. Incremental charges still add up.
    if (input.nodeCompletion && Option.isSome(priorOpt)) {
      const { usage, exceededEvent } = priorOpt.value;
      if (
        usage.turnsUsed === input.turnsDelta &&
        usage.durationMsUsed === input.durationMsDelta &&
        usage.costUsdUsed === Number(input.costUsdDelta.toFixed(6))
      ) {
        return exceededEvent === null
          ? { status: "within_budget" as const, usage }
          : { status: "budget_exceeded" as const, usage, event: exceededEvent };
      }
    }
    const priorUsage: StepBudgetUsage = Option.isSome(priorOpt)
      ? priorOpt.value.usage
      : { turnsUsed: 0, durationMsUsed: 0, costUsdUsed: 0 };

    const nextUsage: StepBudgetUsage = {
      turnsUsed: priorUsage.turnsUsed + input.turnsDelta,
      durationMsUsed: priorUsage.durationMsUsed + input.durationMsDelta,
      costUsdUsed: Number((priorUsage.costUsdUsed + input.costUsdDelta).toFixed(6)),
    };

    const breach = evaluateBudgetBreach(input.budget, nextUsage);
    const event: StepBudgetExceededEvent | null =
      breach === null
        ? null
        : {
            type: "step_budget_exceeded",
            runId: input.runId,
            nodeId: input.nodeId,
            exceededMetric: breach.metric,
            limit: breach.limit,
            observed: breach.observed,
            budget: input.budget,
            usage: nextUsage,
            trace: `step_budget_exceeded: run=${input.runId} node=${input.nodeId} metric=${breach.metric} observed=${breach.observed} limit=${breach.limit} (turns=${nextUsage.turnsUsed}/${input.budget.maxTurns}, durationMs=${nextUsage.durationMsUsed}/${input.budget.maxDurationMs}, costUsd=${nextUsage.costUsdUsed}/${input.budget.maxCostUsd})`,
            occurredAtMs: nowMs,
          };

    if (Option.isSome(sqlOpt)) {
      const sql = sqlOpt.value;
      const exceededReason = event === null ? null : event.exceededMetric;
      const exceededEventJson = event === null ? null : encodeJsonUnknown(event);
      yield* sql`
        INSERT INTO factory_interpreter_step_budgets (
          run_id, node_id, max_turns, max_duration_ms, max_cost_usd,
          turns_used, duration_ms_used, cost_usd_used,
          exceeded_reason, exceeded_event_json, updated_at_ms
        ) VALUES (
          ${input.runId}, ${input.nodeId}, ${input.budget.maxTurns},
          ${input.budget.maxDurationMs}, ${input.budget.maxCostUsd},
          ${nextUsage.turnsUsed}, ${nextUsage.durationMsUsed}, ${nextUsage.costUsdUsed},
          ${exceededReason}, ${exceededEventJson}, ${nowMs}
        )
        ON CONFLICT (run_id, node_id) DO UPDATE SET
          turns_used = excluded.turns_used,
          duration_ms_used = excluded.duration_ms_used,
          cost_usd_used = excluded.cost_usd_used,
          exceeded_reason = COALESCE(factory_interpreter_step_budgets.exceeded_reason, excluded.exceeded_reason),
          exceeded_event_json = COALESCE(factory_interpreter_step_budgets.exceeded_event_json, excluded.exceeded_event_json),
          updated_at_ms = excluded.updated_at_ms
      `.pipe(Effect.mapError((cause) => storeError("Failed to persist step budget usage", cause)));
    } else {
      memoryBudgets.set(budgetKey(input.runId, input.nodeId), {
        runId: input.runId,
        nodeId: input.nodeId,
        budget: input.budget,
        usage: nextUsage,
        exceededReason: event?.exceededMetric ?? null,
        exceededEvent: event,
        updatedAtMs: nowMs,
      });
    }

    if (event !== null) {
      return {
        status: "budget_exceeded" as const,
        usage: nextUsage,
        event,
      };
    }

    return {
      status: "within_budget" as const,
      usage: nextUsage,
    };
  });

  const getStepBudget: StepGovernance["Service"]["getStepBudget"] = Effect.fn(
    "StepGovernance.getStepBudget",
  )(function* (runId, nodeId) {
    return yield* readBudgetSnapshot(runId, nodeId);
  });

  const listBudgetExceededEvents: StepGovernance["Service"]["listBudgetExceededEvents"] = Effect.fn(
    "StepGovernance.listBudgetExceededEvents",
  )(function* (runId) {
    if (Option.isNone(sqlOpt)) {
      const events: Array<StepBudgetExceededEvent> = [];
      for (const snap of memoryBudgets.values()) {
        if (snap.runId === runId && snap.exceededEvent !== null) {
          events.push(snap.exceededEvent);
        }
      }
      return events;
    }
    const sql = sqlOpt.value;
    const rows = yield* sql<{ readonly exceeded_event_json: string }>`
      SELECT exceeded_event_json
      FROM factory_interpreter_step_budgets
      WHERE run_id = ${runId} AND exceeded_event_json IS NOT NULL
      ORDER BY updated_at_ms ASC, node_id ASC
    `.pipe(Effect.mapError((cause) => storeError("Failed to query budget exceeded events", cause)));
    return rows.map((row) => decodeJsonUnknown(row.exceeded_event_json) as StepBudgetExceededEvent);
  });

  const openApprovalGate: StepGovernance["Service"]["openApprovalGate"] = Effect.fn(
    "StepGovernance.openApprovalGate",
  )(function* (input) {
    const decisionId = approvalGateDecisionId(
      input.runId,
      input.node.nodeId,
      input.node.approvalGate.gateId,
    );
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    // Replaying after a membership change must preserve the original routing
    // identity. Settlement and resume independently check the actual decider.
    let resolvedOwner: SteeringAuthorId | undefined = input.owner;
    if (resolvedOwner === undefined && Option.isSome(decisionsOpt)) {
      const prior = yield* decisionsOpt.value
        .get(decisionId)
        .pipe(Effect.mapError((cause) => storeError("Read approval assignment", cause)));
      resolvedOwner = Option.getOrUndefined(prior)?.card.owner;
    }
    if (resolvedOwner === undefined && Option.isSome(projectRolesOpt)) {
      const members = yield* projectRolesOpt.value
        .listProjectMembers(input.projectId)
        .pipe(Effect.mapError((cause) => storeError("Load approval roles", cause)));
      const eligible = members.find((member) =>
        meetsGateRole(member.roles, input.node.approvalGate.requiredRole),
      );
      if (eligible !== undefined) {
        resolvedOwner = eligible.actorId;
      }
    }
    const owner =
      resolvedOwner ?? SteeringAuthorId.make(`role:${input.node.approvalGate.requiredRole}`);
    const publish = publishApproval(input, decisionId, owner, projectRolesOpt);
    return yield* Option.isSome(sqlOpt)
      ? sqlOpt.value.withTransaction(publish).pipe(
          Effect.catchTags({
            SqlError: (cause) => Effect.fail(storeError("Load approval binding", cause)),
          }),
        )
      : publish;
  });

  const publishApproval = Effect.fn("StepGovernance.publishApproval")(function* (
    input: OpenApprovalGateInput,
    decisionId: SteeringDecisionId,
    owner: SteeringAuthorId,
    roles: Option.Option<ProjectRolePort["Service"]>,
  ) {
    const stepId = FactoryStepId.make(`step:${input.node.nodeId}`);
    const ledger = Option.getOrUndefined(
      Option.orElse(
        yield* Effect.serviceOption(ExecutionLedgerStore),
        () => constructedExecutionLedger,
      ),
    );
    const bindingError = (cause: unknown) => storeError("Load approval binding", cause);
    // Synchronous children have no execution correlation. Cancellation can win during owner lookup.
    const stopped = Option.isSome(sqlOpt)
      ? yield* sqlOpt.value`
          SELECT 1 FROM factory_interpreter_runs
          WHERE run_id=${input.runId}
            AND (project_id<>${input.projectId} OR status NOT IN ('running','waiting_approval'))
        `.pipe(Effect.mapError(bindingError))
      : [];
    let corr =
      ledger &&
      Option.getOrUndefined(
        yield* ledger
          .getCorrelationByInterpretedRun(input.runId)
          .pipe(Effect.mapError(bindingError)),
      );
    if (!corr && input.requestId !== undefined && ledger) {
      corr = Option.getOrUndefined(
        yield* ledger.getCorrelationByRequest(input.requestId).pipe(Effect.mapError(bindingError)),
      );
    }
    const latest =
      ledger &&
      corr &&
      Option.getOrUndefined(
        yield* ledger
          .getLatestCandidateManifest(corr.correlationId)
          .pipe(Effect.mapError(bindingError)),
      );
    if (
      stopped.length > 0 ||
      (corr &&
        (corr.projectId !== input.projectId ||
          corr.interpretedRunId !== input.runId ||
          (input.requestId !== undefined && corr.requestId !== input.requestId) ||
          isExecutionStopped(corr.status) ||
          (latest &&
            (latest.runId !== input.runId ||
              latest.projectId !== input.projectId ||
              latest.requestId !== corr.requestId))))
    ) {
      return yield* new FactoryAuthoringError({
        reason: "invalid_input",
        message:
          "This approval no longer matches the workflow run or request revision. Review the current request before resuming.",
      });
    }
    if (corr && corr.pmThreadId !== null) {
      if (Option.isNone(sqlOpt) || Option.isNone(roles))
        return yield* new FactoryAuthoringError({
          reason: "store",
          message: "Could not verify current project access.",
        });
      const denial = yield* chatRunDenial(sqlOpt.value, roles.value, corr, input.runInput).pipe(
        Effect.mapError(bindingError),
      );
      if (denial)
        return yield* new FactoryAuthoringError({ reason: "invalid_input", message: denial });
    }
    const requestId =
      input.requestId ?? FactoryRequestId.make(corr?.requestId ?? `req:${input.runId}`);
    const sourceThreadId =
      input.sourceThreadId ?? ThreadId.make(corr?.pmThreadId ?? `thread:${input.runId}`);
    const binding: SteeringDecisionBinding = input.binding ?? {
      intentRevision: FactoryIntentRevision.make(corr?.intentRevision ?? 0),
      headRevision: latest ? TrimmedNonEmptyString.make(latest.headSha) : null,
      build: latest ? TrimmedNonEmptyString.make(latest.buildId) : null,
    };

    const card: SteeringDecisionCard = {
      decisionId,
      requestId,
      projectId: input.projectId,
      stepId,
      sourceThreadId,
      title: input.node.approvalGate.promptTitle,
      owner,
      requiredRole: input.node.approvalGate.requiredRole,
      permittedActions: ["approve", "reject"],
      scopeStepIds: [stepId],
      binding,
      supersedes: null,
    };

    if (Option.isSome(decisionsOpt)) {
      const opened = yield* decisionsOpt.value.open(card).pipe(
        Effect.mapError(
          (err) =>
            new FactoryAuthoringError({
              reason: "store",
              message: `Failed to open B1 SteeringDecisionCard ${decisionId}: ${err.message}`,
            }),
        ),
      );
      return { decisionId, duplicate: opened.duplicate, card };
    }

    const duplicate = memoryCards.has(decisionId);
    if (!duplicate) {
      memoryCards.set(decisionId, card);
    }
    return { decisionId, duplicate, card };
  });

  const checkApprovalGate: StepGovernance["Service"]["checkApprovalGate"] = Effect.fn(
    "StepGovernance.checkApprovalGate",
  )(function* (input) {
    if (Option.isNone(decisionsOpt)) {
      return {
        status: "waiting_approval" as const,
        decisionId: input.decisionId,
        gateId: input.node.approvalGate.gateId,
        requiredRole: input.node.approvalGate.requiredRole,
      };
    }

    const recordOpt = yield* decisionsOpt.value.get(input.decisionId).pipe(
      Effect.mapError(
        (err) =>
          new FactoryAuthoringError({
            reason: "store",
            message: `Failed to read B1 SteeringDecisionCard ${input.decisionId}: ${err.message}`,
          }),
      ),
    );
    if (Option.isNone(recordOpt)) {
      return {
        status: "waiting_approval" as const,
        decisionId: input.decisionId,
        gateId: input.node.approvalGate.gateId,
        requiredRole: input.node.approvalGate.requiredRole,
      };
    }

    const record = recordOpt.value;
    if (record.state === "open" || record.action === "superseded" || record.action === null) {
      return {
        status: "waiting_approval" as const,
        decisionId: input.decisionId,
        gateId: input.node.approvalGate.gateId,
        requiredRole: input.node.approvalGate.requiredRole,
      };
    }

    const { card, decide } = record;
    const { requiredRole, gateId } = input.node.approvalGate;
    const stale = (reason: string) => ({
      status: "stale_approval" as const,
      decisionId: input.decisionId,
      reason,
    });
    if (
      !decide ||
      record.supersededBy !== null ||
      !matchesDecisionReceipt(card, record.action, decide) ||
      card.decisionId !== input.decisionId ||
      card.stepId !== `step:${input.node.nodeId}` ||
      !card.decisionId.endsWith(`:${input.node.nodeId}:${gateId}`) ||
      (card.requiredRole !== undefined && card.requiredRole !== requiredRole)
    ) {
      return stale(
        `Decision for "${gateId}" is missing its original receipt or no longer matches this gate. Request a new review.`,
      );
    }
    const decider = decide.actor;
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    if (Option.isSome(projectRolesOpt)) {
      const roles = projectRolesOpt.value;
      const projectId = yield* approvalProject(roles, card, decider).pipe(
        Effect.mapError((cause) => storeError("Check approval access", cause)),
      );
      if (
        projectId === null ||
        !(yield* hasGateRole(roles, projectId, decider, requiredRole).pipe(
          Effect.mapError((cause) => storeError("Check approval role", cause)),
        ))
      ) {
        return stale(
          `Decision by ${decider} no longer has approval access with role "${requiredRole}". Request a new review.`,
        );
      }
    } else if (decider !== card.owner || card.owner.startsWith("role:")) {
      return stale(
        "Cannot verify the decision actor. Restore project access and request a new review.",
      );
    }
    if (record.action === "reject") {
      return {
        status: "rejected" as const,
        decisionId: input.decisionId,
        actor: decider,
        rationale: decide.rationale,
      };
    }

    // Verify B1 approval validity against binding (headRevision, build, intentRevision)
    // If a newer CandidateManifest exists in ExecutionLedgerStore for this request, validate against it!
    let expectedHead = record.card.binding.headRevision;
    let expectedBuild = record.card.binding.build;
    const executionLedgerOpt = Option.orElse(
      yield* Effect.serviceOption(ExecutionLedgerStore),
      () => constructedExecutionLedger,
    );
    if (Option.isSome(executionLedgerOpt)) {
      const corrOpt = yield* executionLedgerOpt.value
        .getCorrelationByRequest(record.card.requestId)
        .pipe(Effect.mapError((cause) => storeError("Load approval binding", cause)));
      if (Option.isSome(corrOpt)) {
        const latestManifestOpt = yield* executionLedgerOpt.value
          .getLatestCandidateManifest(corrOpt.value.correlationId)
          .pipe(Effect.mapError((cause) => storeError("Load approval binding", cause)));
        if (Option.isSome(latestManifestOpt)) {
          expectedHead = TrimmedNonEmptyString.make(latestManifestOpt.value.headSha);
          expectedBuild = TrimmedNonEmptyString.make(latestManifestOpt.value.buildId);
        }
      }
    }
    const valid = yield* decisionsOpt.value
      .approvalValid({
        decisionId: input.decisionId,
        headRevision: expectedHead,
        build: expectedBuild,
      })
      .pipe(
        Effect.mapError(
          (err) =>
            new FactoryAuthoringError({
              reason: "store",
              message: `Failed to verify approval validity for ${input.decisionId}: ${err.message}`,
            }),
        ),
      );
    if (!valid) {
      return {
        status: "stale_approval" as const,
        decisionId: input.decisionId,
        reason: `Approval for gate "${input.node.approvalGate.gateId}" is stale or superseded.`,
      };
    }

    return {
      status: "approved" as const,
      decisionId: input.decisionId,
      actor: decider,
      rationale: decide.rationale,
    };
  });

  return StepGovernance.of({
    checkCapabilities,
    recordAndCheckBudget,
    getStepBudget,
    listBudgetExceededEvents,
    openApprovalGate,
    checkApprovalGate,
  });
});

/** Live `StepGovernance` layer for Wave 2 `DRuntime.ts` wiring. */
export const layer = Layer.effect(StepGovernance, makeStepGovernance);

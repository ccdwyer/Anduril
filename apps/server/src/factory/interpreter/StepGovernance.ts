import {
  FactoryAgentRole,
  FactoryAuthoringError,
  FactoryIntentRevision,
  FactoryRequestId,
  type FactoryRunId,
  FactoryStepId,
  ProjectId,
  type ProviderFamily,
  type SlotPoolKind,
  SteeringAuthorId,
  type SteeringDecisionBinding,
  type SteeringDecisionCard,
  SteeringDecisionId,
  type StepBudgetSpec,
  ThreadId,
  TrimmedNonEmptyString,
  type WorkerCapability,
  type WorkerOs,
  type WorkflowApprovalGateNode,
  type WorkflowGraphNode,
  type WorkflowNodeId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { STRICT_ROLE_STRENGTH } from "../authoring/drafts/DraftStore.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { HarnessCapabilityPolicyPort } from "../e/ports/HarnessCapabilityPolicyPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { SteeringDecisions } from "../steering/SteeringDecisions.ts";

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
      readonly headRevision?: string | null;
      readonly build?: string | null;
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
    const stepId = FactoryStepId.make(`step:${input.node.nodeId}`);
    const executionLedgerOpt = Option.orElse(
      yield* Effect.serviceOption(ExecutionLedgerStore),
      () => constructedExecutionLedger,
    );
    const corrOpt = Option.isSome(executionLedgerOpt)
      ? yield* executionLedgerOpt.value
          .getCorrelationByInterpretedRun(input.runId)
          .pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();
    const latestManifestOpt =
      Option.isSome(executionLedgerOpt) && Option.isSome(corrOpt)
        ? yield* executionLedgerOpt.value
            .getLatestCandidateManifest(corrOpt.value.correlationId)
            .pipe(Effect.orElseSucceed(() => Option.none()))
        : Option.none();

    const requestId =
      input.requestId ??
      (Option.isSome(corrOpt)
        ? FactoryRequestId.make(corrOpt.value.requestId)
        : FactoryRequestId.make(`req:${input.runId}`));
    const sourceThreadId = input.sourceThreadId ?? ThreadId.make(`thread:${input.runId}`);
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    let resolvedOwner: SteeringAuthorId | undefined = input.owner;
    if (resolvedOwner === undefined && Option.isSome(projectRolesOpt)) {
      const members = yield* projectRolesOpt.value
        .listProjectMembers(input.projectId)
        .pipe(Effect.orElseSucceed(() => []));
      const requiredStrength = STRICT_ROLE_STRENGTH[input.node.approvalGate.requiredRole];
      const eligible = members.find((member) =>
        member.roles.some(
          (role) =>
            role === input.node.approvalGate.requiredRole ||
            STRICT_ROLE_STRENGTH[role] >= requiredStrength,
        ),
      );
      if (eligible !== undefined) {
        resolvedOwner = eligible.actorId;
      }
    }
    const owner =
      resolvedOwner ?? SteeringAuthorId.make(`role:${input.node.approvalGate.requiredRole}`);
    // C-3: Bind approval card to the real correlation intentRevision and latest CandidateManifest
    // (headSha + buildId) when available, instead of synthetic null/0 bindings!
    const binding: SteeringDecisionBinding = input.binding ?? {
      intentRevision: FactoryIntentRevision.make(
        Option.isSome(corrOpt) ? corrOpt.value.intentRevision : 0,
      ),
      headRevision: Option.isSome(latestManifestOpt)
        ? TrimmedNonEmptyString.make(latestManifestOpt.value.headSha)
        : null,
      build: Option.isSome(latestManifestOpt)
        ? TrimmedNonEmptyString.make(latestManifestOpt.value.buildId)
        : null,
    };

    const card: SteeringDecisionCard = {
      decisionId,
      requestId,
      projectId: input.projectId,
      stepId,
      sourceThreadId,
      title: input.node.approvalGate.promptTitle,
      owner,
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

    if (record.action === "reject") {
      return {
        status: "rejected" as const,
        decisionId: input.decisionId,
        actor: record.decide?.actor ?? record.card.owner,
        rationale: record.decide?.rationale ?? "Approval gate rejected.",
      };
    }

    // Verify B1 approval validity against binding (headRevision, build, intentRevision)
    // If a newer CandidateManifest exists in ExecutionLedgerStore for this request, validate against it!
    let expectedHead =
      input.headRevision !== undefined ? input.headRevision : record.card.binding.headRevision;
    let expectedBuild = input.build !== undefined ? input.build : record.card.binding.build;
    if (input.headRevision === undefined && input.build === undefined) {
      const executionLedgerOpt = Option.orElse(
        yield* Effect.serviceOption(ExecutionLedgerStore),
        () => constructedExecutionLedger,
      );
      if (Option.isSome(executionLedgerOpt)) {
        const corrOpt = yield* executionLedgerOpt.value
          .getCorrelationByRequest(record.card.requestId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(corrOpt)) {
          const latestManifestOpt = yield* executionLedgerOpt.value
            .getLatestCandidateManifest(corrOpt.value.correlationId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(latestManifestOpt)) {
            expectedHead = TrimmedNonEmptyString.make(latestManifestOpt.value.headSha);
            expectedBuild = TrimmedNonEmptyString.make(latestManifestOpt.value.buildId);
          }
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

    const decider = record.decide?.actor ?? record.card.owner;
    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    // S3-26: Verify the recorded gate decider held requiredRole (or stronger / globalOperator) on the project.
    if (Option.isSome(projectRolesOpt)) {
      const projectId = ProjectId.make(record.card.projectId);
      const requiredRole = input.node.approvalGate.requiredRole;
      const requiredStrength = STRICT_ROLE_STRENGTH[requiredRole];
      let hasRequiredRole = false;

      const principalOpt = yield* projectRolesOpt.value
        .resolveActor({ subject: decider, scopes: [] })
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(principalOpt)) {
        if (principalOpt.value.globalOperator) {
          hasRequiredRole = true;
        } else {
          const directRoles = principalOpt.value.rolesByProject[projectId] ?? [];
          hasRequiredRole = directRoles.some(
            (role) => role === requiredRole || STRICT_ROLE_STRENGTH[role] >= requiredStrength,
          );
        }
      }

      if (!hasRequiredRole) {
        const members = yield* projectRolesOpt.value
          .listProjectMembers(projectId)
          .pipe(Effect.orElseSucceed(() => []));
        const matched = members.find((member) => member.actorId === decider);
        if (matched !== undefined) {
          hasRequiredRole = matched.roles.some(
            (role) => role === requiredRole || STRICT_ROLE_STRENGTH[role] >= requiredStrength,
          );
        }
      }

      if (!hasRequiredRole) {
        return {
          status: "rejected" as const,
          decisionId: input.decisionId,
          actor: decider,
          rationale: `Gate decider ${decider} does not hold required role "${requiredRole}" on project ${projectId}.`,
        };
      }
    }

    return {
      status: "approved" as const,
      decisionId: input.decisionId,
      actor: decider,
      rationale: record.decide?.rationale ?? "",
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

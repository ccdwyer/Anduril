import {
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import type { SlotId } from "@t3tools/contracts/factoryFleet";
import type { ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import {
  FactoryWorkflowCompError,
  WorkflowEdgeId,
  type FactoryWorkflowsCancelNodeInput,
  type FactoryWorkflowsCancelNodeResult,
  type FactoryWorkflowsGetCompositionTreeInput,
  type FactoryWorkflowsGetCompositionTreeResult,
  type FactoryWorkflowsListPilotWorkflowsInput,
  type FactoryWorkflowsListPilotWorkflowsResult,
  type WorkflowCompositionNode,
} from "@t3tools/contracts/factoryWorkflows";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import type { C2RpcSession } from "../intake/IntakeGateways.ts";
import { WorkflowCompositionPort, type CancelRunCascadeResult } from "./WorkflowCompositionPort.ts";
import { WorkflowStarterPort } from "./WorkflowStarterPort.ts";
import { listPilotWorkflowSummaries } from "./PilotWorkflows.ts";
import * as WorkflowCall from "./WorkflowCall.ts";
import * as WorkflowResourceManager from "./WorkflowResourceManager.ts";
import * as WorkflowSendTask from "./WorkflowSendTask.ts";

/**
 * C2-9 / C2-10 / C2-11 / C2-12 WS RPC handler implementing the workflow composition methods
 * of `C2RpcGateway` (`getCompositionTree`, `cancelNode`, `listPilotWorkflows`).
 */
export class WorkflowCompositionRpc extends Context.Service<
  WorkflowCompositionRpc,
  {
    readonly getCompositionTree: (
      input: FactoryWorkflowsGetCompositionTreeInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryWorkflowsGetCompositionTreeResult, FactoryWorkflowCompError>;
    readonly cancelNode: (
      input: FactoryWorkflowsCancelNodeInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryWorkflowsCancelNodeResult, FactoryWorkflowCompError>;
    readonly listPilotWorkflows: (
      input: FactoryWorkflowsListPilotWorkflowsInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryWorkflowsListPilotWorkflowsResult, FactoryWorkflowCompError>;
  }
>()("t3/factory/workflows/WorkflowCompositionService/WorkflowCompositionRpc") {}

const storeError = (message: string, cause: unknown): FactoryWorkflowCompError =>
  new FactoryWorkflowCompError({
    reason: "store",
    message: `${message}: ${String(cause)}`,
  });

// RPC checks run against the exact cascade snapshot before its first mutation.
class CascadeAuthorization extends Context.Service<
  CascadeAuthorization,
  (runIds: ReadonlyArray<FactoryRunId>) => Effect.Effect<void, FactoryWorkflowCompError>
>()("t3/factory/workflows/WorkflowCompositionService/CascadeAuthorization") {}

const makeWorkflowCompositionPort = Effect.gen(function* () {
  const starter = yield* WorkflowStarterPort;
  const calls = yield* WorkflowCall.WorkflowCall;
  const sendTasks = yield* WorkflowSendTask.WorkflowSendTask;
  const resources = yield* WorkflowResourceManager.WorkflowResourceManager;
  const sql = yield* SqlClient.SqlClient;
  const hasInterpreter = sql`
    SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_interpreter_runs'
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.mapError((cause) => storeError("Failed checking interpreter storage", cause)),
  );
  const childrenOf = Effect.fn("WorkflowCompositionService.childrenOf")(function* (
    parent: FactoryRunId,
    interpreted: boolean,
  ) {
    const childCalls = yield* calls.listCallsForParent(parent);
    const detached = yield* sendTasks.listTasksForParent(parent);
    if (!interpreted) return { childCalls, detached };
    // The tree displays the child starter, while the interpreter owns its nested edges.
    const aliases = yield* sql<{ run_id: string }>`
      SELECT i.run_id FROM factory_workflow_starter_runs s
      JOIN factory_interpreter_runs i ON i.project_id=s.project_id
        AND i.workflow_id=s.workflow_name AND i.version=s.version
        AND i.idempotency_key IN (s.idempotency_key, 'proj-idem'||char(31)||s.project_id||char(31)||s.idempotency_key)
      WHERE s.run_id=${parent} AND i.run_id<>s.run_id
    `.pipe(Effect.mapError((cause) => storeError("Failed to resolve child interpreter", cause)));
    if (aliases.length > 1) {
      return yield* new FactoryWorkflowCompError({
        reason: "store",
        message: "Could not identify a unique child interpreter.",
      });
    }
    if (!aliases[0]) return { childCalls, detached };
    const inner = FactoryRunId.make(aliases[0].run_id);
    return {
      childCalls: [...childCalls, ...(yield* calls.listCallsForParent(inner))],
      detached: [...detached, ...(yield* sendTasks.listTasksForParent(inner))],
    };
  });

  const readActiveStatus = (
    runId: FactoryRunId,
    status: WorkflowCompositionNode["status"],
    budgetStop = false,
  ) =>
    status === "running" || status === "pending" || budgetStop
      ? starter.getRunStatus(runId).pipe(
          Effect.map(
            Option.filter(
              (run) => !budgetStop || run.status === "running" || run.status === "pending",
            ),
          ),
          Effect.tapError((cause) =>
            Effect.logWarning("Failed to read workflow status", { cause }),
          ),
          Effect.mapError(
            () =>
              new FactoryWorkflowCompError({
                reason: "store",
                message: "Failed to read workflow status.",
              }),
          ),
        )
      : Effect.succeedNone;

  const getCompositionTree: WorkflowCompositionPort["Service"]["getCompositionTree"] = Effect.fn(
    "WorkflowCompositionService.getCompositionTree",
  )(function* (rootRunId) {
    const queue: Array<FactoryRunId> = [rootRunId];
    const visited = new Set<FactoryRunId>([rootRunId]);
    const nodes: Array<WorkflowCompositionNode> = [];
    const interpreted = yield* hasInterpreter;

    for (const currentParent of queue) {
      const { childCalls, detached } = yield* childrenOf(currentParent, interpreted);
      for (const edge of childCalls) {
        const statusOpt = yield* readActiveStatus(edge.childRunId, edge.status);
        const liveStatus = Option.isSome(statusOpt) ? statusOpt.value.status : edge.status;
        const liveEndedAt =
          edge.endedAtMs ?? (Option.isSome(statusOpt) ? statusOpt.value.endedAtMs : null);

        nodes.push({
          edgeId: edge.edgeId,
          runId: edge.childRunId,
          parentRunId: currentParent,
          edgeKind: "call",
          workflowName: TrimmedNonEmptyString.make(edge.childWorkflowName),
          version: PositiveInt.make(edge.childVersion),
          status: liveStatus,
          correlationId: null,
          dedupKey: null,
          cancellationPolicy: null,
          budget: null,
          slotHandoff: edge.slotHandoff,
          slotTransferred: edge.slotTransferred,
          startedAtMs: NonNegativeInt.make(edge.startedAtMs),
          endedAtMs: liveEndedAt === null ? null : NonNegativeInt.make(liveEndedAt),
        });

        if (!visited.has(edge.childRunId)) {
          visited.add(edge.childRunId);
          queue.push(edge.childRunId);
        }
      }

      for (const task of detached) {
        const budgetStop =
          task.exceededReason !== null && (task.status === "failed" || task.status === "timed_out");
        const statusOpt = yield* readActiveStatus(task.childRunId, task.status, budgetStop);
        const liveStatus = Option.isSome(statusOpt) ? statusOpt.value.status : task.status;
        const liveEndedAt = Option.isSome(statusOpt) ? statusOpt.value.endedAtMs : task.endedAtMs;

        nodes.push({
          edgeId: task.edgeId,
          runId: task.childRunId,
          parentRunId: currentParent,
          edgeKind: "send_task",
          workflowName: TrimmedNonEmptyString.make(task.targetWorkflowName),
          version: PositiveInt.make(task.targetVersion),
          status: liveStatus,
          correlationId: TrimmedNonEmptyString.make(task.parentCorrelationId),
          dedupKey: TrimmedNonEmptyString.make(task.dedupKey),
          cancellationPolicy: task.cancellationPolicy,
          budget: task.budget,
          slotHandoff: "none",
          slotTransferred: false,
          startedAtMs: NonNegativeInt.make(task.startedAtMs),
          endedAtMs: liveEndedAt === null ? null : NonNegativeInt.make(liveEndedAt),
        });

        if (!visited.has(task.childRunId)) {
          visited.add(task.childRunId);
          queue.push(task.childRunId);
        }
      }
    }

    nodes.sort((a, b) => a.startedAtMs - b.startedAtMs || a.edgeId.localeCompare(b.edgeId));
    return nodes;
  });

  const cancelRunCascade: WorkflowCompositionPort["Service"]["cancelRunCascade"] = Effect.fn(
    "WorkflowCompositionService.cancelRunCascade",
  )(function* (runId, reason) {
    const authorize = yield* Effect.serviceOption(CascadeAuthorization);
    const queue = new Set<FactoryRunId>([runId]);
    const statuses = new Map<FactoryRunId, WorkflowCompositionNode["status"]>();
    const cancelledRunIds: Array<FactoryRunId> = [];
    const releasedSlotSet = new Set<SlotId>();
    const interpreted = yield* hasInterpreter;
    const statusOf = Effect.fn("WorkflowCompositionService.statusOf")(function* (
      current: FactoryRunId,
    ) {
      const live = yield* starter
        .getRunStatus(current)
        .pipe(
          Effect.mapError((cause) => storeError("Failed to verify run before cancellation", cause)),
        );
      return Option.getOrUndefined(live)?.status ?? "pending";
    });
    for (const current of queue) {
      statuses.set(current, yield* statusOf(current));
      const { childCalls, detached } = yield* childrenOf(current, interpreted);
      for (const edge of childCalls) {
        queue.add(edge.childRunId);
      }
      for (const task of detached) {
        if (task.cancellationPolicy === "independent") continue;
        queue.add(task.childRunId);
      }
    }

    if (Option.isSome(authorize)) yield* authorize.value([...queue].slice(1));
    let stopFailure: FactoryWorkflowCompError | undefined;
    for (const current of queue) {
      // A child can finish during authorization or while an earlier branch is stopping.
      const [finished] = yield* sql`
        SELECT 1 FROM factory_workflow_calls
        WHERE child_run_id = ${current} AND status NOT IN ('pending', 'running')
        UNION ALL
        SELECT 1 FROM factory_workflow_detached_tasks t
        LEFT JOIN factory_workflow_budgets b ON b.run_id = t.child_run_id
        WHERE t.child_run_id = ${current} AND t.status NOT IN ('pending', 'running')
          AND NOT (t.status IN ('failed', 'timed_out') AND b.exceeded_reason IS NOT NULL)
        LIMIT 1
      `.pipe(
        Effect.mapError((cause) => storeError("Failed checking selected workflow edge", cause)),
      );
      let status = statuses.get(current);
      if (!finished && (status === "running" || status === "pending"))
        status = yield* statusOf(current);
      const stopped =
        !finished && (status === "running" || status === "pending")
          ? yield* Effect.result(sendTasks.cancelTask(current, reason))
          : yield* Effect.result(resources.releaseRunResources(current, reason));
      if (stopped._tag === "Failure") {
        stopFailure ??= stopped.failure;
        continue;
      }
      const result = stopped.success;
      const cancelled = "cancelled" in result && result.cancelled;
      if (!finished && status === "cancelled") {
        const task = yield* Effect.result(WorkflowSendTask.recordTaskStop(sql, current, reason));
        if (task._tag === "Failure") stopFailure ??= task.failure;
      }
      if (cancelled || (!finished && status === "cancelled")) {
        const receipt = yield* Effect.result(calls.markCallCancelled(current, reason));
        if (receipt._tag === "Failure") stopFailure ??= receipt.failure;
        if (cancelled) cancelledRunIds.push(current);
      }
      for (const slot of result.releasedSlotIds) releasedSlotSet.add(slot);
    }
    if (stopFailure) return yield* stopFailure;
    return {
      cancelledRunIds,
      releasedSlotIds: [...releasedSlotSet],
    } satisfies CancelRunCascadeResult;
  });

  const listPilotWorkflows: WorkflowCompositionPort["Service"]["listPilotWorkflows"] = Effect.fn(
    "WorkflowCompositionService.listPilotWorkflows",
  )(() => Effect.sync(listPilotWorkflowSummaries));

  return WorkflowCompositionPort.of({
    callChild: calls.callChild,
    sendTask: sendTasks.sendTask,
    cancelRunCascade,
    getCompositionTree,
    listPilotWorkflows,
  });
});

const makeWorkflowCompositionRpc = Effect.gen(function* () {
  const composition = yield* WorkflowCompositionPort;
  const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
  const rolesOpt = yield* Effect.serviceOption(ProjectRolePort);

  const resolvePrincipal = Effect.fn("WorkflowCompositionRpc.resolvePrincipal")(function* (
    session: C2RpcSession,
    expected?: ProjectPrincipal,
  ) {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new FactoryWorkflowCompError({
        reason: "not_permitted",
        message: "MCP client sessions are not permitted to invoke workflow composition RPCs.",
      });
    }
    // Fail closed when ProjectRolePort is absent.
    if (Option.isNone(rolesOpt)) {
      return yield* new FactoryWorkflowCompError({
        reason: "not_permitted",
        message: "ProjectRolePort is required to authorize workflow composition RPCs.",
      });
    }
    const principalOpt = yield* rolesOpt.value.resolveActor(session).pipe(
      Effect.mapError(
        (err) =>
          new FactoryWorkflowCompError({
            reason: "not_permitted",
            message: `Failed to resolve actor identity: ${err.message}`,
          }),
      ),
    );
    if (
      Option.isNone(principalOpt) ||
      (expected && principalOpt.value.actorId !== expected.actorId)
    ) {
      return yield* new FactoryWorkflowCompError({
        reason: "not_permitted",
        message: "Could not confirm the current project account.",
      });
    }
    return principalOpt.value;
  });

  const findProjectIdsForRuns = Effect.fn("WorkflowCompositionRpc.findProjectIdsForRuns")(
    function* (runIds: ReadonlyArray<FactoryRunId>, requireEdges: boolean) {
      if (Option.isNone(sqlOpt)) return [] as ReadonlyArray<ProjectId>;
      const sql = sqlOpt.value;
      const existingTables = new Set(
        (yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table'
        `.pipe(
          Effect.mapError((cause) =>
            storeError("Failed inspecting SQLite tables for run project lookup", cause),
          ),
        )).map((row) => row.name),
      );

      const unmapped = new Set<string>(runIds);
      const projectSet = new Set<ProjectId>();
      const addRows = (
        rows: ReadonlyArray<{ readonly project_id: string | null; readonly child_run_id?: string }>,
      ) => {
        for (const row of rows) {
          if (row.project_id !== null && row.project_id.trim().length > 0) {
            if (row.child_run_id) unmapped.delete(row.child_run_id);
            projectSet.add(row.project_id as ProjectId);
          }
        }
      };

      if (existingTables.has("factory_workflow_calls")) {
        addRows(
          yield* sql<{ readonly project_id: string; readonly child_run_id: string }>`
          SELECT DISTINCT project_id, child_run_id
          FROM factory_workflow_calls
          WHERE parent_run_id IN ${sql.in(runIds)} OR child_run_id IN ${sql.in(runIds)}
        `.pipe(
            Effect.mapError((cause) => storeError("Failed querying workflow calls project", cause)),
          ),
        );
      }
      if (existingTables.has("factory_workflow_detached_tasks")) {
        addRows(
          yield* sql<{ readonly project_id: string; readonly child_run_id: string }>`
          SELECT DISTINCT project_id, child_run_id
          FROM factory_workflow_detached_tasks
          WHERE parent_run_id IN ${sql.in(runIds)} OR child_run_id IN ${sql.in(runIds)}
        `.pipe(
            Effect.mapError((cause) => storeError("Failed querying detached tasks project", cause)),
          ),
        );
      }
      if (existingTables.has("factory_workflow_starter_runs")) {
        addRows(
          yield* sql<{ readonly project_id: string | null }>`
          SELECT DISTINCT project_id
          FROM factory_workflow_starter_runs
          WHERE run_id IN ${sql.in(runIds)} AND project_id IS NOT NULL
        `.pipe(
            Effect.mapError((cause) => storeError("Failed querying starter runs project", cause)),
          ),
        );
      }
      if (existingTables.has("factory_interpreter_runs")) {
        addRows(
          yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id
          FROM factory_interpreter_runs
          WHERE run_id IN ${sql.in(runIds)}
        `.pipe(
            Effect.mapError((cause) =>
              storeError("Failed querying interpreter runs project", cause),
            ),
          ),
        );
      }
      if (existingTables.has("factory_work_items")) {
        addRows(
          yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id
          FROM factory_work_items
          WHERE workflow_run_id IN ${sql.in(runIds)}
        `.pipe(
            Effect.mapError((cause) =>
              storeError("Failed querying intake work items project", cause),
            ),
          ),
        );
      }
      if (existingTables.has("factory_fleet_leases")) {
        addRows(
          yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id
          FROM factory_fleet_leases
          WHERE run_id IN ${sql.in(runIds)}
        `.pipe(
            Effect.mapError((cause) => storeError("Failed querying fleet leases project", cause)),
          ),
        );
      }
      if (existingTables.has("factory_scheduler_slots")) {
        addRows(
          yield* sql<{ readonly project_id: string | null }>`
          SELECT DISTINCT occupied_by_project_id AS project_id
          FROM factory_scheduler_slots
          WHERE occupied_by_run_id IN ${sql.in(runIds)} AND occupied_by_project_id IS NOT NULL
        `.pipe(
            Effect.mapError((cause) =>
              storeError("Failed querying scheduler slots project", cause),
            ),
          ),
        );
      }
      if (
        existingTables.has("factory_attempts") &&
        existingTables.has("factory_request_project_map")
      ) {
        addRows(
          yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT m.project_id
          FROM factory_attempts a
          INNER JOIN factory_request_project_map m ON m.request_id = a.request_id
          WHERE a.run_id IN ${sql.in(runIds)}
        `.pipe(
            Effect.mapError((cause) => storeError("Failed querying request project map", cause)),
          ),
        );
      }

      if (requireEdges && unmapped.size > 0) return [];
      return [...projectSet];
    },
  );

  const ensureProjectsAuthorized = Effect.fn("WorkflowCompositionRpc.ensureProjectsAuthorized")(
    function* (
      principal: ProjectPrincipal,
      runs: FactoryRunId | ReadonlyArray<FactoryRunId>,
      action: "read_request" | "steer",
    ) {
      if (Option.isNone(rolesOpt)) {
        return yield* new FactoryWorkflowCompError({
          reason: "not_permitted",
          message: "ProjectRolePort is required to authorize workflow composition operations.",
        });
      }
      if (principal.globalOperator && rolesOpt.value.principalByActorId) {
        const live = yield* rolesOpt.value
          .principalByActorId(principal.actorId)
          .pipe(
            Effect.mapError((cause) =>
              storeError("Failed checking workflow operator access", cause),
            ),
          );
        if (
          Option.isSome(live) &&
          live.value.actorId === principal.actorId &&
          live.value.globalOperator
        )
          return;
      }
      const projectIds = new Set<ProjectId>();
      const ids = typeof runs === "string" ? [runs] : runs;
      // Edge queries bind each ID twice. Stay below SQLite's legacy 999-parameter limit.
      for (let offset = 0; offset < ids.length; offset += 400) {
        const projects = yield* findProjectIdsForRuns(
          ids.slice(offset, offset + 400),
          typeof runs !== "string",
        );
        if (projects.length === 0)
          return yield* new FactoryWorkflowCompError({
            reason: "not_permitted",
            message: "Could not verify every workflow project.",
          });
        for (const project of projects) projectIds.add(project);
      }
      for (const projectId of projectIds) {
        const allowed = yield* rolesOpt.value
          .canAccessProject({
            actorId: principal.actorId,
            projectId,
            action,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new FactoryWorkflowCompError({
                  reason: "store",
                  message: `Project access check failed: ${err.message}`,
                }),
            ),
          );
        if (!allowed) {
          return yield* new FactoryWorkflowCompError({
            reason: "not_permitted",
            message: "You do not have permission for every project in this workflow.",
          });
        }
      }
    },
  );

  const getCompositionTree: WorkflowCompositionRpc["Service"]["getCompositionTree"] = Effect.fn(
    "WorkflowCompositionRpc.getCompositionTree",
  )(function* (input, session) {
    const principal = yield* resolvePrincipal(session);
    yield* ensureProjectsAuthorized(principal, input.rootRunId, "read_request");
    const nodes = yield* composition.getCompositionTree(input.rootRunId);
    yield* ensureProjectsAuthorized(
      principal,
      nodes.map((node) => node.runId),
      "read_request",
    );
    yield* resolvePrincipal(session, principal);
    return {
      rootRunId: input.rootRunId,
      nodes: [...nodes],
    };
  });

  const cancelNode: WorkflowCompositionRpc["Service"]["cancelNode"] = Effect.fn(
    "WorkflowCompositionRpc.cancelNode",
  )(function* (input, session) {
    const principal = yield* resolvePrincipal(session);
    yield* ensureProjectsAuthorized(principal, input.runId, "steer");
    // The starter can cancel composition children, but cannot stop their interpreter parent.
    if (Option.isSome(sqlOpt)) {
      const sql = sqlOpt.value;
      const [interpreter] = yield* sql`
        SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_interpreter_runs'
      `.pipe(Effect.mapError((cause) => storeError("Failed checking interpreter storage", cause)));
      if (interpreter) {
        const [root] = yield* sql`
          SELECT 1 FROM factory_interpreter_runs WHERE run_id=${input.runId}
        `.pipe(Effect.mapError((cause) => storeError("Failed checking interpreter run", cause)));
        if (root) return { cancelledRunIds: [], releasedSlotIds: [] };
      }
    }
    const result = yield* composition.cancelRunCascade(input.runId, input.reason).pipe(
      Effect.provideService(CascadeAuthorization, (ids) =>
        Effect.gen(function* () {
          yield* ensureProjectsAuthorized(principal, ids, "steer");
          // The selected run is absent from the descendant list, which can also be empty.
          yield* ensureProjectsAuthorized(principal, input.runId, "steer");
          yield* resolvePrincipal(session, principal);
          if (!input.reviewedDescendantIds) return;
          const reviewed = new Set(input.reviewedDescendantIds);
          if (reviewed.size !== ids.length || ids.some((id) => !reviewed.has(id))) {
            return yield* new FactoryWorkflowCompError({
              reason: "invalid_input",
              message: "The workflow changed. Review the affected runs again before cancelling.",
            });
          }
        }),
      ),
    );
    return {
      cancelledRunIds: [...result.cancelledRunIds],
      releasedSlotIds: [...result.releasedSlotIds],
    };
  });

  const listPilotWorkflows: WorkflowCompositionRpc["Service"]["listPilotWorkflows"] = Effect.fn(
    "WorkflowCompositionRpc.listPilotWorkflows",
  )(function* (_input, session) {
    yield* resolvePrincipal(session);
    const workflows = yield* composition.listPilotWorkflows();
    return {
      workflows: [...workflows],
    };
  });

  return WorkflowCompositionRpc.of({
    getCompositionTree,
    cancelNode,
    listPilotWorkflows,
  });
});

export const layerWorkflowCompositionPort = Layer.effect(
  WorkflowCompositionPort,
  makeWorkflowCompositionPort,
);

export const layerWorkflowCompositionRpc = Layer.effect(
  WorkflowCompositionRpc,
  makeWorkflowCompositionRpc,
);

/**
 * Full Builder 3 workflow composition layer for Wave 2 `C2Runtime.ts`.
 * Provides `WorkflowResourceManager`, `WorkflowCall`, `WorkflowSendTask`,
 * `WorkflowCompositionPort`, and `WorkflowCompositionRpc`.
 */
export const layer = layerWorkflowCompositionRpc.pipe(
  Layer.provideMerge(layerWorkflowCompositionPort),
  Layer.provideMerge(WorkflowCall.layer),
  Layer.provideMerge(WorkflowSendTask.layer),
  Layer.provideMerge(WorkflowResourceManager.layer),
);

export const workflowEdgeIdOf = (raw: string): WorkflowEdgeId => WorkflowEdgeId.make(raw);

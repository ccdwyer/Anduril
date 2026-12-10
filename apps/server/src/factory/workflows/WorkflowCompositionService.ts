import {
  FactoryRunId,
  FactoryWorkflowCompError,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
  WorkflowEdgeId,
  type FactoryWorkflowsCancelNodeInput,
  type FactoryWorkflowsCancelNodeResult,
  type FactoryWorkflowsGetCompositionTreeInput,
  type FactoryWorkflowsGetCompositionTreeResult,
  type FactoryWorkflowsListPilotWorkflowsInput,
  type FactoryWorkflowsListPilotWorkflowsResult,
  type ProjectId,
  type SlotId,
  type WorkflowCompositionNode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import type { C2RpcSession } from "../c2/ports/C2Gateways.ts";
import {
  WorkflowCompositionPort,
  type CancelRunCascadeResult,
} from "../c2/ports/WorkflowCompositionPort.ts";
import { WorkflowStarterPort } from "../c2/ports/WorkflowStarterPort.ts";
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

const makeWorkflowCompositionPort = Effect.gen(function* () {
  const starter = yield* WorkflowStarterPort;
  const calls = yield* WorkflowCall.WorkflowCall;
  const sendTasks = yield* WorkflowSendTask.WorkflowSendTask;
  const resources = yield* WorkflowResourceManager.WorkflowResourceManager;

  const getCompositionTree: WorkflowCompositionPort["Service"]["getCompositionTree"] = Effect.fn(
    "WorkflowCompositionService.getCompositionTree",
  )(function* (rootRunId) {
    const queue: Array<FactoryRunId> = [rootRunId];
    const visited = new Set<FactoryRunId>([rootRunId]);
    const nodes: Array<WorkflowCompositionNode> = [];

    while (queue.length > 0) {
      const currentParent = queue.shift()!;

      const childCalls = yield* calls.listCallsForParent(currentParent);
      for (const edge of childCalls) {
        const statusOpt = yield* starter
          .getRunStatus(edge.childRunId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const liveStatus =
          edge.status === "running" && Option.isSome(statusOpt)
            ? statusOpt.value.status
            : edge.status;
        const liveEndedAt =
          edge.endedAtMs ?? (Option.isSome(statusOpt) ? statusOpt.value.endedAtMs : null);

        nodes.push({
          edgeId: edge.edgeId,
          runId: edge.childRunId,
          parentRunId: edge.parentRunId,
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

      const detached = yield* sendTasks.listTasksForParent(currentParent);
      for (const task of detached) {
        const statusOpt = yield* starter
          .getRunStatus(task.childRunId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const liveStatus =
          task.status === "running" && Option.isSome(statusOpt)
            ? statusOpt.value.status
            : task.status;
        const liveEndedAt =
          task.endedAtMs ?? (Option.isSome(statusOpt) ? statusOpt.value.endedAtMs : null);

        nodes.push({
          edgeId: task.edgeId,
          runId: task.childRunId,
          parentRunId: task.parentRunId,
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
    const queue: Array<FactoryRunId> = [runId];
    const visited = new Set<FactoryRunId>();
    const cancelledRunIds: Array<FactoryRunId> = [];
    const releasedSlotSet = new Set<SlotId>();

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      yield* starter.cancelRun(current, reason).pipe(Effect.ignore);
      yield* calls.markCallCancelled(current, reason);
      const taskSlots = yield* sendTasks.cancelTask(current, reason);
      for (const slotId of taskSlots) {
        releasedSlotSet.add(slotId);
      }
      const cleaned = yield* resources.releaseRunResources(current, reason);
      for (const slotId of cleaned.releasedSlotIds) {
        releasedSlotSet.add(slotId);
      }

      cancelledRunIds.push(current);

      // Cascade to every synchronous child Call.
      const childCalls = yield* calls.listCallsForParent(current);
      for (const edge of childCalls) {
        if (!visited.has(edge.childRunId)) {
          queue.push(edge.childRunId);
        }
      }

      // Cascade ONLY to detached Send Tasks with `cancel_with_parent`; preserve `independent` tasks.
      const detachedResult = yield* sendTasks.handleParentCancelled(current, reason);
      for (const slotId of detachedResult.releasedSlotIds) {
        releasedSlotSet.add(slotId);
      }
      for (const cancelledChild of detachedResult.cancelledRunIds) {
        if (!visited.has(cancelledChild)) {
          queue.push(cancelledChild);
        }
      }
    }

    return {
      cancelledRunIds,
      releasedSlotIds: [...releasedSlotSet],
    } satisfies CancelRunCascadeResult;
  });

  const listPilotWorkflows: WorkflowCompositionPort["Service"]["listPilotWorkflows"] = Effect.fn(
    "WorkflowCompositionService.listPilotWorkflows",
  )(function* () {
    return listPilotWorkflowSummaries();
  });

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
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryWorkflowCompError({
        reason: "not_permitted",
        message: `Session subject ${session.subject} is not mapped to any project principal.`,
      });
    }
    return principalOpt.value;
  });

  const findProjectIdsForRun = Effect.fn("WorkflowCompositionRpc.findProjectIdsForRun")(function* (
    runId: FactoryRunId,
  ) {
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

    const projectSet = new Set<ProjectId>();
    const addRows = (rows: ReadonlyArray<{ readonly project_id: string | null }>) => {
      for (const row of rows) {
        if (row.project_id !== null && row.project_id.trim().length > 0) {
          projectSet.add(row.project_id as ProjectId);
        }
      }
    };

    if (existingTables.has("factory_workflow_calls")) {
      addRows(
        yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id
          FROM factory_workflow_calls
          WHERE parent_run_id = ${runId} OR child_run_id = ${runId}
        `.pipe(
          Effect.mapError((cause) => storeError("Failed querying workflow calls project", cause)),
        ),
      );
    }
    if (existingTables.has("factory_workflow_detached_tasks")) {
      addRows(
        yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id
          FROM factory_workflow_detached_tasks
          WHERE parent_run_id = ${runId} OR child_run_id = ${runId}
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
          WHERE run_id = ${runId} AND project_id IS NOT NULL
        `.pipe(
          Effect.mapError((cause) => storeError("Failed querying starter runs project", cause)),
        ),
      );
    }
    if (existingTables.has("factory_work_items")) {
      addRows(
        yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id
          FROM factory_work_items
          WHERE workflow_run_id = ${runId}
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
          WHERE run_id = ${runId}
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
          WHERE occupied_by_run_id = ${runId} AND occupied_by_project_id IS NOT NULL
        `.pipe(
          Effect.mapError((cause) => storeError("Failed querying scheduler slots project", cause)),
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
          WHERE a.run_id = ${runId}
        `.pipe(
          Effect.mapError((cause) => storeError("Failed querying request project map", cause)),
        ),
      );
    }

    return [...projectSet];
  });

  const ensureProjectsAuthorized = Effect.fn("WorkflowCompositionRpc.ensureProjectsAuthorized")(
    function* (session: C2RpcSession, runId: FactoryRunId, action: "read_request" | "steer") {
      const principal = yield* resolvePrincipal(session);
      if (principal.globalOperator) {
        return;
      }
      if (Option.isNone(rolesOpt)) {
        return yield* new FactoryWorkflowCompError({
          reason: "not_permitted",
          message: "ProjectRolePort is required to authorize workflow composition operations.",
        });
      }
      const projectIds = yield* findProjectIdsForRun(runId);
      // Fail closed when the run's project cannot be resolved from authoritative tables.
      if (projectIds.length === 0) {
        return yield* new FactoryWorkflowCompError({
          reason: "not_permitted",
          message: `Actor ${principal.actorId} is not permitted to perform ${action} on run ${runId} (project could not be resolved).`,
        });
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
            message: `Actor ${principal.actorId} is not permitted to perform ${action} on project ${projectId}.`,
          });
        }
      }
    },
  );

  const getCompositionTree: WorkflowCompositionRpc["Service"]["getCompositionTree"] = Effect.fn(
    "WorkflowCompositionRpc.getCompositionTree",
  )(function* (input, session) {
    yield* ensureProjectsAuthorized(session, input.rootRunId, "read_request");
    const nodes = yield* composition.getCompositionTree(input.rootRunId);
    return {
      rootRunId: input.rootRunId,
      nodes: [...nodes],
    };
  });

  const cancelNode: WorkflowCompositionRpc["Service"]["cancelNode"] = Effect.fn(
    "WorkflowCompositionRpc.cancelNode",
  )(function* (input, session) {
    yield* ensureProjectsAuthorized(session, input.runId, "steer");
    const result = yield* composition.cancelRunCascade(input.runId, input.reason);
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

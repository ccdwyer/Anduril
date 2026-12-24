import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import { FactoryWorkflowCompError, type WorkflowPin } from "@t3tools/contracts/factoryWorkflows";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import type { WorkflowStarterPort } from "./WorkflowStarterPort.ts";

export const makeAncestryCheck = (
  sql: SqlClient.SqlClient,
  starter: WorkflowStarterPort["Service"],
  limit?: number,
) =>
  Effect.fn("WorkflowComposition.checkAncestry")(function* (
    spec: {
      readonly parentRunId: FactoryRunId;
      readonly projectId: ProjectId;
      readonly ancestors?: ReadonlyArray<WorkflowPin>;
      readonly depth?: number;
    },
    target: string,
    replaying: boolean,
  ) {
    const maxDepth = limit !== undefined && Number.isSafeInteger(limit) ? Math.max(1, limit) : 8;
    const invalid = (message: string) =>
      new FactoryWorkflowCompError({ reason: "invalid_input", message });
    const unavailable = () =>
      new FactoryWorkflowCompError({
        reason: "store",
        message: "Could not verify workflow ancestry. Retry after checking run history.",
      });
    const depth = spec.depth ?? 0;
    if (
      !Number.isSafeInteger(depth) ||
      depth < 0 ||
      Math.max(depth, spec.ancestors?.length ?? 0) >= maxDepth
    ) {
      return yield* invalid(`Workflow composition max depth (${maxDepth}) exceeded or invalid.`);
    }
    const cycle = () => invalid(`Workflow composition cycle detected for "${target}".`);
    if (spec.ancestors?.some((pin) => `${pin.workflowName}@v${pin.version}` === target))
      return yield* cycle();
    let cursor = spec.parentRunId;
    let linked = true;
    const visited = new Set<FactoryRunId>();
    const [interpreter] = yield* sql`
      SELECT 1 FROM sqlite_master WHERE type='table' AND name='factory_interpreter_runs'
    `.pipe(Effect.mapError(unavailable));
    // Child interpreters have their own run IDs. The starter keeps the unscoped invocation key.
    const prefix = `proj-idem\u001f${spec.projectId}\u001f`;
    for (;;) {
      if (visited.has(cursor)) return yield* cycle();
      if (visited.size >= maxDepth)
        return yield* invalid(`Workflow composition max depth (${maxDepth}) exceeded.`);
      visited.add(cursor);
      const rows = yield* sql<{
        parent: string | null;
        name: string;
        version: number;
        project: string | null;
        source: string;
        status: string;
        independent: number;
      }>`
        SELECT parent_run_id AS parent, child_workflow_name AS name, child_version AS version,
          project_id AS project, 'call' AS source, status, 0 AS independent
        FROM factory_workflow_calls WHERE child_run_id = ${cursor}
        UNION ALL
        SELECT parent_run_id, target_workflow_name, target_version, project_id, 'task', status,
          cancellation_policy='independent'
        FROM factory_workflow_detached_tasks WHERE child_run_id = ${cursor}
        UNION ALL
        SELECT parent_run_id, workflow_name, version, project_id, 'starter', status, 0
        FROM factory_workflow_starter_runs WHERE run_id = ${cursor}
        ${
          interpreter
            ? sql`
          UNION ALL
          SELECT s.parent_run_id, i.workflow_id, i.version, i.project_id, 'interpreter',
                 CASE WHEN s.status = 'cancelled' THEN 'cancelled' ELSE i.status END,
                 EXISTS (SELECT 1 FROM factory_workflow_detached_tasks t
                   WHERE t.child_run_id=s.run_id AND t.project_id=i.project_id
                     AND t.parent_run_id=s.parent_run_id AND t.cancellation_policy='independent')
          FROM factory_interpreter_runs i
          LEFT JOIN factory_workflow_starter_runs s
            ON s.project_id = i.project_id AND s.workflow_name = i.workflow_id AND s.version = i.version
           AND s.idempotency_key = CASE
             WHEN substr(i.idempotency_key, 1, length(${prefix})) = ${prefix}
             THEN substr(i.idempotency_key, length(${prefix}) + 1)
             ELSE i.idempotency_key END
          WHERE i.run_id = ${cursor}
        `
            : sql``
        }
      `.pipe(Effect.mapError(unavailable));
      if (rows.some((row) => row.project !== null && row.project !== spec.projectId)) {
        return yield* new FactoryWorkflowCompError({
          reason: "not_permitted",
          message: "Workflow ancestry belongs to a different project.",
        });
      }
      const edges = rows.filter((row) => row.source === "call" || row.source === "task");
      if (edges.length > 1) return yield* invalid("Workflow run has multiple parent edges.");
      const live = yield* starter.getRunStatus(cursor).pipe(Effect.mapError(unavailable));
      if (
        (cursor === spec.parentRunId || (linked && !replaying)) &&
        (rows.some((row) => row.status === "cancelled") ||
          (Option.isSome(live) && live.value.status === "cancelled"))
      ) {
        return yield* new FactoryWorkflowCompError({
          reason: "cancelled",
          message: "The parent workflow was cancelled.",
        });
      }
      if (cursor === spec.parentRunId && !replaying) {
        const statuses = rows.map((row) => row.status);
        if (Option.isSome(live)) statuses.push(live.value.status);
        if (statuses.includes("budget_exceeded")) {
          return yield* new FactoryWorkflowCompError({
            reason: "budget_exceeded",
            message: "The parent workflow exhausted its budget.",
          });
        }
        if (statuses.some((status) => ["failed", "completed", "timed_out"].includes(status))) {
          return yield* invalid("The parent workflow already ended.");
        }
      }
      if (
        rows.some((row) => `${row.name}@v${row.version}` === target) ||
        (Option.isSome(live) && `${live.value.workflowName}@v${live.value.version}` === target)
      )
        return yield* cycle();
      const parent = (edges[0] ?? rows[0])?.parent;
      if (parent == null) return;
      // Independent tasks must still observe project, depth and cycle checks above their boundary.
      if (rows.some((row) => row.independent)) linked = false;
      cursor = FactoryRunId.make(parent);
    }
  });

import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId, FactoryRunId } from "@t3tools/contracts/factory";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runFactoryMigrations } from "../FactoryMigrations.ts";
import { runInterpreterMigrations } from "../interpreter/InterpreterMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { runFactoryExecutionMigrations } from "./ExecutionMigrations.ts";
import { readRunTrace } from "./RunTrace.ts";

it.effect("reads only the pinned workflow and scoped receipts under query_only", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runWorkflowCompositionMigrations();
    const input = { projectId: ProjectId.make("alpha"), requestId: FactoryRequestId.make("root") };
    const correlation = { ...input, correlationId: "corr", interpretedRunId: "run" };
    const digest = "a".repeat(64);
    yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id, project_id, request_id, interpreted_run_id, workflow_id, workflow_version, workflow_digest, created_at_ms, updated_at_ms)
      VALUES ('corr','alpha','root','run','wf',1,${digest},1,1)`;
    yield* sql`INSERT INTO factory_interpreter_runs
      (run_id, project_id, workflow_id, version, canonical_sha256, template_pins_json, node_ids_json,
       definition_snapshot_json, input_json, idempotency_key, status, current_node_id, completed_node_ids_json,
       execution_context_json, pinned_at_ms, started_at_ms, updated_at_ms)
      VALUES ('run','alpha','wf',1,${digest},'{}','["build"]',
        '{"nodes":[{"nodeId":"build","kind":"step","label":"Build","prompt":"private"}],"edges":[]}',
        '{}','key','running','build','[]','{}',1,1,1)`;
    yield* sql`INSERT INTO factory_dispatch_outbox
      (dispatch_id,correlation_id,node_id,step_id,attempt_id,provider_family,model,status,created_at_ms,updated_at_ms,project_id,request_id)
      VALUES ('1','corr','build','build','run:build','codex','known','completed',1,1,'alpha','root'),
             ('2','corr','build','build','run:build:repair','codex','private','completed',1,1,'beta','root'),
             ('3','corr','build','build','old:build','codex','private','completed',1,1,'alpha','root'),
             ('4','corr','other','other','run:other','codex','private','completed',1,1,'alpha','root')`;
    yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=1, cost_usd=0.42, settled_at_ms=2`;
    yield* sql`INSERT INTO factory_events VALUES
      ('root',1,'e','agent',1,1,'{"requestId":"other","runId":"run","late":false,"receivedAt":2,"label":"private","kind":"action"}')`;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`PRAGMA query_only = ON`;
        const trace = yield* readRunTrace(
          sql,
          input,
          correlation,
          () => false,
          () => null,
        );
        assert.deepStrictEqual(
          trace.dispatches.map((d) => d.model),
          ["known"],
        );
        assert.deepStrictEqual(trace.activity, []);
        assert.isUndefined(trace.pausedCheck);
        assert.isUndefined(trace.waitsForCheck);
        assert.strictEqual(trace.dispatches[0]?.pendingDebitDispatchId, "1");
        assert.notInclude(JSON.stringify(trace), "private");
        yield* sql`PRAGMA query_only = OFF`;
      }),
    );
    yield* sql`INSERT INTO factory_paused_checks (run_id,node_id,project_id,request_id,action_id,
        revision,attempt,message,paused_at_ms,ends_at_ms)
      VALUES ('run','build','alpha','root','test','head',1,'did not run',1,2)`;
    const readCheck = readRunTrace(
      sql,
      input,
      correlation,
      () => false,
      () => null,
    ).pipe(Effect.map((trace) => [trace.pausedCheck, trace.waitsForCheck]));
    assert.deepStrictEqual(yield* readCheck, ["build", true]);
    yield* sql`UPDATE factory_paused_checks SET paused_at_ms=NULL`;
    // It runs again, so there is still nothing to approve.
    assert.deepStrictEqual(yield* readCheck, [undefined, true]);
    yield* sql`UPDATE factory_dispatch_outbox SET debit_pending=0,turn_id='accepted',tariff_json='{"effort":"high"}' WHERE dispatch_id='1'`;
    const settled = yield* readRunTrace(
      sql,
      input,
      correlation,
      () => false,
      () => null,
    );
    assert.isNull(settled.dispatches[0]?.pendingDebitDispatchId);
    assert.isNull(settled.dispatches[0]?.estimatedCostUsd);
    assert.isNull(settled.dispatches[0]?.pricingNote);
    assert.strictEqual(settled.dispatches[0]?.effort, "high");
    // A provider that ran subagents without reporting their usage is charged an estimate for them.
    yield* sql`UPDATE factory_dispatch_outbox
      SET usage_json='{"inputTokens":1,"outputTokens":1,"unmeasuredTurns":2,"unreportedSubagentTurns":2}'
      WHERE dispatch_id='1'`;
    assert.strictEqual(
      (yield* readRunTrace(
        sql,
        input,
        correlation,
        () => false,
        () => null,
      )).dispatches[0]?.pricingNote,
      "The provider did not report what its subagents used, so Factory charged an estimate for 2 subagent turns.",
    );
    yield* sql`UPDATE factory_dispatch_outbox SET usage_json=NULL WHERE dispatch_id='1'`;
    // The estimate is the dispatcher's own, from the row's pinned tariff, as settle would charge.
    yield* sql`UPDATE factory_dispatch_outbox SET tariff_json='{"pinned":true}' WHERE dispatch_id='1'`;
    const priced = (record: { readonly model: string; readonly tariff?: unknown }) =>
      record.model === "known" && JSON.stringify(record.tariff) === '{"pinned":true}' ? 0.25 : null;
    for (const status of ["reserved", "dispatched"]) {
      yield* sql`UPDATE factory_dispatch_outbox SET status=${status},settled_at_ms=NULL,cost_usd=NULL WHERE dispatch_id='1'`;
      const abandoned = yield* readRunTrace(sql, input, correlation, () => false, priced);
      assert.strictEqual(abandoned.dispatches[0]?.unconfirmedDispatchId, "1");
      assert.strictEqual(abandoned.dispatches[0]?.estimatedCostUsd, 0.25);
      assert.notInclude(JSON.stringify(abandoned), "pinned");
      const unpriced = yield* readRunTrace(
        sql,
        input,
        correlation,
        () => false,
        () => null,
      );
      assert.isNull(unpriced.dispatches[0]?.estimatedCostUsd);
      const active = yield* readRunTrace(sql, input, correlation, (id) => id === "1", priced);
      assert.isNull(active.dispatches[0]?.unconfirmedDispatchId);
      assert.isNull(active.dispatches[0]?.estimatedCostUsd);
    }
    assert.isNull(settled.dispatches[0]?.resolution);
    yield* sql`UPDATE factory_dispatch_outbox SET status='failed',settled_at_ms=3,cost_usd=0.25 WHERE dispatch_id='1'`;
    yield* sql`INSERT INTO factory_dispatch_resolutions
      (dispatch_id, project_id, request_id, actor_id, reason, outcome, cost_usd, created_at_ms)
      VALUES ('1','alpha','root','owner','private reason','settled_estimate',0.25,3)`;
    const resolved = yield* readRunTrace(sql, input, correlation, () => false, priced);
    assert.deepStrictEqual(resolved.dispatches[0]?.resolution, {
      actorId: "owner",
      outcome: "settled_estimate",
      costUsd: 0.25,
      createdAtMs: 3,
    });
    assert.isNull(resolved.dispatches[0]?.estimatedCostUsd);
    assert.notInclude(JSON.stringify(resolved), "private");
    yield* sql`UPDATE factory_execution_correlations SET workflow_digest='changed'`;
    assert.strictEqual(
      (yield* Effect.flip(
        readRunTrace(
          sql,
          input,
          correlation,
          () => false,
          () => null,
        ),
      )).reason,
      "not_found",
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("lists the request's earlier runs before the current one, never their errors", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runFactoryMigrations();
    yield* runInterpreterMigrations();
    yield* runFactoryExecutionMigrations();
    yield* runWorkflowCompositionMigrations();
    const input = { projectId: ProjectId.make("alpha"), requestId: FactoryRequestId.make("root") };
    const digest = "a".repeat(64);
    yield* sql`INSERT INTO factory_execution_correlations
      (correlation_id, project_id, request_id, outer_run_id, interpreted_run_id, workflow_id, workflow_version, workflow_digest, created_at_ms, updated_at_ms)
      VALUES ('corr','alpha','root','b','interp-run-b','wf',1,${digest},1,1)`;
    const run = (id: string, status: string, startedAtMs: number, requestId: string) =>
      sql`INSERT INTO factory_interpreter_runs
        (run_id, project_id, workflow_id, version, canonical_sha256, template_pins_json, node_ids_json,
         definition_snapshot_json, input_json, idempotency_key, status, current_node_id, completed_node_ids_json,
         execution_context_json, failure_reason, pinned_at_ms, started_at_ms, updated_at_ms)
        VALUES (${`interp-run-${id}`},'alpha','wf',1,${digest},'{}','["build"]','{"nodes":[],"edges":[]}',
          ${JSON.stringify({ requestId })},${id},${status},NULL,'[]','{}','private failure',
          ${startedAtMs},${startedAtMs},${startedAtMs})`;
    const starter = (id: string, parent: string | null) =>
      sql`INSERT INTO factory_workflow_starter_runs
        (run_id, workflow_name, version, idempotency_key, project_id, parent_run_id, status, started_at_ms)
        VALUES (${id},'wf',1,${id},'alpha',${parent},'running',1)`;
    yield* run("a", "failed", 1, "root");
    yield* starter("a", null);
    yield* run("child", "completed", 3, "root");
    yield* starter("child", "a");
    yield* run("other", "failed", 4, "elsewhere");
    yield* starter("other", null);
    yield* run("b", "running", 5, "root");
    yield* starter("b", null);
    const trace = yield* readRunTrace(
      sql,
      input,
      { ...input, correlationId: "corr", interpretedRunId: "interp-run-b" },
      () => false,
      () => null,
    );
    assert.strictEqual(trace.runId, "interp-run-b");
    assert.deepStrictEqual(trace.runs, [
      { runId: FactoryRunId.make("interp-run-a"), status: "failed", startedAtMs: 1 },
      { runId: FactoryRunId.make("interp-run-b"), status: "running", startedAtMs: 5 },
    ]);
    assert.notInclude(JSON.stringify(trace), "private");
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

import { assert, describe, it } from "@effect/vitest";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { runFactoryExecutionMigrations } from "../execution/ExecutionMigrations.ts";
import { runFactorySteeringMigrations } from "../steering/SteeringMigrations.ts";
import { runWorkflowCompositionMigrations } from "../workflows/WorkflowCompositionMigrations.ts";
import { readNeedsYou, readWaitingRequestIds } from "./NeedsYouRead.ts";
import { readOpenQuestions } from "./OpenQuestions.ts";

const policy = { dueSoonMs: 10 * 60_000, overdueMs: 30 * 60_000 };
const t0 = 1_765_540_800_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const owners: Record<string, string | null> = { alpha: "olga", beta: "ben", gamma: null };
const ownerOf = (projectId: ProjectId) => Effect.succeed(owners[projectId] ?? null);

const op = (
  id: string,
  projectId: string,
  extra: Partial<FactoryWorkItemOperation> = {},
): FactoryWorkItemOperation =>
  ({
    workItemId: `wi-${id}`,
    projectId,
    requestId: `req-${id}`,
    pendingApprovals: 0,
    approver: null,
    budgetHold: null,
    ...extra,
  }) as FactoryWorkItemOperation;

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runFactorySteeringMigrations();
  const command = (id: string, requestId: string, author: string, state = "received") =>
    sql`INSERT INTO factory_steering_commands(command_id,payload_json,request_id,author,kind,step_id,
      seen_attempt_id,expected_intent_revision,received_at,delivery_state)
      VALUES (${id},'{}',${requestId},${author},'send','step:build','attempt-1',1,${iso(t0)},${state})`;
  const hold = (
    id: string,
    requestId: string,
    createdAt: string,
    level: string | null = null,
    recipient: string | null = null,
    state = "held",
  ) =>
    sql`INSERT INTO factory_steering_holds(hold_id,command_id,request_id,step_id,state,classification,
      created_at,escalation_level,escalation_recipient)
      VALUES (${id},${id},${requestId},'step:build',${state},'ambiguous',${createdAt},${level},${recipient})`;
  return { sql, command, hold };
});

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("readNeedsYou", () => {
  it.effect(
    "finds the oldest blocked request across projects with one owner for every viewer",
    () =>
      run(
        Effect.gen(function* () {
          const { sql, command, hold } = yield* seed;
          yield* command("c-a", "req-a", "amy");
          yield* hold("c-a", "req-a", iso(t0 + 5 * 60_000));
          yield* command("c-b", "req-b", "bob", "blocked");
          yield* sql`INSERT INTO factory_steering_blocked_escalations(command_id,blocked_reason,escalated_by,recipient,escalated_at)
          VALUES ('c-b','tool_unavailable','system','someone-else',${iso(t0)})`;
          const rows = yield* readNeedsYou(sql, [op("a", "alpha"), op("b", "beta")], {
            nowMs: t0 + 12 * 60_000,
            policy,
            ownerOf,
          });
          assert.deepStrictEqual(rows.get("wi-b"), {
            kind: "blocked",
            sinceMs: t0,
            also: [],
            owner: "ben",
            role: "project_owner",
            sla: {
              state: "due_soon",
              ageMs: 12 * 60_000,
              dueAtMs: t0 + policy.overdueMs,
              changesAtMs: t0 + policy.overdueMs,
            },
          });
          assert.strictEqual(rows.get("wi-a")?.kind, "hold");
          assert.strictEqual(rows.get("wi-a")?.owner, "amy");
          assert.strictEqual(rows.get("wi-a")?.sla.state, "on_track");
        }),
      ),
  );

  it.effect("follows the hold's escalation: author recipient, then the current project owner", () =>
    run(
      Effect.gen(function* () {
        const { sql, command, hold } = yield* seed;
        yield* command("c-a", "req-a", "amy");
        yield* hold("c-a", "req-a", iso(t0), "author", "rita");
        yield* command("c-b", "req-b", "bob");
        yield* hold("c-b", "req-b", iso(t0), "owner", "former-owner");
        yield* command("c-c", "req-c", "cy");
        yield* hold("c-c", "req-c", iso(t0), "owner", "former-owner");
        yield* command("c-d", "req-d", "di");
        yield* hold("c-d", "req-d", iso(t0), null, null, "released");
        const rows = yield* readNeedsYou(
          sql,
          [op("a", "alpha"), op("b", "beta"), op("c", "gamma"), op("d", "alpha")],
          { nowMs: t0, policy, ownerOf },
        );
        assert.strictEqual(rows.get("wi-a")?.owner, "rita");
        assert.strictEqual(rows.get("wi-b")?.owner, "ben");
        assert.strictEqual(rows.get("wi-c")?.owner, null);
        assert.isFalse(rows.has("wi-d"), "A released hold needs nobody");
      }),
    ),
  );

  it.effect("ignores the board's per-viewer hold times and reads approvals from the board", () =>
    run(
      Effect.gen(function* () {
        const { sql } = yield* seed;
        const rows = yield* readNeedsYou(
          sql,
          [
            op("viewer", "alpha", { holdSinceMs: t0 }),
            op("role", "alpha", {
              pendingApprovals: 1,
              approvalOpenedAtMs: t0,
              approver: "role:owner",
            }),
            op("person", "beta", { pendingApprovals: 1, approvalOpenedAtMs: t0, approver: "pat" }),
            op("budget", "beta", { budgetHold: "max_cost_usd" }),
          ],
          { nowMs: t0 + policy.overdueMs, policy, ownerOf },
        );
        assert.isFalse(rows.has("wi-viewer"));
        assert.strictEqual(rows.get("wi-role")?.owner, "olga");
        assert.strictEqual(rows.get("wi-role")?.sla.state, "overdue");
        assert.strictEqual(rows.get("wi-person")?.owner, "pat");
        assert.strictEqual(rows.get("wi-budget")?.owner, "ben");
        assert.strictEqual(rows.get("wi-budget")?.sla.state, "unknown");
      }),
    ),
  );

  it.effect("shows an unreadable hold time as unknown and works before steering is installed", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const before = yield* readNeedsYou(sql, [op("a", "alpha")], { nowMs: t0, policy, ownerOf });
        assert.strictEqual(before.size, 0);
        const { command, hold } = yield* seed;
        yield* command("c-a", "req-a", "amy");
        yield* hold("c-a", "req-a", "not a time");
        const after = yield* readNeedsYou(sql, [op("a", "alpha")], { nowMs: t0, policy, ownerOf });
        assert.strictEqual(after.get("wi-a")?.sinceMs, null);
        assert.strictEqual(after.get("wi-a")?.sla.state, "unknown");
      }),
    ),
  );
});

describe("readWaitingRequestIds", () => {
  it.effect(
    "names every request with an open hold, blocked command, Stop restart or decision",
    () =>
      run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepStrictEqual(yield* readWaitingRequestIds(sql), []);
          const { command, hold } = yield* seed;
          yield* command("c-hold", "req-hold", "amy");
          yield* hold("c-hold", "req-hold", iso(t0));
          yield* command("c-released", "req-released", "amy");
          yield* hold("c-released", "req-released", iso(t0), null, null, "released");
          yield* command("c-blocked", "req-blocked", "bob", "blocked");
          yield* sql`INSERT INTO factory_steering_blocked_escalations(command_id,blocked_reason,escalated_by,recipient,escalated_at)
          VALUES ('c-blocked','tool_unavailable','system','ben',${iso(t0)})`;
          yield* sql`INSERT INTO factory_steering_stops(command_id,payload_json,request_id,attempt_id,state,received_at)
          VALUES ('s-1','{}','req-stop','attempt-1','applied',${iso(t0)})`;
          yield* sql`INSERT INTO factory_steering_stop_holds(command_id,request_id,step_id,stopped_at,
          cursor_attempt_id,cursor_epoch,state,escalated_at)
          VALUES ('s-1','req-stop','step:build',${iso(t0)},'attempt-1',0,'not_holding',${iso(t0)})`;
          yield* sql`INSERT INTO factory_steering_decisions(decision_id,card_json,state,opened_at,request_id)
          VALUES ('d-open','{}','open',${iso(t0)},'req-decision'),
            ('d-done','{}','decided',${iso(t0)},'req-decided')`;
          assert.deepStrictEqual((yield* readWaitingRequestIds(sql)).toSorted(), [
            "req-blocked",
            "req-decision",
            "req-hold",
            "req-stop",
          ]);
        }),
      ),
  );

  it.effect("names running requests held on budget or waiting to be reconciled", () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runFactoryExecutionMigrations();
        yield* runWorkflowCompositionMigrations();
        const correlation = (id: string, status = "running") =>
          sql`INSERT INTO factory_execution_correlations(correlation_id,project_id,request_id,pm_thread_id,
            outer_run_id,interpreted_run_id,status,created_at_ms,updated_at_ms)
            VALUES (${`corr-${id}`},'alpha',${`req-${id}`},${`req-${id}`},${`outer-${id}`},${`run-${id}`},${status},1,1)`;
        const starter = (id: string, error: string) =>
          sql`INSERT INTO factory_workflow_starter_runs(run_id,workflow_name,version,idempotency_key,project_id,
            status,error_message,started_at_ms)
            VALUES (${`outer-${id}`},'build',1,${`key-${id}`},'alpha','pending',${error},1)`;
        const wakeup = (id: string, status: string, error: string | null) =>
          sql`INSERT INTO factory_approval_wakeups(wakeup_id,decision_id,correlation_id,interpreted_run_id,gate_id,
            intent_revision,status,last_error,created_at_ms)
            VALUES (${`wake-${id}`},${`dec-${id}`},${`corr-${id}`},${`run-${id}`},'gate',0,${status},${error},1)`;
        yield* correlation("budget");
        yield* starter("budget", "[budget_cap_reached]");
        yield* correlation("member");
        yield* starter(
          "member",
          "Node build failed (budget_cap_reached): Member spending limit reached for this project.",
        );
        yield* correlation("approval-budget", "waiting_approval");
        yield* wakeup("approval-budget", "pending", "Resume refused [budget_cap_reached].");
        yield* correlation("resume-failed");
        yield* wakeup("resume-failed", "failed", null);
        yield* correlation("unconfirmed");
        yield* wakeup("unconfirmed", "pending", "Outcome and cost for disp-1 are unconfirmed.");
        yield* correlation("debit");
        yield* starter("debit", "Pending budget debit for disp-2: settle it first.");
        // Finished work and unrelated refusals are not waits.
        yield* correlation("merged", "merged");
        yield* starter("merged", "[budget_cap_reached]");
        yield* correlation("checkout");
        yield* starter("checkout", "The checkout is unavailable.");
        yield* correlation("question");
        yield* sql`CREATE TABLE factory_interpreter_runs(run_id TEXT, definition_snapshot_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_runtime_requests(runtime_request_id TEXT, thread_id TEXT, kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_v2_projection_runs(run_id TEXT, thread_id TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT)`;
        yield* sql`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT, occurred_at TEXT, command_id TEXT, application_event_version INTEGER NOT NULL DEFAULT 1)`;
        yield* sql`INSERT INTO factory_dispatch_outbox(dispatch_id,correlation_id,node_id,step_id,attempt_id,
          provider_family,model,status,project_id,request_id,thread_id,created_at_ms,updated_at_ms)
          VALUES('d','corr-question','build','step','a','codex','m','dispatched','alpha','req-question','builder',1,1)`;
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
          VALUES ('q','builder','user_input','pending',${iso(t0)},NULL,'{}')`;
        assert.deepStrictEqual((yield* readWaitingRequestIds(sql)).toSorted(), [
          "req-approval-budget",
          "req-budget",
          "req-debit",
          "req-member",
          "req-question",
          "req-resume-failed",
          "req-unconfirmed",
        ]);

        const statements: Statement.Statement<unknown>[] = [];
        assert.lengthOf(
          yield* readOpenQuestions(sql).pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              statements.push(statement);
              return Effect.succeed(statement);
            }),
          ),
          1,
        );
        const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${statements.at(-1)!}`;
        // Every finished turn keeps its 'dispatched' status, so only this partial index stays small.
        assert.include(
          plan.map((row) => row.detail).join("\n"),
          "d USING INDEX factory_dispatch_pending_by_project",
        );
      }),
    ),
  );
});

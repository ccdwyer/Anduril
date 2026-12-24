import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { FactoryNeedsYou } from "@t3tools/contracts/factoryInbox";
import type { FactoryWorkItemOperation } from "@t3tools/contracts/factoryIntake";
import { decisionGateRole, FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { openCheck } from "../distributed/PausedChecks.ts";
import { readOpenQuestions } from "./OpenQuestions.ts";
import { actingFor, boardWaits, firstWait, oldestFirst, rowFromWaits } from "./NeedsYou.ts";
import type { SlaPolicy } from "./SlaState.ts";

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

interface SteeringWait {
  readonly requestId: string;
  readonly kind: "hold" | "blocked" | "stop";
  readonly sinceMs: number | null;
  /** Holds only: who it is with before it reaches the project owner. */
  readonly level: string | null;
  readonly recipient: string | null;
  readonly author: string | null;
}

const isProjectRole = Schema.is(FactoryProjectRole);

/**
 * The board's hold times are filtered to the viewer, so read the steering rows Team.ts merges for
 * every viewer alike. A hold is with its author, then the escalation recipient, then the project
 * owner; a gate waits on everyone able to decide it; the rest is with the board's acting role.
 */
export const readNeedsYou = Effect.fn("Inbox.readNeedsYou")(function* (
  sql: SqlClient.SqlClient,
  operations: readonly FactoryWorkItemOperation[],
  input: {
    readonly nowMs: number;
    readonly policy: SlaPolicy | null;
    readonly ownerOf: (projectId: ProjectId) => Effect.Effect<string | null>;
    /** Everyone in the project who meets the role now, by actor id. */
    readonly decidersOf?: (
      projectId: ProjectId,
      role: FactoryProjectRole,
    ) => Effect.Effect<readonly string[]>;
  },
) {
  const requestIds = [...new Set(operations.flatMap((op) => (op.requestId ? [op.requestId] : [])))];
  const tables = new Set(
    (yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type='table' AND name IN
      ('factory_steering_holds','factory_steering_blocked_escalations','factory_steering_stop_holds',
       'factory_steering_decisions')`).map((row) => row.name),
  );
  const ms = (column: string) =>
    sql.unsafe(`CASE WHEN julianday(${column}) IS NOT NULL
      THEN CAST(ROUND(unixepoch(${column},'subsec')*1000) AS INTEGER) END`);
  const ids = encodeIds(requestIds);
  const waits: SteeringWait[] = [];
  if (requestIds.length && tables.has("factory_steering_holds"))
    waits.push(
      ...(yield* sql<SteeringWait>`SELECT h.request_id AS requestId,'hold' AS kind,${ms("h.created_at")} AS sinceMs,
        h.escalation_level AS level,h.escalation_recipient AS recipient,c.author AS author
        FROM factory_steering_holds h LEFT JOIN factory_steering_commands c USING(command_id)
        WHERE h.state='held' AND h.request_id IN (SELECT value FROM json_each(${ids}))`),
    );
  if (requestIds.length && tables.has("factory_steering_blocked_escalations"))
    waits.push(
      ...(yield* sql<SteeringWait>`SELECT c.request_id AS requestId,'blocked' AS kind,${ms("e.escalated_at")} AS sinceMs,
        NULL AS level,NULL AS recipient,NULL AS author
        FROM factory_steering_blocked_escalations e JOIN factory_steering_commands c USING(command_id)
        WHERE c.delivery_state='blocked' AND c.withdrawn_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM factory_steering_commands next WHERE next.resend_of=c.command_id)
          AND c.request_id IN (SELECT value FROM json_each(${ids}))`),
    );
  if (requestIds.length && tables.has("factory_steering_stop_holds"))
    waits.push(
      ...(yield* sql<SteeringWait>`SELECT request_id AS requestId,'stop' AS kind,${ms("escalated_at")} AS sinceMs,
        NULL AS level,NULL AS recipient,NULL AS author
        FROM factory_steering_stop_holds
        WHERE state='not_holding' AND escalated_at IS NOT NULL
          AND request_id IN (SELECT value FROM json_each(${ids}))`),
    );
  const byRequest = Map.groupBy(waits.toSorted(oldestFirst), (wait) => wait.requestId);
  // The board names the gate's first eligible member when it opened; the role says who can decide.
  const gateRole = new Map<string, FactoryProjectRole>();
  if (requestIds.length && tables.has("factory_steering_decisions") && input.decidersOf)
    for (const gate of yield* sql<{
      requestId: string;
      requiredRole: string | null;
      owner: string | null;
    }>`SELECT request_id AS requestId,json_extract(card_json,'$.requiredRole') AS requiredRole,
        json_extract(card_json,'$.owner') AS owner
      FROM factory_steering_decisions WHERE state='open' AND json_valid(card_json)
        AND request_id IN (SELECT value FROM json_each(${ids}))
      ORDER BY opened_at DESC,decision_id DESC`) {
      const role = decisionGateRole({
        owner: gate.owner ?? "",
        ...(isProjectRole(gate.requiredRole) ? { requiredRole: gate.requiredRole } : {}),
      });
      if (isProjectRole(role)) gateRole.set(gate.requestId, role);
    }
  const owners = new Map<ProjectId, string | null>();
  const projectOwner = Effect.fnUntraced(function* (projectId: ProjectId) {
    if (!owners.has(projectId)) owners.set(projectId, yield* input.ownerOf(projectId));
    return owners.get(projectId) ?? null;
  });
  const result = new Map<string, FactoryNeedsYou>();
  for (const op of operations) {
    const mine = (op.requestId && byRequest.get(op.requestId)) || [];
    const first = (kind: SteeringWait["kind"]) => mine.find((wait) => wait.kind === kind);
    const steering = (["hold", "blocked", "stop"] as const).flatMap((kind) => {
      const wait = first(kind);
      return wait ? [{ kind, sinceMs: wait.sinceMs }] : [];
    });
    const waits = [...steering, ...boardWaits(op, false)];
    const row = rowFromWaits(waits, input.nowMs, input.policy);
    const named = firstWait(waits);
    if (!row || !named) continue;
    const hold = first("hold");
    if (row.kind === "hold" && hold?.level !== "owner") {
      const owner =
        hold?.level === "author" ? (hold.recipient ?? hold.author) : (hold?.author ?? null);
      result.set(op.workItemId, { ...row, owner });
      continue;
    }
    const gate = named.kind === "approval" && op.requestId ? gateRole.get(op.requestId) : undefined;
    if (gate && input.decidersOf) {
      const deciders = yield* input.decidersOf(op.projectId, gate);
      result.set(op.workItemId, {
        ...row,
        owner: null,
        role: "approver",
        deciderRole: gate,
        deciders: [...deciders],
      });
      continue;
    }
    // A role-only approver ("role:owner") or no named person falls to the current project owner.
    const acting = actingFor(op, named);
    const person = acting?.actorId && !acting.actorId.startsWith("role:") ? acting.actorId : null;
    const role = acting && (person || acting.role !== "approver") ? acting.role : "project_owner";
    const owner = person ?? (role === "project_owner" ? yield* projectOwner(op.projectId) : null);
    result.set(op.workItemId, { ...row, owner, role });
  }
  return result;
});

/**
 * M5-1: every request with an open steering wait, decision, budget hold or reconcile wait, so the
 * inbox reads them before filling its page with older quiet work. Budget and reconcile use a
 * superset of the board's rules (any matching refusal on a running request): this only orders, and
 * listing still applies the viewer's access.
 */
export const readWaitingRequestIds = Effect.fn("Inbox.readWaitingRequestIds")(function* (
  sql: SqlClient.SqlClient,
) {
  const tables = new Set(
    (yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type='table' AND name IN
      ('factory_steering_holds','factory_steering_blocked_escalations','factory_steering_stop_holds',
       'factory_steering_decisions','factory_execution_correlations','factory_workflow_starter_runs',
       'factory_approval_wakeups','factory_paused_checks')`).map((row) => row.name),
  );
  type Row = { readonly request_id: string };
  const rows: Row[] = [];
  if (tables.has("factory_steering_holds"))
    rows.push(
      ...(yield* sql<Row>`SELECT request_id FROM factory_steering_holds WHERE state='held'`),
    );
  if (tables.has("factory_steering_blocked_escalations"))
    rows.push(
      ...(yield* sql<Row>`SELECT c.request_id FROM factory_steering_blocked_escalations e
        JOIN factory_steering_commands c USING(command_id)
        WHERE c.delivery_state='blocked' AND c.withdrawn_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM factory_steering_commands next WHERE next.resend_of=c.command_id)`),
    );
  if (tables.has("factory_steering_stop_holds"))
    rows.push(
      ...(yield* sql<Row>`SELECT request_id FROM factory_steering_stop_holds
        WHERE state='not_holding' AND escalated_at IS NOT NULL`),
    );
  if (tables.has("factory_steering_decisions"))
    rows.push(
      ...(yield* sql<Row>`SELECT request_id FROM factory_steering_decisions
        WHERE state='open' AND request_id IS NOT NULL`),
    );
  for (const question of yield* readOpenQuestions(sql))
    rows.push({ request_id: question.requestId });
  // The refusal texts BoardOperations reads as a budget hold or an unconfirmed dispatch.
  const refused = (error: string) =>
    sql.unsafe(`(${error} GLOB '*budget_cap_reached*' OR ${error} GLOB '*Pending budget debit for *'
      OR ${error} GLOB '*are unconfirmed.*')`);
  const running = sql`c.status IN ('running','waiting_approval')`;
  if (tables.has("factory_execution_correlations") && tables.has("factory_workflow_starter_runs"))
    rows.push(
      ...(yield* sql<Row>`SELECT c.request_id FROM factory_workflow_starter_runs s
        JOIN factory_execution_correlations c ON c.outer_run_id=s.run_id AND c.project_id=s.project_id
        WHERE s.status='pending' AND ${refused("s.error_message")} AND ${running}`),
    );
  if (tables.has("factory_execution_correlations") && tables.has("factory_approval_wakeups"))
    rows.push(
      ...(yield* sql<Row>`SELECT c.request_id FROM factory_approval_wakeups a
        JOIN factory_execution_correlations c ON c.correlation_id=a.correlation_id
        WHERE (a.status='failed' OR (a.status='pending' AND ${refused("a.last_error")})) AND ${running}`),
    );
  if (tables.has("factory_paused_checks"))
    rows.push(
      ...(yield* sql<Row>`SELECT p.request_id FROM factory_paused_checks p
        JOIN factory_interpreter_runs r ON ${openCheck(sql)} WHERE p.paused_at_ms IS NOT NULL`),
    );
  return [...new Set(rows.map((row) => row.request_id))];
});

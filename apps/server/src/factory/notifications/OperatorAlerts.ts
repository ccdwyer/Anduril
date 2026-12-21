import { FACTORY_NOTIFICATIONS_PLUGIN } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isPersonWait, type PersonWaitKind, readPersonWaits } from "./PersonWaits.ts";
import { mayDeliver, targetsFor } from "./WorkflowNotifications.ts";

/**
 * Things only a person can resolve. They reach the destinations of every enabled, unfiltered
 * "blocked" rule: a rule scoped to one workflow or step was not asked about the whole project.
 * A build that waits for a person goes to the "waiting" rules instead, which have no filters.
 */
export type OperatorAlertKind =
  | "budget_breached"
  | "verify_blocked"
  | "turn_runaway"
  | "lesson_flagged"
  | PersonWaitKind;

export interface OperatorAlertInput {
  readonly projectId: string;
  readonly kind: OperatorAlertKind;
  /** The candidate, the budget scope or the key of the wait the alert is about. */
  readonly subject: string;
  readonly reason: string;
  readonly requestId: string | null;
  readonly runId: string | null;
}

export type OperatorAlertDelivery = "queued" | "no_channel" | "repeat_suppressed";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const recentMs = 7 * 24 * 60 * 60_000;

const unfilteredRules = (
  sql: SqlClient.SqlClient,
  projectId: string,
  usable: string,
  trigger: "blocked" | "waiting" = "blocked",
) => sql`
  FROM factory_notification_policies p JOIN json_each(p.rules_json) rule
  WHERE p.seq=(SELECT MAX(seq) FROM factory_notification_policies WHERE project_id=${projectId})
    AND p.enabled=1 AND rule.value->>'enabled'=1 AND rule.value->>'trigger'=${trigger}
    AND rule.value->>'workflowId' IS NULL AND rule.value->>'nodeId' IS NULL
    AND EXISTS (SELECT 1 FROM json_each(${usable}) t
      WHERE t.value->>0=rule.value->>'target' AND t.value->>1=rule.value->>'fingerprint')
    AND EXISTS (SELECT 1 FROM factory_plugin_project_bindings b
      WHERE b.project_id=${projectId} AND b.plugin_name=${FACTORY_NOTIFICATIONS_PLUGIN}
        AND b.enabled=1 AND b.requires_review=0)`;

const usableTargets = Effect.fn("OperatorAlerts.usableTargets")(function* (projectId: string) {
  const targets = yield* targetsFor(projectId);
  return encodeJson(targets.map((t) => [t.id, t.fingerprint]));
});

/**
 * Records the alert and queues it on the workflow notification queue, which tracks delivery.
 * A blocked verification that repeats the same reason for the same candidate, or a second runaway
 * alert for the same run, is sent once more, marked repeated, and then only recorded. One wait for a
 * person is one alert, however long it lasts. Nothing here starts a rerun.
 */
export const raiseOperatorAlert = Effect.fn("OperatorAlerts.raise")(function* (
  input: OperatorAlertInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const usable = yield* usableTargets(input.projectId);
  const wait = isPersonWait(input.kind);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // A runaway run's counts keep climbing, so its repeats match on the run alone.
      const sameReason =
        wait || input.kind === "turn_runaway" ? sql`1=1` : sql`reason=${input.reason}`;
      const [prior] = yield* sql<{ count: number; seq: number | null }>`
        SELECT COUNT(*) AS count,MAX(seq) AS seq FROM factory_operator_alerts
        WHERE project_id=${input.projectId} AND kind=${input.kind}
          AND subject=${input.subject} AND ${sameReason}`;
      if (wait && prior?.seq != null)
        return { seq: prior.seq, delivery: "repeat_suppressed" as const, repeated: true };
      const suppressesRepeats = input.kind === "verify_blocked" || input.kind === "turn_runaway";
      const repeats = suppressesRepeats ? (prior?.count ?? 0) : 0;
      const [alert] = yield* sql<{ seq: number }>`
        INSERT INTO factory_operator_alerts
          (project_id,kind,subject,reason,request_id,run_id,repeated,delivery,at_ms)
        VALUES (${input.projectId},${input.kind},${input.subject},${input.reason},
          ${input.requestId},${input.runId},${repeats > 0 ? 1 : 0},'queued',${now})
        RETURNING seq`;
      const seq = alert!.seq;
      let delivery: OperatorAlertDelivery = "repeat_suppressed";
      if (repeats < 2) {
        const queued = yield* sql<{ seq: number }>`
          INSERT OR IGNORE INTO factory_notification_events
            (policy_seq,project_id,run_id,workflow_id,node_id,target,fingerprint,event,checkpoint,at_ms)
          SELECT p.seq,${input.projectId},${input.runId ?? input.requestId ?? input.subject},
            'operator',NULL,rule.value->>'target',rule.value->>'fingerprint',${input.kind},${-seq},${now}
          ${unfilteredRules(sql, input.projectId, usable, wait ? "waiting" : "blocked")}
          RETURNING seq`;
        delivery = queued.length > 0 ? "queued" : "no_channel";
      }
      if (delivery !== "queued")
        yield* sql`UPDATE factory_operator_alerts SET delivery=${delivery} WHERE seq=${seq}`;
      return { seq, delivery, repeated: repeats > 0 };
    }),
  );
});

/** Raises the alert and logs every way it can fail to reach a person, without failing the caller. */
export const raiseOperatorAlertLogged = (input: OperatorAlertInput) =>
  raiseOperatorAlert(input).pipe(
    Effect.tap(({ delivery, seq }) =>
      delivery === "no_channel"
        ? Effect.logWarning("Factory operator alert has no notification destination", {
            seq,
            projectId: input.projectId,
            kind: input.kind,
          })
        : Effect.void,
    ),
    Effect.catchCause((cause) =>
      Effect.logError("Factory operator alert could not be recorded", {
        projectId: input.projectId,
        kind: input.kind,
        subject: input.subject,
        cause,
      }),
    ),
  );

const waitReason: Record<PersonWaitKind, string> = {
  question_asked: "The builder asked a question.",
  check_paused: "A check could not run.",
};

/**
 * Alerts about builds that wait for a person, in the projects with a rule for them. It reads what is
 * open now, so a restart or a freeze loses nothing: what still waits afterwards is sent then.
 */
export const queueWaitAlerts = Effect.fn("OperatorAlerts.queueWaits")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* mayDeliver(sql))) return;
  const projects = yield* sql<{ projectId: string }>`SELECT b.project_id AS projectId
    FROM factory_plugin_project_bindings b JOIN factory_notification_policies p ON p.seq=(
      SELECT MAX(seq) FROM factory_notification_policies WHERE project_id=b.project_id)
    WHERE b.plugin_name=${FACTORY_NOTIFICATIONS_PLUGIN} AND b.enabled=1 AND b.requires_review=0
      AND p.enabled=1 AND EXISTS (SELECT 1 FROM json_each(p.rules_json) rule
        WHERE rule.value->>'enabled'=1 AND rule.value->>'trigger'='waiting')`;
  const waits = yield* readPersonWaits(
    sql,
    projects.map((row) => row.projectId),
  );
  for (const { projectId, kind, key, requestId, runId } of waits)
    yield* raiseOperatorAlertLogged({
      projectId,
      kind,
      subject: key,
      reason: waitReason[kind],
      requestId,
      runId,
    });
});

/** Whether alerts for this project reach anyone, and how many recent ones did not. */
export const readAlertChannel = Effect.fn("OperatorAlerts.readAlertChannel")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
) {
  const usable = yield* usableTargets(projectId);
  const since = (yield* Clock.currentTimeMillis) - recentMs;
  const [channel] = yield* sql<{ configured: number; undelivered: number; approved: number }>`
    SELECT EXISTS (SELECT 1 ${unfilteredRules(sql, projectId, usable)}) AS configured,
      EXISTS (SELECT 1 FROM factory_steering_decisions d
        WHERE d.state='closed' AND d.action='approve' AND d.decision_id GLOB 'gate:*'
          AND CASE WHEN json_valid(d.card_json) THEN
            json_extract(d.card_json,'$.projectId')=${projectId}
            AND json_extract(d.card_json,'$.binding.build') IS NOT NULL
            AND json_extract(d.card_json,'$.binding.headRevision') IS NOT NULL
            AND COALESCE(json_extract(d.card_json,'$.requiredRole'),substr(json_extract(d.card_json,'$.owner'),6)) IN ('gate_approver','owner')
          END) AS approved,
      (SELECT COUNT(*) FROM factory_operator_alerts a
        WHERE a.project_id=${projectId} AND a.at_ms>=${since} AND (a.delivery='no_channel'
          OR (a.delivery='queued' AND NOT EXISTS (SELECT 1 FROM factory_notification_events q
            WHERE q.checkpoint=-a.seq AND q.state NOT IN ('rejected','unknown','held','superseded'))))
      ) AS undelivered`;
  return {
    configured: channel?.configured === 1,
    ...(channel?.approved === 1 ? { hasApprovedBuild: true } : {}),
    undeliveredAlerts: channel?.undelivered ?? 0,
  };
});

/** For `anduril doctor`: projects whose recent alerts reached no one. Safe on any database. */
export const readUndeliveredAlerts = Effect.fn("OperatorAlerts.readUndeliveredAlerts")(function* (
  sql: SqlClient.SqlClient,
  now: number,
) {
  const [installed] = yield* sql`SELECT 1 FROM sqlite_schema
    WHERE type='table' AND name='factory_operator_alerts'`;
  if (!installed) return [];
  return yield* sql<{ projectId: string; noChannel: number; failed: number }>`
    SELECT a.project_id AS projectId,
      SUM(a.delivery='no_channel') AS noChannel,
      SUM(a.delivery='queued' AND NOT EXISTS (SELECT 1 FROM factory_notification_events q
        WHERE q.checkpoint=-a.seq AND q.state NOT IN ('rejected','unknown','held','superseded'))) AS failed
    FROM factory_operator_alerts a WHERE a.at_ms>=${now - recentMs}
    GROUP BY a.project_id HAVING noChannel>0 OR failed>0 ORDER BY a.project_id`;
});

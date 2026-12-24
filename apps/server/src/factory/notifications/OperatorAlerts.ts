import { FACTORY_NOTIFICATIONS_PLUGIN } from "@t3tools/contracts/factoryPlugins";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { type PersonWait, type PersonWaitKind, readPersonWaits } from "./PersonWaits.ts";
import { canOwnRules, mayDeliver, targetsFor } from "./WorkflowNotifications.ts";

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
  readonly kind: Exclude<OperatorAlertKind, PersonWaitKind>;
  /** The candidate, or the budget scope, the alert is about. */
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
 * alert for the same run, is sent once more, marked repeated, and then only recorded. Nothing here starts a rerun.
 */
export const raiseOperatorAlert = Effect.fn("OperatorAlerts.raise")(function* (
  input: OperatorAlertInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const usable = yield* usableTargets(input.projectId);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // A runaway run's counts keep climbing, so its repeats match on the run alone.
      const sameReason = input.kind === "turn_runaway" ? sql`1=1` : sql`reason=${input.reason}`;
      const [prior] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM factory_operator_alerts
        WHERE project_id=${input.projectId} AND kind=${input.kind}
          AND subject=${input.subject} AND ${sameReason}`;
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
          ${unfilteredRules(sql, input.projectId, usable)}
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
  question_reminder: "The builder's question closes soon.",
  check_paused: "A check could not run.",
};

/**
 * One alert row for each wait, however long it lasts. Every pass queues it for the destinations that
 * have not had it: also for one that was unusable before, or whose event was canceled unsent.
 */
const queueWait = Effect.fn("OperatorAlerts.queueWait")(function* (
  sql: SqlClient.SqlClient,
  { projectId, kind, key, requestId, runId, toldByMs }: PersonWait,
  usable: string,
  ownerHasAccess: boolean,
) {
  const now = yield* Clock.currentTimeMillis;
  // A first alert that was held back or sent late already names the time, so nothing follows it.
  const rules = sql`${unfilteredRules(sql, projectId, usable, "waiting")}
    ${
      toldByMs === undefined
        ? sql``
        : sql`AND EXISTS (SELECT 1 FROM factory_operator_alerts a
            JOIN factory_notification_events told ON told.checkpoint=-a.seq AND told.event=a.kind
              AND told.target=rule.value->>'target' AND told.fingerprint=rule.value->>'fingerprint'
            WHERE a.project_id=${projectId} AND a.kind='question_asked' AND a.subject=${key}
              AND told.state IN ('delivered','rejected','unknown') AND told.attempted_ms<=${toldByMs})`
    }`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      // Nobody to remind is no undelivered alert.
      if (toldByMs !== undefined && !(yield* sql`SELECT 1 ${rules} LIMIT 1`).length) return;
      const [prior] = yield* sql<{ seq: number }>`SELECT seq FROM factory_operator_alerts
        WHERE project_id=${projectId} AND kind=${kind} AND subject=${key} ORDER BY seq LIMIT 1`;
      const seq =
        prior?.seq ??
        (yield* sql<{ seq: number }>`INSERT INTO factory_operator_alerts
          (project_id,kind,subject,reason,request_id,run_id,delivery,at_ms)
          VALUES (${projectId},${kind},${key},${waitReason[kind]},${requestId},${runId},'no_channel',${now})
          RETURNING seq`)[0]!.seq;
      // Sending would hold it again at once while the rule's owner has no access.
      const unsent = ownerHasAccess
        ? sql`state IN ('superseded','run_advanced','held')`
        : sql`state IN ('superseded','run_advanced')`;
      // The same address keeps its rate limit.
      const queued = yield* sql`
        INSERT INTO factory_notification_events
          (policy_seq,project_id,run_id,workflow_id,node_id,target,fingerprint,event,checkpoint,at_ms)
        SELECT p.seq,${projectId},${runId ?? requestId},'operator',NULL,rule.value->>'target',
          rule.value->>'fingerprint',${kind},${-seq},${now}
        ${rules}
        ON CONFLICT(checkpoint,target,event) DO UPDATE SET state='pending',
          policy_seq=excluded.policy_seq,at_ms=excluded.at_ms,fingerprint=excluded.fingerprint,
          attempted_ms=CASE WHEN fingerprint=excluded.fingerprint THEN attempted_ms END
        WHERE ${unsent}
        RETURNING seq`;
      if (queued.length)
        yield* sql`UPDATE factory_operator_alerts SET delivery='queued' WHERE seq=${seq}`;
      else if (!prior)
        yield* Effect.logWarning("Factory operator alert has no notification destination", {
          seq,
          projectId,
          kind,
        });
    }),
  );
});

/**
 * Alerts about builds that wait for a person, in the projects with a rule for them. It reads what is
 * open now, so a restart or a freeze loses nothing: what still waits afterwards is sent then.
 */
export const queueWaitAlerts = Effect.fn("OperatorAlerts.queueWaits")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* mayDeliver(sql))) return;
  const projects = yield* sql<{ projectId: string; actor: string }>`
    SELECT b.project_id AS projectId,p.actor
    FROM factory_plugin_project_bindings b JOIN factory_notification_policies p ON p.seq=(
      SELECT MAX(seq) FROM factory_notification_policies WHERE project_id=b.project_id)
    WHERE b.plugin_name=${FACTORY_NOTIFICATIONS_PLUGIN} AND b.enabled=1 AND b.requires_review=0
      AND p.enabled=1 AND EXISTS (SELECT 1 FROM json_each(p.rules_json) rule
        WHERE rule.value->>'enabled'=1 AND rule.value->>'trigger'='waiting')`;
  for (const { projectId, actor } of projects)
    yield* Effect.gen(function* () {
      const waits = yield* readPersonWaits(sql, projectId);
      if (!waits.length) return;
      const usable = yield* usableTargets(projectId);
      const access = yield* Effect.result(canOwnRules(projectId, actor));
      for (const wait of waits)
        yield* queueWait(sql, wait, usable, access._tag === "Success" && access.success);
    }).pipe(
      // One project that can't be read must not keep the others from their alerts.
      Effect.catchCause((cause) =>
        Effect.logError("Factory could not look for builds that wait for a person", {
          projectId,
          cause,
        }),
      ),
    );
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

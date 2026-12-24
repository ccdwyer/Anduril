// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind each approved target to its server-only endpoint digest.
import * as NodeCrypto from "node:crypto";

import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  FACTORY_NOTIFICATIONS_PLUGIN,
  FactoryPluginError,
  NotificationRule,
  type PluginManifest,
  type PluginProjectBinding,
} from "@t3tools/contracts/factoryPlugins";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { readStoredText, requestName } from "../intake/core/RequestName.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import type { OperatorAlertKind } from "./OperatorAlerts.ts";
import {
  isPersonWait,
  type PersonWait,
  type PersonWaitKind,
  readPersonWaits,
} from "./PersonWaits.ts";
import { readControlMode } from "../steering/FactoryDrainControl.ts";

export const notificationManifest: PluginManifest = {
  name: FACTORY_NOTIFICATIONS_PLUGIN,
  version: TrimmedNonEmptyString.make("1.0.0"),
  kind: "action",
  capabilities: [TrimmedNonEmptyString.make("workflow.notify")],
  secretNames: [],
  configSchema: {
    type: "object",
    required: ["rules"],
    additionalProperties: false,
    properties: { rules: { type: "array", items: { type: "object" } } },
  },
};

// Only server configuration can introduce a URL. Neither policy storage nor
// the list response includes URLs (Slack embeds the credential in the path).
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const alias = /^[a-zA-Z0-9._-]{1,64}$/;
const claimLifetimeMs = 60_000;
const accessRetryDelayMs = 60_000;
const rateLimitDelayMs = 60_000;

function retryDelayMs(header: string | undefined, now: number) {
  const value = header?.trim();
  if (!value) return rateLimitDelayMs;
  const delay = /^\d+$/.test(value)
    ? Number(value) * 1_000
    : value.endsWith(" GMT")
      ? Date.parse(value) - now
      : NaN;
  return Number.isNaN(delay) ? rateLimitDelayMs : Math.max(rateLimitDelayMs, delay);
}

const localTime = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));
const parseQuietHours = Schema.decodeUnknownOption(
  Schema.Struct({ start: localTime, end: localTime, timeZone: Schema.NonEmptyString }),
);

function quietNow(value: unknown, now: number) {
  if (value === undefined) return false;
  const hours = Option.getOrUndefined(parseQuietHours(value));
  if (!hours || hours.start === hours.end) return null;
  const { start, end, timeZone } = hours;
  try {
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
    }).format(now);
    return start < end ? time >= start && time < end : time >= start || time < end;
  } catch {
    return null;
  }
}

/** Where this destination's readers open the app. Null when the address can't be used as a link. */
function appOrigin(value: unknown) {
  if (value === undefined) return undefined;
  const url = typeof value === "string" ? URL.parse(value) : null;
  // The app only runs at the root of its address.
  return url &&
    url.protocol === "https:" &&
    url.href === `${url.origin}/` &&
    !/[?#@\s\\]/.test(url.href + value)
    ? url.origin
    : null;
}

const targetId = {
  projectId: ProjectId,
  id: Schema.String.check(Schema.isPattern(alias)),
};
const hasTargetId = Schema.is(Schema.Struct(targetId));
const targetSchema = Schema.Struct({
  ...targetId,
  format: Schema.Literals(["generic", "slack"]),
  url: Schema.String,
  quietHours: Schema.optionalKey(Schema.Unknown),
  appUrl: Schema.optionalKey(Schema.Unknown),
});
const isTarget = Schema.is(targetSchema);
const isProjectId = Schema.is(ProjectId);
const isActorId = Schema.is(SteeringAuthorId);
const parseTargets = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
export const targetsFor = Effect.fn("WorkflowNotifications.targetsFor")(function* (
  projectId?: string,
) {
  const raw = yield* Config.String("T3CODE_FACTORY_NOTIFICATION_TARGETS_JSON").pipe(
    Effect.orElseSucceed(() => "[]"),
  );
  // An invalid entry must not disable unrelated projects. Even a malformed
  // duplicate makes the destination ambiguous, so reserve its alias first.
  const targets = new Map<string, typeof targetSchema.Type | null>();
  for (const target of Option.getOrElse(parseTargets(raw), () => [])) {
    if (!hasTargetId(target) || (projectId !== undefined && target.projectId !== projectId))
      continue;
    const key = encodeJson([target.projectId, target.id]);
    targets.set(key, !targets.has(key) && isTarget(target) ? target : null);
  }
  const now = yield* Clock.currentTimeMillis;
  return [...targets.values()].flatMap((t) => {
    if (!t) return [];
    const quiet = quietNow(t.quietHours, now);
    if (quiet === null) return [];
    const url = URL.parse(t.url);
    if (
      !url ||
      !/^https:\/\//i.test(t.url) ||
      /[\s\\#]/.test(t.url) ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (t.format === "slack" && url.origin !== "https://hooks.slack.com")
    )
      return [];
    return [
      {
        ...t,
        quiet,
        app: appOrigin(t.appUrl),
        fingerprint: NodeCrypto.createHash("sha256")
          .update(t.format + "\n" + t.url)
          .digest("hex"),
      },
    ];
  });
});

// A decision can close before the interpreter resumes. A later visit to the same
// node also invalidates a rate-limited alert from the earlier checkpoint.
const runAdvanced = (sql: SqlClient.SqlClient) => sql`
  ((q.event='lane_entered' AND EXISTS (
    SELECT 1 FROM factory_interpreter_checkpoints c
    WHERE c.run_id=q.run_id AND c.seq>q.checkpoint
      AND (c.status='cancelled' OR (q.attempted_ms IS NOT NULL AND EXISTS (
        SELECT 1 FROM factory_notification_events newer
        WHERE newer.checkpoint=c.seq AND newer.target=q.target AND newer.fingerprint=q.fingerprint
          AND newer.project_id=q.project_id AND newer.run_id=q.run_id AND newer.state='delivered'
      )))
  )) OR (q.event IN ('needs_attention','blocked') AND (
    q.checkpoint IS NOT (
      SELECT MAX(c.seq) FROM factory_interpreter_checkpoints c WHERE c.run_id=q.run_id
    ) OR (q.event='needs_attention' AND EXISTS (
      SELECT 1 FROM factory_interpreter_runs r
      JOIN factory_steering_decisions d ON d.decision_id=r.pending_decision_id
      WHERE r.run_id=q.run_id AND r.project_id=q.project_id AND d.state='closed'
        AND CASE WHEN json_valid(d.card_json) THEN json_extract(d.card_json,'$.projectId')=q.project_id END
    ))
  )))`;

export const readNotificationSummary = Effect.fn("WorkflowNotifications.readSummary")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const targets = yield* targetsFor(projectId);
  // Reads must expose interrupted sends even when freeze prevents queue maintenance.
  const now = yield* Clock.currentTimeMillis;
  const cutoff = now - claimLifetimeMs;
  const receipts = yield* sql<{
    seq: number;
    runId: string;
    target: string;
    fingerprint: string;
    trigger: string;
    status: string;
    atMs: number;
  }>`
    SELECT seq,run_id AS runId,target,fingerprint,event AS "trigger",CASE WHEN state='sending' AND attempted_ms < ${cutoff} THEN 'unknown'
      WHEN state='pending' AND ${runAdvanced(sql)} THEN 'run_advanced'
      WHEN state='pending' AND (SELECT access_retry_at_ms FROM factory_notification_policies WHERE seq=q.policy_seq) > ${now} THEN 'access_pending'
      ELSE state END AS status,at_ms AS atMs
    FROM factory_notification_events q WHERE project_id=${projectId} ORDER BY seq DESC LIMIT 12
  `;
  return {
    notificationTargets: targets.map(({ id, format, app }) => ({
      id,
      format,
      appUrl: app ? ("set" as const) : app === null ? ("invalid" as const) : ("missing" as const),
    })),
    notificationReceipts: receipts.map(({ fingerprint, ...receipt }) =>
      receipt.status === "pending" &&
      targets.some((t) => t.id === receipt.target && t.fingerprint === fingerprint && t.quiet)
        ? { ...receipt, status: "quiet_hours" }
        : receipt,
    ),
  };
});

const parseRules = Schema.decodeUnknownOption(Schema.Array(NotificationRule), {
  onExcessProperty: "error",
});
export const recordPolicy = Effect.fn("WorkflowNotifications.recordPolicy")(function* (
  sql: SqlClient.SqlClient,
  binding: PluginProjectBinding,
  actor: SteeringAuthorId,
) {
  const targets = yield* targetsFor(binding.projectId);
  const rules = Option.getOrUndefined(parseRules(binding.config.rules));
  if (!rules || rules.length > 32 || (binding.enabled && !rules.some((rule) => rule.enabled))) {
    return yield* new FactoryPluginError({
      reason: "invalid_config",
      message:
        "Choose up to 32 valid notification rules. An active policy requires an enabled rule.",
    });
  }
  if (rules.some((rule) => rule.trigger === "waiting" && (rule.workflowId || rule.nodeId))) {
    return yield* new FactoryPluginError({
      reason: "invalid_config",
      message:
        "A rule for questions and checks that couldn’t run covers the whole project. Remove its workflow and step.",
    });
  }
  const pinned = [];
  for (const rule of rules) {
    if (!alias.test(rule.target)) {
      return yield* new FactoryPluginError({
        reason: "invalid_config",
        message:
          "Use a destination alias only, including for paused rules. Configure URLs on the server.",
      });
    }
    const target = targets.find((t) => t.id === rule.target);
    if (binding.enabled && rule.enabled && !target)
      return yield* new FactoryPluginError({
        reason: "invalid_config",
        message: "Select a configured destination in this project.",
      });
    pinned.push({ ...rule, fingerprint: target?.fingerprint ?? "" });
  }
  yield* sql`UPDATE factory_notification_events SET state='superseded'
       WHERE project_id=${binding.projectId} AND state='pending'`;
  yield* sql`INSERT INTO factory_notification_policies(project_id,actor,at_ms,enabled,rules_json)
    VALUES(${binding.projectId},${actor},${binding.updatedAtMs},${binding.enabled ? 1 : 0},${encodeJson(pinned)})`;
});

interface Delivery {
  seq: number;
  policy_seq: number;
  project_id: string;
  run_id: string;
  workflow_id: string;
  node_id: string | null;
  target: string;
  fingerprint: string;
  event: string;
  checkpoint: number;
  attempted_ms: number | null;
}

const alertTitle: Record<OperatorAlertKind, string> = {
  budget_breached: "Budget cap reached",
  verify_blocked: "Verification blocked",
  turn_runaway: "Turn hit its runaway limit",
  lesson_flagged: "Builder lesson flagged",
  question_asked: "The agent asked a question",
  question_reminder: "Little time left to answer",
  check_paused: "A check couldn’t run",
};

const utcTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const utcText = (atMs: number) => `${utcTime.format(atMs)} UTC`;
/** Slack shows each reader their own local time. The text after | is for apps that can't. */
const slackTime = (atMs: number) =>
  `<!date^${Math.floor(atMs / 1000)}^{time} {date_short_pretty}|${utcText(atMs)}>`;
// Some builders work on while their question is open, so nothing here says that the build waits.
const answerText = (time: string | null) =>
  time === null
    ? "Answer while the builder is still working. After that the question closes."
    : `Answer by ${time}. After that the question closes, and the build stops if it still waits for the answer. Starting it again costs another turn.`;
// The question and the check's output may hold code or secrets, so the message only says what to
// do and until when.
const waitText: Record<PersonWaitKind, (time: string | null) => string> = {
  question_asked: answerText,
  question_reminder: answerText,
  check_paused: (time) => `Run the check again by ${time} or the build ends.`,
};

/** Titles can come from anyone who can open an issue. One line, empty when nothing in it shows. */
export function plainTitle(title: string) {
  const line = title
    .replace(/[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/[\p{Cc}\p{Z}\u2800]+/gu, " ")
    .trim();
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(line)) return "";
  const letters = Array.from(line);
  return letters.length > 120 ? letters.slice(0, 119).join("").trimEnd() + "…" : line;
}

// Without an address for the destination, the link is a path on the operator's own Anduril host.
const readAlert = Effect.fn("WorkflowNotifications.readAlert")(function* (
  sql: SqlClient.SqlClient,
  seq: number,
  app: string | null | undefined,
  wait: PersonWait | undefined,
) {
  const [row] = yield* sql<{
    kind: string;
    subject: string;
    reason: string;
    project_id: string;
    request_id: string | null;
    repeated: number;
  }>`SELECT kind,subject,reason,project_id,request_id,repeated FROM factory_operator_alerts WHERE seq=${seq}`;
  if (!row) return undefined;
  const environment = yield* Effect.serviceOption(ServerEnvironment);
  const env = Option.isSome(environment) ? yield* environment.value.getEnvironmentId : null;
  const search = new URLSearchParams({
    ...(env ? { env } : {}),
    factoryProject: row.project_id,
    ...(row.request_id ? { section: "run", request: row.request_id } : {}),
  });
  // The alert goes out without its title when that can't be read. It never carries the person's own
  // first words, which the stored text may not hold.
  const title =
    (wait &&
      (yield* readStoredText(sql, wait.projectId, wait.requestId).pipe(
        Effect.orElseSucceed(() => null),
      ))) ??
    "";
  return {
    kind: row.kind,
    subject: wait ? requestName(title) || plainTitle(title) || wait.requestId : row.subject,
    reason: wait
      ? waitText[wait.kind](wait.dueAtMs === null ? null : utcText(wait.dueAtMs))
      : row.reason,
    ...(wait?.dueAtMs != null && {
      dueAtMs: wait.dueAtMs,
      dueAt: DateTime.formatIso(DateTime.makeUnsafe(wait.dueAtMs)),
    }),
    requestId: row.request_id,
    repeated: row.repeated === 1,
    link: `${app ?? ""}/workflows?${search}`,
  };
});

/** The wait behind a queued alert, or null once a person acted or the build ended. */
const openWait = Effect.fn("WorkflowNotifications.openWait")(function* (
  sql: SqlClient.SqlClient,
  projectId: string,
  seq: number,
) {
  const [alert] = yield* sql<{ kind: string; subject: string }>`
    SELECT kind,subject FROM factory_operator_alerts WHERE seq=${seq}`;
  const waits = yield* readPersonWaits(sql, projectId);
  return waits.find((wait) => wait.kind === alert?.kind && wait.key === alert.subject) ?? null;
});

type Post = (
  url: string,
  body: string,
  key: string,
) => Effect.Effect<{ status: number; retryAfter?: string | undefined }, "unknown">;
const post: Post = Effect.fn("WorkflowNotifications.post")((url, body, key) =>
  HttpClient.execute(
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.bodyText(body, "application/json"),
      HttpClientRequest.setHeader("idempotency-key", key),
    ),
  ).pipe(
    Effect.map((response) => ({
      status: response.status,
      retryAfter: response.headers["retry-after"],
    })),
    // Webhook credentials may be in the path or query of the HTTP span.
    Effect.withTracerEnabled(false),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout(10_000),
    Effect.mapError(() => "unknown" as const),
  ),
);

// Slack reads <…> as mentions and links. Look-alikes keep the text readable without that meaning.
const inert = (text: string) =>
  text.replace(/[<>&]/g, (sign) => (sign === "<" ? "‹" : sign === ">" ? "›" : "＆"));

function slackBody(
  alert: Effect.Success<ReturnType<typeof readAlert>>,
  event: Pick<Delivery, "event" | "project_id" | "workflow_id" | "run_id">,
) {
  const options = { mrkdwn: false, unfurl_links: false, unfurl_media: false };
  if (!alert)
    return {
      text: inert(`Factory · ${event.event} · ${event.workflow_id} · ${event.run_id}`),
      ...options,
    };
  const heading = `Factory · ${alertTitle[alert.kind as OperatorAlertKind] ?? alert.kind}${alert.repeated ? " (repeated)" : ""}`;
  const project = plainTitle(event.project_id);
  const link = alert.link.replaceAll("&", "&amp;");
  const line = (...parts: string[]) => [...parts.map(inert), link].join(" · ");
  if (!isPersonWait(alert.kind)) {
    const subject = alert.kind === "verify_blocked" ? `candidate ${alert.subject}` : alert.subject;
    return { text: line(heading, project, subject, alert.reason), ...options };
  }
  // A title can hold an address or an @name, which Slack makes clickable in `text`. It shows
  // plain_text as typed, so the title is only there. `text` is the preview in a notification. Slack
  // turns a date into local time only in mrkdwn.
  return {
    text: line(heading, project, alert.reason),
    ...options,
    blocks: [
      {
        type: "section",
        text: {
          type: "plain_text",
          emoji: false,
          text: [heading, inert(`${alert.subject} · ${project}`)].join("\n"),
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          verbatim: true,
          text: waitText[alert.kind](alert.dueAtMs === undefined ? null : slackTime(alert.dueAtMs)),
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          verbatim: true,
          text: alert.link.startsWith("/") ? link : `<${link}|Open the request>`,
        },
      },
    ],
  };
}

/** Nothing leaves during a freeze or while a restored copy is being checked. */
export const mayDeliver = Effect.fn("WorkflowNotifications.mayDeliver")(function* (
  sql: SqlClient.SqlClient,
) {
  if ((yield* readControlMode(sql)) === "freeze") return false;
  const [recovery] = yield* sql<{ mode: string }>`
    SELECT mode FROM factory_restore_recovery_state WHERE singleton_id=1`;
  return !recovery || recovery.mode === "normal";
});

/** Whether the person who saved a project's rules may still have its alerts sent. */
export const canOwnRules = Effect.fn("WorkflowNotifications.canOwnRules")(function* (
  projectId: string,
  actorId: string,
) {
  const roles = yield* ProjectRolePort;
  if (!isProjectId(projectId) || !isActorId(actorId)) return false;
  return yield* roles.canAccessProject({ projectId, actorId, action: "manage_fleet" });
});

// A crash after claiming is ambiguous. Never replay it as a new external post.
export const dispatchNext = Effect.fn("WorkflowNotifications.dispatchNext")(function* (
  send: Post = post,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const next = yield* sql.withTransaction(
    Effect.gen(function* () {
      if (!(yield* mayDeliver(sql))) return;
      yield* sql`UPDATE factory_notification_events SET state='unknown' WHERE state='sending' AND attempted_ms < ${now - claimLifetimeMs}`;
      const candidate = (excludeQuiet = sql`TRUE`) =>
        sql<Delivery & { actor: string; advanced: number; enabled: number }>`
      SELECT q.*,p.actor,(${runAdvanced(sql)}) AS advanced,
        p.enabled AND p.project_id=q.project_id AND EXISTS (
          SELECT 1 FROM factory_plugin_project_bindings b
          WHERE b.project_id=q.project_id AND b.plugin_name=${FACTORY_NOTIFICATIONS_PLUGIN}
            AND b.enabled=1 AND b.requires_review=0
        ) AS enabled
      FROM factory_notification_events q
      JOIN factory_notification_policies p ON p.seq=q.policy_seq
      WHERE q.state='pending' AND ${excludeQuiet} AND (p.access_retry_at_ms IS NULL OR p.access_retry_at_ms <= ${now})
        AND (q.attempted_ms IS NULL OR q.attempted_ms <= ${now - rateLimitDelayMs})
      ORDER BY q.seq LIMIT 1`;
      const [first] = yield* candidate();
      if (!first) return;
      const targets = yield* targetsFor();
      // Skip quiet destinations without consuming an attempt or blocking unrelated projects.
      let event = first;
      if (
        !first.advanced &&
        targets.some(
          (t) =>
            t.quiet &&
            t.projectId === first.project_id &&
            t.id === first.target &&
            t.fingerprint === first.fingerprint,
        )
      ) {
        const quiet = targets.filter((t) => t.quiet).map((t) => [t.projectId, t.id, t.fingerprint]);
        const [eligible] = yield* candidate(
          sql`(q.project_id,q.target,q.fingerprint) NOT IN (SELECT value->>0,value->>1,value->>2 FROM json_each(${encodeJson(quiet)}))`,
        );
        if (!eligible) return;
        event = eligible;
      }
      const read = isPersonWait(event.event)
        ? yield* Effect.result(openWait(sql, event.project_id, -event.checkpoint))
        : undefined;
      if (read?._tag === "Failure") {
        // Out of the way of the other projects. The next search that can read this one queues it again.
        yield* sql`UPDATE factory_notification_events SET state='held' WHERE seq=${event.seq}`;
        yield* Effect.logWarning("Factory notification held: the build could not be read", {
          seq: event.seq,
          projectId: event.project_id,
          event: event.event,
          cause: read.failure,
        });
        return;
      }
      const wait = read?.success;
      if (event.advanced || wait === null) {
        yield* sql`UPDATE factory_notification_events SET state='run_advanced' WHERE seq=${event.seq}`;
        return;
      }
      const access = yield* Effect.result(canOwnRules(event.project_id, event.actor));
      if (access._tag === "Failure" && access.failure.reason === "store") {
        // No POST was attempted. Keep the delivery retry and let other projects proceed.
        yield* sql`UPDATE factory_notification_policies SET access_retry_at_ms=${now + accessRetryDelayMs}
          WHERE seq=${event.policy_seq}`;
        return;
      }
      const target = targets.find(
        (t) =>
          t.projectId === event.project_id &&
          t.id === event.target &&
          t.fingerprint === event.fingerprint,
      );
      if (!event.enabled || access._tag === "Failure" || !access.success || !target) {
        yield* sql`UPDATE factory_notification_events SET state='held' WHERE seq=${event.seq}`;
        yield* Effect.logWarning("Factory notification held: destination or access changed", {
          seq: event.seq,
          projectId: event.project_id,
          event: event.event,
          target: event.target,
        });
        return;
      }
      // Every read is done before the claim, so only the POST can leave the outcome open.
      const alert =
        event.checkpoint < 0
          ? yield* readAlert(sql, -event.checkpoint, target.app, wait)
          : undefined;
      yield* sql`UPDATE factory_notification_events SET state='sending',attempted_ms=${now} WHERE seq=${event.seq}`;
      return { event, target, alert };
    }),
  );
  if (!next) return;
  const { event, target, alert } = next;
  const key = "factory-" + event.seq + "-" + event.checkpoint + "-" + event.run_id;
  const body =
    target.format === "slack"
      ? slackBody(alert, event)
      : {
          id: key,
          event: event.event,
          projectId: event.project_id,
          workflowId: event.workflow_id,
          runId: event.run_id,
          nodeId: event.node_id,
          ...(alert ? { alert } : {}),
        };
  const outcome = yield* Effect.result(
    send(target.url, encodeJson(body), NodeCrypto.createHash("sha256").update(key).digest("hex")),
  );
  // Only an explicit rate limit gets a second attempt. A policy edit during
  // the POST must supersede this intent just like any other pending delivery.
  if (outcome._tag === "Success" && outcome.success.status === 429 && event.attempted_ms === null) {
    const receivedAt = yield* Clock.currentTimeMillis;
    const retryAt = receivedAt + retryDelayMs(outcome.success.retryAfter, receivedAt);
    // Reject unrepresentable deadlines instead of retrying before Retry-After.
    if (Number.isSafeInteger(retryAt)) {
      // Pending rows become eligible one minute after attempted_ms. Shift that
      // baseline for longer hints, retaining compatibility with existing rows.
      const baseline = retryAt - rateLimitDelayMs;
      const [receipt] = yield* sql<{ state: "pending" | "superseded" }>`
        UPDATE factory_notification_events SET state=CASE WHEN policy_seq=(
          SELECT MAX(seq) FROM factory_notification_policies WHERE project_id=${event.project_id}
        ) THEN 'pending' ELSE 'superseded' END, attempted_ms=${baseline}
        WHERE seq=${event.seq} AND state='sending' RETURNING state`;
      return receipt?.state;
    }
  }
  const state =
    outcome._tag === "Failure"
      ? "unknown"
      : outcome.success.status >= 200 && outcome.success.status < 300
        ? "delivered"
        : "rejected";
  yield* sql`UPDATE factory_notification_events SET state=${state} WHERE seq=${event.seq} AND state='sending'`;
  if (state !== "delivered")
    yield* Effect.logWarning("Factory notification was not delivered", {
      seq: event.seq,
      projectId: event.project_id,
      event: event.event,
      target: event.target,
      state,
    });
  return state;
});

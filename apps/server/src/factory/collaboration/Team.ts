import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TeamInboxCursor, type TeamInboxEscalation } from "@t3tools/contracts/factoryCollaboration";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { activePresence, readSharedPresence } from "./Presence.ts";
import { ProjectAccessGuard } from "../roles/ProjectAccessGuard.ts";
import { readEscalationDeadlines } from "../steering/SteeringResolution.ts";

const decode = Schema.decodeUnknownEffect(
  Schema.Struct({
    projectId: ProjectId,
    expectedActorId: SteeringAuthorId,
    snoozed: Schema.optionalKey(Schema.Boolean),
    after: Schema.optionalKey(TeamInboxCursor),
  }),
);
export const handleTeam = Effect.fn("Factory.team")(
  function* (request: HttpServerRequest.HttpServerRequest, session: ProjectRoleSession) {
    const {
      projectId,
      expectedActorId,
      after,
      snoozed = false,
    } = yield* decode(yield* request.json.pipe(Effect.orElseSucceed(() => null)));
    const guard = yield* ProjectAccessGuard;
    const roles = yield* ProjectRolePort;
    const sql = yield* SqlClient.SqlClient;
    const sharedPresence = yield* readSharedPresence(
      projectId,
      yield* Clock.currentTimeMillis,
      guard.assertProjectAccess(session, projectId, "read_request"),
    );
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const { actorId } = yield* guard.assertProjectAccess(session, projectId, "read_request");
        if (actorId !== expectedActorId) return HttpServerResponse.empty({ status: 403 });
        const members = yield* roles.listProjectMembers(projectId);
        // Steering authorizes the current owner. Keep the original escalation recipient as history.
        const owner = members
          .filter((member) => member.roles.includes("owner"))
          .map((member) => member.actorId)
          .sort()[0];
        const now = yield* Clock.currentTimeMillis;
        // Keep the inbox scoped even if an old request has since been rebound or retired.
        // Continue from values, even when the boundary request was read or
        // removed since the last page. Authorization is rechecked on every page.
        const nextReminder = after
          ? sql`latest < ${after.latest} OR
          (latest = ${after.latest} AND (assigned < ${after.assigned} OR
          (assigned = ${after.assigned} AND requestId > ${after.requestId})))`
          : sql`TRUE`;
        const beyond = !after
          ? sql`TRUE`
          : after.holdSinceMs === undefined
            ? sql`holdSinceMs IS NULL AND (${nextReminder})`
            : sql`holdSinceMs IS NULL OR holdSinceMs>${after.holdSinceMs}
            OR (holdSinceMs=${after.holdSinceMs} AND (${nextReminder}))`;
        const withHolds =
          !snoozed &&
          (yield* sql`SELECT 1 FROM sqlite_schema
          WHERE type='table' AND name='factory_steering_holds'`).length > 0;
        const escalations = withHolds
          ? sql`SELECT h.request_id, h.created_at AS since, h.escalation_level AS escalationKind
              FROM factory_request_project_map b JOIN factory_steering_holds h ON h.request_id=b.request_id
              WHERE b.project_id=${projectId} AND h.state='held' AND (
                (h.escalation_level='author' AND h.escalation_recipient=${actorId})
                OR (h.escalation_level='owner' AND ${Number(owner === actorId)})
              )
              UNION ALL
              SELECT c.request_id, e.escalated_at, 'blocked'
              FROM factory_steering_blocked_escalations e
              JOIN factory_steering_commands c USING(command_id)
              JOIN factory_request_project_map b ON b.request_id=c.request_id
              WHERE ${Number(owner === actorId)} AND b.project_id=${projectId}
                AND c.delivery_state='blocked' AND c.withdrawn_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM factory_steering_commands next WHERE next.resend_of=c.command_id)
              UNION ALL
              SELECT h.request_id, h.escalated_at, 'stop'
              FROM factory_steering_stop_holds h
              JOIN factory_request_project_map b ON b.request_id=h.request_id
              WHERE ${Number(owner === actorId)} AND b.project_id=${projectId}
                AND h.state='not_holding' AND h.escalated_at IS NOT NULL`
          : sql`SELECT NULL AS request_id,NULL AS since,NULL AS escalationKind WHERE FALSE`;
        const rows = yield* sql<{
          hold: number | null;
          authorHold: number | null;
          blocked: number | null;
          quarantine: number | null;
          stop: number | null;
          holdSinceMs: number | null;
          latest: number;
          requestId: string;
          unread: number;
          assigned: number;
          privateRevision: number;
          deferred: number;
          deferredUntilMs: number | null;
        }>`
 WITH escalations AS (${escalations}
 UNION ALL
 SELECT q.request_id,strftime('%Y-%m-%dT%H:%M:%fZ',q.since_ms/1000.0,'unixepoch'),'quarantine'
 FROM factory_ingest_quarantine q
 WHERE ${Number(!snoozed && owner === actorId)} AND q.project_id=${projectId} AND q.released_at_ms IS NULL
 ), timed AS (
 SELECT request_id, CAST(ROUND(unixepoch(since,'subsec')*1000) AS INTEGER) AS sinceMs, escalationKind
 FROM escalations WHERE julianday(since) IS NOT NULL
 ), held AS (
 SELECT request_id, MIN(sinceMs) AS holdSinceMs,
   MIN(sinceMs) FILTER (WHERE escalationKind IN ('author','owner')) AS hold,
   MIN(sinceMs) FILTER (WHERE escalationKind='author') AS authorHold,
   MIN(sinceMs) FILTER (WHERE escalationKind='blocked') AS blocked,
   MIN(sinceMs) FILTER (WHERE escalationKind='quarantine') AS quarantine,
   MIN(sinceMs) FILTER (WHERE escalationKind='stop') AS stop
 FROM timed GROUP BY request_id
 ), notifications AS (
 SELECT e.request, MAX(e.id) AS latest,COUNT(*) AS unread
 FROM factory_collab_events e LEFT JOIN factory_collab_private p ON p.project=e.project AND p.request=e.request AND p.actor=${actorId}
 LEFT JOIN factory_collab_shared s ON s.project=e.project AND s.request=e.request
 WHERE e.project=${projectId} AND e.id>COALESCE(p.seen,0) AND e.id>COALESCE(s.settled_through,0) AND e.actor!=${actorId}
 AND ((s.assignee=${actorId} AND e.assignee=${actorId} AND e.id=(
   SELECT MAX(a.id) FROM factory_collab_events a
   WHERE a.project=e.project AND a.request=e.request AND a.kind='assign')) OR EXISTS (
   SELECT 1 FROM json_each(CASE WHEN json_valid(e.mentions) THEN e.mentions END)
   WHERE typeof(key)='integer' AND type='text' AND value=${actorId}))
 GROUP BY e.request), inbox AS (
 SELECT h.holdSinceMs, h.hold, h.authorHold, h.blocked, h.quarantine, h.stop, COALESCE(n.latest,0) AS latest,m.request_id AS requestId, COALESCE(n.unread,0) AS unread, CASE WHEN s.assignee=${actorId} THEN 1 ELSE 0 END AS assigned,
 CASE WHEN length(p.note)>0 THEN p.revision ELSE 0 END AS privateRevision,
 (s.deferred_at_ms IS NOT NULL AND COALESCE(s.deferred_until_ms>${now},1)) AS deferred,
 s.deferred_until_ms AS deferredUntilMs
 FROM factory_request_project_map m
 LEFT JOIN held h ON h.request_id=m.request_id
 LEFT JOIN notifications n ON n.request=m.request_id
 LEFT JOIN factory_collab_shared s ON s.project=m.project_id AND s.request=m.request_id
   AND (s.settled_through IS NULL OR EXISTS (SELECT 1 FROM factory_collab_events e
     WHERE e.project=s.project AND e.request=s.request AND e.kind='assign' AND e.id>s.settled_through))
 LEFT JOIN factory_collab_private p ON p.project=m.project_id AND p.request=m.request_id AND p.actor=${actorId}
 WHERE m.project_id=${projectId} AND (h.holdSinceMs IS NOT NULL OR (
   (n.unread>0 OR length(p.note)>0 OR s.assignee=${actorId})
   AND (COALESCE(p.deferred_until_ms,0)>${now})=${Number(snoozed)}))
 )
 SELECT * FROM inbox WHERE ${beyond}
 ORDER BY holdSinceMs ASC NULLS LAST, latest DESC, assigned DESC, requestId LIMIT 101`;
        const boundary = rows.length > 100 ? rows[99] : undefined;
        const deadlines = rows.some((row) => row.authorHold !== null)
          ? yield* readEscalationDeadlines.pipe(Effect.orElseSucceed(() => null))
          : null;
        const inbox = rows.slice(0, 100).map((row) => {
          const { requestId, unread, assigned, privateRevision, holdSinceMs } = row;
          const alerts: TeamInboxEscalation[] = [];
          for (const kind of ["hold", "blocked", "quarantine", "stop"] as const) {
            const sinceMs = row[kind];
            if (sinceMs !== null) alerts.push({ kind, sinceMs });
          }
          const [first, ...additionalEscalations] = alerts.sort((a, b) => a.sinceMs - b.sinceMs);
          const escalationKind = first?.kind;
          return {
            ...(escalationKind === "quarantine"
              ? { quarantined: true }
              : !escalationKind || escalationKind === "hold"
                ? {}
                : { escalationKind }),
            ...(additionalEscalations.length ? { additionalEscalations } : {}),
            ...(holdSinceMs === null ? {} : { holdSinceMs }),
            ...(row.authorHold !== null && deadlines
              ? { ownerEscalationDueAtMs: row.authorHold + deadlines.ownerMs }
              : {}),
            requestId,
            unread,
            assigned,
            privateRevision,
            ...(row.deferred ? { deferral: { untilMs: row.deferredUntilMs } } : {}),
          };
        });
        const active = yield* activePresence(projectId, now, sharedPresence);
        return HttpServerResponse.jsonUnsafe({
          projectId,
          actorId,
          snoozed,
          inbox,
          ...(boundary
            ? {
                next: {
                  ...(boundary.holdSinceMs === null ? {} : { holdSinceMs: boundary.holdSinceMs }),
                  latest: boundary.latest,
                  assigned: boundary.assigned,
                  requestId: boundary.requestId,
                },
              }
            : {}),
          members: members.map((member) => ({
            actorId: member.actorId,
            displayName: member.displayName,
            roles: member.roles,
            expiresAtMsByRole: member.expiresAtMsByRole,
            locations: active
              .filter((row) => row.actor === member.actorId)
              .map((row) => ({ requestId: row.request, runId: row.run })),
          })),
        });
      }),
    );
  },
  Effect.catchTags({
    SchemaError: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
    ProjectRoleError: () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
    SqlError: () => Effect.succeed(HttpServerResponse.empty({ status: 503 })),
  }),
);

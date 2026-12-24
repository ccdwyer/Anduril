import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { CollaborationSnapshot, QueuedBuildChange } from "@t3tools/contracts/factoryCollaboration";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { FactoryCoordinator } from "../FactoryCoordinator.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { ProjectRolePort, type ProjectRoleSession } from "../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { IngestRelease } from "../FactoryIngestor.ts";
import {
  activePresence,
  readSharedPresence,
  publishPresence,
  presenceTtlMs,
  type PresenceChange,
} from "./Presence.ts";
import { ProjectAccessGuard } from "../roles/ProjectAccessGuard.ts";
import { changeQueuedBuild, stepsLeftAfterPr } from "./QueuedBuildSettlement.ts";
import { requestRunIsLive } from "./RequestDeferral.ts";

const scope = { projectId: ProjectId, requestId: FactoryRequestId };
const uuid = Schema.String.check(Schema.isUUID());
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const text = Schema.String.check(Schema.isMaxLength(4000));
const presenceScope = {
  ...scope,
  expectedActorId: Schema.optionalKey(SteeringAuthorId),
  clientId: uuid,
};
const actorScope = { ...scope, expectedActorId: SteeringAuthorId };
const write = { ...actorScope, mutationId: uuid, text };
const command = Schema.Union([
  QueuedBuildChange,
  Schema.Struct({
    ...presenceScope,
    action: Schema.Literal("sync"),
    location: Schema.Literals(["request", "run"]),
    runId: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({ ...presenceScope, action: Schema.Literal("leave") }),
  Schema.Struct({ ...actorScope, action: Schema.Literal("read"), through: count }),
  Schema.Struct({ ...actorScope, action: Schema.Literal("release"), failedSequence: count }),
  Schema.Struct({
    ...actorScope,
    action: Schema.Literal("defer"),
    revision: count,
    through: count,
    snoozed: Schema.Boolean,
  }),
  Schema.Struct({
    ...write,
    action: Schema.Literal("comment"),
    mentions: Schema.Array(SteeringAuthorId).check(Schema.isMaxLength(16)),
  }),
  Schema.Struct({
    ...write,
    action: Schema.Literal("assign"),
    revision: count,
    assigneeId: Schema.NullOr(SteeringAuthorId),
  }),
  Schema.Struct({ ...write, action: Schema.Literals(["note", "private"]), revision: count }),
  Schema.Struct({
    ...actorScope,
    action: Schema.Literal("defer_request"),
    mutationId: uuid,
    revision: count,
    reason: Schema.String.check(Schema.isMaxLength(500)),
    untilMs: Schema.optionalKey(count),
  }),
  Schema.Struct({
    ...actorScope,
    action: Schema.Literal("resume_request"),
    mutationId: uuid,
    revision: count,
  }),
]);
const decode = Schema.decodeUnknownEffect(command);
const encodeMentions = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const parseMentions = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const isActor = Schema.is(SteeringAuthorId);
const checkedSnapshot = Schema.decodeUnknownEffect(CollaborationSnapshot);
const fail = (status: number) => HttpServerResponse.empty({ status });
type Shared = {
  revision: number;
  note: string;
  assignee: string | null;
  settled_through: number | null;
  deferred_reason: string | null;
  deferred_until_ms: number | null;
  deferred_by: string | null;
  deferred_at_ms: number | null;
};
type Personal = {
  revision: number;
  note: string;
  seen: number;
  mutation: string | null;
  defer_revision: number;
  deferred_until_ms: number | null;
};
type EventRow = {
  id: number;
  actor: string;
  kind: string;
  body: string;
  assignee: string | null;
  mentions: string;
  at_ms: number;
};

export const collaboration = Effect.fn("Factory.collaboration")(
  function* (input: unknown, session: ProjectRoleSession) {
    const cmd = yield* decode(input);
    const { projectId: p, requestId: r } = cmd;
    const sql = yield* SqlClient.SqlClient;
    const guard = yield* ProjectAccessGuard;
    const roles = yield* ProjectRolePort;
    const sharedPresence =
      cmd.action === "leave" || "workItemId" in cmd
        ? []
        : yield* readSharedPresence(
            p,
            yield* Clock.currentTimeMillis,
            guard.assertRequestAccess(session, r, "read_request", p),
          );
    let change: PresenceChange | undefined;
    const response = yield* sql.withTransaction(
      Effect.gen(function* () {
        const principal = yield* guard.assertRequestAccess(session, r, "read_request", p);
        const actor = principal.actorId;
        if ("expectedActorId" in cmd && cmd.expectedActorId !== actor) return fail(403);
        if ("workItemId" in cmd) {
          if (
            !principal.rolesByProject[p]?.includes("owner") ||
            !(yield* roles.canAccessRequest(actor, r, "manage_intake"))
          )
            return fail(403);
          return fail(yield* changeQueuedBuild(sql, cmd, actor));
        }
        if (cmd.action === "leave") {
          yield* sql`DELETE FROM factory_collab_presence WHERE project=${p} AND request=${r} AND actor=${actor} AND client=${cmd.clientId}`;
          change = {
            project: p,
            request: r,
            actor,
            client: cmd.clientId,
            run: null,
            at_ms: yield* Clock.currentTimeMillis,
            left: true,
          };
          return fail(204);
        }
        const canEditShared = yield* roles.canAccessRequest(actor, r, "steer");
        if ((cmd.action === "assign" || cmd.action === "note") && !canEditShared) return fail(403);
        const now = yield* Clock.currentTimeMillis;
        const members = (yield* roles.listProjectMembers(p)).map(
          ({ actorId, displayName, roles }) => ({ actorId, displayName, roles }),
        );
        const roster = new Set(members.map((m) => m.actorId));
        if (!roster.has(actor)) return fail(403);
        if (cmd.action === "sync") {
          const run = cmd.location === "run" ? cmd.runId : null;
          if (
            cmd.location === "run" &&
            (!run ||
              !(yield* sql`SELECT 1 FROM factory_execution_correlations WHERE project_id=${p} AND request_id=${r} AND interpreted_run_id=${run}`)
                .length)
          )
            return fail(400);
          change = {
            project: p,
            request: r,
            actor,
            client: cmd.clientId,
            run: run ?? null,
            at_ms: now,
            left: false,
          };
          yield* sql`DELETE FROM factory_collab_presence WHERE at_ms<=${now - presenceTtlMs}`;
          yield* sql`INSERT INTO factory_collab_presence(project,request,actor,client,run,at_ms) VALUES(${p},${r},${actor},${cmd.clientId},${run ?? null},${now})
    ON CONFLICT(project,request,actor,client) DO UPDATE SET run=excluded.run,at_ms=excluded.at_ms`;
        }
        const [shared] =
          yield* sql<Shared>`SELECT revision,note,assignee,settled_through,deferred_reason,
            deferred_until_ms,deferred_by,deferred_at_ms
            FROM factory_collab_shared WHERE project=${p} AND request=${r}`;
        const [personal] =
          yield* sql<Personal>`SELECT revision,note,seen,mutation,defer_revision,deferred_until_ms
            FROM factory_collab_private WHERE project=${p} AND request=${r} AND actor=${actor}`;
        let deferRevision = personal?.defer_revision ?? 0;
        let deferredUntilMs = personal?.deferred_until_ms ?? null;
        let { revision, note, assignee } = shared ?? { revision: 0, note: "", assignee: null };
        let {
          revision: privateRevision,
          note: privateNote,
          seen: readThrough,
        } = personal ?? { revision: 0, note: "", seen: 0 };
        // Settlement suppresses reminders until reopen without advancing the member's saved cursor.
        const visibleThrough = () => Math.max(readThrough, shared?.settled_through ?? 0);
        // Keep the read cursor behind unseen pages, including for older clients
        // that submit the newest activity ID. Re-evaluate after advancing it.
        const earlier = (
          before: number,
        ) => sql<EventRow>`SELECT id,actor,kind,body,assignee,mentions,at_ms
          FROM factory_collab_events WHERE project=${p} AND request=${r} AND id>${visibleThrough()} AND id<${before}
          AND actor!=${actor} AND ((${Number(assignee === actor)} AND assignee=${actor} AND id=(
            SELECT MAX(a.id) FROM factory_collab_events a
            WHERE a.project=${p} AND a.request=${r} AND a.kind='assign')) OR EXISTS (
            SELECT 1 FROM json_each(CASE WHEN json_valid(mentions) THEN mentions END)
            WHERE typeof(key)='integer' AND type='text' AND value=${actor}))
          ORDER BY id LIMIT 100`;
        let status = 200;
        const canRelease = principal.rolesByProject[p]?.includes("owner") ?? false;
        const inForce = (row: Shared | undefined) =>
          row !== undefined &&
          row.deferred_at_ms !== null &&
          row.deferred_by !== null &&
          (row.deferred_until_ms === null || row.deferred_until_ms > now)
            ? {
                reason: row.deferred_reason ?? "",
                untilMs: row.deferred_until_ms,
                byActorId: row.deferred_by,
                atMs: row.deferred_at_ms,
              }
            : undefined;
        let deferral = inForce(shared);
        if (cmd.action === "release") {
          if (!canRelease) return fail(403);
          const ingestor = yield* Effect.serviceOption(IngestRelease);
          // A release nobody can audit does not happen.
          const audit = yield* Effect.serviceOption(AuditLogPort);
          if (Option.isNone(ingestor) || Option.isNone(audit)) return fail(503);
          if (
            !(yield* ingestor.value.release({
              projectId: p,
              requestId: r,
              actorId: actor,
              failedSequence: cmd.failedSequence,
            }))
          )
            status = 409;
          else
            yield* audit.value.append({
              actorId: actor,
              projectId: p,
              category: "command",
              entityId: r,
              summary: `Released request ${r} held at event ${cmd.failedSequence}`,
              payloadSha256: sha256Hex([p, r, cmd.failedSequence, actor].join("\n")),
              createdAtMs: yield* Clock.currentTimeMillis,
            });
        } else if (cmd.action === "defer") {
          const [latest] = yield* sql<{ id: number }>`SELECT id FROM factory_collab_events
            WHERE project=${p} AND request=${r} ORDER BY id DESC LIMIT 1`;
          if (
            cmd.revision !== deferRevision ||
            (cmd.snoozed && cmd.through !== (latest?.id ?? 0))
          ) {
            status = 409;
          } else {
            deferredUntilMs = cmd.snoozed ? now + 3_600_000 : null;
            deferRevision++;
            yield* sql`INSERT INTO factory_collab_private(project,request,actor,deferred_until_ms,defer_revision)
              VALUES(${p},${r},${actor},${deferredUntilMs},${deferRevision})
              ON CONFLICT(project,request,actor) DO UPDATE SET
                deferred_until_ms=excluded.deferred_until_ms,defer_revision=excluded.defer_revision`;
          }
        } else if (cmd.action === "defer_request" || cmd.action === "resume_request") {
          const deferring = cmd.action === "defer_request";
          const reason = deferring ? cmd.reason.trim() : "";
          if (!canRelease && assignee !== actor) return fail(403);
          if (deferring && (!reason || (cmd.untilMs !== undefined && cmd.untilMs <= now)))
            return fail(400);
          // A deferral nobody can audit does not happen.
          const audit = yield* Effect.serviceOption(AuditLogPort);
          if (Option.isNone(audit)) return fail(503);
          const kind = deferring ? "defer" : "resume";
          const [duplicate] = yield* sql<Pick<EventRow, "kind" | "body">>`SELECT kind,body
            FROM factory_collab_events
            WHERE project=${p} AND request=${r} AND actor=${actor} AND mutation=${cmd.mutationId}`;
          if (duplicate) {
            if (duplicate.kind !== kind || duplicate.body !== reason) status = 409;
          } else if (
            cmd.revision !== revision ||
            (shared?.settled_through ?? null) !== null ||
            (deferring ? yield* requestRunIsLive(sql, p, r) : deferral === undefined)
          ) {
            status = 409;
          } else {
            const coordinator = yield* Effect.serviceOption(FactoryCoordinator);
            if (Option.isSome(coordinator)) yield* coordinator.value.notifyStatusChange(r);
            revision++;
            deferral = deferring
              ? { reason, untilMs: cmd.untilMs ?? null, byActorId: actor, atMs: now }
              : undefined;
            yield* sql`INSERT INTO factory_collab_shared(project,request,revision,deferred_reason,
                deferred_until_ms,deferred_by,deferred_at_ms)
              VALUES(${p},${r},${revision},${deferral?.reason ?? null},${deferral?.untilMs ?? null},
                ${deferral?.byActorId ?? null},${deferral?.atMs ?? null})
              ON CONFLICT(project,request) DO UPDATE SET revision=excluded.revision,
                deferred_reason=excluded.deferred_reason,deferred_until_ms=excluded.deferred_until_ms,
                deferred_by=excluded.deferred_by,deferred_at_ms=excluded.deferred_at_ms`;
            yield* sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,assignee,mentions,at_ms)
              VALUES(${p},${r},${actor},${cmd.mutationId},${kind},${reason},NULL,'[]',${now})`;
            yield* audit.value.append({
              actorId: actor,
              projectId: p,
              category: "command",
              entityId: r,
              summary: deferring ? `Deferred request ${r}: ${reason}` : `Resumed request ${r}`,
              payloadSha256: sha256Hex(
                [
                  p,
                  r,
                  kind,
                  reason,
                  cmd.action === "defer_request" ? (cmd.untilMs ?? "") : "",
                  actor,
                ].join("\n"),
              ),
              createdAtMs: now,
            });
          }
        } else if (cmd.action === "read") {
          const [last] = yield* sql<{
            id: number;
          }>`SELECT id FROM factory_collab_events WHERE project=${p} AND request=${r} AND id<=${cmd.through} ORDER BY id DESC LIMIT 1`;
          const [boundary] = yield* sql<{ id: number }>`SELECT id FROM factory_collab_events
            WHERE project=${p} AND request=${r} ORDER BY id DESC LIMIT 1 OFFSET 99`;
          const page = boundary && boundary.id > readThrough ? yield* earlier(boundary.id) : [];
          readThrough = Math.max(
            readThrough,
            Math.min(last?.id ?? 0, page.at(-1)?.id ?? cmd.through),
          );
          yield* sql`INSERT INTO factory_collab_private(project,request,actor,seen) VALUES(${p},${r},${actor},${readThrough}) ON CONFLICT(project,request,actor) DO UPDATE SET seen=excluded.seen`;
        } else if (cmd.action === "private") {
          if (personal?.mutation === cmd.mutationId) {
            if (privateNote !== cmd.text || privateRevision !== cmd.revision + 1) status = 409;
          } else {
            if (cmd.revision !== privateRevision) status = 409;
            else {
              privateRevision++;
              privateNote = cmd.text;
              yield* sql`INSERT INTO factory_collab_private(project,request,actor,note,revision,mutation) VALUES(${p},${r},${actor},${privateNote},${privateRevision},${cmd.mutationId})
     ON CONFLICT(project,request,actor) DO UPDATE SET note=excluded.note,revision=excluded.revision,mutation=excluded.mutation`;
            }
          }
        } else if (cmd.action !== "sync") {
          const mentions = cmd.action === "comment" ? [...new Set(cmd.mentions)] : [];
          const [duplicate] = yield* sql<
            Pick<EventRow, "kind" | "body" | "assignee" | "mentions">
          >`SELECT kind,body,assignee,mentions FROM factory_collab_events WHERE project=${p} AND request=${r} AND actor=${actor} AND mutation=${cmd.mutationId}`;
          if (duplicate) {
            // A matching ID alone cannot confirm a changed draft. Mention order
            // can change when a teammate renames their profile between attempts.
            const saved = parseMentions(duplicate.mentions);
            const notified = new Set(Option.getOrElse(saved, () => []));
            if (
              Option.isNone(saved) ||
              !saved.value.every(isActor) ||
              duplicate.kind !== cmd.action ||
              duplicate.body !== cmd.text ||
              duplicate.assignee !== (cmd.action === "assign" ? cmd.assigneeId : null) ||
              notified.size !== mentions.length ||
              mentions.some((id) => !notified.has(id))
            )
              status = 409;
          } else {
            // A retry can acknowledge a committed event after a recipient leaves.
            // Only new writes may notify or assign, and require the current roster.
            if (
              (cmd.action === "comment" && !cmd.text.trim()) ||
              mentions.some((id) => !roster.has(id)) ||
              (cmd.action === "assign" && cmd.assigneeId !== null && !roster.has(cmd.assigneeId))
            )
              return fail(400);
            if (cmd.action !== "comment" && cmd.revision !== revision) status = 409;
            else {
              if (cmd.action !== "comment") {
                revision++;
                if (cmd.action === "note") note = cmd.text;
                if (cmd.action === "assign") assignee = cmd.assigneeId;
                yield* sql`INSERT INTO factory_collab_shared(project,request,revision,note,assignee) VALUES(${p},${r},${revision},${note},${assignee})
       ON CONFLICT(project,request) DO UPDATE SET revision=excluded.revision,note=excluded.note,assignee=excluded.assignee`;
              }
              yield* sql`INSERT INTO factory_collab_events(project,request,actor,mutation,kind,body,assignee,mentions,at_ms)
       VALUES(${p},${r},${actor},${cmd.mutationId},${cmd.action},${cmd.text},${cmd.action === "assign" ? assignee : null},${yield* encodeMentions(mentions)},${now})`;
              if (mentions.length || (cmd.action === "assign" && assignee !== null)) {
                const recipients = cmd.action === "assign" && assignee ? [assignee] : mentions;
                yield* sql`UPDATE factory_collab_private SET deferred_until_ms=NULL,defer_revision=defer_revision+1
                  WHERE project=${p} AND request=${r} AND actor<>${actor} AND deferred_until_ms>${now}
                  AND actor IN (SELECT value FROM json_each(${yield* encodeMentions(recipients)}))`;
              }
            }
          }
        }
        const active = yield* activePresence(p, now, sharedPresence);
        const locations = active
          .filter((row) => roster.has(SteeringAuthorId.make(row.actor)))
          .map((row) => ({
            actorId: row.actor,
            requestId: row.request,
            location: row.run ? "run" : "request",
            runId: row.run,
          }));
        const recent =
          yield* sql<EventRow>`SELECT id,actor,kind,body,assignee,mentions,at_ms FROM factory_collab_events WHERE project=${p} AND request=${r} ORDER BY id DESC LIMIT 100`;
        const boundary = recent[99]?.id;
        const previous = boundary && boundary > readThrough ? yield* earlier(boundary) : [];
        const activity = (row: EventRow) => ({
          id: row.id,
          actorId: row.actor,
          kind: row.kind,
          text: row.body,
          assigneeId: row.assignee,
          mentions: Option.getOrElse(parseMentions(row.mentions), () => []).filter(isActor),
          atMs: row.at_ms,
        });

        const [held] = yield* sql<{ failed_sequence: number; reason: string }>`
          SELECT failed_sequence, reason FROM factory_ingest_quarantine
          WHERE project_id=${p} AND request_id=${r} AND released_at_ms IS NULL`;
        const stepsLeft = yield* stepsLeftAfterPr(sql);
        const [unrun] =
          (shared?.settled_through ?? null) === null
            ? []
            : yield* sql<{ left: "review" | "merged" | null }>`SELECT ${stepsLeft(p, r)} AS "left"`;
        const snapshot = yield* checkedSnapshot({
          ...(held
            ? {
                quarantine: {
                  failedSequence: held.failed_sequence,
                  canRelease,
                  reason: held.reason,
                },
              }
            : {}),
          canEditShared,
          projectId: p,
          requestId: r,
          actorId: actor,
          members,
          present: [...new Set(locations.filter((l) => l.requestId === r).map((l) => l.actorId))],
          locations,
          revision,
          note,
          assigneeId: assignee,
          privateNote,
          privateRevision,
          deferRevision,
          deferredUntilMs:
            deferredUntilMs !== null && deferredUntilMs > now ? deferredUntilMs : null,
          ...(unrun?.left ? { settledStepsLeft: unrun.left } : {}),
          ...(deferral ? { deferral } : {}),
          canDeferRequest:
            (canRelease || assignee === actor) && (shared?.settled_through ?? null) === null,
          events: [...recent].reverse().map(activity),
          ...(previous.length ? { earlierUnread: previous.map(activity) } : {}),
          readThrough: visibleThrough(),
        });
        return HttpServerResponse.jsonUnsafe(snapshot, { status });
      }),
    );
    if (change) yield* publishPresence(change);
    return response;
  },
  Effect.catchTags({
    FactoryCoordinatorError: ({ operation }) => {
      if (operation === "release:paused" || operation.endsWith(":read_only_recovery"))
        return Effect.succeed(fail(423));
      return Effect.succeed(fail(operation === "release:invalid_history" ? 422 : 503));
    },
    SchemaError: () => Effect.succeed(fail(400)),
    AuditLogPortError: () => Effect.succeed(fail(503)),
    ProjectRoleError: () => Effect.succeed(fail(403)),
    SqlError: () => Effect.succeed(fail(503)),
  }),
);

export const handleCollaboration = (
  request: HttpServerRequest.HttpServerRequest,
  session: ProjectRoleSession,
) =>
  request.json.pipe(
    Effect.flatMap((body) => collaboration(body, session)),
    Effect.orElseSucceed(() => fail(400)),
  );

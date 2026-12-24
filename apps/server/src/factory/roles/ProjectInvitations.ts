// oxlint-disable-next-line effecttsgo/node-builtin-import -- Issue 256-bit random invitation tokens, retaining only SHA-256 digests.
import * as NodeCrypto from "node:crypto";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { FACTORY_PAIRING_PREFIX } from "../../persistence/AuthPairingLinks.ts";
import { PairingGrantStore } from "../../auth/PairingGrantStore.ts";
import { SessionStore } from "../../auth/SessionStore.ts";
import {
  EnvironmentAuth,
  MCP_CLIENT_SUBJECT,
  type AuthenticatedSession,
} from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "./ProjectRolePort.ts";
import {
  appendRoleAudit,
  invitationRecipient,
  isSharedDefaultAuthSubject,
  sessionPrincipalSubject,
  ProjectRoleStore,
} from "./ProjectRoleStore.ts";

const invitationFields = {
  projectId: ProjectId,
  role: Schema.Literals(["pm", "developer"]),
  submitWork: Schema.optionalKey(Schema.Boolean),
  duration: Schema.Literals(["day", "week", "permanent"]),
};
const Command = Schema.Union([
  Schema.Struct({ action: Schema.Literal("identity") }),
  Schema.Struct({
    action: Schema.Literal("profile"),
    expectedActorId: TrimmedNonEmptyString,
    previousName: TrimmedNonEmptyString,
    displayName: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    action: Schema.Literal("create"),
    ...invitationFields,
    recipient: Schema.String,
  }),
  Schema.Struct({ action: Schema.Literal("connect"), ...invitationFields }),
  Schema.Struct({ action: Schema.Literal("list"), projectId: ProjectId }),
  Schema.Struct({
    action: Schema.Literal("revoke"),
    projectId: ProjectId,
    inviteId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ action: Schema.Literal("inspect"), token: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("accept"),
    token: Schema.String,
    displayName: TrimmedNonEmptyString,
  }),
]);
const valid = Schema.is(Command);
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const day = 86_400_000;
const respond = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
const denied = () => respond({ error: "forbidden" }, 403);
const unavailable = (reason?: "invalid" | "expired" | "used" | "revoked") =>
  respond(
    reason ? { error: "invitation_unavailable", reason } : { error: "invitation_unavailable" },
    410,
  );
const invalid = () => respond({ error: "invalid_input" }, 400);
interface Invitation {
  invite_id: string;
  project_id: string;
  role: "developer" | "pm";
  issuer_id: string;
  recipient_hash: string;
  expires_at_ms: number;
  guest_duration_ms: number | null;
  submit_work: number;
}
const summary = (invite: Invitation) => ({
  inviteId: invite.invite_id,
  projectId: invite.project_id,
  role: invite.role,
  ...(invite.role === "pm" ? { submitWork: invite.submit_work === 1 } : {}),
  expiresAtMs: invite.expires_at_ms,
  guestDurationMs: invite.guest_duration_ms,
  recipientSuffix: invite.recipient_hash.slice(-8),
});

export const handleProjectInvitations = Effect.fn("ProjectInvitations.handle")(function* (
  request: HttpServerRequest.HttpServerRequest,
  session: Pick<AuthenticatedSession, "subject" | "sessionId" | "scopes" | "expiresAt">,
) {
  const subject = session.subject.trim();
  if (
    !session.scopes.includes(AuthOrchestrationOperateScope) ||
    !session.sessionId?.trim() ||
    !subject ||
    subject === MCP_CLIENT_SUBJECT ||
    subject.startsWith("session:")
  )
    return denied();
  if (
    request.method !== "POST" ||
    request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    return invalid();
  const command = yield* request.json.pipe(Effect.orElseSucceed(() => null));
  if (!valid(command)) return invalid();
  const { memberIdentity } = yield* ProjectRoleStore;
  const teammate = subject.startsWith(FACTORY_PAIRING_PREFIX);
  if (memberIdentity.enabled && (command.action === "connect" || teammate)) return denied();
  if (
    command.action === "connect" &&
    (!session.scopes.includes(AuthAccessWriteScope) ||
      !session.scopes.includes(AuthOrchestrationReadScope))
  )
    return denied();
  const sql = yield* SqlClient.SqlClient;
  const result = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const sessionKey = sessionPrincipalSubject(session.sessionId);
        const fallback = isSharedDefaultAuthSubject(subject) ? sessionKey : subject;
        const [paired] = yield* sql<{ actor_id: string; subject: string; display_name: string }>`
    SELECT actor_id, subject, display_name FROM factory_project_principals
    WHERE subject IN (${sessionKey},${fallback})
    ORDER BY CASE WHEN subject=${sessionKey} THEN 0 ELSE 1 END LIMIT 1`;
        const actorId = memberIdentity.select(
          session.sessionId,
          paired ? SteeringAuthorId.make(paired.actor_id) : null,
        );
        if (memberIdentity.invalid || (!actorId && paired)) return denied();
        const actor =
          actorId && actorId !== paired?.actor_id
            ? (yield* sql<{
                actor_id: string;
                subject: string;
                display_name: string;
              }>`SELECT actor_id,subject,display_name FROM factory_project_principals WHERE actor_id=${actorId}`)[0]
            : paired;
        if (actorId && !actor) return denied();
        const binding = actor?.subject ?? fallback;
        const address = invitationRecipient(binding);
        const isOwner = Effect.fn("ProjectInvitations.isOwner")(function* (
          actorId: string,
          projectId: string,
        ) {
          const rows =
            yield* sql`SELECT p.actor_id FROM factory_project_principals p WHERE p.actor_id=${actorId} AND
       (p.global_operator=1 OR EXISTS (SELECT 1 FROM factory_project_memberships m WHERE m.project_id=${projectId} AND m.actor_id=p.actor_id AND m.role='owner' AND (m.expires_at_ms IS NULL OR m.expires_at_ms > ${now})))`;
          return rows.length > 0;
        });
        if (command.action === "profile") {
          if (!actor || actor.actor_id !== command.expectedActorId) return denied();
          if (command.displayName.length > 80 || /[\p{Cc}\p{Cf}]/u.test(command.displayName))
            return invalid();
          const updated =
            yield* sql`UPDATE factory_project_principals SET display_name=${command.displayName},updated_at_ms=${now} WHERE actor_id=${actor.actor_id} AND display_name=${command.previousName} RETURNING actor_id`;
          if (!updated.length) return respond({ error: "profile_changed" }, 409);
          return respond({
            recipient: address,
            sessionBound: binding === sessionKey,
            actorId: actor.actor_id,
            displayName: command.displayName,
          });
        }
        if (command.action === "identity")
          return respond({
            recipient: address,
            sessionBound: binding === sessionKey,
            displayName: actor?.display_name ?? null,
            actorId: actor?.actor_id ?? null,
          });
        if (command.action === "accept" || command.action === "inspect") {
          if (!/^[\w-]{43}$/.test(command.token)) return unavailable("invalid");
          // A new browser proves the original pairing with its unique subject. Its membership
          // and any subsequent invitations belong to the session, like ordinary paired devices.
          const pairingAddress = teammate ? invitationRecipient(subject) : address;
          // Only the addressed recipient learns why their own link stopped working.
          const ended = Effect.fn("ProjectInvitations.ended")(function* () {
            const [past] = yield* sql<{
              accepted_at_ms: number | null;
              revoked_at_ms: number | null;
              expires_at_ms: number;
            }>`SELECT accepted_at_ms,revoked_at_ms,expires_at_ms FROM factory_project_invitations
      WHERE token_hash=${digest(command.token)} AND recipient_hash IN (${address},${pairingAddress})`;
            if (!past) return unavailable();
            if (past.accepted_at_ms !== null) return unavailable("used");
            // An unexpired, unused invitation is also void once its issuer stops managing the project.
            return unavailable(
              past.revoked_at_ms !== null || past.expires_at_ms > now ? "revoked" : "expired",
            );
          });
          const [invite] =
            yield* sql<Invitation>`SELECT invite_id,project_id,role,issuer_id,recipient_hash,expires_at_ms,guest_duration_ms,submit_work
      FROM factory_project_invitations WHERE token_hash=${digest(command.token)} AND recipient_hash IN (${address},${pairingAddress})
      AND revoked_at_ms IS NULL AND accepted_at_ms IS NULL AND expires_at_ms > ${now}`;
          if (invite && invite.issuer_id === actor?.actor_id) return unavailable();
          if (!invite || !(yield* isOwner(invite.issuer_id, invite.project_id)))
            return yield* ended();
          if (actor) {
            const [existing] =
              yield* sql`SELECT 1 FROM factory_project_memberships WHERE project_id=${invite.project_id} AND actor_id=${actor.actor_id} AND role=${invite.role} AND (expires_at_ms IS NULL OR expires_at_ms>${now})`;
            if (existing)
              return respond({ error: "already_member", projectId: invite.project_id }, 409);
          }
          if (command.action === "inspect") {
            const [project] = yield* sql<{
              title: string;
            }>`SELECT title FROM projection_projects WHERE project_id=${invite.project_id} AND deleted_at IS NULL`.pipe(
              Effect.orElseSucceed(() => []),
            );
            return respond({
              invitation: summary(invite),
              displayName: actor?.display_name ?? null,
              ...(project?.title ? { projectName: project.title } : {}),
            });
          }
          if (
            !actor &&
            (command.displayName.length > 80 || /[\p{Cc}\p{Cf}]/u.test(command.displayName))
          )
            return invalid();
          if (invite.invite_id.startsWith(FACTORY_PAIRING_PREFIX)) {
            if (!teammate || !session.expiresAt || binding !== sessionKey) return denied();
            const sessions = yield* Effect.serviceOption(SessionStore);
            if (Option.isNone(sessions)) return denied();
            const extended = yield* sessions.value.extend(
              session.sessionId,
              DateTime.toUtc(session.expiresAt),
              Duration.zero,
            );
            if (Option.isNone(extended)) return unavailable();
          }
          const actorId = actor?.actor_id ?? "member-" + NodeCrypto.randomBytes(16).toString("hex");
          const claimed =
            yield* sql`UPDATE factory_project_invitations SET accepted_at_ms=${now},accepted_by=${actorId}
        WHERE invite_id=${invite.invite_id} AND accepted_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms>${now} RETURNING invite_id`;
          if (!claimed.length) return yield* ended();
          if (!actor)
            yield* sql`INSERT INTO factory_project_principals(actor_id,subject,display_name,global_operator,updated_at_ms)
      VALUES(${actorId},${binding},${command.displayName},0,${now})`;
          const expiresAtMs =
            invite.guest_duration_ms === null ? null : now + invite.guest_duration_ms;
          const activeRoles = sql<{
            role: FactoryProjectRole;
          }>`SELECT role FROM factory_project_memberships
       WHERE project_id=${invite.project_id} AND actor_id=${actorId} AND (expires_at_ms IS NULL OR expires_at_ms>${now}) ORDER BY role`;
          const before = yield* activeRoles;
          yield* sql`INSERT INTO factory_project_memberships(project_id,actor_id,role,updated_at_ms,expires_at_ms,submit_work)
       VALUES(${invite.project_id},${actorId},${invite.role},${now},${expiresAtMs},${invite.submit_work})
       ON CONFLICT(project_id,actor_id,role) DO UPDATE SET updated_at_ms=excluded.updated_at_ms, expires_at_ms=excluded.expires_at_ms, submit_work=excluded.submit_work`;
          yield* appendRoleAudit({
            projectId: ProjectId.make(invite.project_id),
            actorId: SteeringAuthorId.make(actorId),
            by: SteeringAuthorId.make(actorId),
            before: before.map((r) => r.role),
            after: (yield* activeRoles).map((r) => r.role),
            note: `invitation from ${invite.issuer_id}`,
          });
          return respond({
            actorId,
            projectId: invite.project_id,
            role: invite.role,
            expiresAtMs,
            submitWork: invite.submit_work === 1,
          });
        }
        if (!actor || !(yield* isOwner(actor.actor_id, command.projectId))) return denied();
        if (command.action === "create" || command.action === "connect") {
          if (command.role !== "pm" && command.submitWork !== undefined) return invalid();
          let pairing;
          let recipient;
          if (command.action === "connect") {
            const auth = yield* Effect.serviceOption(EnvironmentAuth);
            if (Option.isNone(auth)) return denied();
            pairing = yield* auth.value
              .createPairingLink({
                subject: FACTORY_PAIRING_PREFIX + NodeCrypto.randomBytes(16).toString("hex"),
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                ttl: Duration.minutes(5),
                insideTransaction: true,
              })
              .pipe(Effect.catchTags({ ManagedPolicyRefusedError: () => Effect.succeed(null) }));
            if (!pairing) return denied();
            recipient = invitationRecipient(pairing.subject);
          } else {
            recipient = command.recipient;
            if (!/^[a-f0-9]{64}$/.test(recipient) || recipient === address) return invalid();
          }
          const token = NodeCrypto.randomBytes(32).toString("base64url");
          const invite: Invitation = {
            invite_id: pairing
              ? FACTORY_PAIRING_PREFIX + pairing.id
              : NodeCrypto.randomBytes(16).toString("hex"),
            issuer_id: actor.actor_id,
            project_id: command.projectId,
            role: command.role,
            submit_work: command.submitWork ? 1 : 0,
            recipient_hash: recipient,
            expires_at_ms: pairing?.expiresAt.epochMilliseconds ?? now + day,
            guest_duration_ms:
              command.duration === "day" ? day : command.duration === "week" ? 7 * day : null,
          };
          yield* sql`UPDATE factory_project_invitations SET revoked_at_ms=${now}, revoked_by=${actor.actor_id}
      WHERE project_id=${command.projectId} AND recipient_hash=${recipient} AND role=${command.role}
      AND accepted_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms>${now}`;
          yield* sql`INSERT INTO factory_project_invitations(invite_id,token_hash,project_id,issuer_id,recipient_hash,role,guest_duration_ms,created_at_ms,expires_at_ms,submit_work)
      VALUES(${invite.invite_id},${digest(token)},${command.projectId},${actor.actor_id},${recipient},${command.role},${invite.guest_duration_ms},${now},${invite.expires_at_ms},${invite.submit_work})`;
          return respond({
            token,
            invitation: summary(invite),
            ...(pairing
              ? {
                  pairing: {
                    credential: pairing.credential,
                    expiresAt: DateTime.formatIso(pairing.expiresAt),
                  },
                }
              : {}),
          });
        }
        if (command.action === "revoke") {
          const changed =
            yield* sql`UPDATE factory_project_invitations SET revoked_at_ms=${now}, revoked_by=${actor.actor_id}
      WHERE project_id=${command.projectId} AND invite_id=${command.inviteId} AND accepted_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms>${now} RETURNING invite_id`;
          if (!changed.length) return unavailable();
          if (command.inviteId.startsWith(FACTORY_PAIRING_PREFIX)) {
            // EnvironmentAuth's revocations take a lock whose holders wait for this transaction.
            const links = yield* Effect.serviceOption(PairingGrantStore);
            const sessions = yield* Effect.serviceOption(SessionStore);
            if (Option.isNone(links) || Option.isNone(sessions))
              return yield* Effect.fail("pairing_auth_unavailable");
            const id = command.inviteId.slice(FACTORY_PAIRING_PREFIX.length);
            if (!(yield* links.value.revoke(id))) {
              const [pending] = yield* sql<{
                session_id: string;
              }>`SELECT s.session_id FROM auth_sessions s
                JOIN auth_pairing_links a ON a.subject=s.subject
                WHERE a.id=${id} AND a.consumed_at IS NOT NULL AND s.revoked_at IS NULL`;
              if (pending) yield* sessions.value.revoke(AuthSessionId.make(pending.session_id));
            }
          }
          return respond({ revoked: true });
        }
        const rows =
          yield* sql<Invitation>`SELECT invite_id,project_id,role,issuer_id,recipient_hash,expires_at_ms,guest_duration_ms,submit_work FROM factory_project_invitations
      WHERE project_id=${command.projectId} AND accepted_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms>${now} ORDER BY expires_at_ms DESC`;
        return respond({ invitations: rows.map(summary) });
      }),
    )
    .pipe(Effect.orElseSucceed(() => respond({ error: "invitation_store_unavailable" }, 503)));
  if ((command.action === "accept" || command.action === "profile") && result.status === 200) {
    // Hydrate the steering cache only after the transaction has committed.
    const roles = yield* ProjectRolePort;
    yield* roles
      .resolveActor(session)
      .pipe(Effect.catch(() => Effect.logWarning("factory.invitations.cache-refresh-failed")));
  }
  return result;
});

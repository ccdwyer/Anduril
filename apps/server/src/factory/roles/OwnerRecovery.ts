// oxlint-disable-next-line effecttsgo/node-builtin-import -- Recovery secrets only persist as SHA-256 digests.
import * as NodeCrypto from "node:crypto";
import { type AuthClientMetadata, AuthEnvironmentScopes } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { clientSessionLabel } from "../../auth/EnvironmentAuth.ts";
import { SessionStore, type VerifiedSession } from "../../auth/SessionStore.ts";
import { MCP_APPROVAL_SUBJECT_PREFIX } from "../../persistence/AuthPairingLinks.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { readFirstOwnerSetup } from "./FirstOwner.ts";
import { ProjectRoleStore, sessionPrincipalSubject } from "./ProjectRoleStore.ts";

// Older servers already exclude purpose-bound subjects from ordinary pairing and OAuth.
const prefix = MCP_APPROVAL_SUBJECT_PREFIX + "owner-recovery:";
const label = "Owner recovery";
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const refused = Effect.fail("Recovery unavailable" as const);
const decodeScopes = Schema.decodeUnknownOption(Schema.fromJsonString(AuthEnvironmentScopes));

export const listOwners = Effect.fn("OwnerRecovery.listOwners")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const rows = yield* sql<{
    actor_id: string;
    display_name: string;
    global_operator: number;
    updated_at_ms: number;
    session_id: string;
    scopes: string;
    project_id: string | null;
    granted: number | null;
    title: string | null;
    issued_at: string;
    revoked_at: string | null;
    last_connected_at: string | null;
  }>`SELECT p.actor_id,p.display_name,p.global_operator,p.updated_at_ms,s.session_id,s.scopes,
      m.project_id,m.updated_at_ms AS granted,project.title,s.issued_at,s.revoked_at,s.last_connected_at
    FROM factory_project_principals p
    JOIN auth_sessions s ON p.subject='session:' || s.session_id
    LEFT JOIN factory_project_memberships m ON m.actor_id=p.actor_id AND m.role='owner'
      AND (m.expires_at_ms IS NULL OR m.expires_at_ms > ${now.epochMilliseconds})
    LEFT JOIN projection_projects project ON project.project_id=m.project_id AND project.deleted_at IS NULL
    WHERE (p.global_operator=1 OR m.project_id IS NOT NULL) AND s.session_id <> ''
    ORDER BY p.display_name,p.actor_id,m.project_id`;
  const groups = new Map<string, Array<(typeof rows)[number]>>();
  for (const row of rows) {
    const group = groups.get(row.actor_id);
    if (group) group.push(row);
    else groups.set(row.actor_id, [row]);
  }
  const owners = Array.from(groups.values(), (group) => {
    const row = group[0]!;
    return {
      displayName: row.display_name.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() || "Project owner",
      titles: group.flatMap((r) =>
        r.project_id === null
          ? []
          : [r.title?.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() || "Unnamed project"],
      ),
      lastConnected: row.last_connected_at,
      issued: row.issued_at,
      revoked: row.revoked_at,
      actorId: row.actor_id,
      sessionId: row.session_id,
      projects: group.flatMap((r) => (r.project_id === null ? [] : [r.project_id])),
      scopes: row.scopes,
      snapshot: digest(
        JSON.stringify(group, (key, value: unknown) =>
          key === "last_connected_at" ? undefined : value,
        ),
      ),
    };
  }).filter((owner) => decodeScopes(owner.scopes)._tag === "Some");
  const names = owners.map((owner) =>
    owner.displayName.normalize("NFKC").toLowerCase().toUpperCase(),
  );
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return owners.map((owner, index) => ({
    ...owner,
    shortId: counts.get(names[index]!) === 1 ? undefined : digest(owner.actorId).slice(0, 8),
  }));
});

export const mintRecovery = Effect.fn("OwnerRecovery.mint")(function* (snapshot: string) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const owner = (yield* listOwners()).find((candidate) => candidate.snapshot === snapshot);
      if (!owner) return yield* refused;
      const now = yield* DateTime.now;
      const credential = NodeCrypto.randomBytes(32).toString("base64url");
      yield* sql`UPDATE auth_pairing_links SET revoked_at=${DateTime.formatIso(now)}
      WHERE subject LIKE ${prefix + "%"} AND consumed_at IS NULL AND revoked_at IS NULL`;
      yield* sql`INSERT INTO auth_pairing_links
      (id,credential,method,scopes,subject,label,created_at,expires_at)
      VALUES (${NodeCrypto.randomUUID()},${digest(credential)},'one-time-token',${owner.scopes},
        ${prefix + snapshot},${label},${DateTime.formatIso(now)},${DateTime.formatIso(DateTime.add(now, { minutes: 5 }))})`;
      return credential;
    }),
  );
});

const resolveRecovery = Effect.fn("OwnerRecovery.resolve")(function* (
  credential: string,
  spend: boolean,
  previous?: VerifiedSession,
) {
  if (!/^[\w-]{43}$/.test(credential) || (yield* readFirstOwnerSetup) !== "eligible")
    return yield* refused;
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const available = sql`credential=${digest(credential)} AND label=${label}
    AND method='one-time-token' AND subject LIKE ${prefix + "%"}
    AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>${now}`;
  const [link] = yield* sql<{
    subject: string;
    scopes: string;
  }>`SELECT subject,scopes FROM auth_pairing_links WHERE ${available}`;
  if (!link) return yield* refused;
  const owner = (yield* listOwners()).find(
    (candidate) => prefix + candidate.snapshot === link.subject && candidate.scopes === link.scopes,
  );
  if (!owner) return yield* refused;
  if (previous && previous.sessionId !== owner.sessionId) {
    const roles = yield* ProjectRoleStore;
    if ((yield* roles.pairedActorId(previous)) !== null)
      return yield* Effect.fail("different-principal" as const);
  }
  if (spend) {
    const updated =
      yield* sql`UPDATE auth_pairing_links SET consumed_at=${now} WHERE ${available} RETURNING id`;
    if (updated.length !== 1) return yield* refused;
  }
  return owner;
});

export const previewRecovery = (credential: string, previous?: VerifiedSession) =>
  resolveRecovery(credential, false, previous).pipe(Effect.map((owner) => owner.displayName));

export const recoverOwner = Effect.fn("OwnerRecovery.recover")(function* (
  credential: string,
  client: AuthClientMetadata,
  previous?: VerifiedSession,
) {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* SessionStore;
  const roles = yield* ProjectRoleStore;
  const audit = yield* AuditLogPort;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const owner = yield* resolveRecovery(credential, true, previous);
      const scopes = decodeScopes(owner.scopes);
      if (scopes._tag === "None" || !scopes.value.length) return yield* refused;
      const now = yield* DateTime.now;
      const session = yield* sessions.issue({
        subject: "one-time-token",
        method: "browser-session-cookie",
        scopes: scopes.value,
        client,
      });
      const actorId = SteeringAuthorId.make(owner.actorId);
      const binding = sessionPrincipalSubject(session.sessionId);
      const changed =
        yield* sql`UPDATE factory_project_principals SET subject=${binding},updated_at_ms=${now.epochMilliseconds}
      WHERE actor_id=${actorId} AND subject=${sessionPrincipalSubject(owner.sessionId)} RETURNING actor_id`;
      if (changed.length !== 1) return yield* refused;
      // A session-bound principal has one unique binding. Startup subjects are shared by unrelated people.
      yield* sessions.revoke(AuthSessionId.make(owner.sessionId));
      if (previous && previous.sessionId !== owner.sessionId)
        yield* sessions.revoke(previous.sessionId);
      const resolved = yield* roles.pairedActorId({ ...session, subject: "one-time-token" });
      if (resolved !== actorId) return yield* refused;
      const summary = `Owner access for ${owner.displayName} was recovered with a recovery link created on the server's computer. Confirmed in ${clientSessionLabel(client)} at ${DateTime.formatIso(now)}.`;
      for (const project of owner.projects.length ? owner.projects : [null]) {
        yield* audit.append({
          actorId: SteeringAuthorId.make("system:project-roles"),
          projectId: project === null ? null : ProjectId.make(project),
          category: "role",
          entityId: project === null ? actorId : `${project}:${actorId}`,
          summary,
          payloadSha256: Sha256Hex.make(digest(summary)),
          createdAtMs: now.epochMilliseconds,
        });
      }
      return session;
    }),
  );
});

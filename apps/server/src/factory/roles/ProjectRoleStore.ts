// oxlint-disable-next-line effecttsgo/node-builtin-import -- Invitation recipients are SHA-256 digests shared with ProjectInvitations.
import * as NodeCrypto from "node:crypto";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRequestId } from "@t3tools/contracts/factory";
import { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import type {
  FactoryProjectRole,
  ProjectAccessAction,
  ProjectMemberEntry,
  ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EnvironmentAuth,
  INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
  MCP_CLIENT_SUBJECT,
} from "../../auth/EnvironmentAuth.ts";
import { FACTORY_PAIRING_PREFIX } from "../../persistence/AuthPairingLinks.ts";
import { ProjectRoleError, ProjectRolePort, type ProjectRoleSession } from "./ProjectRolePort.ts";
import { makeMemberIdentity, type MemberIdentity } from "../identity/MemberIdentity.ts";
import { forkParked } from "../../serverActivation.ts";
import { fromEnvironmentAuth, MemberSessionRevoker } from "./MemberSessionRevoker.ts";
import { AuditLogPort } from "../ops/audit/AuditLogPort.ts";
import { OrgRolePolicyPort } from "../org/policies/OrgRolePolicyPort.ts";
import type { FactoryControlRole } from "../steering/FactoryDrainControl.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";

export class MembershipSession extends Context.Reference<ProjectRoleSession | undefined>(
  "t3/factory/roles/MembershipSession",
  { defaultValue: () => undefined },
) {}

const isProjectRoleError = Schema.is(ProjectRoleError);

/**
 * Shared credential-class subjects minted by default auth flows rather than per-person identities.
 * Binding a factory principal to one of these would grant that principal's roles to every user
 * holding the same credential class (R2-S1-04 / R2-S2-05).
 */
const SHARED_DEFAULT_AUTH_SUBJECTS: ReadonlySet<string> = new Set([
  "one-time-token",
  "desktop-bootstrap",
  "cli-issued-session",
  "administrative-bootstrap",
  "cloud-connect",
  "reusable-dev-token",
  "reusable-dev-token-child",
  MCP_CLIENT_SUBJECT,
]);

export const isSharedDefaultAuthSubject = (subject: string): boolean =>
  SHARED_DEFAULT_AUTH_SUBJECTS.has(subject.trim()) ||
  subject.trim().startsWith(FACTORY_PAIRING_PREFIX);

const INITIAL_OWNER_CLAIM_SUBJECTS: ReadonlySet<string> = new Set([
  INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
  "desktop-bootstrap",
]);

/** Per-session principal subject key checked before `session.subject` in `resolveActor`. */
export const sessionPrincipalSubject = (sessionId: string): string => `session:${sessionId.trim()}`;

/** The address an invitation is bound to: a digest of the principal's subject, never the subject itself. */
export const invitationRecipient = (subject: string): string =>
  NodeCrypto.createHash("sha256")
    .update("factory-invitation-v1:" + subject)
    .digest("hex");

const extractSessionId = (session: ProjectRoleSession): string | null => {
  const raw = (session as { readonly sessionId?: unknown }).sessionId;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
};

export interface BootstrapInitialOwnerInput {
  readonly subject: string;
  readonly actorId?: SteeringAuthorId;
  readonly displayName?: string;
  readonly projectId?: ProjectId;
  readonly updatedAtMs?: number;
}

export interface ProjectRoleStoreOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
  /** Optional initial owner to bootstrap when zero principals exist on startup. */
  readonly initialOwner?: BootstrapInitialOwnerInput;
}

export interface RegisterPrincipalInput {
  readonly subject: string;
  readonly actorId: SteeringAuthorId;
  readonly displayName: string;
  readonly globalOperator?: boolean;
  readonly updatedAtMs?: number;
}

interface PrincipalRow {
  readonly actor_id: string;
  readonly subject: string;
  readonly display_name: string;
  readonly global_operator: number;
  readonly updated_at_ms: number;
}

interface MembershipRow {
  readonly expires_at_ms: number | null;
  readonly project_id: string;
  readonly actor_id: string;
  readonly role: FactoryProjectRole;
  readonly updated_at_ms: number;
}

interface RequestProjectRow {
  readonly request_id: string;
  readonly project_id: string;
}

interface CachedPrincipal {
  readonly actorId: SteeringAuthorId;
  readonly subject: string;
  readonly displayName: string;
  readonly globalOperator: boolean;
}

interface CachedMembership {
  readonly expiry: Partial<Record<FactoryProjectRole, number>>;
  readonly roles: Array<FactoryProjectRole>;
  updatedAtMs: number;
}

const roleExpirations = ({ expiry }: CachedMembership) =>
  Object.keys(expiry).length ? { expiresAtMsByRole: { ...expiry } } : {};

export const roleAllowsAction = (
  roles: ReadonlyArray<FactoryProjectRole>,
  globalOperator: boolean,
  action: ProjectAccessAction,
): boolean => {
  if (action === "manage_fleet") {
    return globalOperator || roles.includes("operator") || roles.includes("owner");
  }
  if (
    action === "author_workflow" ||
    action === "publish_workflow" ||
    action === "edit_prompt_templates"
  ) {
    return (
      globalOperator ||
      roles.includes("workflow_admin") ||
      roles.includes("operator") ||
      roles.includes("owner")
    );
  }
  if (action === "remove_approval_gate") {
    return globalOperator || roles.includes("owner");
  }
  if (
    globalOperator &&
    (action === "read_request" || action === "read_artifact" || action === "read_snapshot")
  ) {
    return true;
  }
  if (roles.length === 0) return false;
  switch (action) {
    case "read_request":
    case "read_artifact":
    case "read_snapshot":
      return true;
    case "steer":
    case "open_pr":
    case "publish_preview":
      return roles.includes("pm") || roles.includes("developer") || roles.includes("owner");
    case "approve":
      return roles.includes("pm") || roles.includes("owner") || roles.includes("gate_approver");
    case "manage_intake":
      return roles.includes("pm") || roles.includes("operator") || roles.includes("owner");
  }
};

const controlRoleFromPrincipal = (principal: ProjectPrincipal): FactoryControlRole | null => {
  if (principal.globalOperator) return "owner";
  let hasOperator = false;
  for (const roles of Object.values(principal.rolesByProject)) {
    if (roles.includes("owner")) return "owner";
    if (roles.includes("operator")) hasOperator = true;
  }
  return hasOperator ? "lead" : null;
};

const mapRoleStoreError =
  (operation: string) =>
  (cause: unknown): ProjectRoleError =>
    isProjectRoleError(cause)
      ? cause
      : new ProjectRoleError({
          reason: "store",
          message: `${operation} failed: ${String(cause)}`,
        });

/**
 * C1-6 SQLite-backed project role store with a synchronized read-through cache exposing
 * synchronous lookup helpers compatible with Wave 0 `SteeringIdentity.layerFromProjectRoles(...)`.
 */
export class ProjectRoleStore extends Context.Service<
  ProjectRoleStore,
  ProjectRolePort["Service"] & {
    readonly memberIdentity: MemberIdentity;
    /** Pairing information for OIDC conflict checks only. Authorization uses resolveActor. */
    readonly pairedActorId: (
      session: ProjectRoleSession,
    ) => Effect.Effect<SteeringAuthorId | null, ProjectRoleError>;
    readonly registerPrincipal: (
      input: RegisterPrincipalInput,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly needsSignIn: (session: ProjectRoleSession) => boolean;
    readonly canBecomeOwner: (
      session: ProjectRoleSession,
      actorId: SteeringAuthorId,
      projectId: ProjectId,
    ) => Effect.Effect<boolean, ProjectRoleError>;
    readonly findSubmitter: (
      projectId: ProjectId,
      members: readonly ProjectMemberEntry[],
    ) => Effect.Effect<SteeringAuthorId | null, ProjectRoleError>;
    readonly needsInitialOwner: () => Effect.Effect<boolean, ProjectRoleError>;
    /** Why the configured initial owner was refused at startup, if it was. */
    readonly initialOwnerRefusal: () => string | undefined;
    readonly canClaimInitialOwner: (
      session: ProjectRoleSession,
    ) => Effect.Effect<boolean, ProjectRoleError>;
    readonly claimInitialOwner: (
      session: ProjectRoleSession,
      input: {
        readonly projectId: ProjectId;
        readonly actorId: SteeringAuthorId;
        readonly displayName?: string;
      },
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly bootstrapInitialOwner: (
      input: BootstrapInitialOwnerInput,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly refreshCache: () => Effect.Effect<void, ProjectRoleError>;
    /** Signs out paired members who no longer belong to any project; returns the sessions revoked. */
    readonly signOutFormerMembers: () => Effect.Effect<
      ReadonlyArray<AuthSessionId>,
      ProjectRoleError
    >;
    readonly resolvePrincipalSync: (session: ProjectRoleSession) => ProjectPrincipal | null;
    readonly resolveProjectOwnerSync: (requestId: FactoryRequestId) => SteeringAuthorId | null;
    readonly resolveRequestPmSync: (requestId: FactoryRequestId) => SteeringAuthorId | null;
    readonly resolveControlRoleSync: (actor: SteeringAuthorId) => FactoryControlRole | null;
  }
>()("t3/factory/roles/ProjectRoleStore") {}

// Call last inside the role transaction so a failed audit write rolls the change back.
export const appendRoleAudit = Effect.fn("ProjectRoleStore.appendRoleAudit")(function* (change: {
  readonly projectId: ProjectId;
  readonly actorId: SteeringAuthorId;
  readonly by: SteeringAuthorId | undefined;
  readonly before: ReadonlyArray<FactoryProjectRole>;
  readonly after: ReadonlyArray<FactoryProjectRole>;
  readonly note?: string;
}) {
  const auditLog = yield* Effect.serviceOption(AuditLogPort);
  if (Option.isNone(auditLog)) return;
  const { projectId, actorId, before, after } = change;
  const list = (roles: ReadonlyArray<FactoryProjectRole>) => roles.join(", ") || "none";
  const by = change.by ?? SteeringAuthorId.make("system:project-roles");
  const note = change.note ? ` (${change.note})` : "";
  yield* auditLog.value.append({
    actorId: by,
    projectId,
    category: "role",
    entityId: `${projectId}:${actorId}`,
    summary:
      list(before) === list(after)
        ? `Project roles for ${actorId} updated (${list(after)})${note}.`
        : `Project roles for ${actorId} changed from ${list(before)} to ${list(after)}${note}.`,
    payloadSha256: Sha256Hex.make(
      NodeCrypto.createHash("sha256")
        .update(
          [projectId, actorId, by, before.join(","), after.join(","), note].join("\n"),
          "utf8",
        )
        .digest("hex"),
    ),
  });
});

const auditSignOut = (
  auditLog: AuditLogPort["Service"],
  entry: {
    readonly projectId: ProjectId | null;
    readonly actorId: SteeringAuthorId;
    readonly by: SteeringAuthorId;
    readonly outcome: "sessions-revoked" | "sessions-revoke-failed";
    readonly sessionIds: ReadonlyArray<AuthSessionId>;
    readonly summary: string;
  },
) =>
  auditLog.append({
    actorId: entry.by,
    projectId: entry.projectId,
    category: "role",
    entityId: entry.projectId === null ? entry.actorId : `${entry.projectId}:${entry.actorId}`,
    summary: entry.summary,
    payloadSha256: Sha256Hex.make(
      NodeCrypto.createHash("sha256")
        .update(
          [
            entry.outcome,
            entry.projectId ?? "",
            entry.actorId,
            entry.by,
            entry.sessionIds.join(","),
            "no-project-membership",
          ].join("\n"),
          "utf8",
        )
        .digest("hex"),
    ),
  });

const make = Effect.fn("ProjectRoleStore.make")(function* (options: ProjectRoleStoreOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedEnvironmentAuth = yield* Effect.serviceOption(EnvironmentAuth);
  const auditRoleChange = (
    projectId: ProjectId,
    actorId: SteeringAuthorId,
    caller: ProjectPrincipal | undefined,
    before: ReadonlyArray<FactoryProjectRole>,
    after: ReadonlyArray<FactoryProjectRole>,
  ) => appendRoleAudit({ projectId, actorId, by: caller?.actorId, before, after });

  const resolveOrgRolePolicy = () =>
    Effect.serviceOption(OrgRolePolicyPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedOrgRolePolicy)),
    );
  const constructedRevoker = Option.orElse(yield* Effect.serviceOption(MemberSessionRevoker), () =>
    Option.map(constructedEnvironmentAuth, fromEnvironmentAuth),
  );
  const resolveRevoker = () =>
    Effect.serviceOption(MemberSessionRevoker).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedRevoker)),
    );

  // Synchronized in-memory read-through cache backing synchronous SteeringIdentity lookups.
  const principalsByActor = new Map<string, CachedPrincipal>();
  const subjectToActor = new Map<string, SteeringAuthorId>();
  const membershipsByProject = new Map<string, Map<string, CachedMembership>>();
  const requestToProject = new Map<string, ProjectId>();

  // A role operation may only release a savepoint. Synchronous steering readers must see
  // the committed snapshot even when the caller later rolls back the outer transaction.
  const updateCache = (apply: () => void) => sql.afterCommit(Effect.sync(apply));

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const clock = yield* Clock.Clock;
  const now = options.now ?? (() => clock.currentTimeMillisUnsafe());
  const memberIdentity = yield* makeMemberIdentity(now);
  const activeRoles = (entry: CachedMembership) =>
    entry.roles.filter((role) => (entry.expiry[role] ?? Infinity) > now());
  const cacheRows = (rows: readonly MembershipRow[], updatedAtMs: number): CachedMembership => {
    const expiry: CachedMembership["expiry"] = {};
    for (const row of rows) if (row.expires_at_ms !== null) expiry[row.role] = row.expires_at_ms;
    return { roles: rows.map((row) => row.role), expiry, updatedAtMs };
  };
  const buildPrincipalFromCache = (actorId: SteeringAuthorId): ProjectPrincipal => {
    const info = principalsByActor.get(actorId) ?? {
      actorId,
      subject: actorId,
      displayName: TrimmedNonEmptyString.make(actorId),
      globalOperator: false,
    };
    const rolesByProject: Record<ProjectId, Array<FactoryProjectRole>> = Object.create(null);
    for (const [projectId, projectMap] of membershipsByProject.entries()) {
      const entry = projectMap.get(actorId);
      const active = entry && activeRoles(entry);
      if (active?.length) {
        rolesByProject[projectId as ProjectId] = active;
      }
    }
    return {
      actorId,
      displayName: info.displayName,
      rolesByProject,
      globalOperator: info.globalOperator,
    };
  };

  const setCachedPrincipal = (principal: CachedPrincipal) => {
    const previous = principalsByActor.get(principal.actorId);
    if (previous !== undefined && previous.subject !== principal.subject) {
      subjectToActor.delete(previous.subject);
    }
    principalsByActor.set(principal.actorId, principal);
    subjectToActor.set(principal.subject, principal.actorId);
  };

  const setCachedMembershipRole = (
    projectId: ProjectId,
    actorId: SteeringAuthorId,
    role: FactoryProjectRole,
    updatedAtMs: number,
    expiresAtMs: number | null = null,
  ) => {
    let projectMap = membershipsByProject.get(projectId);
    if (projectMap === undefined) {
      projectMap = new Map();
      membershipsByProject.set(projectId, projectMap);
    }
    const entry: CachedMembership = projectMap.get(actorId) ?? {
      roles: [],
      updatedAtMs,
      expiry: {},
    };
    if (expiresAtMs !== null) entry.expiry[role] = expiresAtMs;
    else delete entry.expiry[role];
    if (!entry.roles.includes(role)) {
      entry.roles.push(role);
    }
    entry.updatedAtMs = Math.max(entry.updatedAtMs, updatedAtMs);
    projectMap.set(actorId, entry);
  };

  const refreshCache: ProjectRoleStore["Service"]["refreshCache"] = Effect.fn(
    "ProjectRoleStore.refreshCache",
  )(function* () {
    const [principalRows, membershipRows, requestRows] = yield* Effect.all([
      sql<PrincipalRow>`
          SELECT actor_id, subject, display_name, global_operator, updated_at_ms
          FROM factory_project_principals
          ORDER BY actor_id ASC
        `,
      sql<MembershipRow>`
          SELECT project_id, actor_id, role, updated_at_ms, expires_at_ms
          FROM factory_project_memberships
          ORDER BY project_id ASC, actor_id ASC, role ASC
        `,
      sql<RequestProjectRow>`
          SELECT request_id, project_id
          FROM factory_request_project_map
        `,
    ]).pipe(Effect.mapError(mapRoleStoreError("Refresh project role cache")));

    yield* updateCache(() => {
      principalsByActor.clear();
      subjectToActor.clear();
      membershipsByProject.clear();
      requestToProject.clear();

      for (const row of principalRows) {
        if (isSharedDefaultAuthSubject(row.subject)) continue;
        setCachedPrincipal({
          actorId: SteeringAuthorId.make(row.actor_id),
          subject: row.subject,
          displayName: TrimmedNonEmptyString.make(row.display_name),
          globalOperator: row.global_operator === 1,
        });
      }
      for (const row of membershipRows) {
        if (!principalsByActor.has(row.actor_id)) continue;
        setCachedMembershipRole(
          ProjectId.make(row.project_id),
          SteeringAuthorId.make(row.actor_id),
          row.role,
          row.updated_at_ms,
          row.expires_at_ms,
        );
      }
      for (const row of requestRows) {
        requestToProject.set(row.request_id, ProjectId.make(row.project_id));
      }
    });
  });

  // Hydrate cache on startup if migrations have already been applied.
  yield* refreshCache().pipe(Effect.ignore);

  const hydratePrincipalRow = Effect.fn("ProjectRoleStore.hydratePrincipalRow")(function* (
    row: PrincipalRow | undefined,
  ) {
    if (row === undefined || isSharedDefaultAuthSubject(row.subject))
      return Option.none<ProjectPrincipal>();

    const actorId = SteeringAuthorId.make(row.actor_id);
    const membershipRows = yield* sql<MembershipRow>`
        SELECT project_id, actor_id, role, updated_at_ms, expires_at_ms
        FROM factory_project_memberships
        WHERE actor_id = ${actorId}
        ORDER BY project_id ASC, role ASC
      `.pipe(Effect.mapError(mapRoleStoreError("Load principal memberships")));

    const displayName = TrimmedNonEmptyString.make(row.display_name);
    const globalOperator = row.global_operator === 1;
    const rolesByProject: Record<ProjectId, FactoryProjectRole[]> = Object.create(null);
    const at = now();
    for (const m of membershipRows) {
      if (m.expires_at_ms !== null && m.expires_at_ms <= at) continue;
      (rolesByProject[ProjectId.make(m.project_id)] ??= []).push(m.role);
    }
    yield* updateCache(() => {
      setCachedPrincipal({ actorId, subject: row.subject, displayName, globalOperator });
      for (const projectMap of membershipsByProject.values()) projectMap.delete(actorId);
      for (const m of membershipRows) {
        setCachedMembershipRole(
          ProjectId.make(m.project_id),
          actorId,
          m.role,
          m.updated_at_ms,
          m.expires_at_ms,
        );
      }
    });
    return Option.some({
      actorId,
      displayName,
      globalOperator,
      rolesByProject,
    } satisfies ProjectPrincipal);
  });

  const loadPrincipalBySubjectFromDb = Effect.fn("ProjectRoleStore.loadPrincipalBySubjectFromDb")(
    function* (subject: string) {
      const principalRows = yield* sql<PrincipalRow>`
        SELECT actor_id, subject, display_name, global_operator, updated_at_ms
        FROM factory_project_principals
        WHERE subject = ${subject}
      `.pipe(Effect.mapError(mapRoleStoreError("Load principal by subject")));
      return yield* hydratePrincipalRow(principalRows[0]);
    },
  );

  const loadPrincipalByActorIdFromDb = Effect.fn("ProjectRoleStore.loadPrincipalByActorIdFromDb")(
    function* (actorId: SteeringAuthorId) {
      const principalRows = yield* sql<PrincipalRow>`
        SELECT actor_id, subject, display_name, global_operator, updated_at_ms
        FROM factory_project_principals
        WHERE actor_id = ${actorId}
      `.pipe(Effect.mapError(mapRoleStoreError("Load principal by actor_id")));
      return yield* hydratePrincipalRow(principalRows[0]);
    },
  );

  const needsInitialOwner = Effect.fn("ProjectRoleStore.needsInitialOwner")(function* () {
    const rows = yield* sql`SELECT 1 FROM factory_project_principals LIMIT 1`.pipe(
      Effect.mapError(mapRoleStoreError("Check initial owner")),
    );
    return rows.length === 0;
  });

  const bootstrapInitialOwner: ProjectRoleStore["Service"]["bootstrapInitialOwner"] = Effect.fn(
    "ProjectRoleStore.bootstrapInitialOwner",
  )(function* (input) {
    const subject = input.subject.trim();
    if (subject.length === 0) {
      return yield* new ProjectRoleError({
        reason: "invalid_input",
        message: "Initial owner subject must be non-empty.",
      });
    }
    if (subject === MCP_CLIENT_SUBJECT) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: "MCP client subject cannot be bootstrapped as an owner.",
      });
    }
    if (isSharedDefaultAuthSubject(subject)) {
      return yield* new ProjectRoleError({
        reason: "invalid_input",
        message: `Shared default auth subject "${subject}" cannot be bootstrapped as a principal; use a per-person or session:<sessionId> subject. With no identity provider configured, unset it and choose Become the first owner on the Factory board in the browser opened from this server's startup link.`,
      });
    }
    const actorId = input.actorId ?? SteeringAuthorId.make(subject);
    const displayName = TrimmedNonEmptyString.make(input.displayName?.trim() || actorId);
    const updatedAtMs = yield* currentTimeMs(input.updatedAtMs);

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (!(yield* needsInitialOwner())) {
            return yield* new ProjectRoleError({
              reason: "not_permitted",
              message:
                "Initial owner bootstrap is only permitted when zero principals exist in the store.",
            });
          }

          yield* sql`
            INSERT INTO factory_project_principals (
              actor_id, subject, display_name, global_operator, updated_at_ms
            ) VALUES (
              ${actorId}, ${subject}, ${displayName}, 1, ${updatedAtMs}
            )
          `;

          if (input.projectId !== undefined) {
            yield* sql`
              INSERT INTO factory_project_memberships (
                project_id, actor_id, role, updated_at_ms
              ) VALUES (
                ${input.projectId}, ${actorId}, ${"owner"}, ${updatedAtMs}
              )
            `;
            yield* appendRoleAudit({
              projectId: input.projectId,
              actorId,
              by: actorId,
              before: [],
              after: ["owner"],
              note: "first owner",
            });
          }
        }),
      )
      .pipe(Effect.mapError(mapRoleStoreError("Bootstrap initial owner")));

    yield* updateCache(() => {
      setCachedPrincipal({ actorId, subject, displayName, globalOperator: true });
      if (input.projectId !== undefined)
        setCachedMembershipRole(input.projectId, actorId, "owner", updatedAtMs);
    });
    const rolesByProject: Record<ProjectId, FactoryProjectRole[]> = Object.create(null);
    if (input.projectId !== undefined) rolesByProject[input.projectId] = ["owner"];
    return { actorId, displayName, globalOperator: true, rolesByProject };
  });

  let initialOwnerRefusal: string | undefined;
  if (options.initialOwner !== undefined) {
    yield* bootstrapInitialOwner(options.initialOwner).pipe(
      Effect.catch((err) => {
        if (err.reason === "invalid_input" || err.reason === "not_permitted")
          initialOwnerRefusal = `T3CODE_FACTORY_INITIAL_OWNER_SUBJECT was refused. ${err.message}`;
        return Effect.logWarning("factory.roles.initial-owner-bootstrap-skipped", {
          reason: err.reason,
          message: err.message,
        });
      }),
    );
  }

  // Only the server's own startup link (or the local desktop app or CLI) mints these sessions,
  // so whoever holds one already administers this machine. Ownership binds to the session.
  const canClaimInitialOwner = Effect.fn("ProjectRoleStore.canClaimInitialOwner")(function* (
    session: ProjectRoleSession,
  ) {
    if (
      memberIdentity.enabled ||
      extractSessionId(session) === null ||
      !INITIAL_OWNER_CLAIM_SUBJECTS.has(session.subject.trim()) ||
      !session.scopes.includes(AuthOrchestrationOperateScope)
    )
      return false;
    return yield* needsInitialOwner();
  });

  const claimInitialOwner: ProjectRoleStore["Service"]["claimInitialOwner"] = Effect.fn(
    "ProjectRoleStore.claimInitialOwner",
  )(function* (session, input) {
    const sessionId = extractSessionId(session);
    if (!sessionId || !(yield* canClaimInitialOwner(session)))
      return yield* new ProjectRoleError({
        reason: "owner_required",
        message: "Project ownership changed. Refresh members before trying again.",
      });
    return yield* bootstrapInitialOwner({
      subject: sessionPrincipalSubject(sessionId),
      actorId: input.actorId,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      projectId: input.projectId,
    });
  });

  const registerPrincipal: ProjectRoleStore["Service"]["registerPrincipal"] = Effect.fn(
    "ProjectRoleStore.registerPrincipal",
  )(function* (input) {
    const subject = input.subject.trim();
    const displayName = input.displayName.trim();
    if (subject.length === 0 || displayName.length === 0) {
      return yield* new ProjectRoleError({
        reason: "invalid_input",
        message: "Principal subject and displayName must be non-empty.",
      });
    }
    if (isSharedDefaultAuthSubject(subject)) {
      return yield* new ProjectRoleError({
        reason: "invalid_input",
        message: `Shared default auth subject "${subject}" cannot be registered as a principal; use a per-person or session:<sessionId> subject.`,
      });
    }
    const updatedAtMs = yield* currentTimeMs(input.updatedAtMs);
    const globalOperator = input.globalOperator ?? false;

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [principal] = yield* sql<PrincipalRow>`
          INSERT INTO factory_project_principals (
            actor_id, subject, display_name, global_operator, updated_at_ms
          ) VALUES (
            ${input.actorId}, ${subject}, ${displayName}, ${globalOperator ? 1 : 0}, ${updatedAtMs}
          )
          ON CONFLICT(actor_id) DO UPDATE SET
            subject = excluded.subject,
            display_name = excluded.display_name,
            global_operator = excluded.global_operator,
            updated_at_ms = excluded.updated_at_ms
          RETURNING actor_id, subject, display_name, global_operator, updated_at_ms
        `;
          return Option.getOrThrow(yield* hydratePrincipalRow(principal));
        }),
      )
      .pipe(Effect.mapError(mapRoleStoreError("Register principal")));
  });

  const pairedPrincipal: ProjectRolePort["Service"]["resolveActor"] = Effect.fn(
    "ProjectRoleStore.pairedPrincipal",
  )(function* (session) {
    if (session.subject === MCP_CLIENT_SUBJECT) return Option.none();
    const sessionId = extractSessionId(session);
    if (sessionId !== null) {
      const bySession = yield* loadPrincipalBySubjectFromDb(sessionPrincipalSubject(sessionId));
      if (Option.isSome(bySession)) return bySession;
    }
    if (isSharedDefaultAuthSubject(session.subject)) {
      return Option.none();
    }
    return yield* loadPrincipalBySubjectFromDb(session.subject);
  });

  const pairedActorId: ProjectRoleStore["Service"]["pairedActorId"] = (session) =>
    pairedPrincipal(session).pipe(Effect.map((p) => (Option.isSome(p) ? p.value.actorId : null)));
  const resolveActor: ProjectRolePort["Service"]["resolveActor"] = Effect.fn(
    "ProjectRoleStore.resolveActor",
  )(function* (session) {
    const principal = yield* pairedPrincipal(session);
    if (!memberIdentity.enabled || session.subject === MCP_CLIENT_SUBJECT) return principal;
    const paired = Option.isSome(principal) ? principal.value.actorId : null;
    const actor = memberIdentity.select(extractSessionId(session), paired);
    // Some older policy readers fall back to the environment subject on None.
    // A missing session ID must never let that path assume a protected actor's ID.
    if (
      memberIdentity.invalid ||
      (!actor && (paired || memberIdentity.protectsSubject(session.subject)))
    )
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: "Sign in with the configured identity provider to access Factory.",
      });
    if (!actor || actor === paired) return principal;
    return yield* loadPrincipalByActorIdFromDb(actor);
  });

  const canBecomeOwner = Effect.fn("ProjectRoleStore.canBecomeOwner")(
    function* (session: ProjectRoleSession, actorId: SteeringAuthorId, projectId: ProjectId) {
      const initial = options.initialOwner;
      const sessionId = extractSessionId(session);
      // The startup-link claimer is the initial owner even though no subject was configured.
      const configured = initial?.subject.trim();
      const subject =
        configured ||
        (sessionId !== null && !memberIdentity.enabled
          ? sessionPrincipalSubject(sessionId)
          : undefined);
      if (!subject || (configured ? (initial?.actorId ?? configured) : actorId) !== actorId)
        return false;
      const authenticated = memberIdentity.protectsSubject(actorId)
        ? memberIdentity.matchesSubject(sessionId, subject)
        : session.subject === subject ||
          (sessionId !== null && sessionPrincipalSubject(sessionId) === subject);
      if (!authenticated) return false;
      const result = yield* sql`SELECT 1 FROM factory_project_principals
        WHERE actor_id=${actorId} AND subject=${subject} AND global_operator=1
          AND NOT EXISTS (SELECT 1 FROM factory_project_memberships
            WHERE project_id=${projectId} AND role='owner' AND (expires_at_ms IS NULL OR expires_at_ms>${now()}))`;
      return result.length > 0;
    },
    Effect.mapError(mapRoleStoreError("Check initial owner")),
  );

  const hasSubmissionGrant = Effect.fn("ProjectRoleStore.hasSubmissionGrant")(
    function* (actorId: SteeringAuthorId, projectId: ProjectId) {
      const rows = yield* sql`SELECT 1 FROM factory_project_memberships
        WHERE project_id=${projectId} AND actor_id=${actorId} AND role='pm' AND submit_work=1
        AND (expires_at_ms IS NULL OR expires_at_ms > ${now()})`;
      return rows.length > 0;
    },
    Effect.mapError(mapRoleStoreError("Check submission grant")),
  );

  const canAccessProject: ProjectRolePort["Service"]["canAccessProject"] = Effect.fn(
    "ProjectRoleStore.canAccessProject",
  )(function* (check) {
    const principalOpt = yield* loadPrincipalByActorIdFromDb(check.actorId);
    if (Option.isNone(principalOpt)) return false;
    const principal = principalOpt.value;

    const orgPolicyOpt = yield* resolveOrgRolePolicy();
    if (Option.isSome(orgPolicyOpt)) {
      if (principal.globalOperator) {
        return true;
      }
      const decision = yield* orgPolicyOpt.value
        .authorize({
          actorId: check.actorId,
          projectId: check.projectId,
          action: check.action,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new ProjectRoleError({
                reason: "store",
                message: `Org role policy authorization failed: ${error.message}`,
              }),
          ),
        );
      return decision.allowed;
    }

    const roles = principal.rolesByProject[check.projectId] ?? [];
    return roleAllowsAction(roles, principal.globalOperator, check.action);
  });

  const getProjectForRequest: ProjectRolePort["Service"]["getProjectForRequest"] = Effect.fn(
    "ProjectRoleStore.getProjectForRequest",
  )(function* (requestId) {
    const rows = yield* sql<RequestProjectRow>`
        SELECT request_id, project_id
        FROM factory_request_project_map
        WHERE request_id = ${requestId}
      `.pipe(Effect.mapError(mapRoleStoreError("Get project for request")));
    const row = rows[0];
    if (row === undefined) {
      yield* updateCache(() => requestToProject.delete(requestId));
      return Option.none();
    }
    const projectId = ProjectId.make(row.project_id);
    yield* updateCache(() => requestToProject.set(requestId, projectId));
    return Option.some(projectId);
  });

  const canAccessRequest: ProjectRolePort["Service"]["canAccessRequest"] = Effect.fn(
    "ProjectRoleStore.canAccessRequest",
  )(function* (actorId, requestId, action) {
    const projectOpt = yield* getProjectForRequest(requestId);
    if (Option.isNone(projectOpt)) return false;
    return yield* canAccessProject({
      actorId,
      projectId: projectOpt.value,
      action,
    });
  });

  const listVisibleRequestIds: ProjectRolePort["Service"]["listVisibleRequestIds"] = Effect.fn(
    "ProjectRoleStore.listVisibleRequestIds",
  )(function* (actorId, candidateRequestIds) {
    const principalOpt = yield* loadPrincipalByActorIdFromDb(actorId);
    if (Option.isNone(principalOpt)) return [];
    const principal = principalOpt.value;

    const rows = yield* sql<RequestProjectRow>`
        SELECT request_id, project_id
        FROM factory_request_project_map
        ${candidateRequestIds ? sql`WHERE request_id IN ${sql.in(candidateRequestIds)}` : sql``}
        ORDER BY bound_at_ms ASC, request_id ASC
      `.pipe(Effect.mapError(mapRoleStoreError("List request-project bindings")));

    const mapping = new Map<string, ProjectId>();
    for (const row of rows) {
      const pid = ProjectId.make(row.project_id);
      mapping.set(row.request_id, pid);
    }
    yield* updateCache(() => {
      for (const [requestId, projectId] of mapping) requestToProject.set(requestId, projectId);
    });

    const candidates =
      candidateRequestIds ?? rows.map((row) => FactoryRequestId.make(row.request_id));

    const orgPolicyOpt = yield* resolveOrgRolePolicy();
    if (Option.isSome(orgPolicyOpt) && !principal.globalOperator) {
      const allowedByProject = new Map<ProjectId, boolean>();
      const visible: Array<FactoryRequestId> = [];
      for (const requestId of candidates) {
        const projectId = mapping.get(requestId);
        if (projectId === undefined) continue;
        let allowed = allowedByProject.get(projectId);
        if (allowed === undefined) {
          const decision = yield* orgPolicyOpt.value
            .authorize({
              actorId,
              projectId,
              action: "read_request",
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ProjectRoleError({
                    reason: "store",
                    message: `Org role policy authorization failed: ${error.message}`,
                  }),
              ),
            );
          allowed = decision.allowed;
          allowedByProject.set(projectId, allowed);
        }
        if (allowed) {
          visible.push(requestId);
        }
      }
      return visible;
    }

    return candidates.filter((requestId) => {
      const projectId = mapping.get(requestId);
      if (projectId === undefined) return false;
      const roles = principal.rolesByProject[projectId] ?? [];
      return roleAllowsAction(roles, principal.globalOperator, "read_request");
    });
  });

  const bindRequestProject: ProjectRolePort["Service"]["bindRequestProject"] = Effect.fn(
    "ProjectRoleStore.bindRequestProject",
  )(function* (requestId, projectId) {
    const boundAtMs = yield* currentTimeMs();
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* sql<RequestProjectRow>`
            SELECT request_id, project_id
            FROM factory_request_project_map
            WHERE request_id = ${requestId}
          `;
          if (existing[0] !== undefined) {
            if (existing[0].project_id === projectId) {
              return;
            }
            return yield* new ProjectRoleError({
              reason: "not_permitted",
              message: `Request ${requestId} is already bound to project ${existing[0].project_id} and cannot be moved to ${projectId}.`,
            });
          }
          yield* sql`
            INSERT INTO factory_request_project_map (request_id, project_id, bound_at_ms)
            VALUES (${requestId}, ${projectId}, ${boundAtMs})
          `;
        }),
      )
      .pipe(Effect.mapError(mapRoleStoreError("Bind request to project")));
    yield* updateCache(() => requestToProject.set(requestId, projectId));
  });

  // Read policies once for the roster, without a principal lookup for every member.
  const findSubmitter = Effect.fn("ProjectRoleStore.findSubmitter")(function* (
    projectId: ProjectId,
    members: readonly ProjectMemberEntry[],
  ) {
    const policy = yield* resolveOrgRolePolicy();
    const rules = Option.isSome(policy)
      ? yield* policy.value
          .listPolicies(projectId)
          .pipe(Effect.mapError(mapRoleStoreError("Read submission policies")))
      : null;
    const allows = (member: ProjectMemberEntry, action: ProjectAccessAction) =>
      rules
        ? member.roles.some((role) =>
            (
              rules.overrides.find((r) => r.projectId === projectId && r.role === role) ??
              rules.defaults.find((r) => r.role === role)
            )?.allowedActions.includes(action),
          )
        : roleAllowsAction(member.roles, false, action);
    // New request is available to PMs and owners. Starting it requires both steer and approve.
    const eligible = (member: ProjectMemberEntry) =>
      member.projectId === projectId &&
      allows(member, "read_request") &&
      allows(member, "steer") &&
      allows(member, "approve") &&
      (member.submitWork || allows(member, "manage_intake"));
    return (
      members.find((m) => m.roles.includes("pm") && eligible(m))?.actorId ??
      members.find((m) => m.roles.includes("owner") && eligible(m))?.actorId ??
      null
    );
  });

  const listProjectMembers: ProjectRolePort["Service"]["listProjectMembers"] = Effect.fn(
    "ProjectRoleStore.listProjectMembers",
  )(function* (projectId) {
    const rows = yield* sql<{
      readonly actor_id: string;
      readonly subject: string;
      readonly display_name: string;
      readonly expires_at_ms: number | null;
      readonly role: FactoryProjectRole;
      readonly submit_work: number;
      readonly updated_at_ms: number;
    }>`
        SELECT
          m.actor_id,
          p.subject,
          p.display_name,
          m.role,
          m.submit_work,
          m.expires_at_ms,
          m.updated_at_ms
        FROM factory_project_memberships m
        JOIN factory_project_principals p ON p.actor_id = m.actor_id
        WHERE m.project_id = ${projectId} AND (m.expires_at_ms IS NULL OR m.expires_at_ms > ${now()})
        ORDER BY m.actor_id ASC, m.role ASC
      `.pipe(Effect.mapError(mapRoleStoreError("List project members")));

    const grouped = new Map<
      string,
      {
        readonly actorId: SteeringAuthorId;
        readonly displayName: string;
        readonly roles: Array<FactoryProjectRole>;
        submitWork: boolean;
        updatedAtMs: number;
      }
    >();
    const nextProjectCache = new Map<string, CachedMembership>();

    for (const row of rows) {
      if (isSharedDefaultAuthSubject(row.subject)) continue;
      const actorId = SteeringAuthorId.make(row.actor_id);
      const existing = grouped.get(actorId);
      if (existing === undefined) {
        grouped.set(actorId, {
          actorId,
          displayName: TrimmedNonEmptyString.make(row.display_name),
          roles: [row.role],
          submitWork: row.submit_work === 1,
          updatedAtMs: row.updated_at_ms,
        });
        nextProjectCache.set(actorId, {
          expiry: row.expires_at_ms === null ? {} : { [row.role]: row.expires_at_ms },
          roles: [row.role],
          updatedAtMs: row.updated_at_ms,
        });
      } else {
        if (!existing.roles.includes(row.role)) {
          existing.roles.push(row.role);
        }
        existing.submitWork ||= row.submit_work === 1;
        existing.updatedAtMs = Math.max(existing.updatedAtMs, row.updated_at_ms);
        const cached = nextProjectCache.get(actorId)!;
        if (row.expires_at_ms !== null) cached.expiry[row.role] = row.expires_at_ms;
        if (!cached.roles.includes(row.role)) {
          cached.roles.push(row.role);
        }
        cached.updatedAtMs = existing.updatedAtMs;
      }
    }

    yield* updateCache(() => membershipsByProject.set(projectId, nextProjectCache));

    const entries: Array<ProjectMemberEntry> = [];
    for (const entry of grouped.values()) {
      entries.push({
        actorId: entry.actorId,
        displayName: entry.displayName,
        projectId,
        roles: [...entry.roles],
        ...roleExpirations(nextProjectCache.get(entry.actorId)!),
        ...(entry.submitWork ? { submitWork: true } : {}),
        updatedAtMs: entry.updatedAtMs,
      });
    }
    return entries;
  });

  // Recheck RPC authority inside the write transaction. Trusted bootstrap and fixture calls have no session.
  const membershipCaller = Effect.fn("ProjectRoleStore.membershipCaller")(function* (
    projectId: ProjectId,
  ) {
    const session = yield* MembershipSession;
    if (!session) return undefined;
    const caller = yield* resolveActor(session);
    if (
      Option.isNone(caller) ||
      (!caller.value.globalOperator && !caller.value.rolesByProject[projectId]?.includes("owner"))
    ) {
      return yield* new ProjectRoleError({
        reason: "owner_required",
        message: "Project ownership changed. Refresh members before trying again.",
      });
    }
    return caller.value;
  });

  const requireAnotherOwner = Effect.fn("ProjectRoleStore.requireAnotherOwner")(function* (
    projectId: ProjectId,
    actorId: SteeringAuthorId,
  ) {
    const otherOwners = yield* sql<{ readonly subject: string }>`
      SELECT p.subject
      FROM factory_project_memberships m
      JOIN factory_project_principals p ON p.actor_id = m.actor_id
      WHERE m.project_id = ${projectId} AND m.role = 'owner' AND m.actor_id <> ${actorId}
    `;
    if (!otherOwners.some(({ subject }) => !isSharedDefaultAuthSubject(subject))) {
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: `cannot_remove_last_owner: Cannot revoke the last owner (${actorId}) of project ${projectId}. Assign another owner first.`,
      });
    }
  });

  // A pending invitation must not restore access the owner just removed.
  const closeInvitations = Effect.fn("ProjectRoleStore.closeInvitations")(function* (
    projectId: ProjectId,
    actorId: SteeringAuthorId,
    role: FactoryProjectRole | null,
    caller: ProjectPrincipal | undefined,
  ) {
    const [principal] = yield* sql<{ readonly subject: string }>`
        SELECT subject FROM factory_project_principals WHERE actor_id = ${actorId}`;
    if (principal)
      yield* sql`
          UPDATE factory_project_invitations SET revoked_at_ms=${now()}, revoked_by=${caller?.actorId ?? null}
          WHERE project_id=${projectId} AND recipient_hash=${invitationRecipient(principal.subject)}
            AND accepted_at_ms IS NULL AND revoked_at_ms IS NULL
            AND (${role} IS NULL OR role=${role})`;
  });

  const setRole: ProjectRolePort["Service"]["setRole"] = Effect.fn("ProjectRoleStore.setRole")(
    function* (input) {
      if (
        (input.submitWork !== undefined && input.role !== "pm") ||
        (input.expectedSubmitWork !== undefined && input.submitWork === undefined)
      )
        return yield* new ProjectRoleError({
          reason: "invalid_input",
          message: "Submission grants require a PM role.",
        });
      const updatedAtMs = yield* currentTimeMs(input.updatedAtMs);

      const committed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const caller = yield* membershipCaller(input.projectId);
            if (input.becomeOwner) {
              const session = yield* MembershipSession;
              if (
                !session ||
                input.role !== "owner" ||
                caller?.actorId !== input.actorId ||
                !(yield* canBecomeOwner(session, input.actorId, input.projectId))
              )
                return yield* new ProjectRoleError({
                  reason: "owner_required",
                  message: "Project ownership changed. Refresh members before trying again.",
                });
            }
            const at = now();
            // Only a reviewed, still-active temporary role can be made permanent.
            if (input.permanent && typeof input.expectedExpiresAtMs !== "number")
              return yield* new ProjectRoleError({
                reason: "invalid_input",
                message: "Review the temporary role again before making it permanent.",
              });
            if (input.expectedSubmitWork !== undefined || input.expectedExpiresAtMs !== undefined) {
              const [current] = yield* sql<{ submit_work: number; expires_at_ms: number | null }>`
                SELECT submit_work, expires_at_ms FROM factory_project_memberships
                WHERE project_id=${input.projectId} AND actor_id=${input.actorId} AND role=${input.role}
                AND (expires_at_ms IS NULL OR expires_at_ms>${at})`;
              if (
                (input.expectedSubmitWork !== undefined &&
                  (current ? current.submit_work === 1 : null) !== input.expectedSubmitWork) ||
                (input.expectedExpiresAtMs !== undefined &&
                  current?.expires_at_ms !== input.expectedExpiresAtMs)
              )
                return yield* new ProjectRoleError({
                  reason: "invalid_input",
                  message: "PM access changed. Refresh members and review the grant again.",
                });
            }
            const existingPrincipals = yield* sql<PrincipalRow>`
                SELECT actor_id, subject, display_name, global_operator, updated_at_ms
                FROM factory_project_principals
                WHERE actor_id = ${input.actorId}
              `;
            const existingPrincipal = existingPrincipals[0];
            if (!existingPrincipal && caller && !caller.globalOperator) {
              return yield* new ProjectRoleError({
                reason: "not_found",
                message:
                  "Ask a global operator to register this actor before assigning a project role.",
              });
            }
            const displayName = TrimmedNonEmptyString.make(
              existingPrincipal?.display_name ?? (input.displayName?.trim() || input.actorId),
            );
            const subject = existingPrincipal?.subject ?? input.actorId;
            if (isSharedDefaultAuthSubject(subject)) {
              return yield* new ProjectRoleError({
                reason: "invalid_input",
                message: `Cannot create or assign a role to shared default auth subject "${subject}"; use a per-person or session:<sessionId> subject.`,
              });
            }
            if (!existingPrincipal) {
              // A new principal signs in as its actor ID, so that subject must still be free.
              const [holder] = yield* sql<{ actor_id: string; display_name: string }>`
                SELECT actor_id, display_name FROM factory_project_principals
                WHERE subject = ${subject}`;
              if (holder)
                return yield* new ProjectRoleError({
                  reason: "invalid_input",
                  message: `"${input.actorId}" is already how ${holder.display_name} (${holder.actor_id}) signs in. Grant the role to ${holder.actor_id}, or use a different actor ID.`,
                });
            }
            const globalOperator = existingPrincipal?.global_operator === 1;
            const before = yield* sql<{
              readonly role: FactoryProjectRole;
              readonly expires_at_ms: number | null;
            }>`
                SELECT role, expires_at_ms FROM factory_project_memberships
                WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId} AND (expires_at_ms IS NULL OR expires_at_ms > ${at})
                ORDER BY role ASC
              `;
            const replaced = input.replaceRoles ? before.filter((r) => r.role !== input.role) : [];
            // A changed role keeps a guest's end date, so the change never extends their access.
            const inheritedEnd =
              replaced.length > 0 &&
              !before.some((r) => r.role === input.role) &&
              replaced.every((r) => r.expires_at_ms !== null)
                ? Math.min(...replaced.map((r) => r.expires_at_ms ?? 0))
                : null;
            if (input.replaceRoles) {
              const reviewed = input.expectedRoles;
              if (
                !reviewed ||
                input.becomeOwner ||
                before.length !== reviewed.length ||
                before.some((r) => !reviewed.includes(r.role))
              )
                return yield* new ProjectRoleError({
                  reason: "invalid_input",
                  message: "Project access changed. Refresh members and review the role again.",
                });
              if (inheritedEnd !== null && input.role !== "developer" && input.role !== "pm")
                return yield* new ProjectRoleError({
                  reason: "invalid_input",
                  message: `Make this member's access permanent before making them ${input.role}.`,
                });
              if (replaced.some((r) => r.role === "owner"))
                yield* requireAnotherOwner(input.projectId, input.actorId);
              for (const r of replaced)
                yield* closeInvitations(input.projectId, input.actorId, r.role, caller);
            }

            yield* sql`
                INSERT INTO factory_project_principals (
                  actor_id, subject, display_name, global_operator, updated_at_ms
                ) VALUES (
                  ${input.actorId}, ${subject}, ${displayName}, ${globalOperator ? 1 : 0}, ${updatedAtMs}
                )
                ON CONFLICT(actor_id) DO NOTHING
              `;

            yield* sql`
                INSERT INTO factory_project_memberships (
                  project_id, actor_id, role, updated_at_ms, submit_work
                ) VALUES (
                  ${input.projectId}, ${input.actorId}, ${input.role}, ${updatedAtMs}, ${input.submitWork ? 1 : 0}
                )
                ON CONFLICT(project_id, actor_id, role) DO UPDATE SET
                  submit_work = CASE WHEN ${input.submitWork === undefined ? 1 : 0} AND
                    (expires_at_ms IS NULL OR expires_at_ms > ${at}) THEN submit_work ELSE excluded.submit_work END,
                  expires_at_ms = CASE WHEN ${input.permanent ? 0 : 1} AND expires_at_ms > ${at} THEN expires_at_ms ELSE NULL END,
                  updated_at_ms = excluded.updated_at_ms
              `;
            if (input.replaceRoles)
              yield* sql`
                  DELETE FROM factory_project_memberships
                  WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId} AND role <> ${input.role}
                `;
            if (inheritedEnd !== null)
              yield* sql`
                  UPDATE factory_project_memberships SET expires_at_ms = ${inheritedEnd}
                  WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId} AND role = ${input.role}
                `;

            const memberRows = yield* sql<MembershipRow & { readonly submit_work: number }>`
                SELECT project_id, actor_id, role, updated_at_ms, expires_at_ms, submit_work
                FROM factory_project_memberships
                WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId} AND (expires_at_ms IS NULL OR expires_at_ms > ${now()})
                ORDER BY role ASC
              `;

            const roles = memberRows.map((r) => r.role);
            yield* auditRoleChange(
              input.projectId,
              input.actorId,
              caller,
              before.map((r) => r.role),
              roles,
            );
            return {
              subject,
              displayName,
              globalOperator,
              roles,
              memberRows,
            };
          }),
        )
        .pipe(Effect.mapError(mapRoleStoreError("Set project role")));

      const cached = cacheRows(committed.memberRows, updatedAtMs);
      yield* updateCache(() => {
        setCachedPrincipal({
          actorId: input.actorId,
          subject: committed.subject,
          displayName: committed.displayName,
          globalOperator: committed.globalOperator,
        });
        let projectMap = membershipsByProject.get(input.projectId);
        if (projectMap === undefined) {
          projectMap = new Map();
          membershipsByProject.set(input.projectId, projectMap);
        }
        projectMap.set(input.actorId, cached);
      });

      const entry: ProjectMemberEntry = {
        actorId: input.actorId,
        displayName: committed.displayName,
        projectId: input.projectId,
        roles: committed.roles,
        ...roleExpirations(cached),
        ...(committed.memberRows.some((row) => row.submit_work === 1) ? { submitWork: true } : {}),
        updatedAtMs,
      };
      return entry;
    },
  );

  const hasLiveMembership = (actorId: SteeringAuthorId) =>
    sql`SELECT 1 FROM factory_project_memberships
        WHERE actor_id = ${actorId} AND (expires_at_ms IS NULL OR expires_at_ms > ${now()}) LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
    );

  // A paired member who no longer belongs to any project is signed out, so every socket they hold closes.
  const sessionsToSignOut = Effect.fn("ProjectRoleStore.sessionsToSignOut")(function* (
    actorId: SteeringAuthorId,
  ) {
    if (Option.isNone(yield* resolveRevoker())) return [];
    const [principal] = yield* sql<{ readonly subject: string; readonly global_operator: number }>`
        SELECT subject, global_operator FROM factory_project_principals WHERE actor_id = ${actorId}`;
    if (!principal || principal.global_operator === 1 || !principal.subject.startsWith("session:"))
      return [];
    if (yield* hasLiveMembership(actorId)) return [];
    return [AuthSessionId.make(principal.subject.slice("session:".length))];
  });

  // Runs after the removal commits, and audits what actually happened to the session.
  const signOutRemovedMember = Effect.fn("ProjectRoleStore.signOutRemovedMember")(function* (
    projectId: ProjectId,
    actorId: SteeringAuthorId,
    callerId: SteeringAuthorId | undefined,
    sessionIds: ReadonlyArray<AuthSessionId>,
    auditLog: Option.Option<AuditLogPort["Service"]>,
  ) {
    const revoker = yield* resolveRevoker();
    // A role granted since the removal committed keeps the session.
    if (Option.isNone(revoker) || (yield* hasLiveMembership(actorId))) return;
    const outcome = yield* Effect.result(revoker.value.revoke(sessionIds));
    const revoked = outcome._tag === "Success" ? outcome.success : [];
    if (outcome._tag === "Failure")
      yield* Effect.logError("Signing out a removed member failed", { cause: outcome.failure });
    if (Option.isNone(auditLog) || (outcome._tag === "Success" && revoked.length === 0)) return;
    const succeeded = outcome._tag === "Success";
    yield* auditSignOut(auditLog.value, {
      projectId,
      actorId,
      by: callerId ?? SteeringAuthorId.make("system:project-roles"),
      outcome: succeeded ? "sessions-revoked" : "sessions-revoke-failed",
      sessionIds: succeeded ? revoked : sessionIds,
      summary: succeeded
        ? `Signed out ${actorId}'s paired session: their last project membership was removed.`
        : `Could not sign out ${actorId}'s paired session after their last project membership was removed. Revoke it in Settings → Access.`,
    });
  });

  // Catches sign-outs a crash lost between a removal's commit and its revoke, and guest access that ran out.
  const signOutFormerMembers: ProjectRoleStore["Service"]["signOutFormerMembers"] = Effect.fn(
    "ProjectRoleStore.signOutFormerMembers",
  )(function* () {
    const revoker = yield* resolveRevoker();
    if (Option.isNone(revoker)) return [];
    const rows = yield* sql<{ readonly actor_id: string; readonly subject: string }>`
        SELECT p.actor_id, p.subject FROM factory_project_principals p
        WHERE p.global_operator = 0 AND p.subject LIKE 'session:%'
          AND NOT EXISTS (
            SELECT 1 FROM factory_project_memberships m
            WHERE m.actor_id = p.actor_id AND (m.expires_at_ms IS NULL OR m.expires_at_ms > ${now()}))
        ORDER BY p.actor_id`.pipe(Effect.mapError(mapRoleStoreError("List former members")));
    if (rows.length === 0) return [];
    const actors = new Map(
      rows.map((row) => [
        AuthSessionId.make(row.subject.slice("session:".length)),
        SteeringAuthorId.make(row.actor_id),
      ]),
    );
    const revoked = yield* revoker.value
      .revoke([...actors.keys()])
      .pipe(Effect.mapError(mapRoleStoreError("Sign out former members")));
    const auditLog = yield* Effect.serviceOption(AuditLogPort);
    for (const sessionId of revoked) {
      const actorId = actors.get(sessionId);
      if (actorId === undefined || Option.isNone(auditLog)) continue;
      yield* auditSignOut(auditLog.value, {
        projectId: null,
        actorId,
        by: SteeringAuthorId.make("system:project-roles"),
        outcome: "sessions-revoked",
        sessionIds: [sessionId],
        summary: `Signed out ${actorId}'s paired session: they no longer belong to any project.`,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Auditing a former member's sign-out failed", { cause }),
        ),
      );
    }
    return revoked;
  });

  const revokeRole: ProjectRolePort["Service"]["revokeRole"] = Effect.fn(
    "ProjectRoleStore.revokeRole",
  )(function* (input) {
    const committed = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const caller = yield* membershipCaller(input.projectId);
          if (caller?.actorId === input.actorId && input.role === undefined)
            return yield* new ProjectRoleError({
              reason: "not_permitted",
              message: "You cannot remove yourself from the project. Ask another owner.",
            });
          const beforeRows = yield* sql<MembershipRow>`
              SELECT project_id, actor_id, role, updated_at_ms, expires_at_ms
              FROM factory_project_memberships
              WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId} AND (expires_at_ms IS NULL OR expires_at_ms > ${now()})
              ORDER BY role ASC
            `;
          const reviewed = input.expectedRoles;
          if (
            (reviewed &&
              (beforeRows.length !== reviewed.length ||
                beforeRows.some((row) => !reviewed.includes(row.role)))) ||
            (input.expectedExpiresAtMs !== undefined &&
              beforeRows.find((row) => row.role === input.role)?.expires_at_ms !==
                input.expectedExpiresAtMs)
          )
            return yield* new ProjectRoleError({
              reason: "invalid_input",
              message: "Project access changed. Refresh members and review the role again.",
            });
          if (beforeRows.length === 0) {
            return {
              revoked: false,
              afterRows: [],
              remainingRoles: [] as ReadonlyArray<FactoryProjectRole>,
              maxUpdated: null as number | null,
              signOut: [] as ReadonlyArray<AuthSessionId>,
              caller: caller?.actorId,
            };
          }

          const removesOwnerRole =
            beforeRows.some((row) => row.role === "owner") &&
            (input.role === undefined || input.role === "owner");
          if (removesOwnerRole) yield* requireAnotherOwner(input.projectId, input.actorId);
          yield* closeInvitations(input.projectId, input.actorId, input.role ?? null, caller);

          if (input.role === undefined) {
            yield* sql`
                DELETE FROM factory_project_memberships
                WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId}
              `;
          } else {
            yield* sql`
                DELETE FROM factory_project_memberships
                WHERE project_id = ${input.projectId}
                  AND actor_id = ${input.actorId}
                  AND role = ${input.role}
              `;
          }

          const afterRows = yield* sql<MembershipRow>`
              SELECT project_id, actor_id, role, updated_at_ms, expires_at_ms
              FROM factory_project_memberships
              WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId} AND (expires_at_ms IS NULL OR expires_at_ms > ${now()})
              ORDER BY role ASC
            `;
          const remainingRoles = afterRows.map((r) => r.role);
          const maxUpdated =
            afterRows.length === 0 ? null : Math.max(...afterRows.map((r) => r.updated_at_ms));
          const signOut = afterRows.length === 0 ? yield* sessionsToSignOut(input.actorId) : [];
          if (signOut.length > 0 && caller?.actorId === input.actorId)
            return yield* new ProjectRoleError({
              reason: "not_permitted",
              message: "This is your last project. Ask another owner to remove you.",
            });
          if (afterRows.length < beforeRows.length)
            yield* auditRoleChange(
              input.projectId,
              input.actorId,
              caller,
              beforeRows.map((r) => r.role),
              remainingRoles,
            );

          return {
            revoked: afterRows.length < beforeRows.length,
            afterRows,
            remainingRoles,
            maxUpdated,
            signOut,
            caller: caller?.actorId,
          };
        }),
      )
      .pipe(Effect.mapError(mapRoleStoreError("Revoke project role")));

    yield* updateCache(() => {
      const projectMap = membershipsByProject.get(input.projectId);
      if (projectMap !== undefined) {
        if (committed.remainingRoles.length === 0) {
          projectMap.delete(input.actorId);
        } else if (committed.maxUpdated !== null) {
          projectMap.set(input.actorId, cacheRows(committed.afterRows, committed.maxUpdated));
        }
      }
    });
    if (committed.signOut.length > 0) {
      const auditLog = yield* Effect.serviceOption(AuditLogPort);
      yield* sql.afterCommit(
        signOutRemovedMember(
          input.projectId,
          input.actorId,
          committed.caller,
          committed.signOut,
          auditLog,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Signing out a removed member failed", { cause }),
          ),
        ),
      );
    }

    return {
      revoked: committed.revoked,
      remainingRoles: committed.remainingRoles,
    };
  });

  // Synchronous read-through cache lookups for Wave 0 `SteeringIdentity.layerFromProjectRoles`.
  const resolvePrincipalSync: ProjectRoleStore["Service"]["resolvePrincipalSync"] = (session) => {
    if (session.subject === MCP_CLIENT_SUBJECT) return null;
    const sessionId = extractSessionId(session);
    const paired =
      (sessionId ? subjectToActor.get(sessionPrincipalSubject(sessionId)) : undefined) ??
      (isSharedDefaultAuthSubject(session.subject)
        ? null
        : (subjectToActor.get(session.subject) ?? null));
    const actorId = memberIdentity.select(sessionId, paired);
    return actorId && principalsByActor.has(actorId) ? buildPrincipalFromCache(actorId) : null;
  };

  // Rehydrating a single actor changes Map insertion order. Use the same tie-breaker
  // after a sign-in, a roster read, and a cold start.
  const recipientFor = (requestId: FactoryRequestId, role: "owner" | "pm") => {
    const projectId = requestToProject.get(requestId);
    const members = projectId && membershipsByProject.get(projectId);
    if (!members) return null;
    let first: string | undefined;
    const at = now();
    for (const [actorId, entry] of members) {
      if (
        (first === undefined || actorId < first) &&
        entry.roles.includes(role) &&
        (entry.expiry[role] ?? Infinity) > at
      ) {
        first = actorId;
      }
    }
    return first === undefined ? null : SteeringAuthorId.make(first);
  };
  const resolveProjectOwnerSync = (requestId: FactoryRequestId) => recipientFor(requestId, "owner");
  const resolveRequestPmSync = (requestId: FactoryRequestId) =>
    recipientFor(requestId, "pm") ?? resolveProjectOwnerSync(requestId);

  const resolveControlRoleSync: ProjectRoleStore["Service"]["resolveControlRoleSync"] = (actor) => {
    if (!principalsByActor.has(actor)) return null;
    return controlRoleFromPrincipal(buildPrincipalFromCache(actor));
  };

  return ProjectRoleStore.of({
    memberIdentity,
    pairedActorId,
    principalByActorId: loadPrincipalByActorIdFromDb,
    resolveActor,
    canAccessProject,
    hasSubmissionGrant,
    canAccessRequest,
    listVisibleRequestIds,
    bindRequestProject,
    getProjectForRequest,
    listProjectMembers,
    findSubmitter,
    canBecomeOwner,
    initialOwnerRefusal: () => initialOwnerRefusal,
    canClaimInitialOwner,
    claimInitialOwner,
    needsSignIn: (session) => {
      const status = memberIdentity.status(extractSessionId(session) ?? "", null);
      return status.required && !status.authenticated;
    },
    setRole,
    revokeRole,
    registerPrincipal,
    needsInitialOwner,
    bootstrapInitialOwner,
    refreshCache,
    signOutFormerMembers,
    resolvePrincipalSync,
    resolveProjectOwnerSync,
    resolveRequestPmSync,
    resolveControlRoleSync,
  });
});

export const layerWith = (
  options?: ProjectRoleStoreOptions,
): Layer.Layer<ProjectRoleStore | ProjectRolePort, never, SqlClient.SqlClient> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const store = yield* make(options);
      const port = ProjectRolePort.of({
        principalByActorId: store.principalByActorId!,
        resolveActor: store.resolveActor,
        canAccessProject: store.canAccessProject,
        hasSubmissionGrant: store.hasSubmissionGrant!,
        canAccessRequest: store.canAccessRequest,
        listVisibleRequestIds: store.listVisibleRequestIds,
        bindRequestProject: store.bindRequestProject,
        getProjectForRequest: store.getProjectForRequest,
        listProjectMembers: store.listProjectMembers,
        setRole: store.setRole,
        revokeRole: store.revokeRole,
      });
      return Context.make(ProjectRoleStore, store).pipe(Context.add(ProjectRolePort, port));
    }),
  );

export const layer: Layer.Layer<ProjectRoleStore | ProjectRolePort, never, SqlClient.SqlClient> =
  layerWith();

const FORMER_MEMBER_SWEEP_INTERVAL = "10 minutes";

/** Off unless T3CODE_FACTORY=1. Sweeps once while the server starts, then every few minutes. */
export const formerMemberSweepLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(Config.withDefault(false));
    if (!enabled) return;
    const store = yield* ProjectRoleStore;
    const auditLog = yield* Effect.serviceOption(AuditLogPort);
    const sweep = store.signOutFormerMembers().pipe(
      (effect) =>
        Option.isSome(auditLog)
          ? Effect.provideService(effect, AuditLogPort, auditLog.value)
          : effect,
      Effect.catchCause((cause) =>
        Effect.logWarning("Signing out former Factory members failed", { cause }),
      ),
    );
    yield* sweep;
    yield* forkParked(
      Effect.sleep(FORMER_MEMBER_SWEEP_INTERVAL).pipe(Effect.andThen(sweep), Effect.forever),
    );
  }),
);

/**
 * Convenience Layer wiring Wave 0 `SteeringIdentity.layerFromProjectRoles` to the synchronized
 * read-through cache in `ProjectRoleStore` so synchronous SteeringIdentity lookups work seamlessly
 * over async SQLite.
 */
export const steeringIdentityLayer: Layer.Layer<
  SteeringIdentity.SteeringIdentity,
  never,
  ProjectRoleStore | ProjectRolePort
> = Layer.unwrap(
  Effect.gen(function* () {
    const store = yield* ProjectRoleStore;
    return SteeringIdentity.layerFromProjectRoles({
      resolvePrincipalSync: store.resolvePrincipalSync,
      resolveProjectOwnerSync: store.resolveProjectOwnerSync,
      resolveRequestPmSync: store.resolveRequestPmSync,
      resolveControlRoleSync: store.resolveControlRoleSync,
    });
  }),
);

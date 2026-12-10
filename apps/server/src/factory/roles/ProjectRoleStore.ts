import {
  FactoryRequestId,
  ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  type FactoryProjectRole,
  type ProjectAccessAction,
  type ProjectMemberEntry,
  type ProjectPrincipal,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import {
  ProjectRoleError,
  ProjectRolePort,
  type ProjectRoleSession,
} from "../c1/ports/ProjectRolePort.ts";
import { OrgRolePolicyPort } from "../e/ports/OrgRolePolicyPort.ts";
import type { FactoryControlRole } from "../steering/FactoryDrainControl.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";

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
]);

export const isSharedDefaultAuthSubject = (subject: string): boolean =>
  SHARED_DEFAULT_AUTH_SUBJECTS.has(subject.trim());

/** Per-session principal subject key checked before `session.subject` in `resolveActor`. */
export const sessionPrincipalSubject = (sessionId: string): string => `session:${sessionId.trim()}`;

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
  readonly roles: Array<FactoryProjectRole>;
  updatedAtMs: number;
}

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
    readonly registerPrincipal: (
      input: RegisterPrincipalInput,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly bootstrapInitialOwner: (
      input: BootstrapInitialOwnerInput,
    ) => Effect.Effect<ProjectPrincipal, ProjectRoleError>;
    readonly refreshCache: () => Effect.Effect<void, ProjectRoleError>;
    readonly resolvePrincipalSync: (session: ProjectRoleSession) => ProjectPrincipal | null;
    readonly resolveProjectOwnerSync: (requestId: FactoryRequestId) => SteeringAuthorId | null;
    readonly resolveRequestPmSync: (requestId: FactoryRequestId) => SteeringAuthorId | null;
    readonly resolveControlRoleSync: (actor: SteeringAuthorId) => FactoryControlRole | null;
  }
>()("t3/factory/roles/ProjectRoleStore") {}

const make = Effect.fn("ProjectRoleStore.make")(function* (options: ProjectRoleStoreOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);

  const resolveOrgRolePolicy = () =>
    Effect.serviceOption(OrgRolePolicyPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedOrgRolePolicy)),
    );

  // Synchronized in-memory read-through cache backing synchronous SteeringIdentity lookups.
  const principalsByActor = new Map<string, CachedPrincipal>();
  const subjectToActor = new Map<string, SteeringAuthorId>();
  const membershipsByProject = new Map<string, Map<string, CachedMembership>>();
  const requestToProject = new Map<string, ProjectId>();

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const buildPrincipalFromCache = (actorId: SteeringAuthorId): ProjectPrincipal => {
    const info = principalsByActor.get(actorId) ?? {
      actorId,
      subject: actorId,
      displayName: TrimmedNonEmptyString.make(actorId),
      globalOperator: false,
    };
    const rolesByProject: Record<ProjectId, Array<FactoryProjectRole>> = {};
    for (const [projectId, projectMap] of membershipsByProject.entries()) {
      const entry = projectMap.get(actorId);
      if (entry !== undefined && entry.roles.length > 0) {
        rolesByProject[projectId as ProjectId] = [...entry.roles];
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
  ) => {
    let projectMap = membershipsByProject.get(projectId);
    if (projectMap === undefined) {
      projectMap = new Map();
      membershipsByProject.set(projectId, projectMap);
    }
    const entry = projectMap.get(actorId) ?? { roles: [], updatedAtMs };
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
          SELECT project_id, actor_id, role, updated_at_ms
          FROM factory_project_memberships
          ORDER BY project_id ASC, actor_id ASC, role ASC
        `,
      sql<RequestProjectRow>`
          SELECT request_id, project_id
          FROM factory_request_project_map
        `,
    ]).pipe(Effect.mapError(mapRoleStoreError("Refresh project role cache")));

    principalsByActor.clear();
    subjectToActor.clear();
    membershipsByProject.clear();
    requestToProject.clear();

    for (const row of principalRows) {
      setCachedPrincipal({
        actorId: SteeringAuthorId.make(row.actor_id),
        subject: row.subject,
        displayName: TrimmedNonEmptyString.make(row.display_name),
        globalOperator: row.global_operator === 1,
      });
    }
    for (const row of membershipRows) {
      setCachedMembershipRole(
        ProjectId.make(row.project_id),
        SteeringAuthorId.make(row.actor_id),
        row.role,
        row.updated_at_ms,
      );
    }
    for (const row of requestRows) {
      requestToProject.set(row.request_id, ProjectId.make(row.project_id));
    }
  });

  // Hydrate cache on startup if migrations have already been applied.
  yield* refreshCache().pipe(Effect.ignore);

  const hydratePrincipalRow = Effect.fn("ProjectRoleStore.hydratePrincipalRow")(function* (
    row: PrincipalRow | undefined,
  ) {
    if (row === undefined) return Option.none<ProjectPrincipal>();

    const actorId = SteeringAuthorId.make(row.actor_id);
    const membershipRows = yield* sql<MembershipRow>`
        SELECT project_id, actor_id, role, updated_at_ms
        FROM factory_project_memberships
        WHERE actor_id = ${actorId}
        ORDER BY project_id ASC, role ASC
      `.pipe(Effect.mapError(mapRoleStoreError("Load principal memberships")));

    setCachedPrincipal({
      actorId,
      subject: row.subject,
      displayName: TrimmedNonEmptyString.make(row.display_name),
      globalOperator: row.global_operator === 1,
    });

    // Synchronize this actor's memberships in cache with SQLite truth.
    for (const projectMap of membershipsByProject.values()) {
      projectMap.delete(actorId);
    }
    for (const m of membershipRows) {
      setCachedMembershipRole(ProjectId.make(m.project_id), actorId, m.role, m.updated_at_ms);
    }

    return Option.some(buildPrincipalFromCache(actorId));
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
        message: `Shared default auth subject "${subject}" cannot be bootstrapped as a principal; use a per-person or session:<sessionId> subject.`,
      });
    }
    const actorId = input.actorId ?? SteeringAuthorId.make(subject);
    const displayName = TrimmedNonEmptyString.make(input.displayName?.trim() || actorId);
    const updatedAtMs = yield* currentTimeMs(input.updatedAtMs);

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const countRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM factory_project_principals
          `;
          if ((countRows[0]?.count ?? 0) > 0) {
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
          }
        }),
      )
      .pipe(Effect.mapError(mapRoleStoreError("Bootstrap initial owner")));

    // Mutate in-memory cache ONLY AFTER transaction commits.
    setCachedPrincipal({
      actorId,
      subject,
      displayName,
      globalOperator: true,
    });
    if (input.projectId !== undefined) {
      setCachedMembershipRole(input.projectId, actorId, "owner", updatedAtMs);
    }
    return buildPrincipalFromCache(actorId);
  });

  if (options.initialOwner !== undefined) {
    yield* bootstrapInitialOwner(options.initialOwner).pipe(
      Effect.catch((err) =>
        Effect.logWarning("factory.roles.initial-owner-bootstrap-skipped", {
          reason: err.reason,
          message: err.message,
        }),
      ),
    );
  }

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

    yield* sql
      .withTransaction(
        sql`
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
        `,
      )
      .pipe(Effect.mapError(mapRoleStoreError("Register principal")));

    setCachedPrincipal({
      actorId: input.actorId,
      subject,
      displayName: TrimmedNonEmptyString.make(displayName),
      globalOperator,
    });

    return buildPrincipalFromCache(input.actorId);
  });

  const resolveActor: ProjectRolePort["Service"]["resolveActor"] = Effect.fn(
    "ProjectRoleStore.resolveActor",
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
      requestToProject.delete(requestId);
      return Option.none();
    }
    const projectId = ProjectId.make(row.project_id);
    requestToProject.set(requestId, projectId);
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
        ORDER BY bound_at_ms ASC, request_id ASC
      `.pipe(Effect.mapError(mapRoleStoreError("List request-project bindings")));

    const mapping = new Map<string, ProjectId>();
    for (const row of rows) {
      const pid = ProjectId.make(row.project_id);
      mapping.set(row.request_id, pid);
      requestToProject.set(row.request_id, pid);
    }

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
    requestToProject.set(requestId, projectId);
  });

  const listProjectMembers: ProjectRolePort["Service"]["listProjectMembers"] = Effect.fn(
    "ProjectRoleStore.listProjectMembers",
  )(function* (projectId) {
    const rows = yield* sql<{
      readonly actor_id: string;
      readonly display_name: string | null;
      readonly role: FactoryProjectRole;
      readonly updated_at_ms: number;
    }>`
        SELECT
          m.actor_id,
          p.display_name,
          m.role,
          m.updated_at_ms
        FROM factory_project_memberships m
        LEFT JOIN factory_project_principals p ON p.actor_id = m.actor_id
        WHERE m.project_id = ${projectId}
        ORDER BY m.actor_id ASC, m.role ASC
      `.pipe(Effect.mapError(mapRoleStoreError("List project members")));

    const grouped = new Map<
      string,
      {
        readonly actorId: SteeringAuthorId;
        readonly displayName: string;
        readonly roles: Array<FactoryProjectRole>;
        updatedAtMs: number;
      }
    >();
    const nextProjectCache = new Map<string, CachedMembership>();

    for (const row of rows) {
      const actorId = SteeringAuthorId.make(row.actor_id);
      const existing = grouped.get(actorId);
      if (existing === undefined) {
        grouped.set(actorId, {
          actorId,
          displayName: TrimmedNonEmptyString.make(row.display_name ?? row.actor_id),
          roles: [row.role],
          updatedAtMs: row.updated_at_ms,
        });
        nextProjectCache.set(actorId, {
          roles: [row.role],
          updatedAtMs: row.updated_at_ms,
        });
      } else {
        if (!existing.roles.includes(row.role)) {
          existing.roles.push(row.role);
        }
        existing.updatedAtMs = Math.max(existing.updatedAtMs, row.updated_at_ms);
        const cached = nextProjectCache.get(actorId)!;
        if (!cached.roles.includes(row.role)) {
          cached.roles.push(row.role);
        }
        cached.updatedAtMs = existing.updatedAtMs;
      }
    }

    membershipsByProject.set(projectId, nextProjectCache);

    const entries: Array<ProjectMemberEntry> = [];
    for (const entry of grouped.values()) {
      entries.push({
        actorId: entry.actorId,
        displayName: entry.displayName,
        projectId,
        roles: [...entry.roles],
        updatedAtMs: entry.updatedAtMs,
      });
    }
    return entries;
  });

  const setRole: ProjectRolePort["Service"]["setRole"] = Effect.fn("ProjectRoleStore.setRole")(
    function* (input) {
      const updatedAtMs = yield* currentTimeMs(input.updatedAtMs);

      const committed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existingPrincipals = yield* sql<PrincipalRow>`
                SELECT actor_id, subject, display_name, global_operator, updated_at_ms
                FROM factory_project_principals
                WHERE actor_id = ${input.actorId}
              `;
            const existingPrincipal = existingPrincipals[0];
            const displayName = TrimmedNonEmptyString.make(
              input.displayName?.trim() || existingPrincipal?.display_name || input.actorId,
            );
            const subject = existingPrincipal?.subject ?? input.actorId;
            if (isSharedDefaultAuthSubject(subject)) {
              return yield* new ProjectRoleError({
                reason: "invalid_input",
                message: `Cannot create or assign a role to shared default auth subject "${subject}"; use a per-person or session:<sessionId> subject.`,
              });
            }
            const globalOperator = existingPrincipal?.global_operator === 1;

            yield* sql`
                INSERT INTO factory_project_principals (
                  actor_id, subject, display_name, global_operator, updated_at_ms
                ) VALUES (
                  ${input.actorId}, ${subject}, ${displayName}, ${globalOperator ? 1 : 0}, ${updatedAtMs}
                )
                ON CONFLICT(actor_id) DO UPDATE SET
                  display_name = excluded.display_name,
                  updated_at_ms = excluded.updated_at_ms
              `;

            yield* sql`
                INSERT INTO factory_project_memberships (
                  project_id, actor_id, role, updated_at_ms
                ) VALUES (
                  ${input.projectId}, ${input.actorId}, ${input.role}, ${updatedAtMs}
                )
                ON CONFLICT(project_id, actor_id, role) DO UPDATE SET
                  updated_at_ms = excluded.updated_at_ms
              `;

            const memberRows = yield* sql<MembershipRow>`
                SELECT project_id, actor_id, role, updated_at_ms
                FROM factory_project_memberships
                WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId}
                ORDER BY role ASC
              `;

            const roles = memberRows.map((r) => r.role);
            return {
              subject,
              displayName,
              globalOperator,
              roles,
            };
          }),
        )
        .pipe(Effect.mapError(mapRoleStoreError("Set project role")));

      // Mutate in-memory cache ONLY AFTER sql.withTransaction has committed.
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
      projectMap.set(input.actorId, { roles: [...committed.roles], updatedAtMs });

      const entry: ProjectMemberEntry = {
        actorId: input.actorId,
        displayName: committed.displayName,
        projectId: input.projectId,
        roles: committed.roles,
        updatedAtMs,
      };
      return entry;
    },
  );

  const revokeRole: ProjectRolePort["Service"]["revokeRole"] = Effect.fn(
    "ProjectRoleStore.revokeRole",
  )(function* (input) {
    const committed = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const beforeRows = yield* sql<MembershipRow>`
              SELECT project_id, actor_id, role, updated_at_ms
              FROM factory_project_memberships
              WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId}
              ORDER BY role ASC
            `;
          if (beforeRows.length === 0) {
            return {
              revoked: false,
              remainingRoles: [] as ReadonlyArray<FactoryProjectRole>,
              maxUpdated: null as number | null,
            };
          }

          const removesOwnerRole =
            beforeRows.some((row) => row.role === "owner") &&
            (input.role === undefined || input.role === "owner");
          if (removesOwnerRole) {
            const ownerCountRows = yield* sql<{ readonly count: number }>`
              SELECT COUNT(DISTINCT actor_id) AS count
              FROM factory_project_memberships
              WHERE project_id = ${input.projectId} AND role = ${"owner"}
            `;
            if ((ownerCountRows[0]?.count ?? 0) <= 1) {
              return yield* new ProjectRoleError({
                reason: "not_permitted",
                message: `cannot_remove_last_owner: Cannot revoke the last owner (${input.actorId}) of project ${input.projectId}.`,
              });
            }
          }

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
              SELECT project_id, actor_id, role, updated_at_ms
              FROM factory_project_memberships
              WHERE project_id = ${input.projectId} AND actor_id = ${input.actorId}
              ORDER BY role ASC
            `;
          const remainingRoles = afterRows.map((r) => r.role);
          const maxUpdated =
            afterRows.length === 0 ? null : Math.max(...afterRows.map((r) => r.updated_at_ms));

          return {
            revoked: afterRows.length < beforeRows.length,
            remainingRoles,
            maxUpdated,
          };
        }),
      )
      .pipe(Effect.mapError(mapRoleStoreError("Revoke project role")));

    // Mutate in-memory cache ONLY AFTER sql.withTransaction has committed.
    const projectMap = membershipsByProject.get(input.projectId);
    if (projectMap !== undefined) {
      if (committed.remainingRoles.length === 0) {
        projectMap.delete(input.actorId);
      } else if (committed.maxUpdated !== null) {
        projectMap.set(input.actorId, {
          roles: [...committed.remainingRoles],
          updatedAtMs: committed.maxUpdated,
        });
      }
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
    if (sessionId !== null) {
      const bySessionActorId = subjectToActor.get(sessionPrincipalSubject(sessionId));
      if (bySessionActorId !== undefined) {
        return buildPrincipalFromCache(bySessionActorId);
      }
    }
    if (isSharedDefaultAuthSubject(session.subject)) {
      return null;
    }
    const actorId = subjectToActor.get(session.subject);
    if (actorId !== undefined) {
      return buildPrincipalFromCache(actorId);
    }
    return null;
  };

  const resolveProjectOwnerSync: ProjectRoleStore["Service"]["resolveProjectOwnerSync"] = (
    requestId,
  ) => {
    const projectId = requestToProject.get(requestId);
    if (projectId === undefined) return null;
    const projectMap = membershipsByProject.get(projectId);
    if (projectMap === undefined) return null;
    for (const [actorId, entry] of projectMap.entries()) {
      if (entry.roles.includes("owner")) {
        return SteeringAuthorId.make(actorId);
      }
    }
    return null;
  };

  const resolveRequestPmSync: ProjectRoleStore["Service"]["resolveRequestPmSync"] = (requestId) => {
    const projectId = requestToProject.get(requestId);
    if (projectId === undefined) return null;
    const projectMap = membershipsByProject.get(projectId);
    if (projectMap === undefined) return null;
    let ownerFallback: SteeringAuthorId | null = null;
    for (const [actorId, entry] of projectMap.entries()) {
      if (entry.roles.includes("pm")) {
        return SteeringAuthorId.make(actorId);
      }
      if (ownerFallback === null && entry.roles.includes("owner")) {
        ownerFallback = SteeringAuthorId.make(actorId);
      }
    }
    return ownerFallback;
  };

  const resolveControlRoleSync: ProjectRoleStore["Service"]["resolveControlRoleSync"] = (actor) => {
    if (!principalsByActor.has(actor)) return null;
    return controlRoleFromPrincipal(buildPrincipalFromCache(actor));
  };

  return ProjectRoleStore.of({
    resolveActor,
    canAccessProject,
    canAccessRequest,
    listVisibleRequestIds,
    bindRequestProject,
    getProjectForRequest,
    listProjectMembers,
    setRole,
    revokeRole,
    registerPrincipal,
    bootstrapInitialOwner,
    refreshCache,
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
        resolveActor: store.resolveActor,
        canAccessProject: store.canAccessProject,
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

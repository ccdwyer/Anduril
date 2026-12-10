// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 payload digest for optional E-11 audit events.
import * as NodeCrypto from "node:crypto";

import {
  FactoryProjectRole,
  type OrgProjectPolicyOverride,
  type OrgRolePolicyRule,
  ProjectAccessAction,
  ProjectId,
  type ProjectPrincipal,
  SteeringAuthorId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import { AuditLogPort } from "../../e/ports/AuditLogPort.ts";
import type { ERpcSession } from "../../e/ports/EGateways.ts";
import {
  type AuthorizeOrgActionInput,
  type AuthorizeOrgActionResult,
  DEFAULT_ORG_ROLE_POLICIES,
  type ListOrgPoliciesResult,
  OrgRolePolicyPort,
  OrgRolePolicyPortError,
  type SetProjectPolicyInput,
} from "../../e/ports/OrgRolePolicyPort.ts";

const isOrgRolePolicyPortError = Schema.is(OrgRolePolicyPortError);
const isFactoryProjectRole = Schema.is(FactoryProjectRole);
const isProjectAccessAction = Schema.is(ProjectAccessAction);

const AllowedActionsJsonSchema = Schema.fromJsonString(Schema.Array(ProjectAccessAction));
const encodeAllowedActionsJson = Schema.encodeEffect(AllowedActionsJsonSchema);
const decodeAllowedActionsJson = Schema.decodeUnknownEffect(AllowedActionsJsonSchema);

const CANONICAL_ROLE_ORDER: ReadonlyArray<FactoryProjectRole> = [
  "pm",
  "developer",
  "gate_approver",
  "workflow_admin",
  "operator",
  "owner",
];

const DEFAULT_ACTIONS_BY_ROLE = new Map<FactoryProjectRole, ReadonlyArray<ProjectAccessAction>>(
  DEFAULT_ORG_ROLE_POLICIES.map((rule) => [rule.role, [...rule.allowedActions]]),
);

const CORE_OWNER_ACTIONS: ReadonlyArray<ProjectAccessAction> = [
  "read_request",
  "steer",
  "approve",
  "read_artifact",
  "read_snapshot",
  "manage_fleet",
  "author_workflow",
  "publish_workflow",
  "remove_approval_gate",
  "edit_prompt_templates",
];

export interface SetProjectPolicyEngineInput extends SetProjectPolicyInput {
  /** Optional caller role to enforce non-escalation when delegating actions. */
  readonly actorRole?: FactoryProjectRole;
}

/** Optional ambient caller role for policy-mutation non-escalation checks via `OrgRolePolicyPort`. */
export class OrgPolicyActorRole extends Context.Reference<FactoryProjectRole | undefined>(
  "t3/factory/org/policies/OrgRolePolicyEngine/OrgPolicyActorRole",
  { defaultValue: () => undefined },
) {}

interface DefaultPolicyRow {
  readonly role: FactoryProjectRole;
  readonly allowed_actions_json: string;
  readonly project_scoped: number;
}

interface OverridePolicyRow {
  readonly project_id: string;
  readonly role: FactoryProjectRole;
  readonly allowed_actions_json: string;
  readonly updated_by: string;
  readonly updated_at_ms: number;
}

export interface OrgRolePolicyEngineOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

export interface AuthorizedSessionResult {
  readonly principal: ProjectPrincipal;
  readonly matchedRoles: ReadonlyArray<FactoryProjectRole>;
}

const mapPolicyStoreError =
  (operation: string) =>
  (cause: unknown): OrgRolePolicyPortError =>
    isOrgRolePolicyPortError(cause)
      ? cause
      : new OrgRolePolicyPortError({
          reason: "store",
          message: `${operation} failed: ${String(cause)}`,
        });

const sha256Hex = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

/**
 * E-5 SQLite-backed project-role policy engine implementing `OrgRolePolicyPort`.
 * Consumes Milestone D's frozen 6-role matrix + C1 `ProjectRolePort`, supports per-project
 * overrides, and strictly enforces project isolation with zero cross-project leaks.
 */
export class OrgRolePolicyEngine extends Context.Service<
  OrgRolePolicyEngine,
  Omit<OrgRolePolicyPort["Service"], "setProjectPolicy"> & {
    readonly setProjectPolicy: (
      input: SetProjectPolicyEngineInput,
    ) => Effect.Effect<OrgProjectPolicyOverride, OrgRolePolicyPortError>;
    readonly getEffectiveRoleActions: (
      projectId: ProjectId,
      role: FactoryProjectRole,
    ) => Effect.Effect<ReadonlyArray<ProjectAccessAction>, OrgRolePolicyPortError>;
    readonly assertSessionAuthorized: (
      session: ERpcSession,
      projectId: ProjectId,
      action: ProjectAccessAction,
    ) => Effect.Effect<AuthorizedSessionResult, OrgRolePolicyPortError>;
    readonly assertProjectAdminSession: (
      session: ERpcSession,
      projectId: ProjectId,
    ) => Effect.Effect<ProjectPrincipal, OrgRolePolicyPortError>;
  }
>()("t3/factory/org/policies/OrgRolePolicyEngine") {}

const make = Effect.fn("OrgRolePolicyEngine.make")(function* (
  options: OrgRolePolicyEngineOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const projectRoles = yield* ProjectRolePort;
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  const currentTimeMs = (override?: number): Effect.Effect<number> =>
    override !== undefined
      ? Effect.succeed(override)
      : options.now !== undefined
        ? Effect.sync(options.now)
        : Clock.currentTimeMillis;

  const appendAuditIfPresent = Effect.fn("OrgRolePolicyEngine.appendAuditIfPresent")(
    function* (input: {
      readonly actorId: SteeringAuthorId;
      readonly projectId: ProjectId;
      readonly entityId: string;
      readonly summary: string;
      readonly payloadText: string;
      readonly createdAtMs: number;
    }) {
      const auditLog = Option.orElse(
        yield* Effect.serviceOption(AuditLogPort),
        () => constructedAuditLog,
      );
      if (Option.isNone(auditLog)) return;
      yield* auditLog.value
        .append({
          actorId: input.actorId,
          projectId: input.projectId,
          category: "role",
          entityId: input.entityId,
          summary: input.summary,
          payloadSha256: sha256Hex(input.payloadText),
          createdAtMs: input.createdAtMs,
        })
        .pipe(Effect.ignore);
    },
  );

  const loadDefaultPolicies = Effect.fn("OrgRolePolicyEngine.loadDefaultPolicies")(function* () {
    const rows = yield* sql<DefaultPolicyRow>`
      SELECT role, allowed_actions_json, project_scoped
      FROM factory_org_role_policies
    `.pipe(Effect.mapError(mapPolicyStoreError("Load default org role policies")));

    if (rows.length === 0) {
      return DEFAULT_ORG_ROLE_POLICIES;
    }

    const byRole = new Map<FactoryProjectRole, OrgRolePolicyRule>();
    for (const row of rows) {
      const actions = yield* decodeAllowedActionsJson(row.allowed_actions_json).pipe(
        Effect.mapError(mapPolicyStoreError(`Decode default actions for role ${row.role}`)),
      );
      byRole.set(row.role, {
        role: row.role,
        allowedActions: [...actions],
        projectScoped: true,
      });
    }

    return CANONICAL_ROLE_ORDER.map(
      (role) =>
        byRole.get(role) ?? {
          role,
          allowedActions: [...(DEFAULT_ACTIONS_BY_ROLE.get(role) ?? [])],
          projectScoped: true as const,
        },
    );
  });

  const getEffectiveRoleActions: OrgRolePolicyEngine["Service"]["getEffectiveRoleActions"] =
    Effect.fn("OrgRolePolicyEngine.getEffectiveRoleActions")(function* (projectId, role) {
      if (!isFactoryProjectRole(role)) {
        return yield* new OrgRolePolicyPortError({
          reason: "invalid_input",
          message: `Unknown factory project role: ${String(role)}`,
        });
      }

      const overrideRows = yield* sql<OverridePolicyRow>`
        SELECT project_id, role, allowed_actions_json, updated_by, updated_at_ms
        FROM factory_org_project_policy_overrides
        WHERE project_id = ${projectId} AND role = ${role}
        LIMIT 1
      `.pipe(Effect.mapError(mapPolicyStoreError("Load project policy override")));

      const override = overrideRows[0];
      if (override !== undefined) {
        return yield* decodeAllowedActionsJson(override.allowed_actions_json).pipe(
          Effect.mapError(mapPolicyStoreError(`Decode override actions for ${projectId}:${role}`)),
        );
      }

      const defaultRows = yield* sql<DefaultPolicyRow>`
        SELECT role, allowed_actions_json, project_scoped
        FROM factory_org_role_policies
        WHERE role = ${role}
        LIMIT 1
      `.pipe(Effect.mapError(mapPolicyStoreError("Load default role policy")));

      const defaultRow = defaultRows[0];
      if (defaultRow !== undefined) {
        return yield* decodeAllowedActionsJson(defaultRow.allowed_actions_json).pipe(
          Effect.mapError(mapPolicyStoreError(`Decode default actions for ${role}`)),
        );
      }

      return [...(DEFAULT_ACTIONS_BY_ROLE.get(role) ?? [])];
    });

  const resolveActorProjectRoles = Effect.fn("OrgRolePolicyEngine.resolveActorProjectRoles")(
    function* (actorId: SteeringAuthorId, projectId: ProjectId) {
      const principalOpt = yield* projectRoles
        .resolveActor({ subject: actorId, scopes: [] })
        .pipe(Effect.mapError(mapPolicyStoreError("Resolve actor from ProjectRolePort")));

      if (Option.isSome(principalOpt)) {
        const principal = principalOpt.value;
        const directRoles = [...(principal.rolesByProject[projectId] ?? [])];
        return {
          globalOperator: principal.globalOperator,
          roles: directRoles,
        };
      }

      // When ProjectRoleStore matches strictly by `subject` (not `actor_id`), look up the
      // principal's global_operator flag by `actor_id` in SQLite before checking project members.
      const principalRows = yield* sql<{ readonly global_operator: number }>`
        SELECT global_operator FROM factory_project_principals
        WHERE actor_id = ${actorId}
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly global_operator: number }>));
      const isGlobalOperator = principalRows[0]?.global_operator === 1;

      // Fallback for ProjectRolePort implementations keyed by project memberships without subject lookup.
      const members = yield* projectRoles
        .listProjectMembers(projectId)
        .pipe(Effect.mapError(mapPolicyStoreError("List project members")));
      const matched = members.find((member) => member.actorId === actorId);
      return {
        globalOperator: isGlobalOperator,
        roles: matched !== undefined ? [...matched.roles] : [],
      };
    },
  );

  const authorize: OrgRolePolicyPort["Service"]["authorize"] = Effect.fn(
    "OrgRolePolicyEngine.authorize",
  )(function* (input: AuthorizeOrgActionInput) {
    if (!isProjectAccessAction(input.action)) {
      return yield* new OrgRolePolicyPortError({
        reason: "invalid_input",
        message: `Unknown project access action: ${String(input.action)}`,
      });
    }

    const { globalOperator, roles } = yield* resolveActorProjectRoles(
      input.actorId,
      input.projectId,
    );

    if (globalOperator) {
      const matchedRoles: ReadonlyArray<FactoryProjectRole> = roles.length > 0 ? roles : ["owner"];
      return {
        allowed: true,
        matchedRoles,
        reason: null,
      } satisfies AuthorizeOrgActionResult;
    }

    if (roles.length === 0) {
      return {
        allowed: false,
        matchedRoles: [],
        reason: `Actor ${input.actorId} holds no roles on project ${input.projectId}.`,
      } satisfies AuthorizeOrgActionResult;
    }

    const matchedRoles: Array<FactoryProjectRole> = [];
    for (const role of roles) {
      const allowedActions = yield* getEffectiveRoleActions(input.projectId, role);
      if (allowedActions.includes(input.action)) {
        matchedRoles.push(role);
      }
    }

    return {
      allowed: matchedRoles.length > 0,
      matchedRoles,
      reason:
        matchedRoles.length > 0
          ? null
          : `Actor ${input.actorId} lacks "${input.action}" on project ${input.projectId}.`,
    } satisfies AuthorizeOrgActionResult;
  });

  const setProjectPolicy: OrgRolePolicyEngine["Service"]["setProjectPolicy"] = Effect.fn(
    "OrgRolePolicyEngine.setProjectPolicy",
  )(function* (input: SetProjectPolicyEngineInput) {
    if (!isFactoryProjectRole(input.role)) {
      return yield* new OrgRolePolicyPortError({
        reason: "invalid_input",
        message: `Unknown factory project role: ${String(input.role)}`,
      });
    }
    for (const action of input.allowedActions) {
      if (!isProjectAccessAction(action)) {
        return yield* new OrgRolePolicyPortError({
          reason: "invalid_input",
          message: `Unknown project access action: ${String(action)}`,
        });
      }
    }

    const dedupedActions = [...new Set(input.allowedActions)].toSorted((a, b) =>
      a.localeCompare(b),
    );

    // R2-S3-02: `remove_approval_gate` is strictly owner-only and non-delegable to any other role.
    if (input.role !== "owner" && dedupedActions.includes("remove_approval_gate")) {
      return yield* new OrgRolePolicyPortError({
        reason: "not_permitted",
        message: `Action "remove_approval_gate" is owner-only and cannot be granted to role "${input.role}".`,
      });
    }

    // R2-S3-02: Core owner actions cannot be stripped from the `owner` role (prevents emptying owner).
    if (input.role === "owner") {
      const missingCore = CORE_OWNER_ACTIONS.filter((action) => !dedupedActions.includes(action));
      if (missingCore.length > 0) {
        return yield* new OrgRolePolicyPortError({
          reason: "not_permitted",
          message: `Cannot remove core owner actions from role "owner": ${missingCore.join(", ")}.`,
        });
      }
    }

    // R2-S3-02: Enforce non-escalation — callers cannot grant any action they do not hold themselves.
    const explicitActorRole = input.actorRole ?? (yield* OrgPolicyActorRole);
    if (explicitActorRole !== undefined) {
      if (!isFactoryProjectRole(explicitActorRole)) {
        return yield* new OrgRolePolicyPortError({
          reason: "invalid_input",
          message: `Unknown actorRole: ${String(explicitActorRole)}`,
        });
      }
      const callerActions = new Set(
        yield* getEffectiveRoleActions(input.projectId, explicitActorRole),
      );
      const unheld = dedupedActions.filter((action) => !callerActions.has(action));
      if (unheld.length > 0) {
        return yield* new OrgRolePolicyPortError({
          reason: "not_permitted",
          message: `Actor role "${explicitActorRole}" cannot grant actions it does not hold: ${unheld.join(", ")}.`,
        });
      }
    } else {
      const resolvedCaller = yield* resolveActorProjectRoles(input.actorId, input.projectId);
      if (!resolvedCaller.globalOperator && resolvedCaller.roles.length > 0) {
        const callerActions = new Set<ProjectAccessAction>();
        for (const role of resolvedCaller.roles) {
          const actions = yield* getEffectiveRoleActions(input.projectId, role);
          for (const action of actions) {
            callerActions.add(action);
          }
        }
        const unheld = dedupedActions.filter((action) => !callerActions.has(action));
        if (unheld.length > 0) {
          return yield* new OrgRolePolicyPortError({
            reason: "not_permitted",
            message: `Actor ${input.actorId} cannot grant actions it does not hold on project ${input.projectId}: ${unheld.join(", ")}.`,
          });
        }
      }
    }

    const actionsJson = yield* encodeAllowedActionsJson(dedupedActions).pipe(
      Effect.mapError(mapPolicyStoreError("Encode project policy override actions")),
    );
    const updatedAtMs = yield* currentTimeMs(input.updatedAtMs);

    yield* sql
      .withTransaction(
        sql`
          INSERT INTO factory_org_project_policy_overrides (
            project_id, role, allowed_actions_json, updated_by, updated_at_ms
          ) VALUES (
            ${input.projectId}, ${input.role}, ${actionsJson}, ${input.actorId}, ${updatedAtMs}
          )
          ON CONFLICT (project_id, role) DO UPDATE SET
            allowed_actions_json = excluded.allowed_actions_json,
            updated_by = excluded.updated_by,
            updated_at_ms = excluded.updated_at_ms
        `,
      )
      .pipe(Effect.mapError(mapPolicyStoreError("Upsert project policy override")));

    yield* appendAuditIfPresent({
      actorId: input.actorId,
      projectId: input.projectId,
      entityId: `${input.projectId}:${input.role}`,
      summary: `Updated project role policy for ${input.role} on ${input.projectId}`,
      payloadText: `${input.projectId}|${input.role}|${actionsJson}`,
      createdAtMs: updatedAtMs,
    });

    const override: OrgProjectPolicyOverride = {
      projectId: input.projectId,
      role: input.role,
      allowedActions: dedupedActions,
      updatedBy: input.actorId,
      updatedAtMs,
    };
    return override;
  });

  const listPolicies: OrgRolePolicyPort["Service"]["listPolicies"] = Effect.fn(
    "OrgRolePolicyEngine.listPolicies",
  )(function* (projectId?: ProjectId) {
    const defaults = yield* loadDefaultPolicies();

    const rows =
      projectId !== undefined
        ? yield* sql<OverridePolicyRow>`
            SELECT project_id, role, allowed_actions_json, updated_by, updated_at_ms
            FROM factory_org_project_policy_overrides
            WHERE project_id = ${projectId}
            ORDER BY project_id ASC, role ASC
          `.pipe(Effect.mapError(mapPolicyStoreError("List project policy overrides")))
        : yield* sql<OverridePolicyRow>`
            SELECT project_id, role, allowed_actions_json, updated_by, updated_at_ms
            FROM factory_org_project_policy_overrides
            ORDER BY project_id ASC, role ASC
          `.pipe(Effect.mapError(mapPolicyStoreError("List all org policy overrides")));

    const overrides: Array<OrgProjectPolicyOverride> = [];
    for (const row of rows) {
      const allowedActions = yield* decodeAllowedActionsJson(row.allowed_actions_json).pipe(
        Effect.mapError(
          mapPolicyStoreError(`Decode override actions for ${row.project_id}:${row.role}`),
        ),
      );
      overrides.push({
        projectId: ProjectId.make(row.project_id),
        role: row.role,
        allowedActions: [...allowedActions],
        updatedBy: SteeringAuthorId.make(row.updated_by),
        updatedAtMs: row.updated_at_ms,
      });
    }

    return {
      defaults,
      overrides,
    } satisfies ListOrgPoliciesResult;
  });

  const requireSessionPrincipal = Effect.fn("OrgRolePolicyEngine.requireSessionPrincipal")(
    function* (session: ERpcSession) {
      if (session.subject === MCP_CLIENT_SUBJECT) {
        return yield* new OrgRolePolicyPortError({
          reason: "not_permitted",
          message: "MCP client tokens cannot access org policy or administrative endpoints.",
        });
      }
      const principalOpt = yield* projectRoles
        .resolveActor(session)
        .pipe(Effect.mapError(mapPolicyStoreError("Resolve session principal")));
      if (Option.isNone(principalOpt)) {
        return yield* new OrgRolePolicyPortError({
          reason: "not_permitted",
          message: `Authenticated subject "${session.subject}" is not bound to any project principal.`,
        });
      }
      return principalOpt.value;
    },
  );

  const assertSessionAuthorized: OrgRolePolicyEngine["Service"]["assertSessionAuthorized"] =
    Effect.fn("OrgRolePolicyEngine.assertSessionAuthorized")(
      function* (session, projectId, action) {
        const principal = yield* requireSessionPrincipal(session);
        const decision = yield* authorize({
          actorId: principal.actorId,
          projectId,
          action,
        });
        if (!decision.allowed) {
          return yield* new OrgRolePolicyPortError({
            reason: "not_permitted",
            message:
              decision.reason ??
              `Principal ${principal.actorId} lacks "${action}" on project ${projectId}.`,
          });
        }
        return {
          principal,
          matchedRoles: decision.matchedRoles,
        };
      },
    );

  const assertProjectAdminSession: OrgRolePolicyEngine["Service"]["assertProjectAdminSession"] =
    Effect.fn("OrgRolePolicyEngine.assertProjectAdminSession")(function* (session, projectId) {
      const principal = yield* requireSessionPrincipal(session);
      if (principal.globalOperator) {
        return principal;
      }
      const roles = principal.rolesByProject[projectId] ?? [];
      if (!roles.includes("owner") && !roles.includes("operator")) {
        return yield* new OrgRolePolicyPortError({
          reason: "not_permitted",
          message: `Principal ${principal.actorId} must be an owner or operator of project ${projectId}.`,
        });
      }
      return principal;
    });

  return OrgRolePolicyEngine.of({
    authorize,
    setProjectPolicy,
    listPolicies,
    getEffectiveRoleActions,
    assertSessionAuthorized,
    assertProjectAdminSession,
  });
});

export const layerWith = (
  options?: OrgRolePolicyEngineOptions,
): Layer.Layer<
  OrgRolePolicyEngine | OrgRolePolicyPort,
  never,
  SqlClient.SqlClient | ProjectRolePort
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const engine = yield* make(options);
      const port = OrgRolePolicyPort.of({
        authorize: engine.authorize,
        setProjectPolicy: engine.setProjectPolicy,
        listPolicies: engine.listPolicies,
      });
      return Context.make(OrgRolePolicyEngine, engine).pipe(Context.add(OrgRolePolicyPort, port));
    }),
  );

export const layer: Layer.Layer<
  OrgRolePolicyEngine | OrgRolePolicyPort,
  never,
  SqlClient.SqlClient | ProjectRolePort
> = layerWith();

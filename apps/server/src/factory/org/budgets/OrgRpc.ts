import {
  FactoryOrgError,
  type ProjectAccessAction,
  type ProjectId,
  type ProjectPrincipal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort, type ProjectRoleError } from "../../c1/ports/ProjectRolePort.ts";
import {
  BudgetEnforcementPort,
  type BudgetEnforcementPortError,
} from "../../e/ports/BudgetEnforcementPort.ts";
import {
  CredentialStatusPort,
  type CredentialStatusPortError,
} from "../../e/ports/CredentialStatusPort.ts";
import type { ERpcGateway, ERpcSession } from "../../e/ports/EGateways.ts";
import { OrgRolePolicyPort, type OrgRolePolicyPortError } from "../../e/ports/OrgRolePolicyPort.ts";

const isFactoryOrgError = Schema.is(FactoryOrgError);

export type OrgRpcShape = Pick<
  ERpcGateway["Service"],
  | "getRolePolicies"
  | "setProjectPolicy"
  | "listCredentials"
  | "rotateCredential"
  | "revokeCredential"
  | "getBudgetUsage"
  | "setBudgetCap"
  | "listAttributableOutcomes"
>;

export interface OrgRpcOptions {
  /**
   * Optional resolver turning an operator's `secretMaterialRef` (e.g., `env:MY_SECRET`) into
   * secret bytes strictly server-side before passing to `CredentialStatusPort.rotate`.
   * Plaintext is never echoed back in any RPC result or error message.
   */
  readonly resolveSecretMaterialRef?: (
    ref: string,
    projectId: ProjectId,
  ) => Effect.Effect<string, FactoryOrgError>;
}

const mapRoleError = (error: ProjectRoleError, projectId?: ProjectId): FactoryOrgError =>
  new FactoryOrgError({
    reason: error.reason === "store" ? "store" : "not_permitted",
    message: error.message,
    ...(projectId !== undefined ? { projectId } : {}),
  });

const mapPolicyError = (error: OrgRolePolicyPortError, projectId?: ProjectId): FactoryOrgError =>
  new FactoryOrgError({
    reason: error.reason,
    message: error.message,
    ...(projectId !== undefined ? { projectId } : {}),
  });

const mapCredentialError = (
  error: CredentialStatusPortError,
  projectId?: ProjectId,
): FactoryOrgError =>
  new FactoryOrgError({
    reason: error.reason,
    message: error.message,
    ...(projectId !== undefined ? { projectId } : {}),
  });

const mapBudgetError = (
  error: BudgetEnforcementPortError,
  projectId?: ProjectId,
): FactoryOrgError =>
  new FactoryOrgError({
    reason: error.reason,
    message: error.message,
    ...(projectId !== undefined ? { projectId } : {}),
  });

const defaultResolveSecretMaterialRef = (
  ref: string,
  projectId: ProjectId,
): Effect.Effect<string, FactoryOrgError> => {
  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new FactoryOrgError({
        reason: "invalid_input",
        message: "secretMaterialRef must be non-empty.",
        projectId,
      }),
    );
  }
  return Effect.succeed(trimmed);
};

/**
 * Milestone E Builder 1 WS RPC handler implementation for all 8 `FACTORY_ORG_WS_METHODS`,
 * ready to wire directly into `ERpcGateway` in E Wave 2.
 */
export class OrgRpc extends Context.Service<OrgRpc, OrgRpcShape>()(
  "t3/factory/org/budgets/OrgRpc",
) {}

const make = Effect.fn("OrgRpc.make")(function* (options: OrgRpcOptions = {}) {
  const projectRoles = yield* ProjectRolePort;
  const rolePolicy = yield* OrgRolePolicyPort;
  const credentials = yield* CredentialStatusPort;
  const budgets = yield* BudgetEnforcementPort;
  const resolveSecretRef = options.resolveSecretMaterialRef ?? defaultResolveSecretMaterialRef;

  const requirePrincipal = Effect.fn("OrgRpc.requirePrincipal")(function* (
    session: ERpcSession,
    projectId?: ProjectId,
  ) {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new FactoryOrgError({
        reason: "not_permitted",
        message: "MCP client tokens cannot access organization administration endpoints.",
        ...(projectId !== undefined ? { projectId } : {}),
      });
    }
    const principalOpt = yield* projectRoles
      .resolveActor(session)
      .pipe(Effect.mapError((error) => mapRoleError(error, projectId)));
    if (Option.isNone(principalOpt)) {
      return yield* new FactoryOrgError({
        reason: "not_permitted",
        message: `Authenticated subject "${session.subject}" is not bound to any project principal.`,
        ...(projectId !== undefined ? { projectId } : {}),
      });
    }
    return principalOpt.value;
  });

  const requireProjectAction = Effect.fn("OrgRpc.requireProjectAction")(function* (
    session: ERpcSession,
    projectId: ProjectId,
    action: ProjectAccessAction,
  ) {
    const principal = yield* requirePrincipal(session, projectId);
    const decision = yield* rolePolicy
      .authorize({
        actorId: principal.actorId,
        projectId,
        action,
      })
      .pipe(Effect.mapError((error) => mapPolicyError(error, projectId)));
    if (!decision.allowed) {
      return yield* new FactoryOrgError({
        reason: "not_permitted",
        message:
          decision.reason ??
          `Principal ${principal.actorId} lacks "${action}" on project ${projectId}.`,
        projectId,
      });
    }
    return principal;
  });

  const requireProjectOperatorOrOwner = Effect.fn("OrgRpc.requireProjectOperatorOrOwner")(
    function* (session: ERpcSession, projectId: ProjectId) {
      const principal = yield* requirePrincipal(session, projectId);
      if (principal.globalOperator) {
        return principal;
      }
      const roles = principal.rolesByProject[projectId] ?? [];
      if (!roles.includes("owner") && !roles.includes("operator")) {
        return yield* new FactoryOrgError({
          reason: "not_permitted",
          message: `Principal ${principal.actorId} must hold owner or operator role on project ${projectId}.`,
          projectId,
        });
      }
      return principal;
    },
  );

  const visibleProjectIdsFor = (principal: ProjectPrincipal): ReadonlySet<string> =>
    new Set(Object.keys(principal.rolesByProject));

  const getRolePolicies: OrgRpcShape["getRolePolicies"] = Effect.fn("OrgRpc.getRolePolicies")(
    function* (input, session) {
      if (input.projectId !== undefined) {
        yield* requireProjectAction(session, input.projectId, "read_request");
        const listed = yield* rolePolicy
          .listPolicies(input.projectId)
          .pipe(Effect.mapError((error) => mapPolicyError(error, input.projectId)));
        return {
          defaults: [...listed.defaults],
          overrides: [...listed.overrides],
        };
      }

      const principal = yield* requirePrincipal(session);
      const listed = yield* rolePolicy
        .listPolicies()
        .pipe(Effect.mapError((error) => mapPolicyError(error)));

      if (principal.globalOperator) {
        return {
          defaults: [...listed.defaults],
          overrides: [...listed.overrides],
        };
      }

      const visibleProjects = visibleProjectIdsFor(principal);
      return {
        defaults: [...listed.defaults],
        overrides: listed.overrides.filter((override) => visibleProjects.has(override.projectId)),
      };
    },
  );

  const setProjectPolicy: OrgRpcShape["setProjectPolicy"] = Effect.fn("OrgRpc.setProjectPolicy")(
    function* (input, session) {
      const principal = yield* requireProjectOperatorOrOwner(session, input.projectId);
      const override = yield* rolePolicy
        .setProjectPolicy({
          projectId: input.projectId,
          role: input.role,
          allowedActions: input.allowedActions,
          actorId: principal.actorId,
        })
        .pipe(Effect.mapError((error) => mapPolicyError(error, input.projectId)));
      return { override };
    },
  );

  const listCredentials: OrgRpcShape["listCredentials"] = Effect.fn("OrgRpc.listCredentials")(
    function* (input, session) {
      yield* requireProjectOperatorOrOwner(session, input.projectId);
      const list = yield* credentials
        .listCredentials(
          input.projectId,
          input.includeRevoked === undefined ? undefined : { includeRevoked: input.includeRevoked },
        )
        .pipe(Effect.mapError((error) => mapCredentialError(error, input.projectId)));
      return { credentials: [...list] };
    },
  );

  const rotateCredential: OrgRpcShape["rotateCredential"] = Effect.fn("OrgRpc.rotateCredential")(
    function* (input, session) {
      const principal = yield* requireProjectOperatorOrOwner(session, input.projectId);
      const secretValue = yield* resolveSecretRef(input.secretMaterialRef, input.projectId).pipe(
        Effect.mapError((error) =>
          isFactoryOrgError(error)
            ? error
            : new FactoryOrgError({
                reason: "invalid_input",
                message: "Failed to resolve secretMaterialRef.",
                projectId: input.projectId,
              }),
        ),
      );
      const result = yield* credentials
        .rotate({
          projectId: input.projectId,
          secretName: input.secretName,
          secretValue,
          actorId: principal.actorId,
          ...(input.gracePeriodMs !== undefined ? { gracePeriodMs: input.gracePeriodMs } : {}),
        })
        .pipe(Effect.mapError((error) => mapCredentialError(error, input.projectId)));
      return result;
    },
  );

  const revokeCredential: OrgRpcShape["revokeCredential"] = Effect.fn("OrgRpc.revokeCredential")(
    function* (input, session) {
      const principal = yield* requireProjectOperatorOrOwner(session, input.projectId);
      const result = yield* credentials
        .revoke({
          projectId: input.projectId,
          secretName: input.secretName,
          ...(input.credentialId !== undefined ? { credentialId: input.credentialId } : {}),
          reason: input.reason,
          actorId: principal.actorId,
        })
        .pipe(Effect.mapError((error) => mapCredentialError(error, input.projectId)));
      return result;
    },
  );

  const getBudgetUsage: OrgRpcShape["getBudgetUsage"] = Effect.fn("OrgRpc.getBudgetUsage")(
    function* (input, session) {
      yield* requireProjectAction(session, input.projectId, "read_request");
      return yield* budgets
        .getBudgetUsage({
          projectId: input.projectId,
          ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        })
        .pipe(Effect.mapError((error) => mapBudgetError(error, input.projectId)));
    },
  );

  const setBudgetCap: OrgRpcShape["setBudgetCap"] = Effect.fn("OrgRpc.setBudgetCap")(
    function* (input, session) {
      yield* requireProjectOperatorOrOwner(session, input.projectId);
      const usage = yield* budgets
        .setBudgetCap({
          scopeKind: input.scopeKind,
          scopeId: input.scopeId,
          projectId: input.projectId,
          ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
          cap: input.cap,
        })
        .pipe(Effect.mapError((error) => mapBudgetError(error, input.projectId)));
      return { usage };
    },
  );

  const listAttributableOutcomes: OrgRpcShape["listAttributableOutcomes"] = Effect.fn(
    "OrgRpc.listAttributableOutcomes",
  )(function* (input, session) {
    if (input.projectId !== undefined) {
      yield* requireProjectAction(session, input.projectId, "read_request");
      const outcomes = yield* budgets
        .listRunOutcomes({
          projectId: input.projectId,
          ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
          ...(input.harnessFamily !== undefined ? { harnessFamily: input.harnessFamily } : {}),
          ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(Effect.mapError((error) => mapBudgetError(error, input.projectId)));
      return { outcomes: [...outcomes] };
    }

    const principal = yield* requirePrincipal(session);
    const allOutcomes = yield* budgets
      .listRunOutcomes({
        ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
        ...(input.harnessFamily !== undefined ? { harnessFamily: input.harnessFamily } : {}),
        ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
        ...(principal.globalOperator && input.limit !== undefined ? { limit: input.limit } : {}),
      })
      .pipe(Effect.mapError((error) => mapBudgetError(error)));

    if (principal.globalOperator) {
      return { outcomes: [...allOutcomes] };
    }

    const visibleProjects = visibleProjectIdsFor(principal);
    const filtered = allOutcomes.filter((outcome) => visibleProjects.has(outcome.projectId));
    return {
      outcomes: input.limit !== undefined ? filtered.slice(0, input.limit) : filtered,
    };
  });

  return OrgRpc.of({
    getRolePolicies,
    setProjectPolicy,
    listCredentials,
    rotateCredential,
    revokeCredential,
    getBudgetUsage,
    setBudgetCap,
    listAttributableOutcomes,
  });
});

export const layerWith = (
  options?: OrgRpcOptions,
): Layer.Layer<
  OrgRpc,
  never,
  ProjectRolePort | OrgRolePolicyPort | CredentialStatusPort | BudgetEnforcementPort
> => Layer.effect(OrgRpc, make(options));

export const layer: Layer.Layer<
  OrgRpc,
  never,
  ProjectRolePort | OrgRolePolicyPort | CredentialStatusPort | BudgetEnforcementPort
> = layerWith();

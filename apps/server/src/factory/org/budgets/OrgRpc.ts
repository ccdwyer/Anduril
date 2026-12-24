import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryOrgError } from "@t3tools/contracts/factoryOrg";
import type { ProjectAccessAction, ProjectPrincipal } from "@t3tools/contracts/factoryRoles";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort, type ProjectRoleError } from "../../roles/ProjectRolePort.ts";
import { BudgetEnforcementPort, type BudgetEnforcementPortError } from "./BudgetEnforcementPort.ts";
import {
  CredentialStatusPort,
  type CredentialStatusPortError,
} from "../credentials/CredentialStatusPort.ts";
import type { ERpcGateway, ERpcSession } from "../../ops/OpsGateways.ts";
import { OrgRolePolicyPort, type OrgRolePolicyPortError } from "../policies/OrgRolePolicyPort.ts";
import {
  CredentialVaultManager,
  resolveSecretMaterialRef,
  type SecretMaterialRefResolverOptions,
} from "../credentials/CredentialVaultManager.ts";
import { OrgPolicyActorRole } from "../policies/OrgRolePolicyEngine.ts";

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
  /** Options for the built-in `env:`/`file:`/`vault:` secret reference resolver (strictReferenceMode defaults to true). */
  readonly secretRefResolverOptions?: SecretMaterialRefResolverOptions;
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

const makeDefaultResolveSecretMaterialRef =
  (resolverOptions?: SecretMaterialRefResolverOptions) =>
  (ref: string, projectId: ProjectId): Effect.Effect<string, FactoryOrgError> =>
    resolveSecretMaterialRef(ref, {
      strictReferenceMode: true,
      ...resolverOptions,
    }).pipe(Effect.mapError((error) => mapCredentialError(error, projectId)));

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
  const vault = Option.getOrUndefined(yield* Effect.serviceOption(CredentialVaultManager));
  const resolveSecretRef =
    options.resolveSecretMaterialRef ??
    makeDefaultResolveSecretMaterialRef(options.secretRefResolverOptions);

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

  const requireProjectOwner = Effect.fn("OrgRpc.requireProjectOwner")(function* (
    session: ERpcSession,
    projectId: ProjectId,
  ) {
    const principal = yield* requirePrincipal(session, projectId);
    if (principal.globalOperator) {
      return principal;
    }
    const roles = principal.rolesByProject[projectId] ?? [];
    if (!roles.includes("owner")) {
      return yield* new FactoryOrgError({
        reason: "not_permitted",
        message: `Principal ${principal.actorId} must hold owner role or globalOperator on project ${projectId}.`,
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
      const principal = yield* requireProjectOwner(session, input.projectId);
      const effect = rolePolicy
        .setProjectPolicy({
          projectId: input.projectId,
          role: input.role,
          allowedActions: input.allowedActions,
          ...(input.expectedActions !== undefined && { expectedActions: input.expectedActions }),
          actorId: principal.actorId,
        })
        .pipe(Effect.mapError((error) => mapPolicyError(error, input.projectId)));
      const override = principal.globalOperator
        ? yield* effect
        : yield* Effect.provideService(effect, OrgPolicyActorRole, "owner");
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
      const lookup = vault?.lookupOperatorImport;
      const resolve =
        lookup &&
        !options.resolveSecretMaterialRef &&
        !options.secretRefResolverOptions?.vaultLookup
          ? makeDefaultResolveSecretMaterialRef({
              ...options.secretRefResolverOptions,
              vaultLookup: (alias) => lookup(input.projectId, principal.actorId, alias),
            })
          : resolveSecretRef;
      const secretValue = yield* resolve(input.secretMaterialRef, input.projectId).pipe(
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
      if (lookup) {
        const current = yield* requireProjectOperatorOrOwner(session, input.projectId);
        if (current.actorId !== principal.actorId)
          return yield* new FactoryOrgError({
            reason: "not_permitted",
            message: "Credential operator changed during import.",
          });
      }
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
      // S3-19: Verify requestId actually belongs to input.projectId (preventing cross-project pre-binding).
      if (input.scopeKind === "request" && input.requestId !== undefined) {
        const boundProjectOpt = yield* projectRoles
          .getProjectForRequest(input.requestId)
          .pipe(Effect.mapError((error) => mapRoleError(error, input.projectId)));
        if (Option.isNone(boundProjectOpt) || boundProjectOpt.value !== input.projectId) {
          return yield* new FactoryOrgError({
            reason: "not_permitted",
            message: `Request ${input.requestId} is not bound to project ${input.projectId}.`,
            projectId: input.projectId,
          });
        }
      }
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
    if (principal.globalOperator) {
      const allOutcomes = yield* budgets
        .listRunOutcomes({
          ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
          ...(input.harnessFamily !== undefined ? { harnessFamily: input.harnessFamily } : {}),
          ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        })
        .pipe(Effect.mapError((error) => mapBudgetError(error)));
      return { outcomes: [...allOutcomes] };
    }

    // S3-28: Filter allowed projects directly in SQL instead of loading all org rows first.
    const visibleProjects: ProjectId[] = [];
    for (const id of visibleProjectIdsFor(principal)) {
      const projectId = ProjectId.make(id);
      const decision = yield* rolePolicy
        .authorize({ actorId: principal.actorId, projectId, action: "read_request" })
        .pipe(Effect.mapError((error) => mapPolicyError(error, projectId)));
      if (decision.allowed) visibleProjects.push(projectId);
    }
    if (visibleProjects.length === 0) {
      return { outcomes: [] };
    }
    const scopedOutcomes = yield* budgets
      .listRunOutcomes({
        allowedProjectIds: visibleProjects,
        ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
        ...(input.harnessFamily !== undefined ? { harnessFamily: input.harnessFamily } : {}),
        ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      })
      .pipe(Effect.mapError((error) => mapBudgetError(error)));
    return { outcomes: [...scopedOutcomes] };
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

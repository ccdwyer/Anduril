import { NonNegativeInt, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { FactoryMemoryError } from "@t3tools/contracts/factoryMemory";
import type { FactoryProjectRole } from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../auth/EnvironmentAuth.ts";
import { ProjectRolePort, type ProjectRoleError } from "../roles/ProjectRolePort.ts";
import {
  OrgRolePolicyPort,
  type OrgRolePolicyPortError,
} from "../org/policies/OrgRolePolicyPort.ts";
import {
  RetentionDeletionPort,
  type RetentionDeletionPortError,
} from "../ops/retention/RetentionDeletionPort.ts";
import { DecisionRetrievalPort } from "./DecisionRetrievalPort.ts";
import type { FRpcGateway, FRpcSession } from "../improvement/ImprovementGateways.ts";
import { MemoryDeletionSubscriberPort } from "./MemoryDeletionSubscriberPort.ts";
import { canAccessRestrictedMemory } from "./DecisionMemoryStore.ts";

export type MemoryRpcShape = Pick<
  FRpcGateway["Service"],
  | "retrieveDecisions"
  | "setProjectRetrievalEnabled"
  | "deleteDecisionFromMemory"
  | "setDecisionProtection"
>;

export interface MemoryRpcOptions {
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

const mapRoleError = (error: ProjectRoleError, projectId: ProjectId): FactoryMemoryError =>
  new FactoryMemoryError({
    reason: error.reason === "store" ? "store" : "not_permitted",
    message: error.message,
    projectId,
  });

const mapPolicyError = (error: OrgRolePolicyPortError, projectId: ProjectId): FactoryMemoryError =>
  new FactoryMemoryError({
    reason: error.reason === "store" ? "store" : "not_permitted",
    message: error.message,
    projectId,
  });

const mapRetentionError = (
  error: RetentionDeletionPortError,
  projectId: ProjectId,
): FactoryMemoryError =>
  new FactoryMemoryError({
    reason: error.reason === "legal_hold_active" ? "legal_hold_active" : "store",
    message: error.message,
    projectId,
  });

/**
 * Milestone F Builder 1 WS RPC handler service for all 4 `FACTORY_MEMORY_WS_METHODS`,
 * ready to compose into `FRpcGateway` in F Wave 2 (`FRuntime.ts`).
 */
export class MemoryRpc extends Context.Service<MemoryRpc, MemoryRpcShape>()(
  "t3/factory/memory/MemoryRpc",
) {}

export const makeMemoryRpcHandlers = Effect.fn("MemoryRpc.make")(function* (
  options: MemoryRpcOptions = {},
): Effect.fn.Return<MemoryRpcShape, never, DecisionRetrievalPort | MemoryDeletionSubscriberPort> {
  const decisionRetrieval = yield* DecisionRetrievalPort;
  const memoryPurger = yield* MemoryDeletionSubscriberPort;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedOrgRolePolicy = yield* Effect.serviceOption(OrgRolePolicyPort);
  const constructedRetention = yield* Effect.serviceOption(RetentionDeletionPort);

  const currentTimeMs = (): Effect.Effect<number> =>
    options.now !== undefined ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const resolveProjectActor = Effect.fn("MemoryRpc.resolveProjectActor")(function* (
    session: FRpcSession,
    projectId: ProjectId,
  ): Effect.fn.Return<
    {
      readonly actorId: SteeringAuthorId;
      readonly actorRoles: ReadonlyArray<FactoryProjectRole>;
    },
    FactoryMemoryError
  > {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return yield* new FactoryMemoryError({
        reason: "not_permitted",
        projectId,
        message: "MCP client tokens cannot access scoped decision memory endpoints.",
      });
    }

    const projectRolesOpt = Option.orElse(
      yield* Effect.serviceOption(ProjectRolePort),
      () => constructedProjectRoles,
    );
    const orgRolePolicyOpt = Option.orElse(
      yield* Effect.serviceOption(OrgRolePolicyPort),
      () => constructedOrgRolePolicy,
    );

    let actorId: SteeringAuthorId;
    let projectRolesFromPrincipal: ReadonlyArray<FactoryProjectRole> = [];
    let isGlobalOperator = false;

    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(Effect.mapError((error) => mapRoleError(error, projectId)));
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryMemoryError({
          reason: "not_permitted",
          projectId,
          message: `Authenticated subject "${session.subject}" is not bound to any project principal.`,
        });
      }
      actorId = principalOpt.value.actorId;
      isGlobalOperator = principalOpt.value.globalOperator;
      projectRolesFromPrincipal = principalOpt.value.rolesByProject[projectId] ?? [];
    } else {
      actorId = SteeringAuthorId.make(session.subject);
    }

    if (Option.isSome(orgRolePolicyOpt)) {
      const decision = yield* orgRolePolicyOpt.value
        .authorize({
          actorId,
          projectId,
          action: "read_request",
        })
        .pipe(Effect.mapError((error) => mapPolicyError(error, projectId)));
      if (!decision.allowed) {
        return yield* new FactoryMemoryError({
          reason: "not_permitted",
          projectId,
          message:
            decision.reason ??
            `Actor ${actorId} lacks access to project ${projectId} decision memory.`,
        });
      }
      return {
        actorId,
        actorRoles: decision.matchedRoles,
      };
    }

    if (Option.isSome(projectRolesOpt)) {
      if (!isGlobalOperator && projectRolesFromPrincipal.length === 0) {
        return yield* new FactoryMemoryError({
          reason: "not_permitted",
          projectId,
          message: `Actor ${actorId} holds no roles on project ${projectId}.`,
        });
      }
      const effectiveRoles: ReadonlyArray<FactoryProjectRole> = isGlobalOperator
        ? projectRolesFromPrincipal.length > 0
          ? projectRolesFromPrincipal
          : ["owner"]
        : projectRolesFromPrincipal;
      return {
        actorId,
        actorRoles: effectiveRoles,
      };
    }

    return yield* new FactoryMemoryError({
      reason: "not_permitted",
      projectId,
      message: `No project role policy service available to authorize ${actorId} on project ${projectId}.`,
    });
  });

  const requireMemoryAdmin = Effect.fn("MemoryRpc.requireMemoryAdmin")(function* (
    session: FRpcSession,
    projectId: ProjectId,
  ) {
    const resolved = yield* resolveProjectActor(session, projectId);
    if (!canAccessRestrictedMemory(resolved.actorRoles)) {
      return yield* new FactoryMemoryError({
        reason: "not_permitted",
        projectId,
        message: `Actor ${resolved.actorId} must hold owner, operator, or workflow_admin role on project ${projectId}.`,
      });
    }
    return resolved;
  });

  const retrieveDecisions: MemoryRpcShape["retrieveDecisions"] = Effect.fn(
    "MemoryRpc.retrieveDecisions",
  )(function* (input, session) {
    const resolved = yield* resolveProjectActor(session, input.projectId);
    return yield* decisionRetrieval.retrieveForContext({
      projectId: input.projectId,
      actorId: resolved.actorId,
      actorRoles: resolved.actorRoles,
      ...(input.query !== undefined ? { query: input.query } : {}),
      ...(input.scopeKeys !== undefined ? { scopeKeys: input.scopeKeys } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
  });

  const setProjectRetrievalEnabled: MemoryRpcShape["setProjectRetrievalEnabled"] = Effect.fn(
    "MemoryRpc.setProjectRetrievalEnabled",
  )(function* (input, session) {
    const resolved = yield* requireMemoryAdmin(session, input.projectId);
    const updated = yield* decisionRetrieval.setProjectEnabled(
      input.projectId,
      input.enabled,
      resolved.actorId,
    );
    return {
      projectId: updated.projectId,
      enabled: updated.enabled,
      updatedAtMs: NonNegativeInt.make(updated.updatedAtMs),
    };
  });

  const deleteDecisionFromMemory: MemoryRpcShape["deleteDecisionFromMemory"] = Effect.fn(
    "MemoryRpc.deleteDecisionFromMemory",
  )(function* (input, session) {
    const resolved = yield* requireMemoryAdmin(session, input.projectId);
    const retentionOpt = Option.orElse(
      yield* Effect.serviceOption(RetentionDeletionPort),
      () => constructedRetention,
    );
    if (Option.isSome(retentionOpt)) {
      const holdOpt = yield* retentionOpt.value
        .isUnderLegalHold({
          projectId: input.projectId,
          targetKind: "decision",
          targetId: input.decisionId,
        })
        .pipe(Effect.mapError((error) => mapRetentionError(error, input.projectId)));
      if (Option.isSome(holdOpt)) {
        return yield* new FactoryMemoryError({
          reason: "legal_hold_active",
          projectId: input.projectId,
          message: `Decision ${input.decisionId} is under active legal hold ${holdOpt.value.holdId}.`,
        });
      }
    }

    const deletedAtMs = yield* currentTimeMs();
    const res = yield* memoryPurger.purgeDecision({
      decisionId: input.decisionId,
      projectId: input.projectId,
      actorId: resolved.actorId,
      reason: input.reason,
      deletedAtMs,
    });
    return {
      projectId: input.projectId,
      decisionId: input.decisionId,
      purged: res.purged,
      purgedIndexCount: NonNegativeInt.make(res.purgedCount),
      purgedAtMs: NonNegativeInt.make(res.purgedAtMs),
    };
  });

  const setDecisionProtection: MemoryRpcShape["setDecisionProtection"] = Effect.fn(
    "MemoryRpc.setDecisionProtection",
  )(function* (input, session) {
    const resolved = yield* requireMemoryAdmin(session, input.projectId);
    const decision = yield* decisionRetrieval.setProtection({
      projectId: input.projectId,
      decisionId: input.decisionId,
      level: input.protectionLevel,
      actorId: resolved.actorId,
      actorRoles: resolved.actorRoles,
    });
    return { decision };
  });

  return MemoryRpc.of({
    retrieveDecisions,
    setProjectRetrievalEnabled,
    deleteDecisionFromMemory,
    setDecisionProtection,
  });
});

export const layerWith = (
  options?: MemoryRpcOptions,
): Layer.Layer<MemoryRpc, never, DecisionRetrievalPort | MemoryDeletionSubscriberPort> =>
  Layer.effect(MemoryRpc, makeMemoryRpcHandlers(options));

export const layer: Layer.Layer<
  MemoryRpc,
  never,
  DecisionRetrievalPort | MemoryDeletionSubscriberPort
> = layerWith();

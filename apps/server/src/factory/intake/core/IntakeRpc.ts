import {
  FactoryIntakeError,
  type FactoryIntakeGetWorkItemInput,
  type FactoryIntakeGetWorkItemResult,
  type FactoryIntakeListCursorsInput,
  type FactoryIntakeListCursorsResult,
  type FactoryIntakeListWorkItemsInput,
  type FactoryIntakeListWorkItemsResult,
  type FactoryIntakeSubmitManualPushInput,
  type FactoryIntakeSubmitManualPushResult,
  type FactoryIntakeTriggerPollNowInput,
  type FactoryIntakeTriggerPollNowResult,
  type ProjectAccessAction,
  type ProjectId,
  type ProjectPrincipal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../../c1/ports/ProjectRolePort.ts";
import type { C2RpcSession } from "../../c2/ports/C2Gateways.ts";
import { IntakeStorePort, type IntakeStoreError } from "../../c2/ports/IntakeStorePort.ts";
import { ManualPmPushService } from "../manual/ManualPmPushPlugin.ts";
import { IntakePollerScheduler, type IntakePollerError } from "./IntakePollerScheduler.ts";

/**
 * C2-3 / C2-2 WS RPC service implementing the 5 intake methods of `FACTORY_INTAKE_WS_METHODS`:
 * `listWorkItems`, `getWorkItem`, `submitManualPush`, `listCursors`, and `triggerPollNow`.
 */
export class IntakeRpc extends Context.Service<
  IntakeRpc,
  {
    readonly listWorkItems: (
      input: FactoryIntakeListWorkItemsInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeListWorkItemsResult, FactoryIntakeError>;
    readonly getWorkItem: (
      input: FactoryIntakeGetWorkItemInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeGetWorkItemResult, FactoryIntakeError>;
    readonly submitManualPush: (
      input: FactoryIntakeSubmitManualPushInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeSubmitManualPushResult, FactoryIntakeError>;
    readonly listCursors: (
      input: FactoryIntakeListCursorsInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeListCursorsResult, FactoryIntakeError>;
    readonly triggerPollNow: (
      input: FactoryIntakeTriggerPollNowInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeTriggerPollNowResult, FactoryIntakeError>;
  }
>()("t3/factory/intake/core/IntakeRpc") {}

const mapStoreError = (error: IntakeStoreError): FactoryIntakeError =>
  new FactoryIntakeError({
    reason:
      error.reason === "not_found"
        ? "not_found"
        : error.reason === "invalid_input"
          ? "invalid_input"
          : "store",
    message: error.message,
  });

const mapPollerError = (error: IntakePollerError): FactoryIntakeError => {
  switch (error.reason) {
    case "plugin_not_found":
      return new FactoryIntakeError({ reason: "plugin_not_found", message: error.message });
    case "plugin_disabled":
      return new FactoryIntakeError({ reason: "plugin_disabled", message: error.message });
    case "rate_limited":
      return new FactoryIntakeError({ reason: "rate_limited", message: error.message });
    case "poll_failed":
    case "store":
      return new FactoryIntakeError({ reason: "store", message: error.message });
  }
};

const make = Effect.gen(function* () {
  const store = yield* IntakeStorePort;
  const manualPush = yield* ManualPmPushService;
  const poller = yield* IntakePollerScheduler;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedProjectRoles)),
    );

  const requireNonMcpSession = (session: C2RpcSession) => {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return Effect.fail(
        new FactoryIntakeError({
          reason: "not_permitted",
          message: "MCP client tokens are not permitted to access intake RPC methods.",
        }),
      );
    }
    return Effect.void;
  };

  const resolvePrincipalIfRolesActive = Effect.fn("IntakeRpc.resolvePrincipalIfRolesActive")(
    function* (
      session: C2RpcSession,
    ): Effect.fn.Return<ProjectPrincipal | null, FactoryIntakeError> {
      const rolesOpt = yield* resolveProjectRoles();
      if (Option.isNone(rolesOpt)) return null;
      const principalOpt = yield* rolesOpt.value
        .resolveActor(session)
        .pipe(
          Effect.mapError(
            (error) => new FactoryIntakeError({ reason: "store", message: error.message }),
          ),
        );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryIntakeError({
          reason: "not_permitted",
          message: "Authenticated project principal is required for intake access.",
        });
      }
      return principalOpt.value;
    },
  );

  const requireProjectAccess = Effect.fn("IntakeRpc.requireProjectAccess")(function* (
    session: C2RpcSession,
    projectId: ProjectId,
    action: ProjectAccessAction,
  ) {
    const rolesOpt = yield* resolveProjectRoles();
    if (Option.isNone(rolesOpt)) return;
    const principal = yield* resolvePrincipalIfRolesActive(session);
    if (principal === null || principal.globalOperator) return;
    const allowed = yield* rolesOpt.value
      .canAccessProject({
        actorId: principal.actorId,
        projectId,
        action,
      })
      .pipe(
        Effect.mapError(
          (error) => new FactoryIntakeError({ reason: "store", message: error.message }),
        ),
      );
    if (!allowed) {
      return yield* new FactoryIntakeError({
        reason: "not_permitted",
        message: `Actor ${principal.actorId} is not permitted to perform "${action}" on project ${projectId}.`,
      });
    }
  });

  const listWorkItems: IntakeRpc["Service"]["listWorkItems"] = Effect.fn("IntakeRpc.listWorkItems")(
    function* (input, session) {
      yield* requireNonMcpSession(session);
      const principal = yield* resolvePrincipalIfRolesActive(session);
      if (input.projectId !== undefined) {
        yield* requireProjectAccess(session, input.projectId, "read_request");
      }

      // R2-S2-21: When a non-global caller lists without `projectId`, apply ACL filtering BEFORE
      // applying `limit` so foreign-project items never crowd out the caller's visible work items.
      const needsPostAclFilter =
        principal !== null && !principal.globalOperator && input.projectId === undefined;

      if (needsPostAclFilter) {
        const visibleProjectIds = Object.entries(principal.rolesByProject)
          .filter(([, roles]) => roles !== undefined && roles.length > 0)
          .map(([projectId]) => projectId);
        if (visibleProjectIds.length === 0) {
          return { workItems: [] };
        }
        const allMatching = yield* store
          .listWorkItems({
            ...(input.source === undefined ? {} : { source: input.source }),
            ...(input.severity === undefined ? {} : { severity: input.severity }),
          })
          .pipe(Effect.mapError(mapStoreError));
        const visibleSet = new Set<string>(visibleProjectIds);
        const visible = allMatching.filter((item) => visibleSet.has(item.projectId));
        return {
          workItems:
            input.limit === undefined
              ? visible
              : visible.slice(0, Math.max(0, Math.trunc(input.limit))),
        };
      }

      const workItems = yield* store
        .listWorkItems({
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.source === undefined ? {} : { source: input.source }),
          ...(input.severity === undefined ? {} : { severity: input.severity }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        .pipe(Effect.mapError(mapStoreError));

      return { workItems: [...workItems] };
    },
  );

  const getWorkItem: IntakeRpc["Service"]["getWorkItem"] = Effect.fn("IntakeRpc.getWorkItem")(
    function* (input, session) {
      yield* requireNonMcpSession(session);
      const found = yield* store.getWorkItem(input.workItemId).pipe(Effect.mapError(mapStoreError));
      if (Option.isNone(found)) {
        return yield* new FactoryIntakeError({
          reason: "not_found",
          message: `Work item "${input.workItemId}" not found.`,
        });
      }
      yield* requireProjectAccess(session, found.value.projectId, "read_request");
      return { workItem: found.value };
    },
  );

  const submitManualPush: IntakeRpc["Service"]["submitManualPush"] = Effect.fn(
    "IntakeRpc.submitManualPush",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);
    yield* requireProjectAccess(session, input.projectId, "manage_intake");
    return yield* manualPush.submit(input);
  });

  const listCursors: IntakeRpc["Service"]["listCursors"] = Effect.fn("IntakeRpc.listCursors")(
    function* (input, session) {
      yield* requireNonMcpSession(session);
      const principal = yield* resolvePrincipalIfRolesActive(session);
      if (input.projectId !== undefined) {
        yield* requireProjectAccess(session, input.projectId, "read_request");
      }

      const cursors = yield* store
        .listCursors({
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.pluginName === undefined ? {} : { pluginName: input.pluginName }),
        })
        .pipe(Effect.mapError(mapStoreError));

      if (principal === null || principal.globalOperator) {
        return { cursors: [...cursors] };
      }
      const visible = cursors.filter((cursor) => {
        const roles = principal.rolesByProject[cursor.projectId];
        return roles !== undefined && roles.length > 0;
      });
      return { cursors: visible };
    },
  );

  const triggerPollNow: IntakeRpc["Service"]["triggerPollNow"] = Effect.fn(
    "IntakeRpc.triggerPollNow",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);
    yield* requireProjectAccess(session, input.projectId, "manage_intake");

    const polled = yield* poller
      .pollOnce({
        projectId: input.projectId,
        pluginName: input.pluginName,
        failIfDisabled: true,
        failIfRateLimited: true,
      })
      .pipe(Effect.mapError(mapPollerError));

    return {
      cursor: polled.cursor,
      ingestedCount: polled.ingestedCount,
      deduplicatedCount: polled.deduplicatedCount,
    };
  });

  return IntakeRpc.of({
    listWorkItems,
    getWorkItem,
    submitManualPush,
    listCursors,
    triggerPollNow,
  });
});

export const layer: Layer.Layer<
  IntakeRpc,
  never,
  IntakeStorePort | ManualPmPushService | IntakePollerScheduler
> = Layer.effect(IntakeRpc, make);

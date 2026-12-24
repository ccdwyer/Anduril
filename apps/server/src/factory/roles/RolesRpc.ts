import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryRolesError,
  type FactoryRolesListProjectMembersInput,
  type FactoryRolesListProjectMembersResult,
  type FactoryRolesRevokeProjectRoleInput,
  type FactoryRolesRevokeProjectRoleResult,
  type FactoryRolesSetProjectRoleInput,
  type FactoryRolesSetProjectRoleResult,
  type FactoryRolesWhoamiInput,
  type FactoryRolesWhoamiResult,
  canChooseBuilder,
  type ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import { idleBuilder } from "../distributed/BuilderChoice.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EnvironmentAuth,
  INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
  MCP_CLIENT_SUBJECT,
} from "../../auth/EnvironmentAuth.ts";
import { readFirstOwnerSetup } from "./FirstOwner.ts";
import { resolveServerProjectWorkspaceBinding } from "../execution/ProjectWorkspaceBinding.ts";
import { makeBoardBrowserCheck } from "../../project/WebCheckBrowser.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import {
  readMobileSetup,
  readMobileVerifierBindings,
} from "../intake/manual/MobileVerifierReadiness.ts";
import { makeBoardPhoneCheck } from "../intake/manual/PhoneCheck.ts";
import { readProjectProducts } from "./ProjectProducts.ts";
import { makeProofStorageCheck, readProjectSetup } from "./ProjectReadiness.ts";
import type { C1ClaimSession, C1RpcSession } from "../fleet/FleetGateways.ts";
import { ProjectRoleError } from "./ProjectRolePort.ts";
import { WorkerRegistryPort } from "../fleet/registry/WorkerRegistryPort.ts";
import { WorkflowExecutionBridge } from "../workflows/WorkflowStarterPort.ts";
import { validateRepository } from "../intake/core/RepositorySetup.ts";
import { MembershipSession, ProjectRoleStore, roleAllowsAction } from "./ProjectRoleStore.ts";
import { canSubmitWork, ProjectAccessGuard } from "./ProjectAccessGuard.ts";

/** C1-6 WS RPC handler implementing `FACTORY_ROLES_WS_METHODS` (`whoami`, `listProjectMembers`, `setProjectRole`, `revokeProjectRole`). */
export class RolesRpc extends Context.Service<
  RolesRpc,
  {
    readonly whoami: (
      input: FactoryRolesWhoamiInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesWhoamiResult, FactoryRolesError>;
    readonly listProjectMembers: (
      input: FactoryRolesListProjectMembersInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesListProjectMembersResult, FactoryRolesError>;
    readonly setProjectRole: (
      input: FactoryRolesSetProjectRoleInput,
      session: C1ClaimSession,
    ) => Effect.Effect<FactoryRolesSetProjectRoleResult, FactoryRolesError>;
    readonly revokeProjectRole: (
      input: FactoryRolesRevokeProjectRoleInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryRolesRevokeProjectRoleResult, FactoryRolesError>;
  }
>()("t3/factory/roles/RolesRpc") {}

const mapRoleError = (error: ProjectRoleError): FactoryRolesError =>
  new FactoryRolesError({
    reason: error.reason,
    message: error.message,
  });

const make = Effect.gen(function* () {
  const roles = yield* ProjectRoleStore;
  const guard = yield* ProjectAccessGuard;
  const sql = yield* SqlClient.SqlClient;
  // Only someone who can choose the builder learns that one is waiting, as in the fleet's picker.
  const waitingBuilder = (
    projectId: ProjectId,
    principal: ProjectPrincipal,
    session: C1RpcSession,
  ) =>
    canChooseBuilder(principal, projectId) && session.scopes.includes(AuthOrchestrationOperateScope)
      ? idleBuilder(sql, projectId).pipe(Effect.orElseSucceed(() => undefined))
      : Effect.undefined;
  const workers = yield* WorkerRegistryPort;
  const checkBoardBrowser = yield* makeBoardBrowserCheck;
  const checkPhone = yield* makeBoardPhoneCheck;
  const checkProofStorage = yield* makeProofStorageCheck;
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const bridge = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowExecutionBridge));
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const providers = Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistry));
  const server = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const desktopHost = server?.mode === "desktop";

  const environmentAuth = yield* EnvironmentAuth;
  // Cleanup only: once Factory has an owner, redeeming a `pair --first-owner` link is refused,
  // so a link this misses (or one minted after the claim) still cannot be used.
  const revokeFirstOwnerLinks = Effect.gen(function* () {
    const links = yield* environmentAuth.listPairingLinks({ excludeSubjects: [] });
    yield* Effect.forEach(
      links.filter((link) => link.subject === INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT),
      (link) => environmentAuth.revokePairingLink(link.id),
      { discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not withdraw first-owner links after the claim", { cause }),
    ),
  );

  // Other browsers signed in from the startup link or a first-owner link lose administrator access
  // once someone owns Factory. Only sessions of that subject go, so the desktop app and CLI stay.
  const revokeOtherBootstrapSessions = Effect.fn("RolesRpc.revokeOtherBootstrapSessions")(
    function* (session: C1ClaimSession) {
      const claimer = session.sessionId;
      if (typeof claimer !== "string" || !claimer) {
        yield* Effect.logWarning(
          "Kept other startup-link sessions signed in: the claim did not say which session made it",
        );
        return;
      }
      const sessions = yield* environmentAuth.listSessions();
      yield* Effect.forEach(
        sessions.filter(
          (candidate) =>
            candidate.subject === INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT &&
            candidate.sessionId !== claimer,
        ),
        // One session at a time: a browser's device key may also hold the claimer's session.
        (candidate) => environmentAuth.revokeSession(candidate.sessionId, "first_owner_claimed"),
        { discard: true },
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not sign out other startup-link sessions after the claim", {
        cause,
      }),
    ),
  );

  const whoami: RolesRpc["Service"]["whoami"] = Effect.fn("RolesRpc.whoami")(
    function* (_input, session) {
      if (session.subject === MCP_CLIENT_SUBJECT) {
        return yield* new FactoryRolesError({
          reason: "not_permitted",
          message: "MCP client tokens do not have a project principal identity.",
        });
      }
      const principalOpt = yield* roles.resolveActor(session).pipe(Effect.mapError(mapRoleError));
      if (Option.isNone(principalOpt)) {
        const needsOwner = yield* roles.needsInitialOwner().pipe(Effect.mapError(mapRoleError));
        const claim =
          needsOwner &&
          (yield* roles.canClaimInitialOwner(session).pipe(Effect.mapError(mapRoleError)));
        const refusal = needsOwner ? roles.initialOwnerRefusal() : undefined;
        // The same check `pair --first-owner` makes, so the page never offers a refused command.
        const setup = needsOwner ? yield* readFirstOwnerSetup : undefined;
        return yield* new FactoryRolesError({
          reason: "not_found",
          ...(needsOwner
            ? {
                initialOwnerRequired: true,
                ...(claim ? { initialOwnerClaim: true } : {}),
                ...(!refusal && setup === "eligible" ? { initialOwnerPairable: true } : {}),
                ...(setup === "identity_provider" || setup === "initial_owner"
                  ? { initialOwnerSetup: setup }
                  : {}),
                ...(refusal ? { initialOwnerRefused: true } : {}),
                ...(desktopHost ? { initialOwnerOnDesktopHost: true } : {}),
              }
            : roles.needsSignIn(session)
              ? { signInRequired: true }
              : {}),
          message: refusal ?? "No Factory principal registered for this sign-in.",
        });
      }
      return { principal: principalOpt.value };
    },
  );

  const listProjectMembers: RolesRpc["Service"]["listProjectMembers"] = Effect.fn(
    "RolesRpc.listProjectMembers",
  )(function* (input, session) {
    const checkMember = Effect.gen(function* () {
      const principal = yield* guard.assertProjectAccess(session, input.projectId, "read_request");
      if (
        (input.readinessFor !== undefined && input.readinessFor !== principal.actorId) ||
        (input.submissionFor !== undefined && input.submissionFor !== principal.actorId)
      )
        return yield* new ProjectRoleError({
          reason: "not_permitted",
          message: "The signed-in project member changed. Refresh project access.",
        });
      return principal;
    });
    const initial = yield* checkMember;
    const projectProducts =
      input.readinessFor !== undefined || input.submissionFor !== undefined
        ? yield* readProjectProducts(input.projectId, sql).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Failed to read project settings", { cause }),
            ),
            Effect.mapError(
              () =>
                new ProjectRoleError({
                  reason: "store",
                  message: "Could not read project settings.",
                }),
            ),
          )
        : undefined;
    const mobile =
      input.readinessFor !== undefined || input.submissionFor !== undefined
        ? {
            ios: yield* readMobileSetup(input.projectId, "ios", sql),
            android: yield* readMobileSetup(input.projectId, "android", sql),
          }
        : undefined;
    const mobileVerifiers = mobile && {
      ios: typeof mobile.ios === "string" ? mobile.ios : null,
      android: typeof mobile.android === "string" ? mobile.android : null,
    };
    const queueAccess = (principal: typeof initial) => {
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return Effect.succeed("read_only" as const);
      if (principal.globalOperator) return Effect.succeed("allowed" as const);
      return canSubmitWork(roles, principal.actorId, input.projectId).pipe(
        Effect.map((allowed) => (allowed ? ("allowed" as const) : ("role_required" as const))),
        Effect.orElseSucceed(() => "unavailable" as const),
      );
    };
    const permission = (
      principal: typeof initial,
      action: "steer" | "publish_preview" | "open_pr" | "approve" | "manage_fleet",
    ) => {
      if (!session.scopes.includes(AuthOrchestrationOperateScope))
        return Effect.succeed("read_only" as const);
      if (
        action === "manage_fleet" &&
        !roleAllowsAction(
          principal.rolesByProject[input.projectId] ?? [],
          principal.globalOperator,
          action,
        )
      )
        return Effect.succeed("role_required" as const);
      const allowed = roles.canAccessProject({
        actorId: principal.actorId,
        projectId: input.projectId,
        action,
      });
      return allowed.pipe(
        Effect.map((allowed) => (allowed ? ("allowed" as const) : ("role_required" as const))),
        Effect.orElseSucceed(() => "unavailable" as const),
      );
    };
    if (input.readinessFor !== undefined) {
      const mobileVerifierBindings = yield* readMobileVerifierBindings(input.projectId, sql);
      const readiness = yield* readProjectSetup(
        input.projectId,
        input.readinessFor,
        sql,
        workers,
        bridge?.getDelegate(),
        providers ? yield* providers.getProviders : undefined,
        fs,
        validateRepository,
        providers?.awaitingFirstCheck ? yield* providers.awaitingFirstCheck : [],
        projectProducts?.choice,
        mobileVerifierBindings.length > 0,
        settings,
      );
      const browserReady =
        projectProducts?.choice !== "phone" &&
        projectProducts?.choice !== "other" &&
        readiness.webVerifier
          ? yield* checkBoardBrowser(
              (yield* resolveServerProjectWorkspaceBinding(input.projectId, Option.some(sql)))
                ?.repoPath,
            )
          : undefined;
      const phoneChecks =
        mobile &&
        projectProducts &&
        projectProducts.choice !== "web" &&
        projectProducts.choice !== "other"
          ? yield* Effect.all(
              {
                ...(typeof mobile.ios === "string" ? {} : { ios: checkPhone(mobile.ios) }),
                ...(typeof mobile.android === "string"
                  ? {}
                  : { android: checkPhone(mobile.android) }),
              },
              { concurrency: 2 },
            )
          : undefined;
      const proofStorage = yield* checkProofStorage;
      // Workflow and storage checks can outlive the signed-in member's project role.
      const principal = yield* checkMember;
      const members = yield* roles.listProjectMembers(input.projectId);
      const approve = yield* permission(principal, "approve");
      const submitterId = yield* roles
        .findSubmitter(input.projectId, members)
        .pipe(Effect.orElseSucceed(() => undefined));
      // Owners choose models and server administrators maintain their rates.
      const {
        secondReview,
        defaultModel,
        modelChoices,
        defaultModelProblem,
        webChecksOptIn,
        ...shared
      } = readiness;
      const phoneChecksCommands: { android?: string; ios?: string } = {};
      if (session.scopes.includes(AuthEnvironmentMaintainScope)) {
        for (const platform of ["android", "ios"] as const) {
          const command = server?.phoneChecksCommands?.[platform];
          if (command && mobileVerifiers?.[platform] === "server")
            phoneChecksCommands[platform] = command;
        }
      }
      const choosesModel =
        principal.rolesByProject[input.projectId]?.includes("owner") ||
        session.scopes.includes(AuthEnvironmentMaintainScope);
      const waiting = yield* waitingBuilder(input.projectId, principal, session);
      return {
        members,
        ...(waiting ? { idleBuilder: waiting } : {}),
        ...(projectProducts ? { projectProducts } : {}),
        ...(mobileVerifiers ? { mobileVerifiers } : {}),
        ...(phoneChecks ? { phoneChecks } : {}),
        requestAccess: { steer: yield* permission(principal, "steer"), approve },
        ...(submitterId !== undefined ? { submitterId } : {}),
        ...(principal.globalOperator &&
        session.scopes.includes(AuthOrchestrationOperateScope) &&
        (yield* roles.canBecomeOwner(session, principal.actorId, input.projectId))
          ? { canBecomeOwner: true }
          : {}),
        readiness: {
          ...shared,
          ...((
            server
              ? server.webChecksSetup && !shared.webVerifier && principal.globalOperator
              : webChecksOptIn
          )
            ? { webChecksOptIn: true }
            : {}),
          ...(Object.keys(phoneChecksCommands).length ? { phoneChecksCommands } : {}),
          ...(browserReady === undefined ? {} : { browserReady }),
          ...(choosesModel && secondReview ? { secondReview } : {}),
          ...(choosesModel && defaultModel ? { defaultModel } : {}),
          ...(choosesModel && modelChoices ? { modelChoices } : {}),
          ...(choosesModel && defaultModelProblem ? { defaultModelProblem } : {}),
          ...(mobileVerifierBindings.length ? { mobileVerifierBindings } : {}),
          proofStorage,
          actions: {
            queueBuild: yield* queueAccess(principal),
            publishPreview: yield* permission(principal, "publish_preview"),
            openPr: yield* permission(principal, "open_pr"),
            deliverPr: approve,
            revertRun: yield* permission(principal, "manage_fleet"),
          },
        },
      };
    }
    const members = yield* roles.listProjectMembers(input.projectId);
    if (input.submissionFor !== undefined) {
      const access = yield* queueAccess(initial);
      const requestAccess = {
        steer: yield* permission(initial, "steer"),
        approve: yield* permission(initial, "approve"),
      };
      const waiting = yield* waitingBuilder(input.projectId, yield* checkMember, session);
      return {
        members,
        ...(waiting ? { idleBuilder: waiting } : {}),
        ...(projectProducts ? { projectProducts } : {}),
        ...(mobileVerifiers ? { mobileVerifiers } : {}),
        requestAccess,
        submission: { actorId: initial.actorId, projectId: input.projectId, access },
      };
    }
    return { members };
  }, Effect.mapError(mapRoleError));

  const setProjectRole: RolesRpc["Service"]["setProjectRole"] = Effect.fn(
    "RolesRpc.setProjectRole",
  )(function* (input, session) {
    if (input.becomeOwner && !session.scopes.includes(AuthOrchestrationOperateScope))
      return yield* new ProjectRoleError({
        reason: "not_permitted",
        message: "Taking ownership requires an operating connection.",
      });
    if (
      input.becomeOwner &&
      input.role === "owner" &&
      (yield* roles.canClaimInitialOwner(session))
    ) {
      yield* roles.claimInitialOwner(session, {
        projectId: input.projectId,
        actorId: input.actorId,
        ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      });
      yield* revokeFirstOwnerLinks;
      yield* revokeOtherBootstrapSessions(session);
      const claimed = (yield* roles.listProjectMembers(input.projectId)).find(
        (entry) => entry.actorId === input.actorId,
      );
      if (claimed) return { member: claimed };
    }
    yield* guard.assertProjectOwnerOrGlobalOperator(session, input.projectId);
    const member = yield* roles
      .setRole({
        projectId: input.projectId,
        actorId: input.actorId,
        ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
        role: input.role,
        ...(input.becomeOwner ? { becomeOwner: true } : {}),
        ...(input.permanent ? { permanent: true } : {}),
        ...(input.replaceRoles ? { replaceRoles: true } : {}),
        ...(input.expectedRoles === undefined ? {} : { expectedRoles: input.expectedRoles }),
        ...(input.submitWork === undefined ? {} : { submitWork: input.submitWork }),
        ...(input.expectedSubmitWork === undefined
          ? {}
          : { expectedSubmitWork: input.expectedSubmitWork }),
        ...(input.expectedExpiresAtMs === undefined
          ? {}
          : { expectedExpiresAtMs: input.expectedExpiresAtMs }),
      })
      .pipe(Effect.provideService(MembershipSession, session));
    return { member };
  }, Effect.mapError(mapRoleError));

  const revokeProjectRole: RolesRpc["Service"]["revokeProjectRole"] = Effect.fn(
    "RolesRpc.revokeProjectRole",
  )(function* (input, session) {
    yield* guard.assertProjectOwnerOrGlobalOperator(session, input.projectId);
    const result = yield* roles
      .revokeRole({
        projectId: input.projectId,
        actorId: input.actorId,
        ...(input.role === undefined ? {} : { role: input.role }),
        ...(input.expectedRoles === undefined ? {} : { expectedRoles: input.expectedRoles }),
        ...(input.expectedExpiresAtMs === undefined
          ? {}
          : { expectedExpiresAtMs: input.expectedExpiresAtMs }),
      })
      .pipe(Effect.provideService(MembershipSession, session));
    return {
      revoked: result.revoked,
      remainingRoles: [...result.remainingRoles],
    };
  }, Effect.mapError(mapRoleError));

  return RolesRpc.of({
    whoami,
    listProjectMembers,
    setProjectRole,
    revokeProjectRole,
  });
});

export const layer = Layer.effect(RolesRpc, make);

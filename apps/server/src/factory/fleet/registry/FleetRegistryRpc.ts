import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type FactoryFleetRegisterCheckInput,
  type FactoryFleetRegisterCheckResult,
  type FactoryFleetRemoveCheckInput,
  type FactoryFleetRemoveCheckResult,
  type FactoryFleetSetBuilderInput,
  type FactoryFleetSetBuilderResult,
  type FactoryFleetSetCheckRouteInput,
  type FactoryFleetSetCheckRouteResult,
  type FactoryFleetListCheckScriptsInput,
  type FactoryFleetListCheckScriptsResult,
  FLEET_CHECK_IN_TIMEOUT_MS,
  KnownWorkerCapability,
  LOCAL_COORDINATOR_WORKER_ID,
  FactoryFleetError,
  type FactoryFleetDrainWorkerInput,
  type FactoryFleetDrainWorkerResult,
  type FactoryFleetResumeWorkerInput,
  type FactoryFleetResumeWorkerResult,
  type FactoryFleetEnrollWorkerInput,
  type FactoryFleetEnrollWorkerResult,
  type FactoryFleetReissueWorkerSetupInput,
  type FactoryFleetListLeasesInput,
  type FactoryFleetListLeasesResult,
  type FactoryFleetListWorkersInput,
  type FactoryFleetListWorkersResult,
  type FactoryFleetRevokeWorkerInput,
  type FactoryFleetRevokeWorkerResult,
  type FactoryFleetUpdateLabelsInput,
  type FactoryFleetUpdateLabelsResult,
  type WorkerId,
} from "@t3tools/contracts/factoryFleet";
import { type ProjectPrincipal, canChooseBuilder } from "@t3tools/contracts/factoryRoles";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { builderOptions, chooseBuilder } from "../../distributed/BuilderChoice.ts";
import { getWorkerRegistryAdmin } from "./WorkerRegistry.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import type { C1RpcSession } from "../FleetGateways.ts";
import { LeasePort, type LeasePortError } from "../leases/LeasePort.ts";
import { checkWorkerAddress, workerPairCommand } from "../../distributed/WorkerAddress.ts";
import { workerInstallOptions } from "../../distributed/WorkerInstall.ts";
import { checkSetup, settingRoutes } from "../../distributed/RemoteCheck.ts";
import { readTestQuarantine } from "../checks/TestQuarantine.ts";
import * as JobStore from "../../distributed/JobStore.ts";
import { queueWriterProblem } from "../../distributed/QueueOwnership.ts";
import { QueueClient } from "../../distributed/QueueClient.ts";
import {
  listCheckScripts,
  registerTrustedCheck,
  removeTrustedCheck,
  routeCheck,
} from "../checks/TrustedChecks.ts";
import { removeRoutesForCheck } from "../checks/CheckRoutes.ts";
import { sha256Hex } from "../../authoring/registry/CanonicalSerializer.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { resolveServerProjectWorkspaceBinding } from "../../execution/ProjectWorkspaceBinding.ts";
import { permittedMemberProjects } from "../../roles/ProjectAccessGuard.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { SchedulerPort } from "../scheduler/SchedulerPort.ts";
import { WorkerRegistryPort, type WorkerRegistryError } from "./WorkerRegistryPort.ts";
import * as SteeringIdentity from "../../steering/SteeringIdentity.ts";

/**
 * C1-1 WS RPC handler implementing the fleet registry & lease inspection methods of
 * `FACTORY_FLEET_WS_METHODS`: `listWorkers`, `enrollWorker`, `updateLabels`,
 * `drainWorker`, `resumeWorker`, `revokeWorker`, and `listLeases`.
 */
export class FleetRegistryRpc extends Context.Service<
  FleetRegistryRpc,
  {
    readonly listWorkers: (
      input: FactoryFleetListWorkersInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetListWorkersResult, FactoryFleetError>;
    readonly enrollWorker: (
      input: FactoryFleetEnrollWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetEnrollWorkerResult, FactoryFleetError>;
    readonly updateLabels: (
      input: FactoryFleetUpdateLabelsInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetUpdateLabelsResult, FactoryFleetError>;
    readonly drainWorker: (
      input: FactoryFleetDrainWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetDrainWorkerResult, FactoryFleetError>;
    readonly resumeWorker: (
      input: FactoryFleetResumeWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetResumeWorkerResult, FactoryFleetError>;
    readonly revokeWorker: (
      input: FactoryFleetRevokeWorkerInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetRevokeWorkerResult, FactoryFleetError>;
    readonly listLeases: (
      input: FactoryFleetListLeasesInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetListLeasesResult, FactoryFleetError>;
    readonly registerCheck: (
      input: FactoryFleetRegisterCheckInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetRegisterCheckResult, FactoryFleetError>;
    readonly removeCheck: (
      input: FactoryFleetRemoveCheckInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetRemoveCheckResult, FactoryFleetError>;
    readonly setBuilder: (
      input: FactoryFleetSetBuilderInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetSetBuilderResult, FactoryFleetError>;
    readonly setCheckRoute: (
      input: FactoryFleetSetCheckRouteInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetSetCheckRouteResult, FactoryFleetError>;
    readonly listCheckScripts: (
      input: FactoryFleetListCheckScriptsInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetListCheckScriptsResult, FactoryFleetError>;
    readonly reissueWorkerSetup: (
      input: FactoryFleetReissueWorkerSetupInput,
      session: C1RpcSession,
    ) => Effect.Effect<FactoryFleetEnrollWorkerResult, FactoryFleetError>;
  }
>()("t3/factory/fleet/registry/FleetRegistryRpc") {}

const isKnownCapability = Schema.is(KnownWorkerCapability);
const isFleetError = Schema.is(FactoryFleetError);

const mapRegistryError = (error: WorkerRegistryError): FactoryFleetError => {
  switch (error.reason) {
    case "not_found":
      return new FactoryFleetError({ reason: "not_found", message: error.message });
    case "already_exists":
    case "invalid_input":
    case "invalid_token":
      return new FactoryFleetError({ reason: "invalid_input", message: error.message });
    case "worker_revoked":
      return new FactoryFleetError({ reason: "worker_revoked", message: error.message });
    case "worker_draining":
      return new FactoryFleetError({ reason: "worker_draining", message: error.message });
    case "store":
      return new FactoryFleetError({ reason: "store", message: error.message });
  }
};

const mapLeaseError = (error: LeasePortError): FactoryFleetError => {
  switch (error.reason) {
    case "not_found":
      return new FactoryFleetError({ reason: "not_found", message: error.message });
    case "lease_conflict":
      return new FactoryFleetError({ reason: "lease_conflict", message: error.message });
    case "stale_fence":
    case "lease_expired":
      return new FactoryFleetError({ reason: "stale_fence", message: error.message });
    case "worker_revoked":
      return new FactoryFleetError({ reason: "worker_revoked", message: error.message });
    case "worker_draining":
      return new FactoryFleetError({ reason: "worker_draining", message: error.message });
    case "invalid_input":
      return new FactoryFleetError({ reason: "invalid_input", message: error.message });
    case "store":
      return new FactoryFleetError({ reason: "store", message: error.message });
  }
};

const policyFailure = Effect.mapError(
  (error: { message: string }) =>
    new FactoryFleetError({ reason: "store", message: error.message }),
);

const canManageProjectScope = (
  principal: ProjectPrincipal,
  allowedProjectIds: ReadonlyArray<ProjectId> | null,
): boolean => {
  if (principal.globalOperator) return true;
  if (allowedProjectIds === null || allowedProjectIds.length === 0) return false;
  return allowedProjectIds.every((projectId) => {
    const roles = principal.rolesByProject[projectId] ?? [];
    return roles.includes("operator") || roles.includes("owner");
  });
};

const make = Effect.gen(function* () {
  const registry = yield* WorkerRegistryPort;
  const leases = yield* LeasePort;
  const identity = yield* SteeringIdentity.SteeringIdentity;
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const constructedScheduler = yield* Effect.serviceOption(SchedulerPort);
  const constructedQueue = yield* Effect.serviceOption(QueueClient);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

  const resolveProjectRoles = () =>
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedProjectRoles)),
    );

  const resolveSql = () =>
    Effect.serviceOption(SqlClient.SqlClient).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedSql)),
    );

  const resolveScheduler = () =>
    Effect.serviceOption(SchedulerPort).pipe(
      Effect.map((current) => Option.orElse(current, () => constructedScheduler)),
    );

  const requireNonMcpSession = (session: C1RpcSession) => {
    if (session.subject === MCP_CLIENT_SUBJECT) {
      return Effect.fail(
        new FactoryFleetError({
          reason: "not_permitted",
          message: "MCP client tokens are not permitted to access fleet RPC methods.",
        }),
      );
    }
    return Effect.void;
  };

  const requireOperatorForScope = Effect.fn("FleetRegistryRpc.requireOperatorForScope")(function* (
    session: C1RpcSession,
    targetProjectIds: ReadonlyArray<ProjectId> | null,
  ) {
    yield* requireNonMcpSession(session);
    const projectRolesOpt = yield* resolveProjectRoles();
    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactoryFleetError({
              reason: "store",
              message: `Failed to resolve caller roles: ${error.message}`,
            }),
        ),
      );
      // Fail closed when ProjectRolePort is mounted: NEVER fall back to single-principal SteeringIdentity.
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryFleetError({
          reason: "operator_required",
          message: `Authenticated subject "${session.subject}" is not a registered operator or owner.`,
        });
      }
      const principal = principalOpt.value;
      if (principal.globalOperator) return principal.actorId;
      if (targetProjectIds && canManageProjectScope(principal, targetProjectIds)) {
        const allowed = yield* permittedMemberProjects(
          projectRolesOpt.value,
          principal,
          "manage_fleet",
          targetProjectIds,
        ).pipe(policyFailure);
        if (targetProjectIds.every((id) => allowed.has(id))) return principal.actorId;
      }
      return yield* new FactoryFleetError({
        reason: "operator_required",
        message: `Actor ${principal.actorId} requires global operator role or operator/owner role on all target worker projects.`,
      });
    }

    const actor = identity.actorOf(session);
    if (actor === null) {
      return yield* new FactoryFleetError({
        reason: "operator_required",
        message: "Operator or owner authentication is required for fleet mutations.",
      });
    }
    if (identity.controlRoleOf(actor) === null) {
      return yield* new FactoryFleetError({
        reason: "operator_required",
        message: `Actor ${actor} requires operator or owner role to mutate fleet state.`,
      });
    }
    return actor;
  });

  const listWorkers: FleetRegistryRpc["Service"]["listWorkers"] = Effect.fn(
    "FleetRegistryRpc.listWorkers",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);

    if (input.checkWorkerAddress) {
      if (!input.projectId || !session.scopes.includes(AuthOrchestrationOperateScope))
        return yield* new FactoryFleetError({
          reason: "not_permitted",
          message: "Worker setup requires operator access.",
        });
      yield* requireOperatorForScope(session, [input.projectId]);
      return { workers: [], workerAddress: yield* checkWorkerAddress(undefined) };
    }
    const projectRolesOpt = yield* resolveProjectRoles();
    let callerPrincipal: ProjectPrincipal | null = null;
    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(
          Effect.mapError(
            (error) => new FactoryFleetError({ reason: "store", message: error.message }),
          ),
        );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryFleetError({
          reason: "not_permitted",
          message: "Authenticated principal is required to list workers.",
        });
      }
      callerPrincipal = principalOpt.value;
      if (input.projectId !== undefined) {
        const allowed = yield* projectRolesOpt.value
          .canAccessProject({
            actorId: callerPrincipal.actorId,
            projectId: input.projectId,
            action: "read_request",
          })
          .pipe(
            Effect.mapError(
              (error) => new FactoryFleetError({ reason: "store", message: error.message }),
            ),
          );
        if (!allowed) {
          return yield* new FactoryFleetError({
            reason: "not_permitted",
            message: `Actor ${callerPrincipal.actorId} cannot inspect workers for project ${input.projectId}.`,
          });
        }
      }
    }

    const workers = yield* registry
      .listWorkers({
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.os === undefined ? {} : { os: input.os }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      })
      .pipe(Effect.mapError(mapRegistryError));

    const setup = Effect.gen(function* () {
      if (!input.projectId || !session.scopes.includes(AuthOrchestrationOperateScope)) return {};
      const sql = yield* resolveSql();
      if (Option.isNone(sql)) return {};
      const guidance = yield* checkSetup(input.projectId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql.value),
        Effect.map((checkSetup) => ({ checkSetup })),
        Effect.orElseSucceed(() => ({})),
      );
      // Registering a check reads the committed script from this checkout.
      const binding = yield* resolveServerProjectWorkspaceBinding(input.projectId, sql).pipe(
        Effect.orElseSucceed(() => null),
      );
      const builder = !(callerPrincipal && canChooseBuilder(callerPrincipal, input.projectId))
        ? undefined
        : yield* builderOptions(
            sql.value,
            input.projectId,
            workers,
            !!binding?.repoPath && !binding.requiresConfirmation,
          ).pipe(Effect.orElseSucceed(() => undefined));
      return {
        ...(builder ? { builder: builder.builder } : {}),
        ...guidance,
        repositoryConfirmed: !!binding?.repoPath && !binding.requiresConfirmation,
        ...(input.useCoordinatorCheckout
          ? { ...(yield* workerInstallOptions), ...(yield* workerPairCommand) }
          : {}),
      };
    });
    const health = Effect.gen(function* () {
      const projectId = input.projectId;
      if (!projectId) return {};
      const now = yield* Clock.currentTimeMillis;
      const serves = (worker: (typeof workers)[number], capability: string) =>
        worker.labels.dispatch === "distributed" &&
        worker.headlessSlotsTotal > 0 &&
        !worker.blockedPools?.includes("headless") &&
        !!worker.allowedProjectIds?.includes(projectId) &&
        worker.capabilities.includes(capability);
      const ready = (capability: string) =>
        workers.some(
          (worker) =>
            worker.status === "active" &&
            serves(worker, capability) &&
            worker.lastCheckInAtMs !== null &&
            now - worker.lastCheckInAtMs <= FLEET_CHECK_IN_TIMEOUT_MS,
        );
      const sql = yield* resolveSql();
      const queue = Option.orElse(yield* Effect.serviceOption(QueueClient), () =>
        Option.orElse(constructedQueue, () => sql),
      );
      const queued = Option.isNone(queue)
        ? []
        : yield* JobStore.queued(projectId).pipe(
            Effect.timeout("2 seconds"),
            Effect.provideService(SqlClient.SqlClient, queue.value),
            Effect.orElseSucceed(() =>
              Option.isSome(sql) && queue.value === sql.value ? [] : null,
            ),
          );
      const queueUnavailable =
        queued === null
          ? ("unreachable" as const)
          : Option.isSome(queue) && (!Option.isSome(sql) || queue.value !== sql.value)
            ? yield* queueWriterProblem(queue.value)
            : undefined;
      const holds = new Map<string, { workerId: string; jobs: number; untilMs: number }>();
      for (const job of queued ?? []) {
        // An agent step waits only for its own worker; a check waits for any worker that serves it.
        const worker = job.workerId
          ? workers.find((w) => w.workerId === job.workerId && w.status === "draining")
          : ready(job.capability)
            ? undefined
            : workers.find((w) => w.status === "draining" && serves(w, job.capability));
        if (!worker) continue;
        const hold = holds.get(worker.workerId);
        holds.set(worker.workerId, {
          workerId: worker.workerId,
          jobs: (hold?.jobs ?? 0) + 1,
          untilMs: Math.min(hold?.untilMs ?? job.deadlineMs, job.deadlineMs),
        });
      }
      const checks = Option.isNone(sql)
        ? undefined
        : yield* checkSetup(projectId).pipe(
            Effect.provideService(SqlClient.SqlClient, sql.value),
            Effect.orElseSucceed(() => undefined),
          );
      const remoteChecks: "none" | "ready" | "unavailable" =
        checks && "reason" in checks
          ? checks.reason === "no_routes"
            ? "none"
            : "unavailable"
          : !queueUnavailable &&
              checks &&
              !checks.pending &&
              !checks.reregister &&
              checks.capabilities.every(ready)
            ? "ready"
            : "unavailable";
      const local = yield* registry.getWorker(LOCAL_COORDINATOR_WORKER_ID);
      const thisServer: "running" | "paused" | "draining" =
        Option.isNone(local) || local.value.status !== "draining"
          ? "running"
          : (yield* leases.listLeases({ workerId: LOCAL_COORDINATOR_WORKER_ID, activeOnly: true }))
                .length
            ? "draining"
            : "paused";
      const held = [...holds.values()];
      return {
        health: {
          remoteChecks,
          thisServer,
          ...(queueUnavailable ? { queueUnavailable } : {}),
          ...(held.length ? { held } : {}),
        },
      };
    }).pipe(Effect.orElseSucceed(() => ({})));
    const quarantine = Effect.gen(function* () {
      if (!input.projectId) return {};
      const binding = yield* resolveServerProjectWorkspaceBinding(
        input.projectId,
        yield* resolveSql(),
      );
      if (!binding?.repoPath || binding.requiresConfirmation) return {};
      const testQuarantine = yield* readTestQuarantine(
        binding.repoPath,
        binding.baseBranch ?? "HEAD",
      );
      return testQuarantine === null ? {} : { testQuarantine };
    }).pipe(Effect.orElseSucceed(() => ({})));
    if (callerPrincipal === null || callerPrincipal.globalOperator) {
      return {
        workers: [...workers],
        ...(yield* health),
        ...(yield* quarantine),
        ...(callerPrincipal ? yield* setup : {}),
      };
    }

    if (Option.isNone(projectRolesOpt)) return { workers: [] };
    const readable =
      input.projectId !== undefined
        ? new Set([input.projectId])
        : yield* permittedMemberProjects(
            projectRolesOpt.value,
            callerPrincipal,
            "read_request",
          ).pipe(policyFailure);
    const visibleWorkers = workers.filter((worker) =>
      worker.allowedProjectIds === null
        ? readable.size > 0
        : worker.allowedProjectIds.some((id) => readable.has(id)),
    );
    const managed = visibleWorkers.flatMap((worker) =>
      canManageProjectScope(callerPrincipal, worker.allowedProjectIds)
        ? (worker.allowedProjectIds ?? [])
        : [],
    );
    if (input.projectId && canManageProjectScope(callerPrincipal, [input.projectId]))
      managed.push(input.projectId);
    const permitted = yield* permittedMemberProjects(
      projectRolesOpt.value,
      callerPrincipal,
      "manage_fleet",
      managed,
    ).pipe(policyFailure);
    const manageable = new Set(
      visibleWorkers
        .filter(
          (worker) =>
            canManageProjectScope(callerPrincipal, worker.allowedProjectIds) &&
            worker.allowedProjectIds?.every((id) => permitted.has(id)),
        )
        .map((worker) => worker.workerId),
    );
    return {
      ...(yield* health),
      ...(yield* quarantine),
      ...(input.projectId && permitted.has(input.projectId) ? yield* setup : {}),
      ...(input.projectId
        ? { canManageFleet: permitted.has(input.projectId), manageableWorkerIds: [...manageable] }
        : {}),
      workers: visibleWorkers.map((worker) => {
        if (manageable.has(worker.workerId)) return worker;
        // A shared worker's last lease may belong to a project this caller cannot read.
        const { setup: _setup, workspaceWipe: _wipe, lastLeaseAtMs: _lease, ...visible } = worker;
        return {
          ...visible,
          labels: {},
          capabilities: worker.capabilities.filter(isKnownCapability),
        };
      }),
    };
  });

  const enrollWorker: FleetRegistryRpc["Service"]["enrollWorker"] = Effect.fn(
    "FleetRegistryRpc.enrollWorker",
  )(function* (input, session) {
    yield* requireOperatorForScope(session, input.allowedProjectIds ?? null);
    if (input.os === "windows")
      return yield* new FactoryFleetError({
        reason: "invalid_input",
        message: "Windows PCs can't run Factory work yet. Use a Mac or Linux computer.",
      });
    const enrolled = yield* registry
      .enroll({
        ...(input.oneTimeSetup ? { oneTimeSetup: true } : {}),
        ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
        hostName: input.hostName,
        os: input.os,
        ...(input.labels === undefined ? {} : { labels: input.labels }),
        ...(input.allowedProjectIds === undefined
          ? {}
          : { allowedProjectIds: input.allowedProjectIds }),
        capabilities: input.capabilities,
        interactiveSlotsTotal: input.interactiveSlotsTotal,
        headlessSlotsTotal: input.headlessSlotsTotal,
        ...(input.isolationMode === undefined ? {} : { isolationMode: input.isolationMode }),
      })
      .pipe(Effect.mapError(mapRegistryError));

    return {
      worker: enrolled.worker,
      ...(input.expectedWorkerAddress
        ? { verifiedWorkerAddress: input.expectedWorkerAddress }
        : {}),
      ...(input.oneTimeSetup && input.useCoordinatorCheckout ? yield* workerInstallOptions : {}),
      ...(enrolled.setupExpiresAtMs === undefined
        ? {}
        : { setupExpiresAtMs: enrolled.setupExpiresAtMs }),
      enrollmentToken: TrimmedNonEmptyString.make(enrolled.enrollmentToken),
      credentialId: enrolled.credentialId,
    };
  });

  const requireWorkerOperator = Effect.fn("FleetRegistryRpc.requireWorkerOperator")(function* (
    session: C1RpcSession,
    workerId: WorkerId,
  ) {
    const existingOpt = yield* registry.getWorker(workerId).pipe(Effect.mapError(mapRegistryError));
    if (Option.isNone(existingOpt)) {
      yield* requireOperatorForScope(session, null);
      return yield* new FactoryFleetError({
        reason: "not_found",
        message: `Worker ${workerId} not found.`,
      });
    }
    yield* requireOperatorForScope(session, existingOpt.value.allowedProjectIds);
  });

  const reissueWorkerSetup: FleetRegistryRpc["Service"]["reissueWorkerSetup"] = Effect.fn(
    "FleetRegistryRpc.reissueWorkerSetup",
  )(function* (input, session) {
    yield* requireWorkerOperator(session, input.workerId);
    const admin = getWorkerRegistryAdmin(registry);
    if (admin === null) {
      return yield* new FactoryFleetError({
        reason: "store",
        message: "This server cannot issue worker setup commands.",
      });
    }
    const reissued = yield* admin
      .reissueSetupCode(input.workerId)
      .pipe(Effect.mapError(mapRegistryError));
    return {
      worker: reissued.worker,
      ...(input.expectedWorkerAddress
        ? { verifiedWorkerAddress: input.expectedWorkerAddress }
        : {}),
      ...(input.useCoordinatorCheckout ? yield* workerInstallOptions : {}),
      setupExpiresAtMs: reissued.setupExpiresAtMs,
      enrollmentToken: TrimmedNonEmptyString.make(reissued.enrollmentToken),
      credentialId: reissued.credentialId,
    };
  });

  const updateLabels: FleetRegistryRpc["Service"]["updateLabels"] = Effect.fn(
    "FleetRegistryRpc.updateLabels",
  )(function* (input, session) {
    yield* requireWorkerOperator(session, input.workerId);
    if (input.allowedProjectIds !== undefined) {
      yield* requireOperatorForScope(session, input.allowedProjectIds);
    }
    const worker = yield* registry
      .updateLabels({
        workerId: input.workerId,
        labels: input.labels,
        ...(input.allowedProjectIds === undefined
          ? {}
          : { allowedProjectIds: input.allowedProjectIds }),
        ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      })
      .pipe(Effect.mapError(mapRegistryError));

    return { worker };
  });

  const drainWorker: FleetRegistryRpc["Service"]["drainWorker"] = Effect.fn(
    "FleetRegistryRpc.drainWorker",
  )(function* (input, session) {
    yield* requireWorkerOperator(session, input.workerId);
    const worker = yield* registry
      .drain(input.workerId, input.reason)
      .pipe(Effect.mapError(mapRegistryError));

    return { worker };
  });

  const resumeWorker: FleetRegistryRpc["Service"]["resumeWorker"] = Effect.fn(
    "FleetRegistryRpc.resumeWorker",
  )(function* (input, session) {
    yield* requireWorkerOperator(session, input.workerId);
    const admin = getWorkerRegistryAdmin(registry);
    if (!admin)
      return yield* new FactoryFleetError({
        reason: "store",
        message: "Worker lifecycle management is unavailable.",
      });
    const worker = yield* admin
      .reactivateWorker(input.workerId, { onlyDraining: true })
      .pipe(Effect.mapError(mapRegistryError));
    return { worker };
  });

  const revokeWorker: FleetRegistryRpc["Service"]["revokeWorker"] = Effect.fn(
    "FleetRegistryRpc.revokeWorker",
  )(function* (input, session) {
    yield* requireWorkerOperator(session, input.workerId);
    if (input.workerId === LOCAL_COORDINATOR_WORKER_ID) {
      return yield* new FactoryFleetError({
        reason: "invalid_input",
        message:
          "This server's own worker cannot be removed. Pause it to stop new steps starting here.",
      });
    }

    const sqlOpt = yield* resolveSql();
    const schedulerOpt = yield* resolveScheduler();

    const revokeBody = Effect.gen(function* () {
      const revoked = yield* registry
        .revoke(input.workerId, input.reason)
        .pipe(Effect.mapError(mapRegistryError));
      const revokedLeases = yield* leases
        .revokeForWorker(input.workerId)
        .pipe(Effect.mapError(mapLeaseError));
      const queue = Option.orElse(yield* Effect.serviceOption(QueueClient), () =>
        Option.orElse(constructedQueue, () => sqlOpt),
      );
      if (Option.isSome(queue))
        yield* JobStore.endForRemovedWorker(input.workerId).pipe(
          Effect.provideService(SqlClient.SqlClient, queue.value),
          // Access is already revoked, so its leases still lapse within 30 seconds.
          Effect.catch((error) =>
            Effect.logWarning("Could not end a removed worker's remote jobs.", {
              workerId: input.workerId,
              error: error.message,
            }),
          ),
        );

      if (Option.isSome(sqlOpt)) {
        const sql = sqlOpt.value;
        const slotsTable = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'factory_scheduler_slots'
        `.pipe(
          Effect.mapError(
            (cause) =>
              new FactoryFleetError({
                reason: "store",
                message: `Failed checking scheduler slots table during revoke: ${String(cause)}`,
              }),
          ),
        );
        if (slotsTable.length > 0) {
          yield* sql`
            UPDATE factory_scheduler_slots
            SET occupied_by_request_id = NULL,
                occupied_by_run_id = NULL,
                occupied_by_step_id = NULL,
                occupied_by_project_id = NULL,
                occupied_lease_id = NULL,
                assigned_at_ms = NULL
            WHERE worker_id = ${input.workerId}
              AND occupied_by_request_id IS NOT NULL
          `.pipe(
            Effect.mapError(
              (cause) =>
                new FactoryFleetError({
                  reason: "store",
                  message: `Failed freeing occupied slots for revoked worker ${input.workerId}: ${String(cause)}`,
                }),
            ),
          );
        }
      } else if (Option.isSome(schedulerOpt)) {
        const occupiedSlots = yield* schedulerOpt.value
          .listSlots({ workerId: input.workerId, occupiedOnly: true })
          .pipe(Effect.orElseSucceed(() => []));
        for (const slot of occupiedSlots) {
          yield* schedulerOpt.value.releaseSlot(slot.slotId).pipe(Effect.ignore);
        }
      }

      return {
        worker: revoked.worker,
        revokedLeasesCount: revokedLeases.length,
        wipeRequested: revoked.wipeRequested,
        auditNote: revoked.auditNote,
      };
    });

    return yield* revokeBody;
  });

  const listLeases: FleetRegistryRpc["Service"]["listLeases"] = Effect.fn(
    "FleetRegistryRpc.listLeases",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);

    const projectRolesOpt = yield* resolveProjectRoles();
    let callerPrincipal: ProjectPrincipal | null = null;
    if (Option.isSome(projectRolesOpt)) {
      const principalOpt = yield* projectRolesOpt.value
        .resolveActor(session)
        .pipe(
          Effect.mapError(
            (error) => new FactoryFleetError({ reason: "store", message: error.message }),
          ),
        );
      if (Option.isNone(principalOpt)) {
        return yield* new FactoryFleetError({
          reason: "not_permitted",
          message: "Authenticated principal is required to list leases.",
        });
      }
      callerPrincipal = principalOpt.value;
      if (input.projectId !== undefined && !callerPrincipal.globalOperator) {
        const allowed = yield* projectRolesOpt.value
          .canAccessProject({
            actorId: callerPrincipal.actorId,
            projectId: input.projectId,
            action: "read_request",
          })
          .pipe(
            Effect.mapError(
              (error) => new FactoryFleetError({ reason: "store", message: error.message }),
            ),
          );
        if (!allowed) {
          return yield* new FactoryFleetError({
            reason: "not_permitted",
            message: `Actor ${callerPrincipal.actorId} is not permitted to list leases for project ${input.projectId}.`,
          });
        }
      }
    }

    const allLeases = yield* leases
      .listLeases({
        ...(input.workerId === undefined ? {} : { workerId: input.workerId }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        ...(input.activeOnly === undefined ? {} : { activeOnly: input.activeOnly }),
      })
      .pipe(Effect.mapError(mapLeaseError));

    if (callerPrincipal === null || callerPrincipal.globalOperator) {
      return { leases: [...allLeases] };
    }

    if (Option.isNone(projectRolesOpt)) return { leases: [] };
    const readable =
      input.projectId !== undefined
        ? new Set([input.projectId])
        : yield* permittedMemberProjects(
            projectRolesOpt.value,
            callerPrincipal,
            "read_request",
            allLeases.map((lease) => lease.projectId),
          ).pipe(policyFailure);
    const visibleLeases = allLeases.filter((lease) => readable.has(lease.projectId));
    return { leases: visibleLeases };
  });

  // Registering a check decides what code workers may be asked to run: project owners only.
  // Trusted actions are server-wide, so only the server owner may change what any project's workers run.
  const requireServerOwner = Effect.fn("FleetRegistryRpc.requireServerOwner")(function* (
    session: C1RpcSession,
  ) {
    yield* requireNonMcpSession(session);
    const refused = new FactoryFleetError({
      reason: "not_permitted",
      message: "Only the server owner can register or remove trusted checks.",
    });
    const projectRolesOpt = yield* resolveProjectRoles();
    if (Option.isNone(projectRolesOpt)) return yield* refused;
    const principal = yield* projectRolesOpt.value
      .resolveActor(session)
      .pipe(
        Effect.mapError(
          (error) => new FactoryFleetError({ reason: "store", message: error.message }),
        ),
      );
    if (Option.isNone(principal) || !principal.value.globalOperator) return yield* refused;
    return principal.value.actorId;
  });

  const requireBuilderChooser = Effect.fn("FleetRegistryRpc.requireBuilderChooser")(function* (
    session: C1RpcSession,
    projectId: ProjectId,
  ) {
    yield* requireNonMcpSession(session);
    const refused = (message: string) =>
      Effect.fail(new FactoryFleetError({ reason: "not_permitted", message }));
    const projectRoles = yield* resolveProjectRoles();
    const principal = Option.isNone(projectRoles)
      ? Option.none<ProjectPrincipal>()
      : yield* projectRoles.value.resolveActor(session).pipe(policyFailure);
    if (Option.isNone(principal) || !principal.value.globalOperator)
      return yield* refused("Ask the server owner to choose this.");
    if (!canChooseBuilder(principal.value, projectId))
      return yield* refused(
        "Only an owner of this project can send its files to another computer. Ask one to add you.",
      );
  });

  // Runs inside the change's transaction, so a route change that cannot be recorded is not made.
  const auditRoute = Effect.fn("FleetRegistryRpc.auditRoute")(function* (
    actorId: SteeringAuthorId,
    projectId: ProjectId,
    actionId: string,
    route: FactoryFleetSetCheckRouteResult["route"],
  ) {
    const auditLog = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isNone(auditLog)) return;
    const snapshot = route?.syncFromCoordinator ? ", from this server's snapshot" : "";
    yield* auditLog.value
      .append({
        actorId,
        projectId,
        category: "command",
        entityId: `check-route:${projectId}:${actionId}`,
        summary: route
          ? `Check ${actionId}@${route.version} runs on added workers with ${route.capability}${snapshot}.`
          : `Check ${actionId} no longer runs on added workers.`,
        payloadSha256: sha256Hex(
          [projectId, actionId, route?.version, route?.contentSha256, route?.capability, snapshot]
            .map((part) => part ?? "")
            .join("\n"),
        ),
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to record the route change", { cause }),
        ),
        Effect.mapError(
          () =>
            new FactoryFleetError({
              reason: "store",
              message: "The route change could not be recorded, so it was not made.",
            }),
        ),
      );
  });

  const registerCheck: FleetRegistryRpc["Service"]["registerCheck"] = Effect.fn(
    "FleetRegistryRpc.registerCheck",
  )(function* (input, session) {
    const actorId = yield* requireServerOwner(session);
    const action = yield* registerTrustedCheck(input);
    if (input.route) {
      const routed = yield* routeCheck(
        { projectId: input.projectId, actionId: action.actionId, route: input.route },
        action,
      );
      yield* auditRoute(actorId, input.projectId, action.actionId, routed.route);
    }
    return {
      actionId: action.actionId,
      version: action.version,
      contentSha256: action.contentSha256,
      scriptRelPath: action.scriptRelPath,
    };
  });

  const removeCheck: FleetRegistryRpc["Service"]["removeCheck"] = Effect.fn(
    "FleetRegistryRpc.removeCheck",
  )(function* (input, session) {
    const actorId = yield* requireServerOwner(session);
    const result = yield* removeTrustedCheck(input);
    const sql = yield* resolveSql();
    if (Option.isSome(sql)) {
      const projects = yield* removeRoutesForCheck(input.actionId, input.contentSha256).pipe(
        Effect.provideService(SqlClient.SqlClient, sql.value),
        Effect.tapError((cause) => Effect.logWarning("Failed to remove check routes", { cause })),
        Effect.mapError(
          () =>
            new FactoryFleetError({
              reason: "store",
              message: "The check routes could not be removed.",
            }),
        ),
      );
      for (const projectId of projects)
        yield* auditRoute(actorId, ProjectId.make(projectId), input.actionId, null);
    }
    return result;
  });

  const setBuilder: FleetRegistryRpc["Service"]["setBuilder"] = Effect.fn(
    "FleetRegistryRpc.setBuilder",
  )(function* (input, session) {
    yield* requireBuilderChooser(session, input.projectId);
    const sql = yield* resolveSql();
    if (Option.isNone(sql))
      return yield* new FactoryFleetError({
        reason: "store",
        message: "Worker settings are unavailable.",
      });
    const workers = yield* registry
      .listWorkers({ projectId: input.projectId })
      .pipe(Effect.mapError(mapRegistryError));
    const queue = Option.orElse(yield* Effect.serviceOption(QueueClient), () => constructedQueue);
    yield* chooseBuilder(
      sql.value,
      input.projectId,
      input.workerId,
      workers,
      Option.getOrElse(queue, () => sql.value),
    ).pipe(
      Effect.mapError((error) =>
        isFleetError(error)
          ? error
          : new FactoryFleetError({
              reason: "store",
              message: "Could not save the build location.",
            }),
      ),
    );
    return { workerId: input.workerId };
  });

  const setCheckRoute: FleetRegistryRpc["Service"]["setCheckRoute"] = Effect.fn(
    "FleetRegistryRpc.setCheckRoute",
  )(function* (input, session) {
    const actorId = yield* requireServerOwner(session);
    const { removed, route } = yield* routeCheck(input);
    if (route || removed) yield* auditRoute(actorId, input.projectId, input.actionId, route);
    return { route, overriddenBySetting: yield* settingRoutes(input.projectId, input.actionId) };
  });

  const verifyAddress = Effect.fn("FleetRegistryRpc.verifyAddress")(function* (expected: string) {
    const checked = yield* checkWorkerAddress(expected);
    if (typeof checked === "string" || checked.origin !== expected)
      return yield* new FactoryFleetError({
        reason: "invalid_input",
        workerAddressProblem: typeof checked === "string" ? checked : "different",
        message: "Check the connection again before copying a setup command.",
      });
  });

  // Read the worker scope and caller grants in the same transaction as the write.
  function mutation<I, A>(
    run: (input: I, session: C1RpcSession) => Effect.Effect<A, FactoryFleetError>,
    beforeWrite?: (input: I, session: C1RpcSession) => Effect.Effect<void, FactoryFleetError>,
  ) {
    return Effect.fn("FleetRegistryRpc.mutation")(function* (input: I, session: C1RpcSession) {
      yield* requireNonMcpSession(session);
      if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
        return yield* new FactoryFleetError({
          reason: "not_permitted",
          message: "Fleet changes require orchestration operate access.",
        });
      }
      // Keep the network probe outside the write transaction. Recheck grants in the transaction.
      if (beforeWrite) yield* beforeWrite(input, session);
      const sql = yield* resolveSql();
      if (Option.isNone(sql)) return yield* run(input, session);
      return yield* sql.value
        .withTransaction(run(input, session))
        .pipe(
          Effect.mapError((error) =>
            isFleetError(error)
              ? error
              : new FactoryFleetError({ reason: "store", message: "Fleet transaction failed." }),
          ),
        );
    });
  }

  return FleetRegistryRpc.of({
    listWorkers,
    enrollWorker: mutation(enrollWorker, (input, session) =>
      input.expectedWorkerAddress === undefined
        ? Effect.void
        : requireOperatorForScope(session, input.allowedProjectIds ?? null).pipe(
            Effect.andThen(verifyAddress(input.expectedWorkerAddress)),
          ),
    ),
    updateLabels: mutation(updateLabels),
    drainWorker: mutation(drainWorker),
    resumeWorker: mutation(resumeWorker),
    revokeWorker: mutation(revokeWorker),
    listLeases,
    registerCheck: mutation(registerCheck),
    removeCheck: mutation(removeCheck),
    setBuilder: mutation(setBuilder),
    setCheckRoute: mutation(setCheckRoute),
    listCheckScripts: Effect.fn("FleetRegistryRpc.listCheckScripts")(function* (input, session) {
      yield* requireServerOwner(session);
      return { scripts: yield* listCheckScripts(input.projectId) };
    }),
    reissueWorkerSetup: mutation(reissueWorkerSetup, (input, session) =>
      input.expectedWorkerAddress === undefined
        ? Effect.void
        : requireWorkerOperator(session, input.workerId).pipe(
            Effect.andThen(verifyAddress(input.expectedWorkerAddress)),
          ),
    ),
  });
});

export const layer: Layer.Layer<
  FleetRegistryRpc,
  never,
  WorkerRegistryPort | LeasePort | SteeringIdentity.SteeringIdentity
> = Layer.effect(FleetRegistryRpc, make);

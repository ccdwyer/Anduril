import { FactoryCoordinator } from "../../FactoryCoordinator.ts";
import { buildsDecision } from "../../execution/BuildsSwitch.ts";
import { resolveServerProjectWorkspaceBinding } from "../../execution/ProjectWorkspaceBinding.ts";
import { repositoryDigest } from "./RepositorySetup.ts";
import { movedLocalBase } from "../../execution/LocalDelivery.ts";
import { boardComparisons, withComparisons } from "./BoardComparisons.ts";
import { shownChanges } from "../../verification/ShownChanges.ts";
import {
  featureAdvanceBusy,
  featureParentRecovery,
  rebuildOptions,
  requestRebuild,
} from "../../features/FeatureRecovery.ts";
import { canSubmitWork, permittedMemberProjects } from "../../roles/ProjectAccessGuard.ts";
import { meetsGateRole } from "../../roles/GatePolicy.ts";
import { isProjectRoot } from "../../roles/RequestRoot.ts";
import { chatRequestAdmission } from "../ChatExecutionAccess.ts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FactoryIntakeError,
  nextIntakeRestartKey,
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
  type FactoryIntakeRestartWorkItemInput,
  type FactoryIntakeRestartWorkItemResult,
  type FactoryIntakeSetWorkItemKindInput,
  type FactoryIntakeSetWorkItemKindResult,
  type FactoryWorkItemOperation,
  type WorkItemId,
} from "@t3tools/contracts/factoryIntake";
import {
  FactoryProjectRole,
  type ProjectAccessAction,
  type ProjectPrincipal,
} from "@t3tools/contracts/factoryRoles";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import { buildLocations, waitingBuilders } from "../../distributed/BuilderChoice.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import { WorkflowExecutionBridge } from "../../workflows/WorkflowStarterPort.ts";
import { QueueClient } from "../../distributed/QueueClient.ts";
import { readBoardOperations } from "./BoardOperations.ts";
import { candidateSettingsReverify } from "../../evidence/candidateReverify.ts";
import { fullWorkerSlots, readBuildHolds, readBuildOccupancy } from "./IntakeStore.ts";
import { attachNeedsYou } from "../../inbox/NeedsYouInbox.ts";
import { readFailedBuilds } from "../../inbox/FailedBuilds.ts";
import { readWaitingRequestIds } from "../../inbox/NeedsYouRead.ts";
import { bugTicketReason, readBugTicketSignals } from "../../verification/BugfixProof.ts";

import { MCP_CLIENT_SUBJECT } from "../../../auth/EnvironmentAuth.ts";
import { ProjectRolePort } from "../../roles/ProjectRolePort.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { sha256Hex } from "../../authoring/registry/CanonicalSerializer.ts";
import type { C2RpcSession } from "../IntakeGateways.ts";
import { IntakeOutboxWorker, MAX_PARALLEL_BUILDS } from "./IntakeOutboxWorker.ts";
import { IntakeStorePort, type IntakeStoreError } from "./IntakeStorePort.ts";
import { ManualPmPushService } from "../manual/ManualPmPushPlugin.ts";
import { nameRequestChat, nameWorkItems } from "./RequestName.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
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
    readonly restartWorkItem: (
      input: FactoryIntakeRestartWorkItemInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeRestartWorkItemResult, FactoryIntakeError>;
    readonly setWorkItemKind: (
      input: FactoryIntakeSetWorkItemKindInput,
      session: C2RpcSession,
    ) => Effect.Effect<FactoryIntakeSetWorkItemKindResult, FactoryIntakeError>;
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
  const worker = yield* Effect.serviceOption(IntakeOutboxWorker);
  const manualPush = yield* ManualPmPushService;
  const poller = yield* IntakePollerScheduler;
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const bridge = yield* Effect.serviceOption(WorkflowExecutionBridge);
  const constructedQueue = yield* Effect.serviceOption(QueueClient);
  const threads = yield* Effect.serviceOption(ThreadManagementService);
  const coordinator = yield* Effect.serviceOption(FactoryCoordinator);
  const constructedProjectRoles = yield* Effect.serviceOption(ProjectRolePort);
  const constructedAuditLog = yield* Effect.serviceOption(AuditLogPort);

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
      const principalOpt = yield* rolesOpt.value.resolveActor(session).pipe(
        Effect.mapError(
          (error) =>
            new FactoryIntakeError({
              reason: error.reason === "not_permitted" ? "not_permitted" : "store",
              message: error.message,
            }),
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

  const checkProjectActions = Effect.fn("IntakeRpc.checkProjectActions")(function* (
    roles: ProjectRolePort["Service"],
    actorId: ProjectPrincipal["actorId"],
    projectId: ProjectId,
    ...actions: [ProjectAccessAction | "submit_work", ...ProjectAccessAction[]]
  ) {
    for (const action of actions) {
      const check =
        action === "submit_work"
          ? canSubmitWork(roles, actorId, projectId)
          : roles.canAccessProject({ actorId, projectId, action });
      const allowed = yield* check.pipe(
        Effect.mapError(
          (error) => new FactoryIntakeError({ reason: "store", message: error.message }),
        ),
      );
      if (!allowed) {
        return yield* new FactoryIntakeError({
          reason: "not_permitted",
          message: "Ask a project owner for intake access.",
        });
      }
    }
  });

  const requireProjectAccess = Effect.fn("IntakeRpc.requireProjectAccess")(function* (
    session: C2RpcSession,
    projectId: ProjectId,
    ...actions: [ProjectAccessAction | "submit_work", ...ProjectAccessAction[]]
  ) {
    const roles = yield* resolveProjectRoles();
    if (Option.isNone(roles)) return null;
    const principal = yield* resolvePrincipalIfRolesActive(session);
    if (principal && !principal.globalOperator)
      yield* checkProjectActions(roles.value, principal.actorId, projectId, ...actions);
    return principal;
  });

  // Project membership alone does not imply read access under organization overrides.
  // Resolve once per candidate project, never once per work item or cursor.
  const readableProjects = Effect.fn("IntakeRpc.readableProjects")(function* (
    principal: ProjectPrincipal | null,
  ) {
    if (!principal || principal.globalOperator) return undefined;
    const roles = yield* resolveProjectRoles();
    if (Option.isNone(roles)) return [];
    const allowed = yield* permittedMemberProjects(roles.value, principal, "read_request").pipe(
      Effect.mapError(
        (error) => new FactoryIntakeError({ reason: "store", message: error.message }),
      ),
    );
    return [...allowed];
  });

  const restartableFailures = Effect.fn("IntakeRpc.restartableFailures")(function* (
    principal: ProjectPrincipal,
    session: C2RpcSession,
  ) {
    if (Option.isNone(sql) || !session.scopes.includes(AuthOrchestrationOperateScope)) return [];
    const owned = principal.globalOperator
      ? undefined
      : Object.entries(principal.rolesByProject).flatMap(([id, roles]) =>
          roles.includes("owner") ? [ProjectId.make(id)] : [],
        );
    return yield* readFailedBuilds(sql.value, owned).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("factory.intake.failed-builds-load-failed", { cause }),
      ),
      Effect.orElseSucceed((): readonly never[] => []),
    );
  });

  const lostRole = (before: ProjectPrincipal, after: ProjectPrincipal, id: ProjectId) =>
    !after.globalOperator &&
    (before.globalOperator ||
      before.rolesByProject[id]?.some((role) => !after.rolesByProject[id]?.includes(role)));

  const checkReadback = Effect.fn("IntakeRpc.checkReadback")(function* (
    session: C2RpcSession,
    projectedAs: ProjectPrincipal | null,
    projects: ReadonlySet<ProjectId>,
  ) {
    if (!projectedAs) return;
    const roles = yield* resolveProjectRoles();
    const viewer = yield* resolvePrincipalIfRolesActive(session);
    if (
      Option.isNone(roles) ||
      !viewer ||
      viewer.actorId !== projectedAs.actorId ||
      [...projects].some((id) => lostRole(projectedAs, viewer, id))
    )
      return yield* new FactoryIntakeError({
        reason: "not_permitted",
        message: "Project access changed. Refresh project access.",
      });
    // A project policy can change without any role change while the data loads.
    if (!viewer.globalOperator)
      for (const project of projects)
        yield* checkProjectActions(roles.value, viewer.actorId, project, "read_request");
  });

  const listWorkItems: IntakeRpc["Service"]["listWorkItems"] = Effect.fn("IntakeRpc.listWorkItems")(
    function* (input, session) {
      yield* requireNonMcpSession(session);
      const principal =
        input.projectId === undefined
          ? yield* resolvePrincipalIfRolesActive(session)
          : yield* requireProjectAccess(session, input.projectId, "read_request");

      const inbox = input.inboxActorId !== undefined;
      const history = input.historyActorId !== undefined;
      if (
        (input.requestId !== undefined && !input.projectId) ||
        (input.controlsFor !== undefined &&
          (!input.includeOperations ||
            !input.projectId ||
            input.controlsFor !== principal?.actorId)) ||
        (history &&
          (inbox ||
            !input.includeOperations ||
            input.projectId ||
            input.historyActorId !== principal?.actorId)) ||
        (input.historySearch !== undefined && !history) ||
        (inbox &&
          (!input.includeOperations ||
            input.projectId ||
            input.inboxActorId !== principal?.actorId)) ||
        (input.includeOperations &&
          ((!input.projectId && !inbox && !history) || !principal || Option.isNone(sql)))
      ) {
        return yield* new FactoryIntakeError({
          reason: "not_permitted",
          message:
            "An authenticated project, history or inbox scope is required to view operations.",
        });
      }

      const allowedProjectIds =
        input.projectId === undefined ? yield* readableProjects(principal) : undefined;
      const firstRequestIds =
        inbox && Option.isSome(sql)
          ? yield* readWaitingRequestIds(sql.value).pipe(Effect.orElseSucceed(() => []))
          : [];
      const failedBuilds = new Set(
        inbox && principal ? yield* restartableFailures(principal, session) : [],
      );
      const found = yield* store
        .listWorkItems({
          ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
          oldestFirst: inbox,
          openOnly: inbox,
          ...(failedBuilds.size ? { endedIds: [...failedBuilds] } : {}),
          ...(input.historySearch ? { historySearch: input.historySearch } : {}),
          ...(firstRequestIds.length ? { firstRequestIds } : {}),
          ...(allowedProjectIds === undefined ? {} : { allowedProjectIds }),
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.source === undefined ? {} : { source: input.source }),
          ...(input.severity === undefined ? {} : { severity: input.severity }),
          ...(history
            ? { limit: input.limit ?? 201 }
            : input.limit === undefined
              ? {}
              : { limit: input.limit }),
        })
        .pipe(Effect.mapError(mapStoreError));

      const projects = new Set(found.map((item) => item.projectId));
      if (input.projectId) projects.add(input.projectId);
      if (input.includeOperations && Option.isSome(sql)) {
        const roles = yield* resolveProjectRoles();
        const approvalRoles: Array<[ProjectId, FactoryProjectRole | ""]> = [];
        const operate = session.scopes.includes(AuthOrchestrationOperateScope);
        let projectedAs = principal;
        if (principal && Option.isSome(roles)) {
          const approvable = new Set<ProjectId>();
          const canApprove = (projectId: ProjectId) =>
            roles.value
              .canAccessProject({
                actorId: principal.actorId,
                projectId,
                action: "approve",
              })
              .pipe(Effect.orElseSucceed(() => false));
          for (const project of operate ? projects : []) {
            if (yield* canApprove(project)) approvable.add(project);
          }
          // Membership can expire while the board is checking decision permissions.
          const current = yield* resolvePrincipalIfRolesActive(session);
          if (
            !current ||
            current.actorId !== principal.actorId ||
            (!current.globalOperator &&
              [...projects].some((id) => !current.rolesByProject[id]?.length))
          ) {
            return yield* new FactoryIntakeError({
              reason: "not_permitted",
              message: "Project access changed. Refresh project access.",
            });
          }
          projectedAs = current;
          for (const project of projects) {
            const rolesNow = current.rolesByProject[project] ?? [];
            if (
              !approvable.has(project) ||
              (lostRole(principal, current, project) && !(yield* canApprove(project)))
            )
              continue;
            approvalRoles.push([project, ""]);
            for (const role of FactoryProjectRole.literals) {
              if (current.globalOperator || meetsGateRole(rolesNow, role))
                approvalRoles.push([project, role]);
            }
          }
        }
        const read = yield* readBoardOperations(
          sql.value,
          input.projectId,
          found,
          principal?.actorId,
          approvalRoles,
          Option.getOrUndefined(bridge)?.getDelegate()?.resolveEffectiveVersion,
          Option.getOrUndefined(bridge)?.getDelegate()?.getVersion,
          Option.getOrUndefined(constructedQueue),
        );
        const { queueUnavailable, questionOf } = read;
        // A failed build waits for someone the server would let start it again, unless a reviewer stopped it.
        const listable = (op: FactoryWorkItemOperation) =>
          !failedBuilds.has(op.workItemId) ||
          (!op.reviewStopped && (op.restartable === "run" || op.restartable === "start"));
        const history = read.operations.filter(listable);
        const dropped = new Set(
          read.operations.filter((op) => !listable(op)).map((op) => op.workItemId),
        );
        const workItems = found.filter((item) => !dropped.has(item.workItemId));
        // A failed start can still await an outbox acknowledgement after the run has ended.
        const finished = (op: FactoryWorkItemOperation) =>
          [op.execution, op.run].some((status) =>
            [
              "failed",
              "timed_out",
              "cancelled",
              "budget_exceeded",
              "completed",
              "merged",
              "superseded",
            ].includes(status ?? ""),
          );
        const waiting = yield* waitingBuilders(sql.value).pipe(
          Effect.orElseSucceed(
            () => new Map<string, NonNullable<FactoryWorkItemOperation["waitingForBuilder"]>>(),
          ),
        );
        const locations = yield* buildLocations(sql.value).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const held = yield* readBuildHolds(sql.value, {
          includeDispatched: true,
          visibleIds: history
            .filter(
              (op) =>
                !finished(op) &&
                !op.budgetHold &&
                !op.dispatchHold &&
                op.approvalResumeFailedAtMs == null &&
                (op.intake === "pending" ||
                  op.intake === "claimed" ||
                  op.intake === "retry_pending" ||
                  (op.intake === "dispatched" &&
                    (op.run === "running" || op.run === "waiting_approval") &&
                    (op.verification === null ||
                      op.verification === "blocked" ||
                      op.retryingVerification) &&
                    (op.execution === null ||
                      op.execution === "running" ||
                      op.execution === "waiting_approval"))),
            )
            .map((op) => op.workItemId),
        }).pipe(Effect.mapError(mapStoreError));
        const submitters = new Map(workItems.map((item) => [item.workItemId, item.pmActorId]));
        // A project whose signals cannot be read shows no bug state rather than a wrong one.
        const bugSignals = new Map(
          yield* Effect.forEach(projects, (project) =>
            readBugTicketSignals(
              project,
              workItems.flatMap((item) =>
                item.projectId === project && item.requestId ? [item.requestId] : [],
              ),
            ).pipe(
              Effect.provideService(SqlClient.SqlClient, sql.value),
              Effect.map((signals) => [project, signals] as const),
              Effect.orElseSucceed(() => [project, undefined] as const),
            ),
          ),
        );
        const { projects: active, running } = Option.isSome(worker)
          ? yield* readBuildOccupancy(
              sql.value,
              worker.value.activeProjects,
              worker.value.startedAtMs,
            ).pipe(Effect.mapError(mapStoreError))
          : { projects: new Map<ProjectId, WorkItemId>(), running: new Set<WorkItemId>() };
        const slots =
          Option.isSome(worker) &&
          running.size < MAX_PARALLEL_BUILDS &&
          history.some((op) => op.intake === "pending")
            ? yield* fullWorkerSlots(sql.value, running, yield* Clock.currentTimeMillis).pipe(
                Effect.mapError(mapStoreError),
              )
            : undefined;
        const elsewhere = yield* Effect.forEach(
          [...active].filter(
            ([project, id]) =>
              projects.has(project) && !workItems.some((item) => item.workItemId === id),
          ),
          ([, id]) => store.getWorkItem(id).pipe(Effect.mapError(mapStoreError)),
        );
        const itemsById = new Map(
          (yield* nameWorkItems(sql.value, [
            ...workItems,
            ...elsewhere.flatMap(Option.toArray),
          ])).map((item) => [item.workItemId, item]),
        );
        const building = new Map<ProjectId, NonNullable<FactoryWorkItemOperation["queueWait"]>>();
        for (const [project, id] of active) {
          if (!projects.has(project)) continue;
          const item = itemsById.get(id);
          if (item?.projectId !== project) continue;
          const question = history.some(
            (op) => op.projectId === project && op.workItemId !== id && op.intake === "pending",
          )
            ? yield* questionOf(project, item.requestId)
            : undefined;
          building.set(project, {
            building: item.name || item.redactedSummary || item.incidentKey,
            ...(question ? { question } : {}),
          });
        }
        const comparisons = yield* boardComparisons(sql.value, history);
        const shown = yield* shownChanges(
          sql.value,
          history.flatMap((op) =>
            op.reviewCandidateId && op.verification === "verified" ? [op.reviewCandidateId] : [],
          ),
        ).pipe(
          // The Board stays readable; approval reads this again and refuses when it can't.
          Effect.tapError((error) =>
            Effect.logWarning("Could not read whether passed checks show a change", error),
          ),
          Effect.orElseSucceed(() => new Map<string, never>()),
        );
        const operations = yield* Effect.forEach(
          history,
          Effect.fnUntraced(function* ({ retryingVerification: _, reviewCandidateId, ...listed }) {
            // The review's verifier-settings check, without its proof reads: boards poll.
            const reverify =
              (listed.verification === "verified" || listed.personLook) &&
              reviewCandidateId &&
              listed.requestId &&
              !finished(listed)
                ? yield* candidateSettingsReverify(sql.value, {
                    projectId: listed.projectId,
                    candidateId: reviewCandidateId,
                    requestId: listed.requestId,
                  })
                : undefined;
            Object.assign(
              listed,
              withComparisons(
                { ...listed, reviewCandidateId, finished: finished(listed) },
                comparisons,
                reviewCandidateId ? shown.get(reviewCandidateId) : undefined,
              ),
            );
            const op = reverify ? { ...listed, verification: "blocked", reverify } : listed;
            if (
              op.feature &&
              !op.stoppedStartAction &&
              operate &&
              projectedAs &&
              Option.isSome(roles) &&
              op.prNumber == null &&
              (projectedAs.globalOperator ||
                (yield* canSubmitWork(roles.value, projectedAs.actorId, op.projectId).pipe(
                  Effect.orElseSucceed(() => false),
                )))
            ) {
              const available = yield* rebuildOptions(
                sql.value,
                op.projectId,
                op.workItemId,
                op.feature,
                yield* Clock.currentTimeMillis,
              ).pipe(Effect.orElseSucceed(() => []));
              const eligible = new Set(available.map((t) => t.ticket));
              if (eligible.size)
                op.feature = {
                  ...op.feature,
                  canRebuild: true,
                  tickets: op.feature.tickets.map((t) => {
                    if (eligible.has(t.id)) return t;
                    const { rebuilds: _, ...rest } = t;
                    return rest;
                  }),
                };
            }
            if (
              op.intake === "pending" &&
              active.get(op.projectId) !== op.workItemId &&
              !op.deferral &&
              !op.controlHold &&
              !held.has(op.workItemId)
            ) {
              const ahead = building.get(op.projectId);
              const builder = waiting.get(op.projectId);
              if (ahead) op.queueWait = ahead;
              else if (builder) op.waitingForBuilder = builder;
              else if (!active.has(op.projectId) && running.size >= MAX_PARALLEL_BUILDS)
                op.queueWait = { running: running.size };
              else if (
                !active.has(op.projectId) &&
                slots !== undefined &&
                !op.budgetHold &&
                !op.dispatchHold &&
                !("workerPaused" in op && op.workerPaused)
              )
                op.queueWait = { running: slots, workerSlotsFull: true };
            }
            if (locations && (op.restartable === "start" || op.restartable === "run"))
              op.restartsOn = locations.get(op.projectId) ?? null;
            op.requester ??= submitters.get(op.workItemId) ?? null;
            const item = itemsById.get(op.workItemId);
            const signals = bugSignals.get(op.projectId);
            if (item && signals)
              op.bugTicket = bugTicketReason({
                kinds: [item.kind],
                sources: [item.source],
                githubLabel:
                  item.requestId !== null && signals.labelledRequestIds.has(item.requestId),
                errorTrackerBugs: signals.errorTrackerBugs,
              });
            if (op.controlHold && finished(op)) op.controlHold = null;
            const hold = held.get(op.workItemId);
            if (hold === "repository") return { ...op, repositoryHold: true };
            if (!hold) return op;
            return {
              ...op,
              verification: "blocked",
              ...(typeof hold === "string" ? { webVerifierHold: hold } : hold),
            };
          }),
        );
        const queued = operations.filter((op) => op.settlementRevision != null);
        const globalOperator = operate && projectedAs?.globalOperator === true;
        const allowed =
          projectedAs && Option.isSome(roles) && operate && (queued.length || input.controlsFor)
            ? yield* permittedMemberProjects(
                roles.value,
                projectedAs,
                "manage_intake",
                input.projectId ? [input.projectId] : queued.map((op) => op.projectId),
              ).pipe(Effect.orElseSucceed(() => new Set<ProjectId>()))
            : new Set<ProjectId>();
        const controls =
          input.controlsFor && input.projectId && principal && Option.isSome(roles)
            ? {
                actorId: principal.actorId,
                projectId: input.projectId,
                canPoll: globalOperator || allowed.has(input.projectId),
                canSteer:
                  globalOperator ||
                  (operate &&
                    (yield* roles.value
                      .canAccessProject({
                        actorId: principal.actorId,
                        projectId: input.projectId,
                        action: "steer",
                      })
                      .pipe(Effect.orElseSucceed(() => false)))),
              }
            : undefined;
        yield* checkReadback(session, projectedAs, projects);
        // The board counts Needs attention from the same rows the inbox lists.
        const listed = yield* attachNeedsYou(
          sql.value,
          workItems.map((item) => itemsById.get(item.workItemId) ?? item),
          operations,
          Option.getOrUndefined(roles),
          { order: inbox, ...(principal ? { viewer: principal.actorId } : {}) },
        ).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("factory.intake.workflow-status-load-failed", { cause }),
          ),
          Effect.mapError(
            () =>
              new FactoryIntakeError({
                reason: "store",
                message: "The project's workflow status could not be loaded.",
              }),
          ),
        );
        return {
          ...(queueUnavailable ? { queueUnavailable } : {}),
          ...(controls ? { controls } : {}),
          workItems: [...listed.workItems],
          operations: listed.operations.map((op) =>
            op.settlementRevision == null || allowed.has(op.projectId)
              ? op
              : { ...op, settlementRevision: null },
          ),
        };
      }
      yield* checkReadback(session, principal, projects);
      return {
        workItems: Option.isSome(sql) ? yield* nameWorkItems(sql.value, found) : [...found],
      };
    },
  );

  const getWorkItem: IntakeRpc["Service"]["getWorkItem"] = Effect.fn("IntakeRpc.getWorkItem")(
    function* (input, session) {
      yield* requireNonMcpSession(session);
      const principal = yield* resolvePrincipalIfRolesActive(session);
      const found = yield* store.getWorkItem(input.workItemId).pipe(Effect.mapError(mapStoreError));
      if (Option.isNone(found)) {
        return yield* new FactoryIntakeError({
          reason: "not_found",
          message: `Work item "${input.workItemId}" not found.`,
        });
      }
      yield* checkReadback(session, principal, new Set([found.value.projectId]));
      return { workItem: found.value };
    },
  );

  const submitManualPush: IntakeRpc["Service"]["submitManualPush"] = Effect.fn(
    "IntakeRpc.submitManualPush",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);
    const principal = yield* requireProjectAccess(
      session,
      input.projectId,
      "submit_work",
      "read_request",
    );
    if (input.workflow) {
      if (!input.requestId || !principal?.rolesByProject[input.projectId]?.includes("owner")) {
        return yield* new FactoryIntakeError({
          reason: "not_permitted",
          message:
            "Selecting a published workflow requires a project owner and an approved chat request.",
        });
      }
    }
    if (input.requestId === undefined) return yield* manualPush.submit(input);
    const roles = yield* resolveProjectRoles();
    const denied = new FactoryIntakeError({
      reason: "not_permitted",
      message: "The request is not available in this project.",
    });
    if (Option.isNone(roles) || principal === null) return yield* denied;
    const bound = yield* roles.value
      .getProjectForRequest(input.requestId)
      .pipe(
        Effect.mapError(
          (error) => new FactoryIntakeError({ reason: "store", message: error.message }),
        ),
      );
    if (Option.isNone(sql)) return yield* denied;
    if (Option.isSome(bound)) {
      if (bound.value !== input.projectId) return yield* denied;
    } else {
      if (
        !(yield* isProjectRoot(sql.value, input.requestId, input.projectId).pipe(
          Effect.mapError(() => denied),
        ))
      )
        return yield* denied;
      yield* roles.value
        .bindRequestProject(input.requestId, input.projectId)
        .pipe(Effect.mapError(() => denied));
    }
    // The grant can expire during request lookup. Never resolve a different actor for the receipt.
    const admission = yield* chatRequestAdmission(sql.value, roles.value, {
      projectId: input.projectId,
      pmThreadId: input.requestId,
      pmActorId: principal.actorId,
      selected: input.workflow !== undefined,
    }).pipe(Effect.mapError(() => denied));
    if (admission === "denied") return yield* denied;
    yield* checkProjectActions(roles.value, principal.actorId, input.projectId, "read_request");
    if (admission === "excluded")
      return yield* new FactoryIntakeError({
        reason: "not_permitted",
        excludedChat: true,
        message: "This chat is outside Factory. Approve your brief in a new request.",
      });
    const queued = yield* manualPush.submit(input, { pmActorId: principal.actorId });
    if (!queued.deduplicated && Option.isSome(threads))
      yield* nameRequestChat(sql.value, threads.value, input.projectId, input.requestId);
    return queued;
  });

  const listCursors: IntakeRpc["Service"]["listCursors"] = Effect.fn("IntakeRpc.listCursors")(
    function* (input, session) {
      yield* requireNonMcpSession(session);
      const principal =
        input.projectId === undefined
          ? yield* resolvePrincipalIfRolesActive(session)
          : yield* requireProjectAccess(session, input.projectId, "read_request");

      const allowedProjectIds =
        input.projectId === undefined ? yield* readableProjects(principal) : undefined;
      const cursors = yield* store
        .listCursors({
          ...(allowedProjectIds === undefined ? {} : { allowedProjectIds }),
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.pluginName === undefined ? {} : { pluginName: input.pluginName }),
        })
        .pipe(Effect.mapError(mapStoreError));

      const projects = new Set(cursors.map((cursor) => cursor.projectId));
      if (input.projectId) projects.add(input.projectId);
      yield* checkReadback(session, principal, projects);
      return { cursors: [...cursors] };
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

  const restartWorkItem: IntakeRpc["Service"]["restartWorkItem"] = Effect.fn(
    "IntakeRpc.restartWorkItem",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);
    if (
      input.movedCandidateId &&
      (input.feature || !session.scopes.includes(AuthOrchestrationOperateScope))
    )
      return yield* new FactoryIntakeError({
        reason: "not_permitted",
        message: "Project build access is required.",
      });
    const principal = input.feature
      ? yield* requireProjectAccess(session, input.projectId, "submit_work")
      : yield* resolvePrincipalIfRolesActive(session);
    if (input.feature && (!principal || !session.scopes.includes(AuthOrchestrationOperateScope)))
      return yield* new FactoryIntakeError({
        reason: "not_permitted",
        message: "Project build access is required.",
      });
    if (
      !input.feature &&
      principal &&
      !principal.globalOperator &&
      !principal.rolesByProject[input.projectId]?.includes("owner")
    ) {
      return yield* new FactoryIntakeError({
        reason: "not_permitted",
        message: "Only a project owner can start this build again.",
      });
    }
    const auditLog = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isNone(sql) || Option.isNone(auditLog)) {
      return yield* new FactoryIntakeError({
        reason: "store",
        message: "Intake storage or the audit log is unavailable. Nothing was restarted.",
      });
    }
    const db = sql.value;
    const refuse = (message: string) =>
      Effect.fail(new FactoryIntakeError({ reason: "invalid_input", message }));
    return yield* db
      .withTransaction(
        Effect.gen(function* () {
          if (input.feature && principal) {
            const now = yield* Clock.currentTimeMillis;
            yield* requestRebuild(db, input, now);
            yield* auditLog.value.append({
              actorId: principal.actorId,
              projectId: input.projectId,
              category: "command",
              entityId: input.workItemId,
              summary: "Requested a paid feature ticket rebuild.",
              payloadSha256: sha256Hex(
                [
                  input.workItemId,
                  input.feature.id,
                  input.feature.ticketId,
                  input.feature.generation,
                  input.feature.note ?? "",
                ].join("\n"),
              ),
              createdAtMs: now,
            });
            if (Option.isSome(coordinator))
              yield* coordinator.value.notifyProjectChange(input.projectId);
            return { workItemId: input.workItemId, restarted: "run" as const };
          }
          const [row] = yield* db<{
            key: string;
            outboxId: string;
            intake: string;
            attempts: number;
            requestId: string | null;
            runId: string | null;
            run: string | null;
            restored: number;
            refusedLiveRun: number;
            prNumber: number | null;
          }>`
            SELECT w.idempotency_key AS key, o.outbox_id AS outboxId, o.status AS intake,
              o.attempts, w.request_id AS requestId, s.run_id AS runId, s.status AS run,
              json_extract(o.payload_json,'$.repositoryDigest') IS 'system:restore' AS restored,
              s.status='failed' AND s.output_json IS NULL AND EXISTS (
                SELECT 1 FROM factory_execution_correlations c JOIN factory_interpreter_runs r
                  ON r.run_id=c.interpreted_run_id AND r.project_id=c.project_id
                WHERE c.project_id=w.project_id AND c.request_id=COALESCE(w.request_id,s.run_id)
                  AND c.outer_run_id=s.run_id AND r.status IN ('running','waiting_approval')
              ) AS refusedLiveRun,
              (SELECT c.pr_number FROM factory_execution_correlations c
                WHERE c.project_id=w.project_id AND c.request_id=w.request_id) AS prNumber
            FROM factory_work_items w
            JOIN factory_intake_outbox o ON o.work_item_id=w.work_item_id
              AND o.project_id=w.project_id AND o.idempotency_key=w.idempotency_key
            LEFT JOIN factory_workflow_starter_runs s ON s.idempotency_key=w.idempotency_key
              AND s.workflow_name=o.workflow_name AND s.project_id=w.project_id
            WHERE w.project_id=${input.projectId} AND w.work_item_id=${input.workItemId}`;
          if (!row) {
            return yield* new FactoryIntakeError({
              reason: "not_found",
              message: `Work item "${input.workItemId}" not found.`,
            });
          }
          const [installed] =
            yield* db`SELECT 1 FROM sqlite_schema WHERE name='factory_feature_runs'`;
          if (installed && row.requestId) {
            const [live] =
              yield* db`SELECT 1 FROM factory_feature_runs WHERE project_id=${input.projectId} AND request_id=${row.requestId} AND (retired=0 OR (${row.run} IN ('pending','running') AND active_run_id=${row.runId}))`;
            if (live && row.intake !== "failed")
              return yield* refuse("Open this feature on the Board to rebuild one ticket.");
            if (
              live &&
              (!principal ||
                (yield* featureParentRecovery(
                  db,
                  input.projectId,
                  input.workItemId,
                  Option.getOrUndefined(bridge)?.getDelegate()?.resolveEffectiveVersion,
                )) !== "retry")
            )
              return yield* refuse("Check the feature on the Board before trying again.");
          }
          if (row.refusedLiveRun)
            return yield* refuse(
              "This build already has an active run. Check the Board before starting another request.",
            );
          const runFailed =
            row.intake === "dispatched" && row.run === "failed" && row.runId !== null;
          const moved = input.movedCandidateId;
          if (moved) {
            const target = principal
              ? yield* movedLocalBase(db, input.projectId, moved)
              : undefined;
            if (target?.restartStatus === "settled")
              return yield* refuse("Reopen this request on the Board first.");
            if (target?.workItemId !== input.workItemId)
              return yield* refuse("This build changed. Refresh the review before trying again.");
            yield* db`UPDATE factory_execution_correlations SET status='superseded',local_delivery_issue=NULL
              WHERE outer_run_id=${row.runId} AND project_id=${input.projectId} AND request_id=${row.requestId}`;
          } else if (row.intake !== "failed" && !runFailed) {
            return yield* refuse(
              "Only a build that failed to start, or whose run failed, can be started again.",
            );
          }
          if (runFailed && row.prNumber !== null) {
            return yield* refuse(
              "This request already has a pull request; continue from the build review.",
            );
          }
          // A restored request must pin the new checkout at the owner's explicit restart.
          if (row.restored) {
            const digest = repositoryDigest(
              yield* resolveServerProjectWorkspaceBinding(input.projectId, Option.some(db)),
            );
            if (!principal || !digest || (yield* buildsDecision(db, input.projectId)) !== null)
              return yield* refuse(
                "Confirm the repository and turn on builds in Project setup first.",
              );
            yield* db`UPDATE factory_intake_outbox SET payload_json=json_set(payload_json,'$.repositoryDigest',${digest}) WHERE outbox_id=${row.outboxId}`;
          }
          // The starter keeps a finished run under its key, so a new run needs a new key.
          const finished = row.run !== null && row.run !== "pending" && row.run !== "running";
          const key = finished ? nextIntakeRestartKey(row.key) : row.key;
          const nowMs = yield* Clock.currentTimeMillis;
          const [reset] = yield* db`
            UPDATE factory_intake_outbox
            SET status='pending', attempts=0, claimed_at_ms=NULL, dispatched_run_id=NULL,
              last_error=NULL, idempotency_key=${key}, updated_at_ms=${nowMs}
            WHERE outbox_id=${row.outboxId} AND status=${row.intake} AND idempotency_key=${row.key}
            RETURNING outbox_id`;
          if (!reset) {
            return yield* refuse(
              "Only a build that failed to start, or whose run failed, can be started again.",
            );
          }
          yield* db`
            UPDATE factory_work_items
            SET idempotency_key=${key}, workflow_run_id=NULL, updated_at_ms=${nowMs}
            WHERE work_item_id=${input.workItemId} AND project_id=${input.projectId}`;
          const summary = moved
            ? "Requested a new build on the updated project."
            : runFailed
              ? `Started work item ${input.workItemId} again. Its run ${row.runId} had failed.`
              : `Started work item ${input.workItemId} again. It had failed to start after ${row.attempts} attempts.`;
          yield* auditLog.value.append({
            actorId: principal?.actorId ?? SteeringAuthorId.make(session.subject),
            projectId: input.projectId,
            category: "command",
            entityId: input.workItemId,
            summary,
            payloadSha256: sha256Hex(
              [input.workItemId, row.intake, row.attempts, row.runId ?? "", key].join("\n"),
            ),
            createdAtMs: nowMs,
          });
          if (Option.isSome(coordinator))
            yield* coordinator.value.notifyProjectChange(input.projectId);
          return {
            workItemId: input.workItemId,
            restarted: moved || runFailed ? ("run" as const) : ("start" as const),
          };
        }),
      )
      .pipe(
        // Release SQLite between attempts so the scheduler can finish. Only a hold detected
        // before any write may retry, with fresh eligibility and generation checks each time.
        Effect.retry({
          while: (error) => error === featureAdvanceBusy,
          schedule: Schedule.spaced("50 millis"),
          times: 40,
        }),
        Effect.mapError((error) =>
          error._tag === "FactoryIntakeError"
            ? error
            : new FactoryIntakeError({
                reason: "store",
                message: "Could not start the build again. Nothing was changed.",
              }),
        ),
      );
  });

  // Owners only: "not_bug" or clearing the marker can drop the bug-fix proof a build needs.
  const setWorkItemKind: IntakeRpc["Service"]["setWorkItemKind"] = Effect.fn(
    "IntakeRpc.setWorkItemKind",
  )(function* (input, session) {
    yield* requireNonMcpSession(session);
    const principal = yield* resolvePrincipalIfRolesActive(session);
    if (
      principal &&
      !principal.globalOperator &&
      !principal.rolesByProject[input.projectId]?.includes("owner")
    ) {
      return yield* new FactoryIntakeError({
        reason: "not_permitted",
        message: "Only a project owner can choose whether a work item is a bug.",
      });
    }
    const auditLog = Option.orElse(
      yield* Effect.serviceOption(AuditLogPort),
      () => constructedAuditLog,
    );
    if (Option.isNone(sql) || Option.isNone(auditLog)) {
      return yield* new FactoryIntakeError({
        reason: "store",
        message: "Intake storage or the audit log is unavailable. Nothing was changed.",
      });
    }
    const db = sql.value;
    return yield* db
      .withTransaction(
        Effect.gen(function* () {
          const [row] = yield* db<{ kind: string | null }>`
            SELECT ticket_kind AS kind FROM factory_work_items
            WHERE project_id=${input.projectId} AND work_item_id=${input.workItemId}`;
          if (!row) {
            return yield* new FactoryIntakeError({
              reason: "not_found",
              message: `Work item "${input.workItemId}" not found.`,
            });
          }
          if (row.kind === input.kind) return { workItemId: input.workItemId, kind: input.kind };
          const nowMs = yield* Clock.currentTimeMillis;
          yield* db`
            UPDATE factory_work_items SET ticket_kind=${input.kind}, updated_at_ms=${nowMs}
            WHERE project_id=${input.projectId} AND work_item_id=${input.workItemId}`;
          yield* auditLog.value.append({
            actorId: principal?.actorId ?? SteeringAuthorId.make(session.subject),
            projectId: input.projectId,
            category: "command",
            entityId: input.workItemId,
            summary:
              input.kind === "bug"
                ? `Marked work item ${input.workItemId} as a bug.`
                : input.kind === "not_bug"
                  ? `Marked work item ${input.workItemId} as not a bug.`
                  : `Left work item ${input.workItemId} to the automatic bug rules.`,
            payloadSha256: sha256Hex(
              [input.workItemId, row.kind ?? "", input.kind ?? ""].join("\n"),
            ),
            createdAtMs: nowMs,
          });
          if (Option.isSome(coordinator))
            yield* coordinator.value.notifyProjectChange(input.projectId);
          return { workItemId: input.workItemId, kind: input.kind };
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          error._tag === "FactoryIntakeError"
            ? error
            : new FactoryIntakeError({
                reason: "store",
                message: "Could not change the work item. Nothing was changed.",
              }),
        ),
      );
  });

  return IntakeRpc.of({
    listWorkItems,
    getWorkItem,
    submitManualPush,
    listCursors,
    triggerPollNow,
    restartWorkItem,
    setWorkItemKind,
  });
});

export const layer: Layer.Layer<
  IntakeRpc,
  never,
  IntakeStorePort | ManualPmPushService | IntakePollerScheduler
> = Layer.effect(IntakeRpc, make);

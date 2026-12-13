// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random UUIDs for in-process workflow run IDs.
import * as NodeCrypto from "node:crypto";

import {
  chatReleaseProblem,
  FactoryRequestId,
  FactoryRunId,
  TrimmedNonEmptyString,
  WorkflowDefId,
  type ProjectId,
  type PublishedWorkflowRecord,
  type PluginManifest,
  type WorkflowCompositionNodeStatus,
} from "@t3tools/contracts";
import type { IntakeSdkPluginManifest } from "@t3tools/factory-intake-sdk";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { canonicalizeJsonValue, sha256Hex } from "../authoring/registry/CanonicalSerializer.ts";
import { PluginHostPort } from "../b2/ports/PluginHostPort.ts";
import { LeasePort } from "../c1/ports/LeasePort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { SchedulerPort } from "../c1/ports/SchedulerPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { LOCAL_COORDINATOR_PAUSED } from "../execution/LocalCoordinatorWorker.ts";
import { resolveServerProjectWorkspaceBinding } from "../execution/ProjectWorkspaceBinding.ts";
import { restartWorkspaceBinding } from "../execution/WorktreeSessionCoordinator.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import * as FleetScheduler from "../fleet/scheduler/FleetScheduler.ts";
import * as IntakeOutboxWorker from "../intake/core/IntakeOutboxWorker.ts";
import * as IntakePluginRegistry from "../intake/core/IntakePluginRegistry.ts";
import * as IntakePollerScheduler from "../intake/core/IntakePollerScheduler.ts";
import * as IntakeRpc from "../intake/core/IntakeRpc.ts";
import * as IntakeStore from "../intake/core/IntakeStore.ts";
import {
  checkoutUnavailable,
  repositoryChanged,
  repositoryDigest,
  repositoryReady,
} from "../intake/core/RepositorySetup.ts";
import * as ManualPmPushPlugin from "../intake/manual/ManualPmPushPlugin.ts";
import * as PayloadRedactor from "../intake/redaction/PayloadRedactor.ts";
import * as SignatureVerifier from "../intake/webhooks/SignatureVerifier.ts";
import * as WebhookHttpHandler from "../intake/webhooks/WebhookHttpHandler.ts";
import { VerifiedDeliveryObservers } from "../intake/webhooks/VerifiedDeliveryObservers.ts";
import * as ErrorWatchBlame from "../errorwatch/ErrorWatchBlame.ts";
import * as ErrorWatchFollowUp from "../errorwatch/ErrorWatchFollowUp.ts";
import { makeErrorWatchObserver } from "../errorwatch/ErrorWatchObserver.ts";
import * as ErrorWatchProposals from "../errorwatch/ErrorWatchProposals.ts";
import * as ErrorWatchRecorder from "../errorwatch/ErrorWatchRecorder.ts";
import { notificationManifest, dispatchNext } from "../notifications/WorkflowNotifications.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import { BugsnagIntakePlugin } from "../plugins/intake/bugsnag/BugsnagPlugin.ts";
import { SentryIntakePlugin } from "../plugins/intake/sentry/SentryPlugin.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as ReplaySafeEffect from "../workflows/ReplaySafeEffect.ts";
import * as WorkflowCompositionService from "../workflows/WorkflowCompositionService.ts";
import * as C2Gateways from "./ports/C2Gateways.ts";
import { canExecuteChatRequest } from "./ChatExecutionAccess.ts";
import type { IntakePluginAdapter } from "./ports/IntakePluginRegistryPort.ts";
import {
  WorkflowExecutionBridge,
  WorkflowStarterError,
  WorkflowStarterPort,
  type InvokeChildWorkflowInput,
  type WorkflowRunStatusRecord,
} from "./ports/WorkflowStarterPort.ts";

export interface InProcessChildWorkflowHandler {
  readonly version: number;
  readonly execute: (
    input: InvokeChildWorkflowInput,
  ) => Schema.Json | Effect.Effect<Schema.Json, WorkflowStarterError>;
}

export interface InProcessWorkflowStarterOptions {
  /** Optional clock override for deterministic tests; defaults to `Clock.currentTimeMillis`. */
  readonly now?: () => number;
  /** Optional version-pinned child workflow handlers for synchronous `Call` execution. */
  readonly childHandlers?: ReadonlyMap<string, ReadonlyMap<number, InProcessChildWorkflowHandler>>;
}

export interface C2BackgroundWorkersOptions {
  /** Whether scoped background outbox drain and poller fibers run automatically (default: true). */
  readonly enabled?: boolean;
  /** Interval between automatic outbox drains in ms (default: 1_000). */
  readonly outboxIntervalMs?: number;
  /** Interval between automatic enabled-plugin polls in ms (default: 30_000). */
  readonly pollIntervalMs?: number;
}

export interface C2RuntimeOptions {
  readonly intakeStore?: IntakeStore.IntakeStoreOptions;
  readonly manualPmPush?: ManualPmPushPlugin.ManualPmPushOptions;
  readonly intakePoller?: IntakePollerScheduler.IntakePollerSchedulerOptions;
  readonly intakeOutbox?: IntakeOutboxWorker.IntakeOutboxWorkerOptions;
  readonly webhookHandler?: WebhookHttpHandler.WebhookHttpHandlerOptions;
  /** Additional intake adapters registered alongside Manual PM Push, Bugsnag, and Sentry. */
  readonly extraAdapters?: ReadonlyArray<IntakePluginAdapter>;
  /** Override built-in adapters when tests want custom Bugsnag/Sentry instances (e.g. mock fetch). */
  readonly initialAdapters?: ReadonlyArray<IntakePluginAdapter>;
  readonly inProcessWorkflowStarter?: InProcessWorkflowStarterOptions;
  readonly workflowStarter?: Layer.Layer<WorkflowStarterPort>;
  readonly sendTimeoutMs?: number;
  readonly backgroundWorkers?: C2BackgroundWorkersOptions;
}

const toContractManifest = (manifest: IntakeSdkPluginManifest): PluginManifest => ({
  name: TrimmedNonEmptyString.make(manifest.name.trim()),
  version: TrimmedNonEmptyString.make(manifest.version.trim()),
  kind: "intake",
  capabilities: manifest.capabilities.map((cap) => TrimmedNonEmptyString.make(cap.trim())),
  secretNames: manifest.secretNames.map((secret) => TrimmedNonEmptyString.make(secret.trim())),
  configSchema: manifest.configSchema as Readonly<Record<string, Schema.Json>>,
});

const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const decodeJsonString = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
const encodeAdmission = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
// Root starts use the intake flag. A Call is scoped to its parent step instead.
const admissionDigest = (source: boolean | string, version: number, input: Schema.Json) =>
  sha256Hex(encodeAdmission([source, version, canonicalizeJsonValue(input)]));

interface StarterRunRow {
  readonly run_id: string;
  readonly workflow_name: string;
  readonly version: number;
  readonly idempotency_key: string;
  readonly project_id: string | null;
  readonly parent_run_id: string | null;
  readonly admission_digest: string | null;
  readonly status: WorkflowCompositionNodeStatus;
  readonly output_json: string | null;
  readonly error_message: string | null;
  readonly started_at_ms: number;
  readonly ended_at_ms: number | null;
}

const runRecordOfRow = (row: StarterRunRow): WorkflowRunStatusRecord => ({
  runId: FactoryRunId.make(row.run_id),
  workflowName: row.workflow_name,
  version: row.version,
  status: row.status,
  startedAtMs: row.started_at_ms,
  endedAtMs: row.ended_at_ms,
  ...(row.output_json === null ? {} : { output: decodeJsonString(row.output_json) }),
  ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
});

/** Recheck the original admission at dispatch, including after a process restart. */
const checkQueuedChatAccess = Effect.fn("Factory.checkQueuedChatAccess")(function* ({
  sql,
  starterRoles,
  projectId,
  workflowName,
  published,
  getVersion,
  pmActorId,
  pmThreadId,
  payloadObj,
}: {
  readonly sql: SqlClient.SqlClient;
  readonly starterRoles: Option.Option<ProjectRolePort["Service"]>;
  readonly projectId: ProjectId;
  readonly workflowName: string;
  readonly published: PublishedWorkflowRecord;
  readonly getVersion: Parameters<typeof ManualPmPushPlugin.requiresCandidateVerification>[1];
  readonly pmActorId: string;
  readonly pmThreadId: string;
  readonly payloadObj: Record<string, unknown>;
}) {
  const selected = payloadObj.selectedWorkflowSha !== undefined;
  if (
    (selected ? payloadObj.selectedWorkflowSha : payloadObj.defaultWorkflowSha) !==
      published.canonicalSha256 ||
    (selected ? payloadObj.selectedWorkflowVersion : payloadObj.defaultWorkflowVersion) !==
      published.definition.version ||
    published.definition.projectId !== projectId ||
    published.definition.workflowId !== workflowName
  ) {
    return yield* new WorkflowStarterError({
      reason: "invalid_input",
      message: selected
        ? "The selected workflow changed. Review and submit again."
        : "The default workflow changed or was not pinned. Review and submit again.",
    });
  }
  // A build queued before selection refused this version, or reopened since, must not start.
  // A workflow with no builder makes no candidate and opens no PR.
  const unshippable = chatReleaseProblem(published.definition);
  if (
    unshippable &&
    (yield* ManualPmPushPlugin.requiresCandidateVerification(published, getVersion).pipe(
      Effect.mapError(({ message }) => new WorkflowStarterError({ reason: "engine", message })),
    ))
  ) {
    return yield* new WorkflowStarterError({
      reason: "invalid_input",
      message: `${published.definition.name} cannot ship from a PM chat because ${unshippable}. Ask a project owner to publish a version whose "review" step has a "release" gate for a gate approver or the owner, then submit the build again.`,
    });
  }
  // Session ownership alone outlives revocation, thread deletion and project moves.
  // A replay must satisfy the live intake policy before changing the correlation.
  const denied = new WorkflowStarterError({
    reason: "invalid_input",
    message:
      "The originating chat or its author's project access changed. Review and submit again.",
  });
  if (Option.isNone(starterRoles))
    return yield* new WorkflowStarterError({
      reason: "engine",
      message: "Project access cannot be checked.",
    });
  const checkFailure = () =>
    new WorkflowStarterError({
      reason: "engine",
      message: "Could not verify current project access.",
    });
  const allowed = yield* canExecuteChatRequest(sql, starterRoles.value, {
    projectId,
    pmThreadId,
    pmActorId,
    selected,
  }).pipe(Effect.mapError(checkFailure));
  if (!allowed) return yield* denied;
});

/**
 * Live durable SQLite-backed `WorkflowStarterPort` adapter used when `runtimeLayer.ts` does not
 * supply an external workflow engine adapter. Enforces durable `(workflowName, idempotencyKey)`
 * start deduplication across process restarts (A-3 / C2-3 / S2-12) and exact `(workflowName, version)`
 * child handler registration (refusing unregistered children with `not_found`).
 */
export const makeInProcessWorkflowStarterLayer = (
  options: InProcessWorkflowStarterOptions = {},
): Layer.Layer<WorkflowStarterPort, never, SqlClient.SqlClient> =>
  Layer.effect(
    WorkflowStarterPort,
    Effect.gen(function* () {
      const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
      const bridgeOpt = yield* Effect.serviceOption(WorkflowExecutionBridge);
      const executionLedgerOpt = yield* Effect.serviceOption(ExecutionLedgerStore);
      const starterRoles = yield* Effect.serviceOption(ProjectRolePort);
      const runsById = new Map<FactoryRunId, WorkflowRunStatusRecord>();
      const runIdByWorkflowAndKey = new Map<string, FactoryRunId>();
      const childHandlers = new Map<string, Map<number, InProcessChildWorkflowHandler>>();
      const activeChildFibers = new Map<FactoryRunId, Fiber.Fiber<unknown, unknown>>();

      if (options.childHandlers !== undefined) {
        for (const [name, versions] of options.childHandlers.entries()) {
          childHandlers.set(name, new Map(versions));
        }
      }

      const currentTimeMs = (): Effect.Effect<number> =>
        options.now !== undefined
          ? Effect.sync(() => Math.trunc(options.now!()))
          : Clock.currentTimeMillis;

      const storageError = () =>
        new WorkflowStarterError({
          reason: "engine",
          message:
            "Workflow admission storage is unavailable. Check database migrations before retrying.",
        });
      const hasDurableTable = Effect.fn("C2InProcessWorkflowStarter.hasDurableTable")(function* () {
        const rows = Option.isNone(sqlOpt)
          ? []
          : yield* sqlOpt.value`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name = 'factory_workflow_starter_runs'
        `.pipe(Effect.mapError(storageError));
        if (!rows.length && Option.isSome(bridgeOpt)) return yield* storageError();
        return rows.length > 0;
      });

      const mapInterpretedStatus = (status: string): WorkflowCompositionNodeStatus => {
        switch (status) {
          case "completed":
            return "completed";
          case "cancelled":
            return "cancelled";
          case "failed":
          case "budget_exceeded":
            return "failed";
          default:
            return "running";
        }
      };

      const executeProductionStart = Effect.fn("C2InProcessWorkflowStarter.executeProductionStart")(
        function* (input: {
          readonly runId: FactoryRunId;
          readonly workflowName: string;
          readonly requestedVersion: number;
          readonly fromIntake: boolean;
          readonly detached: boolean;
          readonly retry: boolean;
          readonly idempotencyKey: string;
          readonly payload: Schema.Json;
          readonly projectId: import("@t3tools/contracts").ProjectId | undefined;
          readonly startedAtMs: number;
          readonly durable: boolean;
        }) {
          const delegate = Option.isSome(bridgeOpt) ? bridgeOpt.value.getDelegate() : null;
          const payloadObj =
            input.payload !== null &&
            typeof input.payload === "object" &&
            !Array.isArray(input.payload)
              ? (input.payload as Record<string, unknown>)
              : null;
          const optionalNonEmptyString = (key: string): string | undefined => {
            const val = payloadObj?.[key];
            return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
          };
          const pmThreadId = optionalNonEmptyString("pmThreadId");
          const chatAdmission =
            payloadObj !== null &&
            ("pmThreadId" in payloadObj ||
              "selectedWorkflowSha" in payloadObj ||
              "defaultWorkflowSha" in payloadObj ||
              "selectedWorkflowVersion" in payloadObj ||
              "defaultWorkflowVersion" in payloadObj ||
              (payloadObj.source === "manual" &&
                ("requestId" in payloadObj || Option.isSome(bridgeOpt))));
          if (chatAdmission && (!pmThreadId || !input.projectId)) {
            return yield* new WorkflowStarterError({
              reason: "invalid_input",
              message: "The queued build has no originating project chat. Review and submit again.",
            });
          }
          const liveIntake =
            Option.isSome(bridgeOpt) &&
            (input.fromIntake || input.workflowName === "factory.intake.triage");
          if ((chatAdmission || liveIntake) && delegate === null) {
            return yield* new WorkflowStarterError({
              reason: "engine",
              message: "The workflow service is unavailable. Restore it before retrying admission.",
            });
          }
          if (delegate !== null && input.projectId !== undefined) {
            const publishedOpt = yield* delegate
              .resolveEffectiveVersion(input.projectId, WorkflowDefId.make(input.workflowName))
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(publishedOpt)) {
              const published = publishedOpt.value;
              let workflowVersion = published.definition.version;
              if (
                input.detached &&
                (published.definition.projectId !== input.projectId ||
                  published.definition.workflowId !== input.workflowName ||
                  published.definition.version !== input.requestedVersion)
              ) {
                return yield* new WorkflowStarterError({
                  reason: "version_mismatch",
                  message: "Detached workflow did not honor the requested version.",
                });
              }
              // Send Task forwards the parent's input. Its request ID remains workflow
              // data, never permission to replace the parent's execution correlation.
              const rawRequestId = input.detached
                ? input.runId
                : (optionalNonEmptyString("requestId") ??
                  optionalNonEmptyString("factoryRequestId") ??
                  input.runId);
              const preAllocatedInterpretedRunId = FactoryRunId.make(`interp-run-${input.runId}`);
              const pmActorId = optionalNonEmptyString("pmActorId");
              let workflowInput = input.payload;
              if (
                pmThreadId !== undefined &&
                (Option.isNone(executionLedgerOpt) || Option.isNone(sqlOpt))
              ) {
                return yield* new WorkflowStarterError({
                  reason: "engine",
                  message:
                    "Cannot verify the queued chat specification without the execution ledger.",
                });
              }

              // Workflow input is untrusted, including for projects with no server binding.
              // Only server configuration and the project registry can grant filesystem access.
              let boundCorrelationId: string | null = null;
              if (Option.isSome(executionLedgerOpt)) {
                const existingCorrOpt = yield* executionLedgerOpt.value
                  .getCorrelationByRequest(rawRequestId)
                  .pipe(
                    Effect.mapError(
                      (err) =>
                        new WorkflowStarterError({
                          reason: "engine",
                          message: `Failed reading execution correlation for request ${rawRequestId}: ${err.message}`,
                        }),
                    ),
                  );
                const serverBinding = yield* resolveServerProjectWorkspaceBinding(
                  input.projectId,
                  sqlOpt,
                );
                const { repo, repoPath, worktreeRoot, baseBranch } = serverBinding ?? {};

                // Glue 3 (H-6 & H-7): Hydrate existing ideation session metadata for `rawRequestId`
                // so correlations created after ideation immediately carry specId, criteriaHash,
                // intentRevision, and sticky YOLO/YEET provenance.
                let ideationMeta: {
                  readonly sessionId: string;
                  readonly intentRevision: number;
                  readonly criteriaHash: string | null;
                  readonly yoloEnabled: boolean;
                  readonly yeetEnabled: boolean;
                  readonly yoloBuilt: boolean;
                  readonly yeetBuilt: boolean;
                } | null = null;
                if (Option.isSome(sqlOpt)) {
                  const hasIdeationTable = yield* sqlOpt.value<{ readonly name: string }>`
                    SELECT name FROM sqlite_master
                    WHERE type = 'table' AND name = 'factory_ideation_sessions'
                  `.pipe(
                    Effect.map((rows) => rows.length > 0),
                    Effect.mapError(
                      () =>
                        new WorkflowStarterError({
                          reason: "engine",
                          message: "Could not check specification storage.",
                        }),
                    ),
                  );
                  if (!hasIdeationTable && pmThreadId)
                    return yield* new WorkflowStarterError({
                      reason: "engine",
                      message: "Specification storage is not ready.",
                    });
                  if (hasIdeationTable) {
                    const ideationRows = yield* sqlOpt.value<{
                      readonly session_id: string;
                      readonly project_id: string;
                      readonly intent_revision: number;
                      readonly frozen_criteria_sha256: string | null;
                      readonly frozen_criteria_json: string | null;
                      readonly stage: string;
                      readonly yolo_enabled: number;
                      readonly yeet_enabled: number;
                      readonly yolo_built: number;
                      readonly yeet_built: number;
                    }>`
                      SELECT session_id, project_id, intent_revision, frozen_criteria_sha256, frozen_criteria_json, stage,
                             yolo_enabled, yeet_enabled, yolo_built, yeet_built
                      FROM factory_ideation_sessions
                      WHERE request_id = ${rawRequestId}
                      LIMIT 1
                    `.pipe(
                      Effect.mapError(
                        () =>
                          new WorkflowStarterError({
                            reason: "engine",
                            message: "Could not read specification storage.",
                          }),
                      ),
                    );
                    const row = ideationRows[0];
                    if (row !== undefined && row.project_id === input.projectId) {
                      if (
                        pmThreadId !== undefined &&
                        (row.stage !== "ready_for_build" ||
                          !row.frozen_criteria_sha256 ||
                          !row.frozen_criteria_json)
                      ) {
                        return yield* new WorkflowStarterError({
                          reason: "invalid_input",
                          message: "Approve the current specification before starting the build.",
                        });
                      }
                      if (row.frozen_criteria_json && payloadObj) {
                        workflowInput = {
                          ...payloadObj,
                          acceptedCriteria: decodeJsonString(row.frozen_criteria_json),
                          intentRevision: row.intent_revision,
                        };
                      }
                      ideationMeta = {
                        sessionId: row.session_id,
                        intentRevision: row.intent_revision,
                        criteriaHash: row.frozen_criteria_sha256,
                        yoloEnabled: row.yolo_enabled === 1,
                        yeetEnabled: row.yeet_enabled === 1,
                        yoloBuilt: row.yolo_built === 1,
                        yeetBuilt: row.yeet_built === 1,
                      };
                    }
                  }
                }

                if (
                  pmThreadId !== undefined &&
                  (pmThreadId !== rawRequestId || !pmActorId || !ideationMeta)
                ) {
                  return yield* new WorkflowStarterError({
                    reason: "invalid_input",
                    message:
                      "Start ideation and approve the specification in the originating chat first.",
                  });
                }
                if (pmThreadId && pmActorId && Option.isSome(sqlOpt)) {
                  const targets: readonly unknown[] = Array.isArray(payloadObj?.targetPlatforms)
                    ? payloadObj.targetPlatforms
                    : [];
                  const approved = yield* ManualPmPushPlugin.readManualApproval(
                    sqlOpt.value,
                    input.projectId,
                    pmThreadId,
                    pmActorId,
                    targets,
                  ).pipe(
                    Effect.mapError(
                      (error) =>
                        new WorkflowStarterError({
                          reason: error.reason === "store" ? "engine" : "invalid_input",
                          message: error.message,
                        }),
                    ),
                  );
                  if (
                    approved.specId !== payloadObj?.specId ||
                    approved.criteriaHash !== payloadObj.criteriaHash ||
                    approved.intentRevision !== payloadObj.intentRevision ||
                    approved.criteriaHash !== ideationMeta?.criteriaHash ||
                    approved.intentRevision !== ideationMeta.intentRevision ||
                    (Option.isSome(existingCorrOpt) &&
                      existingCorrOpt.value.intentRevision > approved.intentRevision)
                  ) {
                    return yield* new WorkflowStarterError({
                      reason: "invalid_input",
                      message:
                        "The queued specification has changed. Submit a new build for the approved revision.",
                    });
                  }
                  yield* checkQueuedChatAccess({
                    sql: sqlOpt.value,
                    starterRoles,
                    projectId: input.projectId,
                    workflowName: input.workflowName,
                    published,
                    getVersion: delegate.getVersion,
                    pmActorId,
                    pmThreadId,
                    payloadObj,
                  });
                  // Older receipts may predate the setup hints. The pinned workflow is authoritative.
                  const candidate = yield* ManualPmPushPlugin.requiresCandidateVerification(
                    published,
                    delegate.getVersion,
                  ).pipe(
                    Effect.mapError(
                      ({ message }) => new WorkflowStarterError({ reason: "engine", message }),
                    ),
                  );
                  const webBuild = candidate && targets.includes("web");
                  if (candidate)
                    yield* ManualPmPushPlugin.requireMobileVerifiers(
                      input.projectId,
                      targets,
                      sqlOpt,
                    ).pipe(
                      Effect.mapError(
                        ({ message }) => new WorkflowStarterError({ reason: "engine", message }),
                      ),
                    );
                  if (webBuild)
                    yield* ManualPmPushPlugin.requireWebVerifier(input.projectId, sqlOpt).pipe(
                      Effect.mapError(
                        ({ message }) => new WorkflowStarterError({ reason: "engine", message }),
                      ),
                    );
                  if (
                    payloadObj.repositoryDigest !== undefined &&
                    payloadObj.repositoryDigest !== repositoryDigest(serverBinding)
                  )
                    return yield* new WorkflowStarterError({
                      reason: "engine",
                      message: repositoryChanged,
                    });
                  if (webBuild && !(yield* repositoryReady(serverBinding)))
                    return yield* new WorkflowStarterError({
                      reason: "engine",
                      message: checkoutUnavailable,
                    });
                }
                const superseded = () =>
                  new WorkflowStarterError({
                    reason: "invalid_input",
                    message:
                      "This request has a newer revision. Refresh the request before retrying.",
                  });
                const sameRun =
                  Option.isSome(existingCorrOpt) &&
                  existingCorrOpt.value.outerRunId === input.runId &&
                  existingCorrOpt.value.interpretedRunId === preAllocatedInterpretedRunId;
                // Cancellation, a correction or a drain can win during project and pin lookup.
                const bindPending = <A>(write: Effect.Effect<A, WorkflowStarterError>) => {
                  if (!input.durable || Option.isNone(sqlOpt)) return write;
                  const sql = sqlOpt.value;
                  return sql
                    .withTransaction(
                      Effect.gen(function* () {
                        const [starter] = yield* sql<
                          Pick<StarterRunRow, "status" | "error_message">
                        >`
                      SELECT status, error_message FROM factory_workflow_starter_runs
                      WHERE run_id=${input.runId}
                    `;
                        if (starter?.status === "cancelled") {
                          return yield* new WorkflowStarterError({
                            reason: "cancelled",
                            message: starter.error_message ?? starter.status,
                          });
                        }
                        if (starter?.status !== "pending") {
                          return yield* new WorkflowStarterError({
                            reason: "engine",
                            message: "Failed to acknowledge admitted run.",
                          });
                        }
                        if (Option.isSome(existingCorrOpt)) {
                          const prior = existingCorrOpt.value;
                          const [current] = yield* sql`
                            SELECT 1 FROM factory_execution_correlations
                            WHERE correlation_id=${prior.correlationId} AND project_id=${prior.projectId}
                              AND request_id=${prior.requestId} AND outer_run_id IS ${prior.outerRunId}
                              AND interpreted_run_id IS ${prior.interpretedRunId}
                              AND intent_revision=${prior.intentRevision} AND status=${prior.status}
                              AND pm_actor_id IS ${prior.pmActorId} AND pm_thread_id IS ${prior.pmThreadId}
                              AND spec_id IS ${prior.specId} AND criteria_hash IS ${prior.criteriaHash}
                          `;
                          // Progress by the same run may race this read. Re-evaluate
                          // the new snapshot on retry before permanently rejecting it.
                          if (!current) {
                            return yield* new WorkflowStarterError({
                              reason: "engine",
                              message: "Failed to acknowledge admitted run.",
                            });
                          }
                        }
                        if (input.fromIntake && !sameRun) {
                          const mode = yield* FactoryDrainControl.readInstalledControlMode(sql);
                          if (mode !== "open") {
                            return yield* new WorkflowStarterError({
                              reason: "engine",
                              message:
                                mode === "freeze"
                                  ? FactoryDrainControl.FACTORY_FROZEN
                                  : "Factory draining. Existing requests can continue. New requests cannot start.",
                            });
                          }
                        }
                        return yield* write;
                      }),
                    )
                    .pipe(
                      Effect.mapError((cause) =>
                        cause._tag === "WorkflowStarterError"
                          ? cause
                          : new WorkflowStarterError({
                              reason: "engine",
                              message:
                                "Workflow admission storage is unavailable. Check database migrations before retrying.",
                            }),
                      ),
                    );
                };
                if (Option.isSome(existingCorrOpt)) {
                  const existing = existingCorrOpt.value;
                  if (existing.projectId !== input.projectId) {
                    return yield* new WorkflowStarterError({
                      reason: "invalid_input",
                      message: `Request "${rawRequestId}" is already bound to project "${existing.projectId}" and cannot be reused by project "${input.projectId}".`,
                    });
                  }
                  if (
                    (existing.repoPath !== null && existing.repoPath !== repoPath) ||
                    (existing.worktreeRoot !== null && existing.worktreeRoot !== worktreeRoot) ||
                    (existing.repo !== null && existing.repo !== repo) ||
                    (existing.baseBranch !== null && existing.baseBranch !== baseBranch)
                  ) {
                    return yield* new WorkflowStarterError({
                      reason: "invalid_input",
                      message:
                        "Saved request no longer matches the project workspace. Start a new request.",
                    });
                  }
                  // A publication can change while a completed run is waiting for
                  // its starter receipt. Only the same interpreter pin can resume it.
                  let workflowDigest = published.canonicalSha256;
                  if (
                    (input.retry && !sameRun) ||
                    (sameRun &&
                      (existing.workflowVersion !== workflowVersion ||
                        existing.workflowDigest !== workflowDigest))
                  ) {
                    const pin = Option.getOrUndefined(
                      yield* delegate
                        .getRunNodePin(preAllocatedInterpretedRunId)
                        .pipe(Effect.mapError(storageError)),
                    );
                    if (!sameRun && pin) return yield* bindPending(Effect.fail(superseded()));
                    if (
                      sameRun &&
                      (chatAdmission ||
                        input.detached ||
                        !pin ||
                        pin.runId !== preAllocatedInterpretedRunId ||
                        pin.projectId !== input.projectId ||
                        pin.workflowId !== published.definition.workflowId ||
                        pin.version !== existing.workflowVersion ||
                        pin.canonicalSha256 !== existing.workflowDigest)
                    ) {
                      return yield* new WorkflowStarterError({
                        reason: "invalid_input",
                        message: "The selected workflow changed. Review and submit again.",
                      });
                    }
                    if (pin) {
                      workflowVersion = pin.version;
                      workflowDigest = pin.canonicalSha256;
                    }
                  }
                  // Settle cancels a run; reopen starts it again on a fresh workspace, since
                  // cleanup may already have removed the cancelled one.
                  const restartAfterFailure =
                    !sameRun && (existing.status === "failed" || existing.status === "cancelled");
                  if (restartAfterFailure && existing.prNumber !== null)
                    return yield* new WorkflowStarterError({
                      reason: "invalid_input",
                      message: "This request has a pull request. Resolve it before starting again.",
                    });
                  const updatedCorr = yield* executionLedgerOpt.value
                    .updateCorrelation(existing.correlationId, {
                      ...(restartAfterFailure
                        ? restartWorkspaceBinding(existing.correlationId, input.runId)
                        : {}),
                      outerRunId: input.runId,
                      ...(pmThreadId !== undefined ? { pmThreadId } : {}),
                      ...(pmActorId !== undefined ? { pmActorId } : {}),
                      interpretedRunId: preAllocatedInterpretedRunId,
                      workflowId: published.definition.workflowId,
                      workflowVersion,
                      workflowDigest,
                      // Write-once repo binding on existing correlations (H-4 residual).
                      ...(existing.repo === null && repo !== undefined ? { repo } : {}),
                      ...(existing.repoPath === null && repoPath !== undefined ? { repoPath } : {}),
                      ...(existing.worktreeRoot === null && worktreeRoot !== undefined
                        ? { worktreeRoot }
                        : {}),
                      ...(existing.baseBranch === null && baseBranch !== undefined
                        ? { baseBranch }
                        : {}),
                      ...(ideationMeta !== null
                        ? {
                            specId: existing.specId ?? ideationMeta.sessionId,
                            criteriaHash: ideationMeta.criteriaHash ?? existing.criteriaHash,
                            intentRevision: Math.max(
                              existing.intentRevision,
                              ideationMeta.intentRevision,
                            ),
                          }
                        : {}),
                      status: sameRun ? existing.status : "running",
                    })
                    .pipe(
                      Effect.mapError(
                        (err) =>
                          new WorkflowStarterError({
                            reason: "engine",
                            message: `Failed pre-run correlation update for request ${rawRequestId}: ${err.message}`,
                          }),
                      ),
                      bindPending,
                    );
                  boundCorrelationId = updatedCorr.correlationId;
                } else {
                  const createdCorr = yield* executionLedgerOpt.value
                    .createCorrelation({
                      projectId: input.projectId,
                      requestId: rawRequestId,
                      outerRunId: input.runId,
                      ...(pmThreadId !== undefined ? { pmThreadId } : {}),
                      ...(pmActorId !== undefined ? { pmActorId } : {}),
                      interpretedRunId: preAllocatedInterpretedRunId,
                      workflowId: published.definition.workflowId,
                      workflowVersion: published.definition.version,
                      workflowDigest: published.canonicalSha256,
                      ...(repo !== undefined ? { repo } : {}),
                      ...(repoPath !== undefined ? { repoPath } : {}),
                      ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
                      ...(baseBranch !== undefined ? { baseBranch } : {}),
                      ...(ideationMeta !== null
                        ? {
                            specId: ideationMeta.sessionId,
                            criteriaHash: ideationMeta.criteriaHash,
                            intentRevision: ideationMeta.intentRevision,
                            yoloEnabled: ideationMeta.yoloEnabled,
                            yeetEnabled: ideationMeta.yeetEnabled,
                            yoloBuilt: ideationMeta.yoloBuilt,
                            yeetBuilt: ideationMeta.yeetBuilt,
                          }
                        : {}),
                      status: "running",
                    })
                    .pipe(
                      Effect.mapError(
                        (err) =>
                          new WorkflowStarterError({
                            reason: "engine",
                            message: `Failed creating pre-run correlation for request ${rawRequestId}: ${err.message}`,
                          }),
                      ),
                      bindPending,
                    );
                  boundCorrelationId = createdCorr.correlationId;
                }
              }

              const interpreted = yield* delegate
                .startInterpretedRun({
                  runId: preAllocatedInterpretedRunId,
                  ...(input.durable ? { starterRunId: input.runId } : {}),
                  requestId: FactoryRequestId.make(rawRequestId),
                  projectId: input.projectId,
                  workflowId: published.definition.workflowId,
                  version: workflowVersion,
                  input: workflowInput,
                  idempotencyKey: input.idempotencyKey,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new WorkflowStarterError({
                        reason: cause.reason === "not_found" ? "not_found" : "engine",
                        message:
                          cause.message === LOCAL_COORDINATOR_PAUSED
                            ? cause.message
                            : `Interpreted workflow ${published.definition.workflowId}@v${workflowVersion} failed to start: ${cause.message}`,
                      }),
                  ),
                );
              const mappedStatus = mapInterpretedStatus(interpreted.status);
              const endedAtMs =
                mappedStatus === "running" || mappedStatus === "pending"
                  ? null
                  : interpreted.updatedAtMs;
              const outputJson: Schema.Json = {
                interpretedRunId: interpreted.runId,
                workflowId: interpreted.pin.workflowId,
                version: interpreted.pin.version,
                status: interpreted.status,
                completedNodeIds: [...interpreted.completedNodeIds],
              };
              const updatedRecord: WorkflowRunStatusRecord = {
                runId: input.runId,
                workflowName: input.workflowName,
                version: interpreted.pin.version,
                status: mappedStatus,
                startedAtMs: input.startedAtMs,
                endedAtMs,
                output: outputJson,
                ...(interpreted.failureReason === null
                  ? {}
                  : { errorMessage: interpreted.failureReason }),
              };
              // Approval can finish before the starter receives its first segment.
              // Claim the pending receipt and sync its correlation in the same transaction.
              const saveReceipt = Effect.gen(function* () {
                if (input.durable && Option.isSome(sqlOpt)) {
                  const rows = yield* sqlOpt.value<{ readonly run_id: string }>`
                    UPDATE factory_workflow_starter_runs
                    SET version = ${interpreted.pin.version},
                        status = ${mappedStatus},
                        output_json = ${encodeJsonString(outputJson)},
                        error_message = ${interpreted.failureReason},
                        ended_at_ms = ${endedAtMs}
                    WHERE run_id = ${input.runId} AND status = 'pending'
                    RETURNING run_id
                  `;
                  if (rows.length === 0) {
                    const [winner] = yield* sqlOpt.value<StarterRunRow>`
                      SELECT * FROM factory_workflow_starter_runs WHERE run_id = ${input.runId}
                    `;
                    return winner && runRecordOfRow(winner);
                  }
                }
                if (Option.isSome(executionLedgerOpt) && boundCorrelationId !== null) {
                  const ledger = executionLedgerOpt.value;
                  const current = yield* ledger.getCorrelationById(boundCorrelationId);
                  if (
                    Option.isSome(current) &&
                    current.value.outerRunId === input.runId &&
                    current.value.interpretedRunId === preAllocatedInterpretedRunId &&
                    current.value.status === "running"
                  ) {
                    yield* ledger.updateCorrelation(boundCorrelationId, {
                      interpretedRunId: interpreted.runId,
                      workflowDigest: interpreted.pin.canonicalSha256,
                      status: interpreted.status,
                    });
                  }
                }
                return updatedRecord;
              });
              const saved = yield* (
                input.durable && Option.isSome(sqlOpt)
                  ? sqlOpt.value.withTransaction(saveReceipt)
                  : saveReceipt
              ).pipe(
                Effect.mapError(
                  () =>
                    new WorkflowStarterError({
                      reason: "engine",
                      message:
                        "Could not save the workflow receipt. Reconcile the existing run before resubmitting.",
                    }),
                ),
              );
              if (!saved) {
                return yield* new WorkflowStarterError({
                  reason: "engine",
                  message: "Failed to acknowledge admitted run.",
                });
              }
              runsById.set(input.runId, saved);
              if (saved.status === "cancelled") {
                return yield* new WorkflowStarterError({
                  reason: "cancelled",
                  message: saved.errorMessage ?? saved.status,
                });
              }

              return { version: saved.version };
            }
          }

          // Standalone composition adapters may only track external runs. A live
          // intake must never acknowledge a durable row as executed work.
          if (liveIntake || (Option.isSome(bridgeOpt) && (chatAdmission || input.detached))) {
            return yield* new WorkflowStarterError({
              reason: "not_found",
              message: `Setup required: publish ${input.workflowName} in this project before starting intake.`,
            });
          }
          return { version: input.requestedVersion };
        },
      );

      const startWorkflow: WorkflowStarterPort["Service"]["startWorkflow"] = Effect.fn(
        "C2InProcessWorkflowStarter.startWorkflow",
      )(function* (input) {
        // A sent task gets its own request id, so it can never match the chat's approved spec.
        // Refused before any receipt, so the parent's retry is refused the same way.
        const inherited = Predicate.isObject(input.input) ? input.input.pmThreadId : undefined;
        if (
          input.parentRunId != null &&
          typeof inherited === "string" &&
          inherited.trim().length > 0
        ) {
          return yield* new WorkflowStarterError({
            reason: "invalid_input",
            message:
              "Sent tasks are not available yet in a request started from a chat, so this task did not start.",
          });
        }
        const version = input.version ?? 1;
        const nowMs = yield* currentTimeMs();
        const candidateRunId =
          input.runId ?? FactoryRunId.make(`c2-run:${NodeCrypto.randomUUID()}`);

        const durable = yield* hasDurableTable();
        if (Option.isSome(sqlOpt) && durable) {
          const sql = sqlOpt.value;
          const digest = admissionDigest(input.fromIntake === true, version, input.input);
          const result = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const inserted = yield* sql<{ readonly run_id: string }>`
                  INSERT INTO factory_workflow_starter_runs (
                    run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
                    status, output_json, error_message, started_at_ms, ended_at_ms, admission_digest
                  ) VALUES (
                    ${candidateRunId}, ${input.workflowName}, ${version}, ${input.idempotencyKey},
                    ${input.projectId ?? null}, ${input.parentRunId ?? null},
                    'pending', NULL, NULL, ${nowMs}, NULL, ${digest}
                  )
                  ON CONFLICT (workflow_name, idempotency_key) DO NOTHING
                  RETURNING run_id
                `;
                if (inserted.length > 0) {
                  return {
                    runId: candidateRunId,
                    deduplicated: false,
                    version,
                    record: {
                      runId: candidateRunId,
                      workflowName: input.workflowName,
                      version,
                      status: "pending" as const,
                      startedAtMs: nowMs,
                      endedAtMs: null,
                    } satisfies WorkflowRunStatusRecord,
                  };
                }
                const [existing] = yield* sql<StarterRunRow>`
                  SELECT run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
                         status, output_json, error_message, started_at_ms, ended_at_ms, admission_digest
                  FROM factory_workflow_starter_runs
                  WHERE workflow_name = ${input.workflowName}
                    AND idempotency_key = ${input.idempotencyKey}
                  LIMIT 1
                `;
                if (!existing || existing.project_id !== (input.projectId ?? null)) {
                  return yield* new WorkflowStarterError({
                    reason: "invalid_input",
                    message: "Workflow admission belongs to another project.",
                  });
                }
                // Older receipts can still be proven from the original intake or
                // detached task even when the server stopped before interpreter pinning.
                let original = existing.admission_digest;
                if (original === null && (input.fromIntake || input.parentRunId != null)) {
                  type Admission = { payload_json: string; workflow_version: number };
                  const [source] = input.fromIntake
                    ? yield* sql<Admission>`
                    SELECT payload_json, workflow_version FROM factory_intake_outbox
                    WHERE idempotency_key=${input.idempotencyKey} AND project_id=${existing.project_id}
                      AND workflow_name=${existing.workflow_name}`
                    : yield* sql<Admission>`
                    SELECT input_json AS payload_json, target_version AS workflow_version
                    FROM factory_workflow_detached_tasks WHERE child_run_id=${existing.run_id}
                      AND project_id=${existing.project_id} AND parent_run_id=${existing.parent_run_id}
                      AND target_workflow_name=${existing.workflow_name}`;
                  if (source)
                    original = admissionDigest(
                      input.fromIntake === true,
                      source.workflow_version,
                      decodeJsonString(source.payload_json),
                    );
                }
                if (
                  original !== digest ||
                  existing.parent_run_id !== (input.parentRunId ?? null) ||
                  (input.runId !== undefined && existing.run_id !== input.runId) ||
                  (input.parentRunId != null && existing.version !== version)
                ) {
                  return yield* new WorkflowStarterError({
                    reason: "invalid_input",
                    message: "The selected workflow changed. Review and submit again.",
                  });
                }
                // A crash can separate the starter's permanent rejection from the outbox
                // acknowledgement. Never treat that rejection as a successful prior run.
                if (
                  existing.status === "failed" &&
                  existing.output_json === null &&
                  existing.error_message !== null &&
                  existing.parent_run_id === null
                ) {
                  return yield* new WorkflowStarterError({
                    reason: "invalid_input",
                    message: existing.error_message,
                  });
                }
                if (existing.status === "cancelled") {
                  return yield* new WorkflowStarterError({
                    reason: "cancelled",
                    message: existing.error_message ?? existing.status,
                  });
                }
                const rec = runRecordOfRow(existing);
                return {
                  runId: rec.runId,
                  deduplicated: true,
                  version: rec.version,
                  record: rec,
                };
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                cause._tag === "WorkflowStarterError"
                  ? cause
                  : new WorkflowStarterError({
                      reason: "engine",
                      message: `Durable startWorkflow failed: ${String(cause)}`,
                    }),
              ),
            );
          runsById.set(result.runId, result.record);
          if (!result.deduplicated || result.record.status === "pending") {
            const started = yield* executeProductionStart({
              runId: result.runId,
              workflowName: input.workflowName,
              requestedVersion: result.version,
              fromIntake: input.fromIntake === true,
              detached: input.parentRunId != null,
              retry: result.deduplicated,
              idempotencyKey: input.idempotencyKey,
              payload: input.input,
              projectId: input.projectId,
              startedAtMs: nowMs,
              durable: true,
            }).pipe(
              Effect.tapError((error) =>
                Effect.gen(function* () {
                  const [updated] = yield* sql`
                    UPDATE factory_workflow_starter_runs SET error_message=${error.message},
                      status=${error.reason === "invalid_input" ? "failed" : "pending"},
                      ended_at_ms=${error.reason === "invalid_input" ? nowMs : null}
                    WHERE run_id=${result.runId} AND status='pending'
                    RETURNING run_id
                  `;
                  if (updated) return;
                  const [stopped] = yield* sql<Pick<StarterRunRow, "error_message">>`
                    SELECT error_message FROM factory_workflow_starter_runs
                    WHERE run_id=${result.runId} AND status='cancelled'
                  `;
                  if (stopped) {
                    return yield* new WorkflowStarterError({
                      reason: "cancelled",
                      message: stopped.error_message ?? "cancelled",
                    });
                  }
                }).pipe(
                  Effect.mapError((cause) =>
                    cause._tag === "WorkflowStarterError"
                      ? cause
                      : new WorkflowStarterError({
                          reason: "engine",
                          message: "Could not record workflow admission failure.",
                        }),
                  ),
                ),
              ),
            );
            yield* sql`UPDATE factory_workflow_starter_runs SET status='running', error_message=NULL
              WHERE run_id=${result.runId} AND status='pending'`.pipe(
              Effect.mapError(
                () =>
                  new WorkflowStarterError({
                    reason: "engine",
                    message: "Failed to acknowledge admitted run.",
                  }),
              ),
            );
            return {
              runId: result.runId,
              deduplicated: result.deduplicated,
              version: started.version,
            };
          }
          return {
            runId: result.runId,
            deduplicated: result.deduplicated,
            version: result.version,
          };
        }

        const dedupKey = encodeJsonString([
          input.projectId ?? null,
          input.workflowName,
          input.idempotencyKey,
        ]);
        const existingId = runIdByWorkflowAndKey.get(dedupKey);
        if (existingId !== undefined) {
          const existing = runsById.get(existingId);
          if (existing !== undefined) {
            return {
              runId: existing.runId,
              deduplicated: true,
              version: existing.version,
            };
          }
        }

        const started = yield* executeProductionStart({
          runId: candidateRunId,
          workflowName: input.workflowName,
          requestedVersion: version,
          fromIntake: input.fromIntake === true,
          detached: input.parentRunId != null,
          retry: false,
          idempotencyKey: input.idempotencyKey,
          payload: input.input,
          projectId: input.projectId,
          startedAtMs: nowMs,
          durable: false,
        });

        runsById.set(candidateRunId, {
          runId: candidateRunId,
          workflowName: input.workflowName,
          version,
          status: "running",
          startedAtMs: nowMs,
          endedAtMs: null,
        });
        runIdByWorkflowAndKey.set(dedupKey, candidateRunId);

        return {
          runId: candidateRunId,
          deduplicated: false,
          version: started.version,
        };
      });

      const invokeChildWorkflow: WorkflowStarterPort["Service"]["invokeChildWorkflow"] = Effect.fn(
        "C2InProcessWorkflowStarter.invokeChildWorkflow",
      )(function* (input) {
        const versions = childHandlers.get(input.child.workflowName);
        const delegate = Option.isSome(bridgeOpt) ? bridgeOpt.value.getDelegate() : null;
        let handler: InProcessChildWorkflowHandler | undefined;
        let effectiveVersion = input.child.version;

        if (versions !== undefined) {
          if (!versions.has(input.child.version)) {
            return yield* new WorkflowStarterError({
              reason: "version_mismatch",
              message: `Workflow "${input.child.workflowName}" has no registered version ${input.child.version}.`,
            });
          }
          handler = versions.get(input.child.version)!;
        } else if (delegate === null) {
          return yield* new WorkflowStarterError({
            reason: "not_found",
            message: `Child workflow "${input.child.workflowName}" is not registered.`,
          });
        } else {
          // R2-S2-03 & R2-S4-09: Resolve published Milestone D child workflow definition via
          // PublishController.resolveEffectiveVersion so workflow canaries and version pins take effect.
          const effectiveOpt = yield* delegate
            .resolveEffectiveVersion(input.projectId, WorkflowDefId.make(input.child.workflowName))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkflowStarterError({
                    reason: cause.reason === "not_found" ? "not_found" : "engine",
                    message: `Failed to resolve child workflow "${input.child.workflowName}": ${cause.message}`,
                  }),
              ),
            );
          if (Option.isNone(effectiveOpt)) {
            return yield* new WorkflowStarterError({
              reason: "not_found",
              message: `Child workflow "${input.child.workflowName}" is not published for project ${input.projectId}.`,
            });
          }
          effectiveVersion = input.child.version;
        }

        const durable = (yield* hasDurableTable()) && Option.isSome(sqlOpt);
        const startedAtMs = yield* currentTimeMs();
        const candidateRunId =
          input.childRunId ?? FactoryRunId.make(`c2-child:${NodeCrypto.randomUUID()}`);

        // Only the owner of the durable claim may invoke the child. A caller that
        // loses the insert can observe the original receipt, never launch a second run.
        if (durable) {
          const sql = sqlOpt.value;
          const digest = admissionDigest(input.parentStepId, effectiveVersion, input.input);
          const inserted = yield* sql`
            INSERT INTO factory_workflow_starter_runs (
              run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
              status, output_json, error_message, started_at_ms, ended_at_ms, admission_digest
            ) VALUES (
              ${candidateRunId}, ${input.child.workflowName}, ${effectiveVersion},
              ${input.idempotencyKey}, ${input.projectId}, ${input.parentRunId},
              'running', NULL, NULL, ${startedAtMs}, NULL, ${digest}
            )
            ON CONFLICT (workflow_name, idempotency_key) DO NOTHING
            RETURNING run_id
          `.pipe(
            Effect.mapError(
              (cause) =>
                new WorkflowStarterError({
                  reason: "engine",
                  message: `Durable child insert failed: ${String(cause)}`,
                }),
            ),
          );
          if (!inserted.length) {
            const [existing] = yield* sql<StarterRunRow>`
              SELECT * FROM factory_workflow_starter_runs
              WHERE workflow_name = ${input.child.workflowName}
                AND idempotency_key = ${input.idempotencyKey}
                AND project_id = ${input.projectId} AND parent_run_id = ${input.parentRunId}
                AND version = ${effectiveVersion}
                AND (${input.childRunId ?? null} IS NULL OR run_id = ${input.childRunId ?? null})
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new WorkflowStarterError({
                    reason: "engine",
                    message: `Durable child lookup failed: ${String(cause)}`,
                  }),
              ),
            );
            let original = existing?.admission_digest;
            if (existing && original === null) {
              const [call] = yield* sql<{ input_json: string }>`
                SELECT input_json FROM factory_workflow_calls
                WHERE idempotency_key=${input.idempotencyKey} AND project_id=${input.projectId}
                  AND parent_run_id=${input.parentRunId} AND parent_step_id=${input.parentStepId}
                  AND child_run_id=${existing.run_id} AND child_workflow_name=${input.child.workflowName}
                  AND child_version=${effectiveVersion}
              `.pipe(Effect.mapError(storageError));
              if (call)
                original = admissionDigest(
                  input.parentStepId,
                  effectiveVersion,
                  decodeJsonString(call.input_json),
                );
            }
            if (!existing || original !== digest)
              return yield* new WorkflowStarterError({
                reason: "invalid_input",
                message: "The selected workflow changed. Review and submit again.",
              });
            if (existing.status !== "completed")
              return yield* new WorkflowStarterError({
                reason:
                  existing.status === "cancelled"
                    ? "cancelled"
                    : existing.status === "timed_out"
                      ? "timeout"
                      : "engine",
                message: `Child call is ${existing.status}. Check the existing run before starting a new attempt.`,
              });
            const rec = runRecordOfRow(existing);
            runsById.set(rec.runId, rec);
            return {
              runId: rec.runId,
              version: rec.version,
              output: rec.output ?? null,
              status: "completed" as const,
            };
          }
        }

        const runId = candidateRunId;
        runsById.set(runId, {
          runId,
          workflowName: input.child.workflowName,
          version: effectiveVersion,
          status: "running",
          startedAtMs,
          endedAtMs: null,
        });

        const childEffect: Effect.Effect<
          { readonly output: Schema.Json; readonly status: WorkflowCompositionNodeStatus },
          WorkflowStarterError
        > =
          handler !== undefined
            ? Effect.suspend(() => {
                const rawResult = handler!.execute({
                  ...input,
                  childRunId: runId,
                });
                const resultEffect: Effect.Effect<Schema.Json, WorkflowStarterError> =
                  Effect.isEffect(rawResult)
                    ? (rawResult as Effect.Effect<Schema.Json, WorkflowStarterError>)
                    : Effect.succeed(rawResult);
                return resultEffect.pipe(
                  Effect.map((output) => ({ output, status: "completed" as const })),
                );
              })
            : delegate!
                .startInterpretedRun({
                  runId: FactoryRunId.make(`interp-run-${runId}`),
                  ...(durable ? { starterRunId: runId } : {}),
                  projectId: input.projectId,
                  workflowId: WorkflowDefId.make(input.child.workflowName),
                  version: effectiveVersion,
                  input: input.input,
                  idempotencyKey: input.idempotencyKey,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new WorkflowStarterError({
                        reason: cause.reason === "not_found" ? "version_mismatch" : "engine",
                        message: `Child workflow "${input.child.workflowName}@v${effectiveVersion}" execution failed: ${cause.message}`,
                      }),
                  ),
                  Effect.map((interpreted) => ({
                    output: {
                      interpretedRunId: interpreted.runId,
                      workflowId: interpreted.pin.workflowId,
                      version: interpreted.pin.version,
                      status: interpreted.status,
                      completedNodeIds: [...interpreted.completedNodeIds],
                    } satisfies Schema.Json,
                    status: mapInterpretedStatus(interpreted.status),
                  })),
                );

        // R2-S2-03 & R2-S2-16: Track child execution fiber so cancelRun interrupts it cleanly
        // and surfaces { status: "cancelled" } which WorkflowCall rejects.
        const fiber = yield* Effect.forkChild(childEffect);
        activeChildFibers.set(runId, fiber);
        const exit = yield* Fiber.await(fiber).pipe(
          Effect.ensuring(Effect.sync(() => activeChildFibers.delete(runId))),
        );

        const failure = Exit.isFailure(exit)
          ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
          : undefined;
        const status: WorkflowCompositionNodeStatus =
          runsById.get(runId)?.status === "cancelled"
            ? "cancelled"
            : Exit.isSuccess(exit)
              ? exit.value.status
              : Cause.hasInterruptsOnly(exit.cause) || failure?.reason === "cancelled"
                ? "cancelled"
                : failure?.reason === "timeout"
                  ? "timed_out"
                  : "failed";
        const endedAtMs =
          status === "running" || status === "pending" ? null : yield* currentTimeMs();
        const output = Exit.isSuccess(exit) && status !== "cancelled" ? exit.value.output : null;
        let saved: WorkflowRunStatusRecord = {
          runId,
          workflowName: input.child.workflowName,
          version: effectiveVersion,
          status,
          startedAtMs,
          endedAtMs,
          output,
          errorMessage: failure?.message ?? null,
        };
        if (durable) {
          const sql = sqlOpt.value;
          const receiptError = new WorkflowStarterError({
            reason: "engine",
            message:
              "Could not save the workflow receipt. Reconcile the existing run before resubmitting.",
          });
          const [updated] = yield* sql<StarterRunRow>`
            UPDATE factory_workflow_starter_runs
            SET status = ${status}, output_json = ${encodeJsonString(output)},
                error_message = ${failure?.message ?? null},
                ended_at_ms = COALESCE(ended_at_ms, ${endedAtMs})
            WHERE run_id = ${runId} AND status IN ('pending', 'running')
            RETURNING *
          `.pipe(Effect.mapError(() => receiptError));
          const winner =
            updated ??
            (yield* sql<StarterRunRow>`
            SELECT * FROM factory_workflow_starter_runs WHERE run_id = ${runId}
          `.pipe(Effect.mapError(() => receiptError)))[0];
          if (!winner) return yield* receiptError;
          saved = runRecordOfRow(winner);
        }
        runsById.set(runId, saved);
        if (Exit.isFailure(exit) && saved.status !== "cancelled")
          return yield* Effect.failCause(exit.cause);
        return {
          runId,
          version: saved.version,
          output: saved.output ?? null,
          status: saved.status,
        };
      });

      const cancelRun: WorkflowStarterPort["Service"]["cancelRun"] = Effect.fn(
        "C2InProcessWorkflowStarter.cancelRun",
      )(function* (runId, reason) {
        const endedAtMs = yield* currentTimeMs();
        const existing = runsById.get(runId);
        const activeFiber = activeChildFibers.get(runId);
        let found = existing !== undefined || activeFiber !== undefined;

        if ((yield* hasDurableTable()) && Option.isSome(sqlOpt)) {
          const sql = sqlOpt.value;
          const saved = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const [changed] = yield* sql<StarterRunRow>`
              UPDATE factory_workflow_starter_runs
              SET status = 'cancelled', error_message = ${reason},
                  ended_at_ms = COALESCE(ended_at_ms, ${endedAtMs})
              WHERE run_id = ${runId} AND status IN ('pending', 'running')
              RETURNING *
            `;
                if (!changed) {
                  const [terminal] = yield* sql<StarterRunRow>`
                SELECT * FROM factory_workflow_starter_runs WHERE run_id = ${runId}
              `;
                  return terminal;
                }
                // Synchronous children have no execution correlation. New IDs are known before
                // the first receipt, while older children recorded their ID in the output.
                if (
                  changed.parent_run_id !== null &&
                  (yield* sql`SELECT 1 FROM sqlite_schema
                  WHERE type='table' AND name='factory_interpreter_runs'`).length > 0
                ) {
                  yield* sql`UPDATE factory_interpreter_runs
                    SET status='cancelled', failure_reason=${reason}, updated_at_ms=${endedAtMs}
                    WHERE run_id=COALESCE(json_extract(${changed.output_json}, '$.interpretedRunId'),${`interp-run-${runId}`})
                      AND project_id=${changed.project_id} AND workflow_id=${changed.workflow_name}
                      AND version=${changed.version} AND status IN ('running','waiting_approval')
                      AND idempotency_key IN (${changed.idempotency_key},
                        'proj-idem'||char(31)||${changed.project_id}||char(31)||${changed.idempotency_key})`;
                }
                if (Option.isSome(executionLedgerOpt) && changed.project_id !== null) {
                  yield* sql`
                UPDATE factory_execution_correlations
                SET status='cancelled', updated_at_ms=${endedAtMs}
                WHERE outer_run_id=${runId} AND project_id=${changed.project_id}
                  AND status IN ('running','waiting_approval')
              `;
                  // A run past the PR it opened keeps the PR and pr_opened for reopen, but still stops.
                  const [binding] = yield* sql<{ interpreted_run_id: string | null }>`
                SELECT interpreted_run_id FROM factory_execution_correlations
                WHERE outer_run_id=${runId} AND project_id=${changed.project_id}
              `;
                  if (binding?.interpreted_run_id) {
                    yield* sql`UPDATE factory_interpreter_runs
                  SET status='cancelled', failure_reason=${reason}, updated_at_ms=${endedAtMs}
                  WHERE run_id=${binding.interpreted_run_id} AND project_id=${changed.project_id}
                    AND status IN ('running','waiting_approval')`;
                    // A settled run's approval must not wake it again.
                    yield* sql`UPDATE factory_approval_wakeups
                  SET status='cancelled', completed_at_ms=${endedAtMs}, last_error=${reason}
                  WHERE interpreted_run_id=${binding.interpreted_run_id}
                    AND status IN ('pending','claimed','failed')`;
                  }
                }
                return changed;
              }),
            )
            .pipe(
              Effect.mapError(
                () =>
                  new WorkflowStarterError({
                    reason: "engine",
                    message:
                      "Workflow admission storage is unavailable. Check database migrations before retrying.",
                  }),
              ),
            );
          found = saved !== undefined;
          if (saved) {
            runsById.set(runId, runRecordOfRow(saved));
          }
        } else if (existing?.status === "running" || existing?.status === "pending") {
          runsById.set(runId, {
            ...existing,
            status: "cancelled",
            endedAtMs,
            errorMessage: reason,
          });
        }
        if (activeFiber !== undefined) yield* Fiber.interrupt(activeFiber).pipe(Effect.ignore);

        if (!found) {
          return yield* new WorkflowStarterError({
            reason: "not_found",
            message: `Workflow run "${runId}" not found.`,
          });
        }
      });

      const getRunStatus: WorkflowStarterPort["Service"]["getRunStatus"] = Effect.fn(
        "C2InProcessWorkflowStarter.getRunStatus",
      )(function* (runId) {
        if ((yield* hasDurableTable()) && Option.isSome(sqlOpt)) {
          const rows = yield* sqlOpt.value<StarterRunRow>`
            SELECT run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
                   status, output_json, error_message, started_at_ms, ended_at_ms, admission_digest
            FROM factory_workflow_starter_runs
            WHERE run_id = ${runId}
            LIMIT 1
          `.pipe(Effect.mapError(storageError));
          if (rows[0] !== undefined) {
            const rec = runRecordOfRow(rows[0]);
            runsById.set(runId, rec);
            return Option.some(rec);
          }
          return Option.none();
        }
        return Option.fromUndefinedOr(runsById.get(runId));
      });

      return WorkflowStarterPort.of({
        startWorkflow,
        invokeChildWorkflow,
        cancelRun,
        getRunStatus,
      });
    }),
  );

const layerRpcGateway = Layer.effect(
  C2Gateways.C2RpcGateway,
  Effect.gen(function* () {
    const intake = yield* IntakeRpc.IntakeRpc;
    const workflows = yield* WorkflowCompositionService.WorkflowCompositionRpc;

    return C2Gateways.C2RpcGateway.of({
      listWorkItems: intake.listWorkItems,
      getWorkItem: intake.getWorkItem,
      submitManualPush: intake.submitManualPush,
      listCursors: intake.listCursors,
      triggerPollNow: intake.triggerPollNow,
      restartWorkItem: intake.restartWorkItem,
      getCompositionTree: workflows.getCompositionTree,
      cancelNode: workflows.cancelNode,
      listPilotWorkflows: workflows.listPilotWorkflows,
    });
  }),
);

/**
 * Consumers of verified webhook deliveries. Error watch records only for bindings that opt in, and
 * its blame pass runs on the follow-up's own fiber after the entrance has answered.
 */
export const layerVerifiedDeliveryObservers: Layer.Layer<
  VerifiedDeliveryObservers,
  never,
  SqlClient.SqlClient
> = Layer.effect(
  VerifiedDeliveryObservers,
  Effect.map(makeErrorWatchObserver, (observer) =>
    VerifiedDeliveryObservers.of({ observers: [observer] }),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ErrorWatchRecorder.layer,
      ErrorWatchFollowUp.layer.pipe(
        Layer.provide(Layer.mergeAll(ErrorWatchBlame.layer, ErrorWatchProposals.proposerLayer)),
      ),
    ),
  ),
);

/**
 * Composes live SQLite-backed Milestone C2 intake and workflow composition services across
 * Builder 1 (transactional intake store, redaction, outbox, manual push, signed webhooks, RPC),
 * Builder 2 (Bugsnag + Sentry intake adapters), and Builder 3 (version-pinned Call, deduplicated
 * budgeted Send Task, C1 slot/lease cleanup, replay-safe B1 OutboundDispatcher integration).
 */
export const layerWith = (options: C2RuntimeOptions = {}) => {
  const builtinAdapters: ReadonlyArray<IntakePluginAdapter> = options.initialAdapters ?? [
    ManualPmPushPlugin.manualPmPushPlugin,
    BugsnagIntakePlugin,
    SentryIntakePlugin,
    ...(options.extraAdapters ?? []),
  ];

  // Reuse ambient B2/C1/B1 services when composed together, or fall back to live SQLite layers.
  const layerPluginHost: Layer.Layer<PluginHostPort, never, SqlClient.SqlClient> = Layer.unwrap(
    Effect.serviceOption(PluginHostPort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(PluginHostPort, opt.value) : PluginRegistry.layer,
      ),
    ),
  );
  const layerProjectRoles: Layer.Layer<ProjectRolePort, never, SqlClient.SqlClient> = Layer.unwrap(
    Effect.serviceOption(ProjectRolePort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(ProjectRolePort, opt.value) : ProjectRoleStore.layer,
      ),
    ),
  );
  const layerDefaultScheduler = FleetScheduler.liveLayer.pipe(
    Layer.provide(Layer.mergeAll(WorkerRegistry.layer, FactoryCoordinator.layer)),
  );
  const layerScheduler: Layer.Layer<SchedulerPort, never, SqlClient.SqlClient> = Layer.unwrap(
    Effect.serviceOption(SchedulerPort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(SchedulerPort, opt.value) : layerDefaultScheduler,
      ),
    ),
  );
  const layerDefaultLeasePort = LeaseStore.layer.pipe(Layer.provide(WorkerRegistry.layer));
  const layerLeasePort: Layer.Layer<LeasePort, never, SqlClient.SqlClient> = Layer.unwrap(
    Effect.serviceOption(LeasePort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(LeasePort, opt.value) : layerDefaultLeasePort,
      ),
    ),
  );

  const layerSteeringCoordinator = SteeringCoordinatorAdapter.layer.pipe(
    Layer.provide(Layer.mergeAll(FactoryCoordinator.layer, SteeringIdentity.layer)),
  );
  const layerDrainControl = FactoryDrainControl.layer.pipe(Layer.provide(layerSteeringCoordinator));
  const layerDefaultOutboundDispatcher = OutboundDispatcher.layerWith({
    sendTimeoutMs: options.sendTimeoutMs ?? OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
  }).pipe(
    Layer.provide(
      OutboundDispatcher.compositeSenderLayer.pipe(
        Layer.provide(OutboundDispatcher.compositeSenderRegistryLayer()),
      ),
    ),
    Layer.provide(layerDrainControl),
    Layer.provide(layerSteeringCoordinator),
  );
  const layerOutboundDispatcher: Layer.Layer<
    OutboundDispatcher.OutboundDispatcher,
    never,
    SqlClient.SqlClient
  > = Layer.unwrap(
    Effect.serviceOption(OutboundDispatcher.OutboundDispatcher).pipe(
      Effect.map((opt) =>
        Option.isSome(opt)
          ? Layer.succeed(OutboundDispatcher.OutboundDispatcher, opt.value)
          : layerDefaultOutboundDispatcher,
      ),
    ),
  );

  const forwardAmbientWorkflowBridge = Layer.unwrap(
    Effect.serviceOption(WorkflowExecutionBridge).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(WorkflowExecutionBridge, opt.value) : Layer.empty,
      ),
    ),
  );
  const forwardAmbientFactoryCoordinator = Layer.unwrap(
    Effect.serviceOption(FactoryCoordinator.FactoryCoordinator).pipe(
      Effect.map((opt) =>
        Option.isSome(opt)
          ? Layer.succeed(FactoryCoordinator.FactoryCoordinator, opt.value)
          : Layer.empty,
      ),
    ),
  );
  const forwardAmbientExecutionLedger = Layer.unwrap(
    Effect.serviceOption(ExecutionLedgerStore).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(ExecutionLedgerStore, opt.value) : Layer.empty,
      ),
    ),
  );

  const fallbackWorkflowStarter: Layer.Layer<WorkflowStarterPort, never, SqlClient.SqlClient> = (
    options.workflowStarter ?? makeInProcessWorkflowStarterLayer(options.inProcessWorkflowStarter)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        forwardAmbientWorkflowBridge,
        forwardAmbientFactoryCoordinator,
        forwardAmbientExecutionLedger,
        layerProjectRoles,
      ),
    ),
  );
  const layerWorkflowStarter: Layer.Layer<WorkflowStarterPort, never, SqlClient.SqlClient> =
    Layer.unwrap(
      Effect.serviceOption(WorkflowStarterPort).pipe(
        Effect.map((opt) =>
          Option.isSome(opt)
            ? Layer.succeed(WorkflowStarterPort, opt.value)
            : fallbackWorkflowStarter,
        ),
      ),
    );

  const layerPayloadRedactor = PayloadRedactor.layer;
  const layerIntakeStore = (
    options.intakeStore === undefined
      ? IntakeStore.layer
      : IntakeStore.layerWith(options.intakeStore)
  ).pipe(Layer.provide(layerProjectRoles));

  // Register built-in adapters into the in-memory SDK registry infallibly, then mirror their
  // manifests into SQLite PluginHostPort (non-fatal if migrations have not run yet).
  const layerIntakeRegistryBase = IntakePluginRegistry.layerWith({
    initialAdapters: builtinAdapters,
  }).pipe(Layer.orDie);

  const layerIntakePluginMirror = Layer.effectDiscard(
    Effect.gen(function* () {
      const host = yield* PluginHostPort;
      for (const adapter of builtinAdapters) {
        yield* host.registerPlugin(toContractManifest(adapter.manifest));
      }
      yield* host.registerPlugin(notificationManifest);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.c2.builtin-intake-plugin-registration-failed", { cause }),
      ),
    ),
  ).pipe(Layer.provide(layerPluginHost));

  const layerIntakeRegistry = Layer.merge(layerIntakeRegistryBase, layerIntakePluginMirror);

  const layerManualPmPush = ManualPmPushPlugin.layerWith({
    ...(options.intakeStore?.defaultWorkflowName
      ? { defaultWorkflowName: options.intakeStore.defaultWorkflowName }
      : {}),
    ...options.manualPmPush,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(layerIntakeStore, layerPayloadRedactor, forwardAmbientWorkflowBridge),
    ),
  );

  const layerIntakePoller = (
    options.intakePoller === undefined
      ? IntakePollerScheduler.layer
      : IntakePollerScheduler.layerWith(options.intakePoller)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(layerIntakeStore, layerIntakeRegistry, layerPayloadRedactor, layerPluginHost),
    ),
  );

  const layerIntakeOutboxWorker = (
    options.intakeOutbox === undefined
      ? IntakeOutboxWorker.layer
      : IntakeOutboxWorker.layerWith(options.intakeOutbox)
  ).pipe(Layer.provide(Layer.mergeAll(layerIntakeStore, layerWorkflowStarter)));

  const layerSignatureVerifier = SignatureVerifier.layer;

  const layerWebhookHttp = (
    options.webhookHandler === undefined
      ? WebhookHttpHandler.layer
      : WebhookHttpHandler.layerWith(options.webhookHandler)
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerIntakeRegistry,
        layerIntakeStore,
        layerPayloadRedactor,
        layerSignatureVerifier,
        layerPluginHost,
        layerVerifiedDeliveryObservers,
      ),
    ),
  );

  const layerWebhookGateway = WebhookHttpHandler.gatewayLayer.pipe(Layer.provide(layerWebhookHttp));

  const layerIntakeRpc = IntakeRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerIntakeStore, layerManualPmPush, layerIntakePoller, layerProjectRoles),
    ),
  );

  const layerWorkflowComposition = WorkflowCompositionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerWorkflowStarter, layerScheduler, layerLeasePort, layerProjectRoles),
    ),
  );

  const layerReplaySafeEffect = ReplaySafeEffect.layer.pipe(Layer.provide(layerOutboundDispatcher));

  const layerGateways = Layer.mergeAll(
    layerRpcGateway.pipe(Layer.provide(Layer.mergeAll(layerIntakeRpc, layerWorkflowComposition))),
    layerWebhookGateway,
  );

  const backgroundEnabled = options.backgroundWorkers?.enabled ?? true;
  const outboxIntervalMs = Math.max(
    50,
    Math.trunc(options.backgroundWorkers?.outboxIntervalMs ?? 1_000),
  );
  const pollIntervalMs = Math.max(
    100,
    Math.trunc(options.backgroundWorkers?.pollIntervalMs ?? 30_000),
  );

  const layerBackgroundWorkers = backgroundEnabled
    ? Layer.effectDiscard(
        Effect.gen(function* () {
          const outboxWorker = yield* IntakeOutboxWorker.IntakeOutboxWorker;
          const poller = yield* IntakePollerScheduler.IntakePollerScheduler;
          // On the worker's clock, which stamps claimed_at_ms.
          const workerNow = options.intakeOutbox?.now;
          const bootTime =
            workerNow === undefined ? yield* Clock.currentTimeMillis : Math.trunc(workerNow());

          const outboxLoop = Effect.sleep(Duration.millis(outboxIntervalMs)).pipe(
            Effect.andThen(
              outboxWorker.drainOnce({ orphanedBeforeMs: bootTime }).pipe(
                Effect.tap(({ failures }) =>
                  Effect.forEach(
                    failures,
                    ({ outboxId, stage, message }) =>
                      Effect.logWarning("factory.c2.outbox-dispatch-failed", {
                        outboxId,
                        stage,
                        message,
                      }),
                    { discard: true },
                  ),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("factory.c2.background-outbox-drain-failed", { cause }),
                ),
                Effect.repeat(Schedule.spaced(Duration.millis(outboxIntervalMs))),
              ),
            ),
          );

          const pollLoop = Effect.sleep(Duration.millis(pollIntervalMs)).pipe(
            Effect.andThen(
              poller.pollAllEnabled().pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("factory.c2.background-poller-failed", { cause }),
                ),
                Effect.repeat(Schedule.spaced(Duration.millis(pollIntervalMs))),
              ),
            ),
          );

          const enabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(
            Effect.orElseSucceed(() => false),
          );
          if (enabled)
            yield* Effect.forkScoped(
              dispatchNext().pipe(
                Effect.catchCause(() =>
                  Effect.logWarning("Factory notification delivery interrupted"),
                ),
                Effect.repeat(Schedule.spaced(1000)),
              ),
            );
          yield* Effect.forkScoped(outboxLoop);
          yield* Effect.forkScoped(pollLoop);
        }),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(layerIntakeOutboxWorker, layerIntakePoller, layerProjectRoles),
        ),
      )
    : Layer.empty;

  return Layer.mergeAll(
    layerGateways,
    layerPayloadRedactor,
    layerIntakeStore,
    layerIntakeRegistry,
    layerManualPmPush,
    layerIntakePoller,
    layerIntakeOutboxWorker,
    layerSignatureVerifier,
    layerWebhookHttp,
    layerIntakeRpc,
    layerWorkflowStarter,
    layerWorkflowComposition,
    layerReplaySafeEffect,
    layerBackgroundWorkers,
  );
};

/**
 * Live Milestone C2 runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();

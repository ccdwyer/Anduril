// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random UUIDs for in-process workflow run IDs.
import * as NodeCrypto from "node:crypto";

import {
  FactoryRequestId,
  FactoryRunId,
  TrimmedNonEmptyString,
  WorkflowDefId,
  type PluginManifest,
  type WorkflowCompositionNodeStatus,
} from "@t3tools/contracts";
import type { IntakeSdkPluginManifest } from "@t3tools/factory-intake-sdk";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { PluginHostPort } from "../b2/ports/PluginHostPort.ts";
import { LeasePort } from "../c1/ports/LeasePort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { SchedulerPort } from "../c1/ports/SchedulerPort.ts";
import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";
import { resolveServerProjectWorkspaceBinding } from "../execution/ProjectWorkspaceBinding.ts";
import * as LeaseStore from "../fleet/leases/LeaseStore.ts";
import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";
import * as FleetScheduler from "../fleet/scheduler/FleetScheduler.ts";
import * as IntakeOutboxWorker from "../intake/core/IntakeOutboxWorker.ts";
import * as IntakePluginRegistry from "../intake/core/IntakePluginRegistry.ts";
import * as IntakePollerScheduler from "../intake/core/IntakePollerScheduler.ts";
import * as IntakeRpc from "../intake/core/IntakeRpc.ts";
import * as IntakeStore from "../intake/core/IntakeStore.ts";
import * as ManualPmPushPlugin from "../intake/manual/ManualPmPushPlugin.ts";
import * as PayloadRedactor from "../intake/redaction/PayloadRedactor.ts";
import * as SignatureVerifier from "../intake/webhooks/SignatureVerifier.ts";
import * as WebhookHttpHandler from "../intake/webhooks/WebhookHttpHandler.ts";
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

interface StarterRunRow {
  readonly run_id: string;
  readonly workflow_name: string;
  readonly version: number;
  readonly idempotency_key: string;
  readonly project_id: string | null;
  readonly parent_run_id: string | null;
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

      const hasDurableTable = (): Effect.Effect<boolean> => {
        if (Option.isNone(sqlOpt)) return Effect.succeed(false);
        return sqlOpt.value<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'table' AND name = 'factory_workflow_starter_runs'
        `.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orElseSucceed(() => false),
        );
      };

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
          readonly idempotencyKey: string;
          readonly payload: Schema.Json;
          readonly projectId: import("@t3tools/contracts").ProjectId | undefined;
          readonly startedAtMs: number;
          readonly durable: boolean;
        }) {
          const delegate = Option.isSome(bridgeOpt) ? bridgeOpt.value.getDelegate() : null;
          if (delegate !== null && input.projectId !== undefined) {
            const publishedOpt = yield* delegate
              .resolveEffectiveVersion(input.projectId, WorkflowDefId.make(input.workflowName))
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(publishedOpt)) {
              const published = publishedOpt.value;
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
              // Glue 3 (H-6 & H-7): Preserve explicit `requestId` from workflow start payload
              // (falling back to `outerRunId` only if absent) so ideation sessions and execution
              // correlations share the exact same `requestId`.
              const rawRequestId =
                optionalNonEmptyString("requestId") ??
                optionalNonEmptyString("factoryRequestId") ??
                input.runId;
              const preAllocatedInterpretedRunId = FactoryRunId.make(
                `interp-run-${NodeCrypto.randomUUID()}`,
              );

              // H-1, M-4 & Glue 1: Resolve server-side project repo binding (`T3CODE_FACTORY_PROJECT_REPOS_JSON`
              // or `projection_projects` / `projects` in SQLite) when payload omits repoPath/baseBranch,
              // and persist ExecutionLedgerStore correlation BEFORE calling startInterpretedRun.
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
                const repo = optionalNonEmptyString("repo") ?? serverBinding?.repo;
                const repoPath = optionalNonEmptyString("repoPath") ?? serverBinding?.repoPath;
                const worktreeRoot =
                  optionalNonEmptyString("worktreeRoot") ?? serverBinding?.worktreeRoot;
                const baseBranch =
                  optionalNonEmptyString("baseBranch") ?? serverBinding?.baseBranch;
                const preRunTreeSha = optionalNonEmptyString("preRunTreeSha");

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
                    Effect.orElseSucceed(() => false),
                  );
                  if (hasIdeationTable) {
                    const ideationRows = yield* sqlOpt.value<{
                      readonly session_id: string;
                      readonly project_id: string;
                      readonly intent_revision: number;
                      readonly frozen_criteria_sha256: string | null;
                      readonly yolo_enabled: number;
                      readonly yeet_enabled: number;
                      readonly yolo_built: number;
                      readonly yeet_built: number;
                    }>`
                      SELECT session_id, project_id, intent_revision, frozen_criteria_sha256,
                             yolo_enabled, yeet_enabled, yolo_built, yeet_built
                      FROM factory_ideation_sessions
                      WHERE request_id = ${rawRequestId}
                      LIMIT 1
                    `.pipe(Effect.orElseSucceed(() => []));
                    const row = ideationRows[0];
                    if (row !== undefined && row.project_id === input.projectId) {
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

                if (Option.isSome(existingCorrOpt)) {
                  const existing = existingCorrOpt.value;
                  if (existing.projectId !== input.projectId) {
                    return yield* new WorkflowStarterError({
                      reason: "invalid_input",
                      message: `Request "${rawRequestId}" is already bound to project "${existing.projectId}" and cannot be reused by project "${input.projectId}".`,
                    });
                  }
                  const updatedCorr = yield* executionLedgerOpt.value
                    .updateCorrelation(existing.correlationId, {
                      outerRunId: input.runId,
                      interpretedRunId: preAllocatedInterpretedRunId,
                      workflowId: published.definition.workflowId,
                      workflowVersion: published.definition.version,
                      workflowDigest: published.canonicalSha256,
                      // Write-once repo binding on existing correlations (H-4 residual).
                      ...(existing.repo === null && repo !== undefined ? { repo } : {}),
                      ...(existing.repoPath === null && repoPath !== undefined ? { repoPath } : {}),
                      ...(existing.worktreeRoot === null && worktreeRoot !== undefined
                        ? { worktreeRoot }
                        : {}),
                      ...(existing.baseBranch === null && baseBranch !== undefined
                        ? { baseBranch }
                        : {}),
                      ...(existing.preRunTreeSha === null && preRunTreeSha !== undefined
                        ? { preRunTreeSha }
                        : {}),
                      ...(ideationMeta !== null
                        ? {
                            specId: existing.specId ?? ideationMeta.sessionId,
                            criteriaHash: existing.criteriaHash ?? ideationMeta.criteriaHash,
                            intentRevision: Math.max(
                              existing.intentRevision,
                              ideationMeta.intentRevision,
                            ),
                          }
                        : {}),
                      status: "running",
                    })
                    .pipe(
                      Effect.mapError(
                        (err) =>
                          new WorkflowStarterError({
                            reason: "engine",
                            message: `Failed pre-run correlation update for request ${rawRequestId}: ${err.message}`,
                          }),
                      ),
                    );
                  boundCorrelationId = updatedCorr.correlationId;
                } else {
                  const createdCorr = yield* executionLedgerOpt.value
                    .createCorrelation({
                      projectId: input.projectId,
                      requestId: rawRequestId,
                      outerRunId: input.runId,
                      interpretedRunId: preAllocatedInterpretedRunId,
                      workflowId: published.definition.workflowId,
                      workflowVersion: published.definition.version,
                      workflowDigest: published.canonicalSha256,
                      ...(repo !== undefined ? { repo } : {}),
                      ...(repoPath !== undefined ? { repoPath } : {}),
                      ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
                      ...(baseBranch !== undefined ? { baseBranch } : {}),
                      ...(preRunTreeSha !== undefined ? { preRunTreeSha } : {}),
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
                    );
                  boundCorrelationId = createdCorr.correlationId;
                }
              }

              const interpreted = yield* delegate
                .startInterpretedRun({
                  runId: preAllocatedInterpretedRunId,
                  requestId: FactoryRequestId.make(rawRequestId),
                  projectId: input.projectId,
                  workflowId: published.definition.workflowId,
                  version: published.definition.version,
                  input: input.payload,
                  idempotencyKey: input.idempotencyKey,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new WorkflowStarterError({
                        reason: cause.reason === "not_found" ? "not_found" : "engine",
                        message: `Interpreted workflow ${published.definition.workflowId}@v${published.definition.version} failed to start: ${cause.message}`,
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
                version: published.definition.version,
                status: mappedStatus,
                startedAtMs: input.startedAtMs,
                endedAtMs,
                output: outputJson,
                ...(interpreted.failureReason === null
                  ? {}
                  : { errorMessage: interpreted.failureReason }),
              };
              runsById.set(input.runId, updatedRecord);
              if (input.durable && Option.isSome(sqlOpt)) {
                yield* sqlOpt.value`
                  UPDATE factory_workflow_starter_runs
                  SET version = ${published.definition.version},
                      status = ${mappedStatus},
                      output_json = ${encodeJsonString(outputJson)},
                      error_message = ${interpreted.failureReason},
                      ended_at_ms = ${endedAtMs}
                  WHERE run_id = ${input.runId}
                `.pipe(Effect.ignore);
              }

              // Sync final post-segment status and canonical interpretedRunId (handles idempotent dedup).
              if (Option.isSome(executionLedgerOpt) && boundCorrelationId !== null) {
                yield* executionLedgerOpt.value
                  .updateCorrelation(boundCorrelationId, {
                    interpretedRunId: interpreted.runId,
                    workflowDigest: interpreted.pin.canonicalSha256,
                    status: interpreted.status,
                  })
                  .pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("C2Runtime post-start correlation sync failed", {
                        correlationId: boundCorrelationId,
                        interpretedRunId: interpreted.runId,
                        cause,
                      }),
                    ),
                  );
              }

              return { version: published.definition.version };
            }
          }

          // N-6: When no published Milestone D workflow exists for workflowName (e.g. default
          // factory.intake.triage or detached send_task), keep the durable intake-run record in
          // `factory_workflow_starter_runs` without registering a phantom coordinator attempt.
          return { version: input.requestedVersion };
        },
      );

      const startWorkflow: WorkflowStarterPort["Service"]["startWorkflow"] = Effect.fn(
        "C2InProcessWorkflowStarter.startWorkflow",
      )(function* (input) {
        const version = input.version ?? 1;
        const nowMs = yield* currentTimeMs();
        const candidateRunId =
          input.runId ?? FactoryRunId.make(`c2-run:${NodeCrypto.randomUUID()}`);

        if (Option.isSome(sqlOpt) && (yield* hasDurableTable())) {
          const sql = sqlOpt.value;
          const result = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const inserted = yield* sql<{ readonly run_id: string }>`
                  INSERT INTO factory_workflow_starter_runs (
                    run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
                    status, output_json, error_message, started_at_ms, ended_at_ms
                  ) VALUES (
                    ${candidateRunId}, ${input.workflowName}, ${version}, ${input.idempotencyKey},
                    ${input.projectId ?? null}, ${input.parentRunId ?? null},
                    'running', NULL, NULL, ${nowMs}, NULL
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
                      status: "running" as const,
                      startedAtMs: nowMs,
                      endedAtMs: null,
                    } satisfies WorkflowRunStatusRecord,
                  };
                }
                const [existing] = yield* sql<StarterRunRow>`
                  SELECT run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
                         status, output_json, error_message, started_at_ms, ended_at_ms
                  FROM factory_workflow_starter_runs
                  WHERE workflow_name = ${input.workflowName}
                    AND idempotency_key = ${input.idempotencyKey}
                  LIMIT 1
                `;
                const rec = runRecordOfRow(existing!);
                return {
                  runId: rec.runId,
                  deduplicated: true,
                  version: rec.version,
                  record: rec,
                };
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkflowStarterError({
                    reason: "engine",
                    message: `Durable startWorkflow failed: ${String(cause)}`,
                  }),
              ),
            );
          runsById.set(result.runId, result.record);
          runIdByWorkflowAndKey.set(`${input.workflowName}\0${input.idempotencyKey}`, result.runId);
          if (!result.deduplicated) {
            const started = yield* executeProductionStart({
              runId: result.runId,
              workflowName: input.workflowName,
              requestedVersion: result.version,
              idempotencyKey: input.idempotencyKey,
              payload: input.input,
              projectId: input.projectId,
              startedAtMs: nowMs,
              durable: true,
            });
            return {
              runId: result.runId,
              deduplicated: false,
              version: started.version,
            };
          }
          return {
            runId: result.runId,
            deduplicated: result.deduplicated,
            version: result.version,
          };
        }

        const dedupKey = `${input.workflowName}\0${input.idempotencyKey}`;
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

        runsById.set(candidateRunId, {
          runId: candidateRunId,
          workflowName: input.workflowName,
          version,
          status: "running",
          startedAtMs: nowMs,
          endedAtMs: null,
        });
        runIdByWorkflowAndKey.set(dedupKey, candidateRunId);

        const started = yield* executeProductionStart({
          runId: candidateRunId,
          workflowName: input.workflowName,
          requestedVersion: version,
          idempotencyKey: input.idempotencyKey,
          payload: input.input,
          projectId: input.projectId,
          startedAtMs: nowMs,
          durable: false,
        });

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

        const durable = Option.isSome(sqlOpt) && (yield* hasDurableTable());
        const startedAtMs = yield* currentTimeMs();
        const candidateRunId =
          input.childRunId ?? FactoryRunId.make(`c2-child:${NodeCrypto.randomUUID()}`);

        // Check durable dedupe for replay stability across restarts (S2-10 / S2-12).
        if (durable) {
          const sql = sqlOpt.value;
          const existingRows = yield* sql<StarterRunRow>`
            SELECT run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
                   status, output_json, error_message, started_at_ms, ended_at_ms
            FROM factory_workflow_starter_runs
            WHERE workflow_name = ${input.child.workflowName}
              AND idempotency_key = ${input.idempotencyKey}
            LIMIT 1
          `.pipe(
            Effect.mapError(
              (cause) =>
                new WorkflowStarterError({
                  reason: "engine",
                  message: `Durable child lookup failed: ${String(cause)}`,
                }),
            ),
          );
          const existing = existingRows[0];
          if (existing !== undefined && existing.status === "completed") {
            const rec = runRecordOfRow(existing);
            runsById.set(rec.runId, rec);
            return {
              runId: rec.runId,
              version: rec.version,
              output: rec.output ?? null,
              status: "completed" as const,
            };
          }
          if (existing === undefined) {
            yield* sql`
              INSERT INTO factory_workflow_starter_runs (
                run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
                status, output_json, error_message, started_at_ms, ended_at_ms
              ) VALUES (
                ${candidateRunId}, ${input.child.workflowName}, ${effectiveVersion},
                ${input.idempotencyKey}, ${input.projectId}, ${input.parentRunId},
                'running', NULL, NULL, ${startedAtMs}, NULL
              )
              ON CONFLICT (workflow_name, idempotency_key) DO NOTHING
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new WorkflowStarterError({
                    reason: "engine",
                    message: `Durable child insert failed: ${String(cause)}`,
                  }),
              ),
            );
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
        const endedAtMs = yield* currentTimeMs();

        if (Exit.isFailure(exit)) {
          const failureOpt = Cause.findErrorOption(exit.cause);
          if (Option.isSome(failureOpt)) {
            return yield* failureOpt.value;
          }
          // Interrupted by cancelRun (or external cancellation)
          if (durable) {
            yield* sqlOpt.value`
              UPDATE factory_workflow_starter_runs
              SET status = 'cancelled',
                  ended_at_ms = COALESCE(ended_at_ms, ${endedAtMs})
              WHERE run_id = ${runId} AND status IN ('pending', 'running')
            `.pipe(Effect.ignore);
          }
          runsById.set(runId, {
            runId,
            workflowName: input.child.workflowName,
            version: effectiveVersion,
            status: "cancelled",
            startedAtMs,
            endedAtMs,
            output: null,
          });
          return {
            runId,
            version: effectiveVersion,
            output: null,
            status: "cancelled" as const,
          };
        }

        const { output, status: childStatus } = exit.value;
        const currentMem = runsById.get(runId);
        const finalStatus: WorkflowCompositionNodeStatus =
          currentMem?.status === "cancelled" ? "cancelled" : childStatus;

        if (durable) {
          yield* sqlOpt.value`
            UPDATE factory_workflow_starter_runs
            SET status = ${finalStatus},
                output_json = ${encodeJsonString(output)},
                ended_at_ms = COALESCE(ended_at_ms, ${endedAtMs})
            WHERE run_id = ${runId} AND status IN ('pending', 'running')
          `.pipe(Effect.ignore);
        }

        runsById.set(runId, {
          runId,
          workflowName: input.child.workflowName,
          version: effectiveVersion,
          status: finalStatus,
          startedAtMs,
          endedAtMs,
          output,
        });

        return {
          runId,
          version: effectiveVersion,
          output,
          status: finalStatus,
        };
      });

      const cancelRun: WorkflowStarterPort["Service"]["cancelRun"] = Effect.fn(
        "C2InProcessWorkflowStarter.cancelRun",
      )(function* (runId, reason) {
        const endedAtMs = yield* currentTimeMs();
        let found = false;

        const existing = runsById.get(runId);
        if (existing !== undefined) {
          found = true;
          if (existing.status === "running" || existing.status === "pending") {
            runsById.set(runId, {
              ...existing,
              status: "cancelled",
              endedAtMs,
              errorMessage: reason,
            });
          }
        }

        const activeFiber = activeChildFibers.get(runId);
        if (activeFiber !== undefined) {
          found = true;
          yield* Fiber.interrupt(activeFiber).pipe(Effect.ignore);
        }

        if (Option.isSome(sqlOpt) && (yield* hasDurableTable())) {
          const rows = yield* sqlOpt.value<{ readonly run_id: string }>`
            SELECT run_id FROM factory_workflow_starter_runs WHERE run_id = ${runId} LIMIT 1
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly run_id: string }>));
          if (rows.length > 0) {
            found = true;
            yield* sqlOpt.value`
              UPDATE factory_workflow_starter_runs
              SET status = 'cancelled',
                  error_message = COALESCE(error_message, ${reason}),
                  ended_at_ms = COALESCE(ended_at_ms, ${endedAtMs})
              WHERE run_id = ${runId} AND status IN ('pending', 'running')
            `.pipe(Effect.ignore);
          }
        }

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
        if (Option.isSome(sqlOpt) && (yield* hasDurableTable())) {
          const rows = yield* sqlOpt.value<StarterRunRow>`
            SELECT run_id, workflow_name, version, idempotency_key, project_id, parent_run_id,
                   status, output_json, error_message, started_at_ms, ended_at_ms
            FROM factory_workflow_starter_runs
            WHERE run_id = ${runId}
            LIMIT 1
          `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<StarterRunRow>));
          if (rows[0] !== undefined) {
            const rec = runRecordOfRow(rows[0]);
            runsById.set(runId, rec);
            return Option.some(rec);
          }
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
      getCompositionTree: workflows.getCompositionTree,
      cancelNode: workflows.cancelNode,
      listPilotWorkflows: workflows.listPilotWorkflows,
    });
  }),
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
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.c2.builtin-intake-plugin-registration-failed", { cause }),
      ),
    ),
  ).pipe(Layer.provide(layerPluginHost));

  const layerIntakeRegistry = Layer.merge(layerIntakeRegistryBase, layerIntakePluginMirror);

  const layerManualPmPush = (
    options.manualPmPush === undefined
      ? ManualPmPushPlugin.layer
      : ManualPmPushPlugin.layerWith(options.manualPmPush)
  ).pipe(Layer.provide(Layer.mergeAll(layerIntakeStore, layerPayloadRedactor)));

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

          const outboxLoop = Effect.sleep(Duration.millis(outboxIntervalMs)).pipe(
            Effect.andThen(
              outboxWorker.drainOnce().pipe(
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

          yield* Effect.forkScoped(outboxLoop);
          yield* Effect.forkScoped(pollLoop);
        }),
      ).pipe(Layer.provide(Layer.mergeAll(layerIntakeOutboxWorker, layerIntakePoller)))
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

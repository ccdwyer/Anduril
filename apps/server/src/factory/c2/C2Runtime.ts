// @effect-diagnostics-next-line nodeBuiltinImport:off -- Random UUIDs for in-process workflow run IDs.
import * as NodeCrypto from "node:crypto";

import { FactoryRunId, TrimmedNonEmptyString, type PluginManifest } from "@t3tools/contracts";
import type { IntakeSdkPluginManifest } from "@t3tools/factory-intake-sdk";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { PluginHostPort } from "../b2/ports/PluginHostPort.ts";
import { LeasePort } from "../c1/ports/LeasePort.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { SchedulerPort } from "../c1/ports/SchedulerPort.ts";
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
}

const toContractManifest = (manifest: IntakeSdkPluginManifest): PluginManifest => ({
  name: TrimmedNonEmptyString.make(manifest.name.trim()),
  version: TrimmedNonEmptyString.make(manifest.version.trim()),
  kind: "intake",
  capabilities: manifest.capabilities.map((cap) => TrimmedNonEmptyString.make(cap.trim())),
  secretNames: manifest.secretNames.map((secret) => TrimmedNonEmptyString.make(secret.trim())),
  configSchema: manifest.configSchema as Readonly<Record<string, Schema.Json>>,
});

/**
 * Live in-process `WorkflowStarterPort` adapter used when `runtimeLayer.ts` does not supply an
 * external durable workflow engine adapter. Enforces `(workflowName, idempotencyKey)` start
 * deduplication (A-3) and exact `(workflowName, version)` child pinning (C2-9).
 */
const makeInProcessWorkflowStarterLayer = (
  options: InProcessWorkflowStarterOptions = {},
): Layer.Layer<WorkflowStarterPort> =>
  Layer.effect(
    WorkflowStarterPort,
    Effect.gen(function* () {
      const runsById = new Map<FactoryRunId, WorkflowRunStatusRecord>();
      const runIdByWorkflowAndKey = new Map<string, FactoryRunId>();
      const childHandlers = new Map<string, Map<number, InProcessChildWorkflowHandler>>();

      if (options.childHandlers !== undefined) {
        for (const [name, versions] of options.childHandlers.entries()) {
          childHandlers.set(name, new Map(versions));
        }
      }

      const currentTimeMs = (): Effect.Effect<number> =>
        options.now !== undefined
          ? Effect.sync(() => Math.trunc(options.now!()))
          : Clock.currentTimeMillis;

      const startWorkflow: WorkflowStarterPort["Service"]["startWorkflow"] = Effect.fn(
        "C2InProcessWorkflowStarter.startWorkflow",
      )(function* (input) {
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

        const nowMs = yield* currentTimeMs();
        const version = input.version ?? 1;
        const runId = FactoryRunId.make(`c2-run:${NodeCrypto.randomUUID()}`);
        runsById.set(runId, {
          runId,
          workflowName: input.workflowName,
          version,
          status: "running",
          startedAtMs: nowMs,
          endedAtMs: null,
        });
        runIdByWorkflowAndKey.set(dedupKey, runId);

        return {
          runId,
          deduplicated: false,
          version,
        };
      });

      const invokeChildWorkflow: WorkflowStarterPort["Service"]["invokeChildWorkflow"] = Effect.fn(
        "C2InProcessWorkflowStarter.invokeChildWorkflow",
      )(function* (input) {
        const versions = childHandlers.get(input.child.workflowName);
        if (versions !== undefined && !versions.has(input.child.version)) {
          return yield* new WorkflowStarterError({
            reason: "version_mismatch",
            message: `Workflow "${input.child.workflowName}" has no registered version ${input.child.version}.`,
          });
        }

        const handler = versions?.get(input.child.version);
        const startedAtMs = yield* currentTimeMs();
        const runId = FactoryRunId.make(`c2-child:${NodeCrypto.randomUUID()}`);
        runsById.set(runId, {
          runId,
          workflowName: input.child.workflowName,
          version: input.child.version,
          status: "running",
          startedAtMs,
          endedAtMs: null,
        });

        const rawResult =
          handler !== undefined
            ? handler.execute(input)
            : ({ echoedInput: input.input } as Schema.Json);
        const output: Schema.Json = Effect.isEffect(rawResult)
          ? yield* rawResult as Effect.Effect<Schema.Json, WorkflowStarterError>
          : rawResult;
        const endedAtMs = yield* currentTimeMs();

        runsById.set(runId, {
          runId,
          workflowName: input.child.workflowName,
          version: input.child.version,
          status: "completed",
          startedAtMs,
          endedAtMs,
          output,
        });

        return {
          runId,
          version: input.child.version,
          output,
          status: "completed" as const,
        };
      });

      const cancelRun: WorkflowStarterPort["Service"]["cancelRun"] = Effect.fn(
        "C2InProcessWorkflowStarter.cancelRun",
      )(function* (runId, reason) {
        const existing = runsById.get(runId);
        if (existing === undefined) {
          return yield* new WorkflowStarterError({
            reason: "not_found",
            message: `Workflow run "${runId}" not found.`,
          });
        }
        if (existing.status === "running" || existing.status === "pending") {
          const endedAtMs = yield* currentTimeMs();
          runsById.set(runId, {
            ...existing,
            status: "cancelled",
            endedAtMs,
            errorMessage: reason,
          });
        }
      });

      const getRunStatus: WorkflowStarterPort["Service"]["getRunStatus"] = Effect.fn(
        "C2InProcessWorkflowStarter.getRunStatus",
      )(function* (runId) {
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

  const fallbackWorkflowStarter =
    options.workflowStarter ?? makeInProcessWorkflowStarterLayer(options.inProcessWorkflowStarter);
  const layerWorkflowStarter: Layer.Layer<WorkflowStarterPort> = Layer.unwrap(
    Effect.serviceOption(WorkflowStarterPort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt)
          ? Layer.succeed(WorkflowStarterPort, opt.value)
          : fallbackWorkflowStarter,
      ),
    ),
  );

  const layerPayloadRedactor = PayloadRedactor.layer;
  const layerIntakeStore =
    options.intakeStore === undefined
      ? IntakeStore.layer
      : IntakeStore.layerWith(options.intakeStore);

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
  );
};

/**
 * Live Milestone C2 runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();

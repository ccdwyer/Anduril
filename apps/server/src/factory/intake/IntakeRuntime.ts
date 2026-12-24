import { FEATURE_WAIT } from "../features/FeatureAdmission.ts";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { PluginManifest } from "@t3tools/contracts/factoryPlugins";

import type { IntakeSdkPluginManifest } from "@t3tools/factory-intake-sdk";

import * as Config from "effect/Config";

import * as Duration from "effect/Duration";

import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";

import * as Option from "effect/Option";

import * as Schedule from "effect/Schedule";

import * as Schema from "effect/Schema";

import * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";

import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";

import { LeasePort } from "../fleet/leases/LeasePort.ts";

import { ProjectRolePort } from "../roles/ProjectRolePort.ts";

import { SchedulerPort } from "../fleet/scheduler/SchedulerPort.ts";

import { ExecutionLedgerStore } from "../execution/ExecutionLedgerStore.ts";

import * as LeaseStore from "../fleet/leases/LeaseStore.ts";

import * as WorkerRegistry from "../fleet/registry/WorkerRegistry.ts";

import * as FleetScheduler from "../fleet/scheduler/FleetScheduler.ts";

import * as IntakeOutboxWorker from "./core/IntakeOutboxWorker.ts";

import * as IntakePluginRegistry from "./core/IntakePluginRegistry.ts";

import * as IntakePollerScheduler from "./core/IntakePollerScheduler.ts";

import * as IntakeRpc from "./core/IntakeRpc.ts";

import * as IntakeStore from "./core/IntakeStore.ts";

import * as ManualPmPushPlugin from "./manual/ManualPmPushPlugin.ts";

import * as PayloadRedactor from "./redaction/PayloadRedactor.ts";

import * as SignatureVerifier from "./webhooks/SignatureVerifier.ts";

import * as WebhookHttpHandler from "./webhooks/WebhookHttpHandler.ts";

import { VerifiedDeliveryObservers } from "./webhooks/VerifiedDeliveryObservers.ts";

import * as ErrorWatchBlame from "../errorwatch/ErrorWatchBlame.ts";

import * as ErrorWatchFollowUp from "../errorwatch/ErrorWatchFollowUp.ts";

import { makeErrorWatchObserver } from "../errorwatch/ErrorWatchObserver.ts";

import * as ErrorWatchProposals from "../errorwatch/ErrorWatchProposals.ts";

import * as ErrorWatchRecorder from "../errorwatch/ErrorWatchRecorder.ts";

import { queueWaitAlerts } from "../notifications/OperatorAlerts.ts";
import { notificationManifest, dispatchNext } from "../notifications/WorkflowNotifications.ts";

import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";

import { BugsnagIntakePlugin } from "../plugins/intake/bugsnag/BugsnagPlugin.ts";

import { SentryIntakePlugin } from "../plugins/intake/sentry/SentryPlugin.ts";

import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import * as SourceIntake from "../sources/SourceIntake.ts";

import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";

import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";

import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";

import * as SteeringIdentity from "../steering/SteeringIdentity.ts";

import * as ReplaySafeEffect from "../workflows/ReplaySafeEffect.ts";

import * as WorkflowCompositionService from "../workflows/WorkflowCompositionService.ts";

import * as C2Gateways from "./IntakeGateways.ts";

import type { IntakePluginAdapter } from "./core/IntakePluginRegistryPort.ts";

import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { WorkflowExecutionBridge, WorkflowStarterPort } from "../workflows/WorkflowStarterPort.ts";

export type {
  InProcessChildWorkflowHandler,
  InProcessWorkflowStarterOptions,
} from "../workflows/InProcessWorkflowStarter.ts";
export { makeInProcessWorkflowStarterLayer } from "../workflows/InProcessWorkflowStarter.ts";
import type { InProcessWorkflowStarterOptions } from "../workflows/InProcessWorkflowStarter.ts";
import { makeInProcessWorkflowStarterLayer } from "../workflows/InProcessWorkflowStarter.ts";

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
      setWorkItemKind: intake.setWorkItemKind,
      getCompositionTree: workflows.getCompositionTree,
      cancelNode: workflows.cancelNode,
      listPilotWorkflows: workflows.listPilotWorkflows,
    });
  }),
);

/**
 * Consumers of verified webhook deliveries. Error watch records only for bindings that opt in, and
 * its blame pass runs on the follow-up's own fiber after the entrance has answered. Sources acts
 * only on GitHub Issues and Slack deliveries.
 */
export const layerVerifiedDeliveryObservers: Layer.Layer<
  VerifiedDeliveryObservers,
  never,
  SqlClient.SqlClient | ProjectRolePort
> = Layer.effect(
  VerifiedDeliveryObservers,
  Effect.gen(function* () {
    const errorWatch = yield* makeErrorWatchObserver;
    const sources = yield* SourceIntake.SourceIntake;
    return VerifiedDeliveryObservers.of({
      observers: [
        errorWatch,
        { name: SourceIntake.SOURCES_OBSERVER_NAME, observe: sources.observe },
      ],
    });
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ErrorWatchRecorder.layer,
      ErrorWatchFollowUp.layer.pipe(
        Layer.provide(Layer.mergeAll(ErrorWatchBlame.layer, ErrorWatchProposals.proposerLayer)),
      ),
      SourceIntake.liveLayer,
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
  const forwardAmbientThreads = Layer.unwrap(
    Effect.serviceOption(ThreadManagementService).pipe(
      Effect.map((opt) =>
        Option.isSome(opt) ? Layer.succeed(ThreadManagementService, opt.value) : Layer.empty,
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
  ).pipe(Layer.provide(Layer.merge(layerProjectRoles, forwardAmbientFactoryCoordinator)));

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
        layerVerifiedDeliveryObservers.pipe(Layer.provide(layerProjectRoles)),
      ),
    ),
  );

  const layerWebhookGateway = WebhookHttpHandler.gatewayLayer.pipe(Layer.provide(layerWebhookHttp));

  const layerIntakeRpc = IntakeRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerIntakeStore,
        layerManualPmPush,
        layerIntakeOutboxWorker,
        layerIntakePoller,
        forwardAmbientFactoryCoordinator,
        forwardAmbientThreads,
        layerProjectRoles,
        forwardAmbientWorkflowBridge,
      ),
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
                Effect.tap(({ failures }) =>
                  Effect.forEach(
                    failures.filter(
                      (failure) =>
                        failure.stage !== "start_workflow" || failure.message !== FEATURE_WAIT,
                    ),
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
          if (enabled) {
            yield* Effect.forkScoped(
              dispatchNext().pipe(
                Effect.catchCause(() =>
                  Effect.logWarning("Factory notification delivery interrupted"),
                ),
                Effect.repeat(Schedule.spaced(1000)),
              ),
            );
            yield* Effect.forkScoped(
              queueWaitAlerts().pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Factory could not look for builds that wait for a person", {
                    cause,
                  }),
                ),
                Effect.repeat(Schedule.spaced(5000)),
              ),
            );
          }
          // Each loop can pick up new arrivals while the others await long provider turns.
          for (let slot = 0; slot < IntakeOutboxWorker.MAX_PARALLEL_BUILDS; slot++) {
            yield* Effect.forkScoped(outboxLoop);
          }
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

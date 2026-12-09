import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { DecisionRetrievalPort } from "../f/ports/DecisionRetrievalPort.ts";
import * as EvidenceRpc from "../evidence/EvidenceRpc.ts";
import * as ArtifactHttpHandler from "../evidence/artifacts/ArtifactHttpHandler.ts";
import * as ArtifactStore from "../evidence/artifacts/ArtifactStore.ts";
import * as DecisionRpc from "../evidence/decisions/DecisionRpc.ts";
import * as SnapshotHttpHandler from "../evidence/snapshots/SnapshotHttpHandler.ts";
import * as SnapshotRpc from "../evidence/snapshots/SnapshotRpc.ts";
import * as SnapshotSampler from "../evidence/snapshots/SnapshotSampler.ts";
import * as SnapshotStore from "../evidence/snapshots/SnapshotStore.ts";
import * as EvidenceInvalidation from "../evidence/verdicts/EvidenceInvalidation.ts";
import * as VerdictStore from "../evidence/verdicts/VerdictStore.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import * as PluginRpc from "../plugins/host/PluginRpc.ts";
import * as VerifierLauncher from "../plugins/host/VerifierLauncher.ts";
import { IOS_VERIFIER_MANIFEST } from "../plugins/verifiers/ios/manifest.ts";
import { WEB_VERIFIER_MANIFEST } from "../plugins/verifiers/web/manifest.ts";
import {
  makeLoopbackEasTransport,
  registerEasPreviewSenders,
  type EasTransport,
} from "../preview/EasPreviewSender.ts";
import * as NativeChangeDetector from "../preview/NativeChangeDetector.ts";
import * as PreviewPublisherService from "../preview/PreviewPublisherService.ts";
import * as PreviewRpc from "../preview/PreviewRpc.ts";
import * as PreviewStore from "../preview/PreviewStore.ts";
import {
  makeLoopbackWebPreviewTransport,
  registerWebPreviewSender,
  type WebPreviewTransport,
} from "../preview/WebPreviewSender.ts";
import * as FactoryDrainControl from "../steering/FactoryDrainControl.ts";
import * as OutboundDispatcher from "../steering/OutboundDispatcher.ts";
import * as SteeringCoordinatorAdapter from "../steering/SteeringCoordinatorAdapter.ts";
import * as SteeringDecisions from "../steering/SteeringDecisions.ts";
import * as SteeringIdentity from "../steering/SteeringIdentity.ts";
import * as SteeringTemplateUses from "../steering/templates/SteeringTemplateUses.ts";
import { registerB2PromptTemplates } from "../verification/templates/b2Templates.ts";
import * as B2Gateways from "./ports/B2Gateways.ts";
import { OutboundSenderRegistryPort } from "./ports/OutboundSenderRegistryPort.ts";
import { PluginHostPort } from "./ports/PluginHostPort.ts";

export interface B2RuntimeOptions {
  readonly webPreviewTransport?: WebPreviewTransport;
  readonly easTransport?: EasTransport;
  /**
   * S1-04: Explicit opt-in for loopback fake preview transports (tests/local dev only).
   * Production default (`B2Runtime.layer`) leaves preview transports unconfigured so publish
   * returns `blocked` (`unconfigured_transport`) rather than fake `state: "ready"` URLs.
   */
  readonly useLoopbackPreviewTransports?: boolean;
  readonly previewPublisher?: PreviewPublisherService.PreviewPublisherConfig;
  readonly sendTimeoutMs?: number;
}

const layerRpcGateway = Layer.effect(
  B2Gateways.B2RpcGateway,
  Effect.gen(function* () {
    const evidence = yield* EvidenceRpc.EvidenceRpc;
    const snapshots = yield* SnapshotRpc.SnapshotRpc;
    const plugins = yield* PluginRpc.PluginRpc;
    const previews = yield* PreviewRpc.PreviewRpc;
    const decisions = yield* DecisionRpc.DecisionRpc;

    return B2Gateways.B2RpcGateway.of({
      listArtifacts: evidence.listArtifacts,
      getArtifact: evidence.getArtifact,
      getRunReport: evidence.getRunReport,
      grantException: evidence.grantException,
      listSnapshotsByRun: snapshots.listSnapshotsByRun,
      setSnapshotProjectConfig: snapshots.setSnapshotProjectConfig,
      listPlugins: plugins.listPlugins,
      bindPluginProject: plugins.bindPluginProject,
      setPluginEnabled: plugins.setPluginEnabled,
      listPreviewsByRequest: previews.listByRequest,
      publishPreview: previews.publish,
      reconcilePreview: previews.reconcile,
      listDecisionsForRequest: decisions.listDecisionsForRequest,
      getDecision: decisions.getDecision,
      decide: decisions.decide,
    });
  }),
);

const layerMediaGateway = Layer.effect(
  B2Gateways.B2MediaGateway,
  Effect.gen(function* () {
    const artifactHttp = yield* ArtifactHttpHandler.ArtifactHttpHandler;
    const snapshotHttp = yield* SnapshotHttpHandler.SnapshotHttpHandler;

    return B2Gateways.B2MediaGateway.of({
      readEvidenceArtifact: artifactHttp.readEvidenceArtifact,
      readAmbientSnapshot: snapshotHttp.readAmbientSnapshot,
    });
  }),
);

// Share exact B1/B2 layer references so Effect memoizes one store/coordinator/identity instance
// across both `B2Runtime.layer` and `B2Runtime.invalidationHookLayer` (S1-01 / S1-04 / S4-06).
const forwardAmbientFactoryCoordinator = Layer.unwrap(
  Effect.serviceOption(FactoryCoordinator.FactoryCoordinator).pipe(
    Effect.map((opt) =>
      Option.isSome(opt)
        ? Layer.succeed(FactoryCoordinator.FactoryCoordinator, opt.value)
        : FactoryCoordinator.layer,
    ),
  ),
);
const forwardAmbientDecisionRetrieval = Layer.unwrap(
  Effect.serviceOption(DecisionRetrievalPort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(DecisionRetrievalPort, opt.value) : Layer.empty,
    ),
  ),
);
const sharedSteeringCoordinatorLayer = SteeringCoordinatorAdapter.layer.pipe(
  Layer.provide(Layer.mergeAll(forwardAmbientFactoryCoordinator, SteeringIdentity.layer)),
);
const sharedSteeringDecisionsLayer = SteeringDecisions.layer.pipe(
  Layer.provide(Layer.mergeAll(sharedSteeringCoordinatorLayer, forwardAmbientDecisionRetrieval)),
);
const sharedDrainControlLayer = FactoryDrainControl.layer.pipe(
  Layer.provide(sharedSteeringCoordinatorLayer),
);
const sharedArtifactsLayer = ArtifactStore.layer;
const sharedVerdictsLayer = VerdictStore.layer.pipe(
  Layer.provide(Layer.mergeAll(SteeringIdentity.layer, sharedSteeringDecisionsLayer)),
);
const sharedEvidenceInvalidationLayer = EvidenceInvalidation.layer.pipe(
  Layer.provide(
    Layer.mergeAll(sharedArtifactsLayer, sharedVerdictsLayer, sharedSteeringCoordinatorLayer),
  ),
);

/**
 * S1-01 / S1-04: Shared `EvidenceInvalidationHook` layer using the exact same SQLite artifact &
 * verdict store layer references as `B2Runtime.layer`, ready for Wave B to provide into
 * `layerSteeringDependencies`.
 */
export const invalidationHookLayer = EvidenceInvalidation.invalidationHookLayer.pipe(
  Layer.provide(sharedEvidenceInvalidationLayer),
);

/**
 * Composes the Milestone B2 live runtime with configurable preview transports.
 * Production default (`B2Runtime.layer`) registers NO fake loopback transports so publishing
 * without real transports blocks cleanly (`unconfigured_transport`). Tests/dev may opt in via
 * `layerWith({ useLoopbackPreviewTransports: true })` or custom transport instances.
 */
export const layerWith = (options: B2RuntimeOptions = {}) => {
  const layerTemplates = Layer.effectDiscard(
    Effect.sync(() => {
      registerB2PromptTemplates();
    }),
  );

  const layerSteeringCoordinator = sharedSteeringCoordinatorLayer;
  const layerSteeringDecisions = sharedSteeringDecisionsLayer;
  const layerDrainControl = sharedDrainControlLayer;

  // S1-12: Reuse ambient shared composite sender registry & OutboundDispatcher when composed
  // in production (`runtimeLayer.ts`) so B1 + B2 + C2 share freeze-lift & interrupted-ambiguity recovery.
  const layerSenderRegistry: Layer.Layer<OutboundSenderRegistryPort> = Layer.unwrap(
    Effect.serviceOption(OutboundSenderRegistryPort).pipe(
      Effect.map((opt) =>
        Option.isSome(opt)
          ? Layer.succeed(OutboundSenderRegistryPort, opt.value)
          : OutboundDispatcher.compositeSenderRegistryLayer(),
      ),
    ),
  ).pipe(
    Layer.tap((context) =>
      Effect.gen(function* () {
        const webTransport =
          options.webPreviewTransport ??
          (options.useLoopbackPreviewTransports === true
            ? makeLoopbackWebPreviewTransport().transport
            : undefined);
        const easTransport =
          options.easTransport ??
          (options.useLoopbackPreviewTransports === true
            ? makeLoopbackEasTransport().transport
            : undefined);
        if (webTransport !== undefined) {
          yield* registerWebPreviewSender(webTransport);
        }
        if (easTransport !== undefined) {
          yield* registerEasPreviewSenders(easTransport);
        }
      }).pipe(Effect.provide(context)),
    ),
  );

  const layerDefaultPreviewDispatcher = Layer.effect(
    OutboundDispatcher.OutboundDispatcher,
    Effect.tap(OutboundDispatcher.OutboundDispatcher, (dispatcher) =>
      dispatcher.markInterruptedAmbiguous().pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("factory.b2.mark-interrupted-ambiguous-failed", { cause }),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(
      OutboundDispatcher.layerWith({
        sendTimeoutMs: options.sendTimeoutMs ?? OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
      }),
    ),
    Layer.provide(OutboundDispatcher.compositeSenderLayer.pipe(Layer.provide(layerSenderRegistry))),
    Layer.provide(layerDrainControl),
    Layer.provide(layerSteeringCoordinator),
  );

  const layerPreviewDispatcher: Layer.Layer<
    OutboundDispatcher.OutboundDispatcher,
    never,
    SqlClient.SqlClient
  > = Layer.unwrap(
    Effect.serviceOption(OutboundDispatcher.OutboundDispatcher).pipe(
      Effect.map((opt) =>
        Option.isSome(opt)
          ? Layer.succeed(OutboundDispatcher.OutboundDispatcher, opt.value)
          : layerDefaultPreviewDispatcher,
      ),
    ),
  );

  // S1-17: Fail loudly if built-in verifier manifest registration fails (never swallow silently).
  const layerPlugins = PluginRegistry.layer.pipe(
    Layer.tap((context) =>
      Effect.gen(function* () {
        const host = yield* PluginHostPort;
        yield* host.registerPlugin(WEB_VERIFIER_MANIFEST);
        yield* host.registerPlugin(IOS_VERIFIER_MANIFEST);
      }).pipe(Effect.provide(context)),
    ),
  );

  const layerArtifacts = sharedArtifactsLayer;
  const layerVerdicts = sharedVerdictsLayer;
  const layerEvidenceInvalidation = sharedEvidenceInvalidationLayer;
  const layerInvalidationHook = invalidationHookLayer;

  const layerSnapshots = SnapshotStore.layer;
  const layerSnapshotSampler = SnapshotSampler.layer.pipe(Layer.provide(layerSnapshots));

  const layerVerifierLauncher = VerifierLauncher.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerPlugins, layerArtifacts, layerVerdicts, SteeringTemplateUses.layer),
    ),
  );

  const layerPreviewStore = PreviewStore.layer;
  const layerNativeDetector = NativeChangeDetector.layer;
  const layerPreviewPublisher = PreviewPublisherService.layerWith(options.previewPublisher).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerPreviewStore,
        layerPreviewDispatcher,
        layerSenderRegistry,
        layerVerdicts,
        layerNativeDetector,
        forwardAmbientFactoryCoordinator,
      ),
    ),
  );

  const layerDecisionReadPort = DecisionRpc.decisionReadPortLayer.pipe(
    Layer.provide(layerSteeringDecisions),
  );

  const layerEvidenceRpc = EvidenceRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerArtifacts,
        layerVerdicts,
        SteeringIdentity.layer,
        layerSteeringDecisions,
        forwardAmbientFactoryCoordinator,
      ),
    ),
  );
  const layerSnapshotRpc = SnapshotRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(layerSnapshots, SteeringIdentity.layer)),
  );
  const layerPluginRpc = PluginRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(layerPlugins, SteeringIdentity.layer)),
  );
  const layerPreviewRpc = PreviewRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(layerPreviewPublisher, SteeringIdentity.layer)),
  );
  const layerDecisionRpc = DecisionRpc.layer.pipe(
    Layer.provide(Layer.mergeAll(layerDecisionReadPort, SteeringIdentity.layer)),
  );

  const layerArtifactHttp = ArtifactHttpHandler.layer.pipe(
    Layer.provide(Layer.mergeAll(layerArtifacts, SteeringIdentity.layer)),
  );
  const layerSnapshotHttp = SnapshotHttpHandler.layer.pipe(Layer.provide(layerSnapshots));

  const layerGateways = Layer.mergeAll(
    layerRpcGateway.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerEvidenceRpc,
          layerSnapshotRpc,
          layerPluginRpc,
          layerPreviewRpc,
          layerDecisionRpc,
        ),
      ),
    ),
    layerMediaGateway.pipe(Layer.provide(Layer.mergeAll(layerArtifactHttp, layerSnapshotHttp))),
  );

  return Layer.mergeAll(
    layerTemplates,
    layerGateways,
    layerArtifacts,
    layerVerdicts,
    layerEvidenceInvalidation,
    layerInvalidationHook,
    layerSnapshots,
    layerSnapshotSampler,
    layerPlugins,
    layerVerifierLauncher,
    layerPreviewStore,
    layerNativeDetector,
    layerSenderRegistry,
    layerPreviewPublisher,
    layerDecisionReadPort,
    layerEvidenceRpc,
    layerSnapshotRpc,
    layerPluginRpc,
    layerPreviewRpc,
    layerDecisionRpc,
    layerArtifactHttp,
    layerSnapshotHttp,
  );
};

/**
 * Live Milestone B2 runtime layer mounted in `apps/server/src/orchestration-v2/runtimeLayer.ts`.
 */
export const layer = layerWith();

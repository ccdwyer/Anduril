import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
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
import { PluginHostPort } from "./ports/PluginHostPort.ts";

export interface B2RuntimeOptions {
  readonly webPreviewTransport?: WebPreviewTransport;
  readonly easTransport?: EasTransport;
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

/**
 * Composes the Milestone B2 live runtime with configurable preview transports (loopback defaults
 * when EAS credentials are absent). Keeps `OutboundDispatcher` internal so `FactoryPublishFixture`
 * is unaffected, while sharing `FactoryCoordinator.layer` and `SteeringIdentity.layer` by reference.
 */
export const layerWith = (options: B2RuntimeOptions = {}) => {
  const layerTemplates = Layer.effectDiscard(
    Effect.sync(() => {
      registerB2PromptTemplates();
    }),
  );

  // Share the exact B1 layer references so Effect memoizes one coordinator & identity instance.
  const layerSteeringCoordinator = SteeringCoordinatorAdapter.layer.pipe(
    Layer.provide(Layer.mergeAll(FactoryCoordinator.layer, SteeringIdentity.layer)),
  );
  const layerSteeringDecisions = SteeringDecisions.layer.pipe(
    Layer.provide(layerSteeringCoordinator),
  );
  const layerDrainControl = FactoryDrainControl.layer.pipe(Layer.provide(layerSteeringCoordinator));

  const layerSenderRegistry = OutboundDispatcher.compositeSenderRegistryLayer().pipe(
    Layer.tap((context) =>
      Effect.gen(function* () {
        const webTransport =
          options.webPreviewTransport ?? makeLoopbackWebPreviewTransport().transport;
        const easTransport = options.easTransport ?? makeLoopbackEasTransport().transport;
        yield* registerWebPreviewSender(webTransport);
        yield* registerEasPreviewSenders(easTransport);
      }).pipe(Effect.provide(context)),
    ),
  );

  const layerPreviewDispatcher = OutboundDispatcher.layerWith({
    sendTimeoutMs: options.sendTimeoutMs ?? OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS,
  }).pipe(
    Layer.provide(OutboundDispatcher.compositeSenderLayer.pipe(Layer.provide(layerSenderRegistry))),
    Layer.provide(layerDrainControl),
    Layer.provide(layerSteeringCoordinator),
  );

  const layerPlugins = PluginRegistry.layer.pipe(
    Layer.tap((context) =>
      Effect.gen(function* () {
        const host = yield* PluginHostPort;
        yield* host.registerPlugin(WEB_VERIFIER_MANIFEST);
        yield* host.registerPlugin(IOS_VERIFIER_MANIFEST);
      }).pipe(
        Effect.provide(context),
        Effect.catchCause((cause) =>
          Effect.logWarning("factory.b2.builtin-plugin-registration-failed", { cause }),
        ),
      ),
    ),
  );

  const layerArtifacts = ArtifactStore.layer;
  const layerVerdicts = VerdictStore.layer.pipe(
    Layer.provide(Layer.mergeAll(SteeringIdentity.layer, layerSteeringDecisions)),
  );
  const layerEvidenceInvalidation = EvidenceInvalidation.layer.pipe(
    Layer.provide(Layer.mergeAll(layerArtifacts, layerVerdicts, layerSteeringCoordinator)),
  );
  const layerInvalidationHook = EvidenceInvalidation.invalidationHookLayer.pipe(
    Layer.provide(layerEvidenceInvalidation),
  );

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
      ),
    ),
  );

  const layerDecisionReadPort = DecisionRpc.decisionReadPortLayer.pipe(
    Layer.provide(layerSteeringDecisions),
  );

  const layerEvidenceRpc = EvidenceRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerArtifacts, layerVerdicts, SteeringIdentity.layer, layerSteeringDecisions),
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

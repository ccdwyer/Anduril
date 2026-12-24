import { retainBuild } from "../preview/BuildFiles.ts";
import { FeatureApprovalGateLive } from "../features/FeatureChildProof.ts";
import { type ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  type FactoryAttemptId,
  FactoryIntentRevision,
  FactoryLeaseFence,
  FactoryRequestId,
  type FactoryRunId,
  type FactoryStepId,
} from "@t3tools/contracts/factory";
import type { CriterionPlatform, CriterionSpec } from "@t3tools/contracts/factoryEvidence";
import { WorkerId } from "@t3tools/contracts/factoryFleet";
import {
  type WebVerifierPresetConfig,
  type PluginManifest,
  VerifierPresetConfig,
  type VerifierRunInput,
} from "@t3tools/contracts/factoryPlugins";
import type { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { isOtherServerOnBaseDir } from "../../serverOwnership.ts";
import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { LeasePort } from "../fleet/leases/LeasePort.ts";
import { ProjectRolePort } from "../roles/ProjectRolePort.ts";
import {
  ExecutionLedgerStore,
  type CandidateManifestRecord,
} from "../execution/ExecutionLedgerStore.ts";
import { ApprovalWakeupBridge } from "../execution/ExecutionRuntime.ts";
import { isCurrentCandidate } from "./CandidateRerun.ts";
import { DurableApprovalResumeService } from "../execution/DurableApprovalResumeService.ts";
import { DecisionRetrievalPort } from "../memory/DecisionRetrievalPort.ts";
import * as EvidenceRpc from "../evidence/EvidenceRpc.ts";
import * as ArtifactHttpHandler from "../evidence/artifacts/ArtifactHttpHandler.ts";
import * as ArtifactStore from "../evidence/artifacts/ArtifactStore.ts";
import { isReadableProof } from "../evidence/artifacts/ReadableProof.ts";
import * as DecisionRpc from "../evidence/decisions/DecisionRpc.ts";
import * as SnapshotHttpHandler from "../evidence/snapshots/SnapshotHttpHandler.ts";
import * as SnapshotRpc from "../evidence/snapshots/SnapshotRpc.ts";
import * as SnapshotSampler from "../evidence/snapshots/SnapshotSampler.ts";
import * as SnapshotStore from "../evidence/snapshots/SnapshotStore.ts";
import * as EvidenceInvalidation from "../evidence/verdicts/EvidenceInvalidation.ts";
import * as VerdictStore from "../evidence/verdicts/VerdictStore.ts";
import * as Ideation from "../ideation/IdeationEngine.ts";
import * as PluginRegistry from "../plugins/host/PluginRegistry.ts";
import * as PluginRpc from "../plugins/host/PluginRpc.ts";
import * as VerifierLauncher from "../plugins/host/VerifierLauncher.ts";
import { candidatePresetsMatch } from "../plugins/host/CandidateVerifierPresets.ts";
import {
  makeProductionVerifierRunners,
  makeUnavailableVerifierRunner,
  validateVerifierCandidateInput,
  type ProductionVerifierRunnersOptions,
} from "../plugins/verifiers/VerifierRunnerFactory.ts";
import { ANDROID_VERIFIER_MANIFEST } from "../plugins/verifiers/android/manifest.ts";
import { IOS_VERIFIER_MANIFEST } from "../plugins/verifiers/ios/manifest.ts";
import { WEB_VERIFIER_MANIFEST } from "../plugins/verifiers/web/manifest.ts";
import { projectCheckManifest } from "../execution/ProjectCheckSettings.ts";
import { repositoryManifest } from "../intake/core/RepositorySetup.ts";
import { productsManifest } from "../roles/ProjectProducts.ts";
import { builderModelManifest } from "../execution/BuilderModel.ts";
import { buildsOffMessage } from "../execution/BuildsSwitch.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
import {
  makeLoopbackEasTransport,
  registerEasPreviewSenders,
  type EasTransport,
} from "../preview/EasPreviewSender.ts";
import { makeLiveEasPreviewTransport } from "../preview/LiveEasPreviewTransport.ts";
import {
  makeConfiguredWebPreviewTransport,
  stageVerifiedWebBuild,
  type VerifiedWebBuild,
} from "../preview/LiveWebPreviewTransport.ts";
import * as NativeChangeDetector from "../preview/NativeChangeDetector.ts";
import { currentVerifiedPreview } from "../preview/CandidatePreviewTurn.ts";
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
import { cleanAbandonedBuilds } from "../plugins/verifiers/MobileBuild.ts";
import { registerB2PromptTemplates } from "./templates/b2Templates.ts";
import { ArtifactStorePort } from "../evidence/artifacts/ArtifactStorePort.ts";
import * as B2Gateways from "./VerificationGateways.ts";
import { OutboundSenderRegistryPort } from "../steering/OutboundSenderRegistryPort.ts";
import { PluginHostPort } from "../plugins/host/PluginHostPort.ts";
import { VerdictPort, type EvaluateRunResult } from "../evidence/verdicts/VerdictPort.ts";
import { resolveProjectVerifierSecret } from "./verifierSecrets.ts";

export interface RunVerificationForAttemptInput {
  readonly candidateId?: string;
  readonly verificationFence?: FactoryLeaseFence;
  readonly projectId: ProjectId;
  readonly requestId: FactoryRequestId;
  readonly runId: FactoryRunId;
  readonly stepId: FactoryStepId;
  readonly attemptId: FactoryAttemptId;
  readonly intentRevision?: FactoryIntentRevision;
  readonly headRevision?: typeof TrimmedNonEmptyString.Type;
  readonly buildId?: typeof TrimmedNonEmptyString.Type;
  readonly repoPath?: string;
  readonly viewers?: readonly [SteeringAuthorId, ...Array<SteeringAuthorId>];
  readonly runners?: ReadonlyArray<VerifierLauncher.VerifierPluginRunner>;
}

export interface RunVerificationForAttemptResult {
  readonly skipped: boolean;
  readonly reason: string | null;
  readonly launchedPlugins: ReadonlyArray<string>;
  readonly evaluation: EvaluateRunResult | null;
  readonly candidateBuildDigest?: string | null;
}

/**
 * R2-S1-06: Production B2 verification pipeline (freeze criteria, launch enabled verifiers,
 * and evaluate run + F-9 canary rollback hook). Safe no-op when no verifier plugin is bound.
 */
export class FactoryVerificationPipeline extends Context.Service<
  FactoryVerificationPipeline,
  {
    readonly runVerificationForAttempt: (
      input: RunVerificationForAttemptInput,
    ) => Effect.Effect<RunVerificationForAttemptResult>;
  }
>()("t3/factory/verification/VerificationRuntime/FactoryVerificationPipeline") {}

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
  /** Optional verifier runners registered for `FactoryVerificationPipeline.runVerificationForAttempt`. */
  readonly verifierRunners?: ReadonlyArray<VerifierLauncher.VerifierPluginRunner>;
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
      openWaiverDecision: evidence.openWaiverDecision,
      grantException: evidence.grantException,
      listSnapshotsByRun: snapshots.listSnapshotsByRun,
      setSnapshotProjectConfig: snapshots.setSnapshotProjectConfig,
      listPlugins: plugins.listPlugins,
      bindPluginProject: plugins.bindPluginProject,
      setPluginEnabled: plugins.setPluginEnabled,
      setModelPrice: plugins.setModelPrice,
      setBuilds: plugins.setBuilds,
      firstVersion: plugins.firstVersion,
      saveFirstVersion: plugins.saveFirstVersion,
      listPreviewsByRequest: previews.listByRequest,
      openBuild: previews.openBuild,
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
const forwardAmbientProjectRoles = Layer.unwrap(
  Effect.serviceOption(ProjectRolePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ProjectRolePort, opt.value) : Layer.empty,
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
const forwardAmbientLeases = Layer.unwrap(
  Effect.serviceOption(LeasePort).pipe(
    Effect.map((opt) => (Option.isSome(opt) ? Layer.succeed(LeasePort, opt.value) : Layer.empty)),
  ),
);
const forwardAmbientApprovalWakeupBridge = Layer.unwrap(
  Effect.serviceOption(ApprovalWakeupBridge).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ApprovalWakeupBridge, opt.value) : Layer.empty,
    ),
  ),
);
const forwardAmbientDurableApprovalResume = Layer.unwrap(
  Effect.serviceOption(DurableApprovalResumeService).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(DurableApprovalResumeService, opt.value) : Layer.empty,
    ),
  ),
);
const forwardAmbientSteeringIdentity = Layer.unwrap(
  Effect.gen(function* () {
    const existing = yield* Effect.serviceOption(SteeringIdentity.SteeringIdentity);
    if (Option.isSome(existing)) {
      return Layer.succeed(SteeringIdentity.SteeringIdentity, existing.value);
    }
    const roleStoreOpt = yield* Effect.serviceOption(ProjectRoleStore.ProjectRoleStore);
    const rolePortOpt = yield* Effect.serviceOption(ProjectRolePort);
    if (Option.isSome(roleStoreOpt) && Option.isSome(rolePortOpt)) {
      return ProjectRoleStore.steeringIdentityLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProjectRoleStore.ProjectRoleStore, roleStoreOpt.value),
            Layer.succeed(ProjectRolePort, rolePortOpt.value),
          ),
        ),
      );
    }
    if (Option.isSome(rolePortOpt)) {
      return SteeringIdentity.layerFromProjectRoles().pipe(
        Layer.provide(Layer.succeed(ProjectRolePort, rolePortOpt.value)),
      );
    }
    return SteeringIdentity.layer;
  }),
);
const sharedSteeringCoordinatorLayer = SteeringCoordinatorAdapter.layer.pipe(
  Layer.provide(Layer.mergeAll(forwardAmbientFactoryCoordinator, forwardAmbientSteeringIdentity)),
);
const secretResolver = resolveProjectVerifierSecret;

/** Production runner options. Review marks are judged against the reviewed proof, so it must be passed. */
export const productionVerifierRunnersOptions = (input: {
  readonly reviewStore: NonNullable<ProductionVerifierRunnersOptions["reviewStore"]>;
  readonly reviewProof: NonNullable<ProductionVerifierRunnersOptions["reviewProof"]>;
  readonly enableWeb: boolean;
  readonly enableIos: boolean;
  readonly enableAndroid: boolean;
  readonly previewDir: string | undefined;
  readonly localBuildDir?: string | undefined;
  readonly mobileToolCacheDir?: string | undefined;
  readonly deviceBaseDir?: string | undefined;
}): ProductionVerifierRunnersOptions => {
  const { previewDir } = input;
  return {
    reviewStore: input.reviewStore,
    reviewProof: input.reviewProof,
    enableWeb: input.enableWeb,
    enableIos: input.enableIos,
    enableAndroid: input.enableAndroid,
    secretResolver,
    ...(input.mobileToolCacheDir ? { mobileToolCacheDir: input.mobileToolCacheDir } : {}),
    ...(input.deviceBaseDir ? { deviceBaseDir: input.deviceBaseDir } : {}),
    web: {
      ...(previewDir || input.localBuildDir
        ? {
            onVerifiedBuild: Effect.fn("VerificationRuntime.onVerifiedBuild")(function* (
              build: VerifiedWebBuild & {
                projectId: string;
                preset: WebVerifierPresetConfig;
              },
            ) {
              if (previewDir) yield* stageVerifiedWebBuild(previewDir, build);
              if (input.localBuildDir)
                yield* retainBuild(input.localBuildDir, {
                  ...build,
                  settings: { projectId: build.projectId, preset: build.preset },
                });
            }),
          }
        : {}),
      serveImmutableBuildDir: true,
      runPresetBuildCommand: true,
    },
  };
};

const sharedSteeringDecisionsLayer = SteeringDecisions.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      sharedSteeringCoordinatorLayer,
      forwardAmbientDecisionRetrieval,
      forwardAmbientProjectRoles,
    ),
  ),
);
const sharedDrainControlLayer = FactoryDrainControl.layer.pipe(
  Layer.provide(sharedSteeringCoordinatorLayer),
);
const sharedArtifactsLayer = Layer.unwrap(
  Effect.serviceOption(ArtifactStorePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ArtifactStorePort, opt.value) : ArtifactStore.layer,
    ),
  ),
);
const sharedVerdictsLayer = VerdictStore.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      forwardAmbientSteeringIdentity,
      sharedSteeringDecisionsLayer,
      forwardAmbientProjectRoles,
    ),
  ),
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
    // Layer.tap runs for each consumer. Register once so readback owns the restored listener.
    Layer.build,
    Effect.tap((context) =>
      Effect.gen(function* () {
        const readEnvString = (name: string) =>
          Config.option(Config.String(name)).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
        const envWebPreviewDir = (yield* readEnvString("T3CODE_FACTORY_WEB_PREVIEW_DIR"))?.trim();
        const envWebPreviewBaseUrl = yield* readEnvString("T3CODE_FACTORY_WEB_PREVIEW_BASE_URL");
        const servingLedger = yield* Effect.serviceOption(ExecutionLedgerStore);
        const isPreviewCurrent = Option.isSome(servingLedger)
          ? (candidate: {
              readonly requestId: string;
              readonly runId: string;
              readonly stepId?: string | undefined;
              readonly testedHead: string;
              readonly buildId: string;
            }) =>
              currentVerifiedPreview(
                servingLedger.value,
                FactoryRequestId.make(candidate.requestId),
                candidate.runId,
                "web",
              ).pipe(
                Effect.map((current) => {
                  const candidateStep = candidate.stepId?.startsWith("preview:") ?? false;
                  if (current === null) return !candidateStep;
                  return (
                    current !== undefined &&
                    current.manifest.runId === candidate.runId &&
                    current.manifest.headSha === candidate.testedHead &&
                    current.manifest.buildId === candidate.buildId &&
                    (!candidateStep ||
                      candidate.stepId === `preview:${current.manifest.candidateId}`)
                  );
                }),
                Effect.orElseSucceed(() => false),
              )
          : undefined;
        const webTransport =
          options.webPreviewTransport ??
          (envWebPreviewDir !== undefined && envWebPreviewDir.length > 0
            ? yield* makeConfiguredWebPreviewTransport(
                envWebPreviewDir,
                envWebPreviewBaseUrl,
                isPreviewCurrent,
              )
            : options.useLoopbackPreviewTransports === true
              ? makeLoopbackWebPreviewTransport().transport
              : undefined);
        const envEasProjectId = (yield* readEnvString("T3CODE_FACTORY_EAS_PROJECT_ID"))?.trim();
        const envEasProjectDir = (yield* readEnvString("T3CODE_FACTORY_EAS_PROJECT_DIR"))?.trim();
        const envEasChannel = yield* readEnvString("T3CODE_FACTORY_EAS_CHANNEL");
        const envEasProfile = yield* readEnvString("T3CODE_FACTORY_EAS_PROFILE");
        const previewLedger = yield* Effect.serviceOption(ExecutionLedgerStore);
        const easTransport =
          options.easTransport ??
          (envEasProjectId !== undefined && envEasProjectId.length > 0 && envEasProjectDir
            ? makeLiveEasPreviewTransport({
                easProjectId: envEasProjectId,
                projectDir: envEasProjectDir,
                resolveCandidateWorkspace: Effect.fn("B2Runtime.resolveCandidateWorkspace")(
                  function* (payload) {
                    if (Option.isNone(previewLedger)) return null;
                    const ledger = previewLedger.value;
                    const correlation = yield* ledger.getCorrelationByRequest(payload.requestId);
                    if (Option.isNone(correlation)) return null;
                    const candidate = yield* ledger.getLatestCandidateManifest(
                      correlation.value.correlationId,
                    );
                    if (Option.isNone(candidate)) return null;
                    const manifest = candidate.value;
                    return manifest.requestId === payload.requestId &&
                      manifest.runId === payload.runId &&
                      manifest.headSha === payload.testedHead &&
                      manifest.buildId === payload.buildId
                      ? manifest.workspacePath
                      : null;
                  },
                  Effect.orElseSucceed(() => null),
                ),
                defaultChannel: envEasChannel ?? "preview",
                defaultProfile: envEasProfile ?? "preview",
                expoToken: () => process.env.EXPO_TOKEN,
              })
            : options.useLoopbackPreviewTransports === true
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
    Layer.effectContext,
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

  // S1-17 / R2-S1-11: Register Web, iOS, and Android built-in verifier manifests idempotently.
  // When `T3CODE_FACTORY` is off, log manifest/table errors instead of crashing host boot.
  const BUILTIN_VERIFIER_MANIFESTS: ReadonlyArray<PluginManifest> = [
    WEB_VERIFIER_MANIFEST,
    repositoryManifest,
    projectCheckManifest,
    builderModelManifest,
    productsManifest,
    IOS_VERIFIER_MANIFEST,
    ANDROID_VERIFIER_MANIFEST,
  ];
  const layerPlugins = PluginRegistry.layer.pipe(
    Layer.tap((context) =>
      Effect.gen(function* () {
        const host = yield* PluginHostPort;
        const factoryEnabled = yield* Config.Boolean("T3CODE_FACTORY").pipe(
          Config.withDefault(false),
        );
        for (const manifest of BUILTIN_VERIFIER_MANIFESTS) {
          yield* host.registerPlugin(manifest).pipe(
            Effect.catchIf(
              (error) => !factoryEnabled || error.reason === "invalid_manifest",
              (error) =>
                Effect.logWarning("factory.b2.builtin-verifier-manifest-registration-skipped", {
                  pluginName: manifest.name,
                  pluginVersion: manifest.version,
                  reason: error.reason,
                  message: error.message,
                }),
            ),
          );
        }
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

  const decodePresetConfig = Schema.decodeUnknownOption(VerifierPresetConfig);
  const inferPlatformFromPlugin = (
    pluginName: string,
    config: Readonly<Record<string, unknown>>,
  ): CriterionPlatform => {
    const cfgPlatform = config["platform"];
    if (cfgPlatform === "web" || cfgPlatform === "ios" || cfgPlatform === "android") {
      return cfgPlatform;
    }
    if (pluginName.includes("ios")) return "ios";
    if (pluginName.includes("android")) return "android";
    return "web";
  };

  const layerVerificationPipeline = Layer.effect(
    FactoryVerificationPipeline,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plugins = yield* PluginHostPort;
      const verdicts = yield* VerdictPort;
      const artifacts = yield* ArtifactStorePort;
      const launcher = yield* VerifierLauncher.VerifierLauncher;
      const leases = yield* Effect.serviceOption(LeasePort);
      const coordinatorOpt = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);
      const projectRolesOpt = yield* Effect.serviceOption(ProjectRolePort);
      const executionLedgerOpt = yield* Effect.serviceOption(ExecutionLedgerStore);
      const readEnvString = (name: string) =>
        Config.option(Config.String(name)).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
      const verifiersEnabled = (yield* readEnvString("T3CODE_FACTORY_VERIFIERS_ENABLED")) === "1";
      const previewDir = (yield* readEnvString("T3CODE_FACTORY_WEB_PREVIEW_DIR"))?.trim();
      const webVerifierFlag = yield* readEnvString("T3CODE_FACTORY_WEB_VERIFIER");
      const iosVerifierFlag = yield* readEnvString("T3CODE_FACTORY_IOS_VERIFIER");
      const androidVerifierFlag = yield* readEnvString("T3CODE_FACTORY_ANDROID_VERIFIER");
      const reviewStore = yield* Ideation.IdeationEngine.pipe(Effect.provide(Ideation.layer));
      const serverConfig = yield* Effect.serviceOption(ServerConfig);
      const mobileToolCacheDir = Option.getOrUndefined(
        Option.map(
          serverConfig,
          (config) => `${config.providerStatusCacheDir}/verifier-mobile-builds`,
        ),
      );
      if (verifiersEnabled && !options.verifierRunners)
        yield* Effect.forkScoped(
          Effect.promise((signal) =>
            cleanAbandonedBuilds(
              iosVerifierFlag === "1" || androidVerifierFlag === "1"
                ? mobileToolCacheDir
                : undefined,
              undefined,
              {
                signal,
                isShared: () =>
                  Option.isSome(serverConfig) &&
                  isOtherServerOnBaseDir(serverConfig.value.baseDir, serverConfig.value.stateDir),
              },
            ).catch(() => undefined),
          ),
        );
      const deviceBaseDir = Option.getOrUndefined(
        Option.map(serverConfig, (config) => config.baseDir),
      );
      const resolvedDefaultRunners: ReadonlyArray<VerifierLauncher.VerifierPluginRunner> =
        options.verifierRunners !== undefined
          ? options.verifierRunners
          : verifiersEnabled
            ? makeProductionVerifierRunners(
                productionVerifierRunnersOptions({
                  reviewStore,
                  reviewProof: artifacts,
                  enableWeb: webVerifierFlag !== "0",
                  enableIos: iosVerifierFlag === "1",
                  enableAndroid: androidVerifierFlag === "1",
                  previewDir,
                  localBuildDir: Option.isSome(serverConfig)
                    ? serverConfig.value.providerStatusCacheDir
                    : undefined,
                  mobileToolCacheDir,
                  deviceBaseDir,
                }),
              ).verifierRunners
            : [];
      const defaultRunners = new Map<string, VerifierLauncher.VerifierPluginRunner>(
        resolvedDefaultRunners.map((runner) => [runner.manifest.name, runner]),
      );

      const runVerificationForAttempt: FactoryVerificationPipeline["Service"]["runVerificationForAttempt"] =
        Effect.fn("FactoryVerificationPipeline.runVerificationForAttempt")(function* (input) {
          const allVerifierPlugins = yield* plugins.listPlugins({ kind: "verifier" }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("FactoryVerificationPipeline failed to list verifier plugins", {
                projectId: input.projectId,
                requestId: input.requestId,
                cause,
              }).pipe(Effect.as([] as ReadonlyArray<PluginManifest>)),
            ),
          );
          const projectBindings = yield* plugins.listBindings(input.projectId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("FactoryVerificationPipeline failed to list project bindings", {
                projectId: input.projectId,
                requestId: input.requestId,
                cause,
              }).pipe(
                Effect.as(
                  [] as ReadonlyArray<
                    import("@t3tools/contracts/factoryPlugins").PluginProjectBinding
                  >,
                ),
              ),
            ),
          );
          const manifestByName = new Map<string, PluginManifest>(
            allVerifierPlugins.map((plugin) => [plugin.name, plugin]),
          );
          const enabledVerifierBindings = projectBindings.filter(
            (binding) => binding.enabled && manifestByName.has(binding.pluginName),
          );

          if (enabledVerifierBindings.length === 0) {
            return {
              skipped: true,
              reason: "no_enabled_verifier_bindings",
              launchedPlugins: [],
              evaluation: null,
            } satisfies RunVerificationForAttemptResult;
          }

          const intentRevision =
            input.intentRevision ??
            (Option.isSome(coordinatorOpt)
              ? yield* coordinatorOpt.value
                  .currentIntentRevision(input.requestId)
                  .pipe(Effect.orElseSucceed(() => FactoryIntentRevision.make(1)))
              : FactoryIntentRevision.make(1));

          // Jobs pin a specific commit. Never combine a different attempt's evidence with this run.
          const manifestOpt = Option.isSome(executionLedgerOpt)
            ? yield* (
                input.candidateId !== undefined
                  ? executionLedgerOpt.value.getCandidateManifestById(input.candidateId)
                  : executionLedgerOpt.value
                      .getCorrelationByRequest(input.requestId)
                      .pipe(
                        Effect.flatMap((corrOpt) =>
                          Option.isSome(corrOpt)
                            ? executionLedgerOpt.value.getLatestCandidateManifest(
                                corrOpt.value.correlationId,
                              )
                            : Effect.succeed(Option.none<CandidateManifestRecord>()),
                        ),
                      )
              ).pipe(Effect.orElseSucceed(() => Option.none<CandidateManifestRecord>()))
            : Option.none<CandidateManifestRecord>();
          const manifest = Option.getOrUndefined(manifestOpt);
          if (
            (input.candidateId !== undefined && manifest === undefined) ||
            (manifest !== undefined &&
              (manifest.projectId !== input.projectId ||
                manifest.requestId !== input.requestId ||
                manifest.runId !== input.runId ||
                manifest.stepId !== input.stepId ||
                manifest.attemptId !== input.attemptId))
          ) {
            return {
              skipped: true,
              reason: "candidate_scope_mismatch",
              launchedPlugins: [],
              evaluation: null,
            };
          }
          const headRevisionRaw = manifest?.headSha ?? input.headRevision;
          const buildIdRaw = manifest?.buildId ?? input.buildId;
          const repoPathRaw = manifest?.workspacePath ?? input.repoPath;
          const candidateBuildDigest = manifest?.buildDigest ?? null;

          if (
            headRevisionRaw === undefined ||
            buildIdRaw === undefined ||
            repoPathRaw === undefined ||
            headRevisionRaw.trim().length === 0 ||
            buildIdRaw.trim().length === 0 ||
            repoPathRaw.trim().length === 0
          ) {
            return {
              skipped: true,
              reason: "missing_candidate_manifest",
              launchedPlugins: [],
              evaluation: null,
              candidateBuildDigest,
            } satisfies RunVerificationForAttemptResult;
          }

          const headRevision = TrimmedNonEmptyString.make(headRevisionRaw.trim());
          const buildId = TrimmedNonEmptyString.make(buildIdRaw.trim());
          const repoPath = TrimmedNonEmptyString.make(repoPathRaw.trim());

          // Astra Handoff 2: Require real frozen criteria — never synthesize generic fallback criteria.
          const criteria = yield* verdicts
            .listCriteria(input.requestId, intentRevision)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<CriterionSpec>));

          if (criteria.length === 0) {
            return {
              skipped: true,
              reason: "missing_frozen_criteria",
              launchedPlugins: [],
              evaluation: null,
              candidateBuildDigest,
            } satisfies RunVerificationForAttemptResult;
          }

          const presetChanged =
            "The connection changed during verification. Review its settings and run again.";
          const presetsMatch = manifest
            ? candidatePresetsMatch(
                sql,
                input.projectId,
                manifest.candidateId,
                new Set(criteria.map((criterion) => criterion.platform)),
              ).pipe(Effect.orElseSucceed(() => false))
            : Effect.succeed(true);
          if (!(yield* presetsMatch)) {
            return {
              skipped: true,
              reason: presetChanged,
              launchedPlugins: [],
              evaluation: null,
              candidateBuildDigest,
            };
          }

          let viewers = input.viewers;
          const viewersFromProjectRoles = viewers === undefined;
          if (viewers === undefined && Option.isSome(projectRolesOpt)) {
            const members = yield* projectRolesOpt.value
              .listProjectMembers(input.projectId)
              .pipe(Effect.orElseSucceed(() => []));
            const firstMember = members[0];
            if (firstMember !== undefined) {
              viewers = [firstMember.actorId, ...members.slice(1).map((member) => member.actorId)];
            }
          }
          const proofUnavailable =
            "Ask the project owner to check access to this build’s proof or run verification again.";
          if (viewers === undefined) {
            return {
              skipped: true,
              reason: proofUnavailable,
              launchedPlugins: [],
              evaluation: null,
              candidateBuildDigest,
            };
          }

          const runnerOverrides = new Map<string, VerifierLauncher.VerifierPluginRunner>(
            (input.runners ?? []).map((runner) => [runner.manifest.name, runner]),
          );
          const launchedPlugins: Array<string> = [];
          // The report keeps the latest verdict per criterion. A later pass must not erase a failure.
          const stoppedPlatforms = new Set<CriterionPlatform>();
          let blockedReason: string | null = null;

          for (const binding of enabledVerifierBindings) {
            const pluginManifest = manifestByName.get(binding.pluginName);
            if (pluginManifest === undefined) continue;
            const platform = inferPlatformFromPlugin(binding.pluginName, binding.config);
            const platformCriteria = criteria.filter((item) => item.platform === platform);
            if (platformCriteria.length === 0 || stoppedPlatforms.has(platform)) continue;
            stoppedPlatforms.add(platform);

            // Astra Handoff 2: Require concrete VerifierPresetConfig — never synthesize buildCommand="true".
            const presetOpt = decodePresetConfig(binding.config);
            if (Option.isNone(presetOpt)) {
              blockedReason = "missing_candidate_manifest";
              continue;
            }
            const preset = presetOpt.value;

            const runInput: VerifierRunInput = {
              requestId: input.requestId,
              runId: input.runId,
              stepId: input.stepId,
              attemptId: input.attemptId,
              projectId: input.projectId,
              intentRevision,
              headRevision,
              buildId,
              repoPath,
              viewers,
              criteria: [...platformCriteria],
              preset,
            };

            const validation = validateVerifierCandidateInput(runInput, platform);
            if (!validation.ok) {
              blockedReason = validation.reason ?? "missing_candidate_manifest";
              continue;
            }

            const runner =
              runnerOverrides.get(binding.pluginName) ??
              defaultRunners.get(binding.pluginName) ??
              makeUnavailableVerifierRunner(pluginManifest, platform, reviewStore);

            const authority = manifest && {
              workerId: WorkerId.make(manifest.workerId),
              leaseFence: input.verificationFence ?? FactoryLeaseFence.make(manifest.leaseFence),
            };
            const verifyAuthority =
              authority &&
              Effect.gen(function* () {
                if (
                  !manifest ||
                  Option.isNone(executionLedgerOpt) ||
                  Option.isNone(coordinatorOpt) ||
                  !(yield* isCurrentCandidate(
                    executionLedgerOpt.value,
                    coordinatorOpt.value,
                    manifest,
                    intentRevision,
                  ).pipe(Effect.orElseSucceed(() => false)))
                ) {
                  return yield* new VerifierLauncher.VerifierLauncherError({
                    reason: "stale_fence",
                    message: "candidate_changed",
                  });
                }
                if (!(yield* presetsMatch)) {
                  return yield* new VerifierLauncher.VerifierLauncherError({
                    reason: "stale_fence",
                    message: presetChanged,
                  });
                }
                const valid =
                  Option.isSome(leases) &&
                  (yield* leases.value
                    .verifyActiveFence({
                      requestId: input.requestId,
                      stepId: input.stepId,
                      attemptId: input.attemptId,
                      workerId: authority.workerId,
                      fenceToken: authority.leaseFence,
                    })
                    .pipe(
                      Effect.map((check) => check.valid),
                      Effect.orElseSucceed(() => false),
                    ));
                if (!valid) {
                  return yield* new VerifierLauncher.VerifierLauncherError({
                    reason: "stale_fence",
                    message:
                      "Verification lease expired or was revoked. Rerun on an active worker.",
                  });
                }
              });
            const denied = yield* launcher
              .launch({
                runner,
                runInput,
                viewersFromProjectRoles,
                expectedBindingUpdatedAtMs: binding.updatedAtMs,
                verifyLaunch: FactoryDrainControl.readInstalledControlMode(sql).pipe(
                  Effect.orElseSucceed(() => "freeze" as const),
                  Effect.flatMap((mode) =>
                    mode === "freeze"
                      ? Effect.fail(
                          new VerifierLauncher.VerifierLauncherError({
                            reason: "frozen",
                            message: FactoryDrainControl.FACTORY_FROZEN,
                          }),
                        )
                      : Effect.void,
                  ),
                  Effect.andThen(
                    Option.match(executionLedgerOpt, {
                      // No ledger means builds can't be checked, so nothing is spawned.
                      onNone: () =>
                        Effect.fail(
                          new VerifierLauncher.VerifierLauncherError({
                            reason: "builds_disabled",
                            message: buildsOffMessage("unchecked"),
                          }),
                        ),
                      onSome: (ledger) =>
                        ledger.verifyBuilds(input.projectId).pipe(
                          Effect.mapError(
                            (error) =>
                              new VerifierLauncher.VerifierLauncherError({
                                reason:
                                  error.reason === "builds_disabled" ? "builds_disabled" : "store",
                                message: error.message,
                              }),
                          ),
                        ),
                    }),
                  ),
                ),
                ...authority,
                ...(verifyAuthority && { verifyAuthority }),
              })
              .pipe(
                Effect.tap(({ submittedVerdicts }) =>
                  Effect.sync(() => {
                    launchedPlugins.push(binding.pluginName);
                    if (submittedVerdicts.every((verdict) => verdict.verdict === "pass"))
                      stoppedPlatforms.delete(platform);
                  }),
                ),
                Effect.asVoid,
                Effect.catchIf(
                  (error) =>
                    error.reason === "stale_fence" ||
                    error.reason === "frozen" ||
                    error.reason === "builds_disabled",
                  (error) => Effect.succeed(error),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("FactoryVerificationPipeline verifier launch failed", {
                    projectId: input.projectId,
                    requestId: input.requestId,
                    runId: input.runId,
                    pluginName: binding.pluginName,
                    cause,
                  }),
                ),
              );
            if (denied) {
              return {
                skipped: true,
                reason: denied.reason === "frozen" ? denied.reason : denied.message,
                launchedPlugins,
                evaluation: null,
                candidateBuildDigest,
              };
            }
          }

          if (blockedReason !== null) {
            return {
              skipped: true,
              reason: blockedReason,
              launchedPlugins,
              evaluation: null,
              candidateBuildDigest,
            } satisfies RunVerificationForAttemptResult;
          }

          const evaluation = yield* verdicts
            .evaluateRun({
              requestId: input.requestId,
              runId: input.runId,
              expectedIntentRevision: intentRevision,
              expectedHeadRevision: headRevision,
              expectedBuildId: buildId,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("FactoryVerificationPipeline evaluateRun failed", {
                  projectId: input.projectId,
                  requestId: input.requestId,
                  runId: input.runId,
                  cause,
                }).pipe(Effect.as(null)),
              ),
            );

          // Earlier proof can disappear while another verifier runs. The report only reads metadata.
          if (manifest && evaluation && !evaluation.accounting.blocked) {
            for (const record of evaluation.verdicts) {
              for (const id of record.artifactIds) {
                const proof = yield* artifacts.readBytes(id, viewers[0]).pipe(Effect.result);
                if (proof._tag === "Failure" || !(yield* isReadableProof(proof.success))) {
                  return {
                    skipped: true,
                    reason: proofUnavailable,
                    launchedPlugins,
                    evaluation: null,
                    candidateBuildDigest,
                  };
                }
              }
            }
          }

          // A failed verdict write can leave the previous verifier's pass as the latest row.
          const stalePass = stoppedPlatforms.size > 0 && evaluation?.acceptance.accepted === true;
          const changed = !(yield* presetsMatch);
          return {
            skipped: stalePass || changed,
            reason: changed ? presetChanged : null,
            launchedPlugins,
            evaluation: stalePass || changed ? null : evaluation,
            candidateBuildDigest,
          } satisfies RunVerificationForAttemptResult;
        });

      return FactoryVerificationPipeline.of({ runVerificationForAttempt });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerPlugins,
        layerVerdicts,
        layerArtifacts,
        layerVerifierLauncher,
        forwardAmbientLeases,
        forwardAmbientFactoryCoordinator,
        forwardAmbientProjectRoles,
        forwardAmbientExecutionLedger,
      ),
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
        layerArtifacts,
        layerVerdicts,
        layerNativeDetector,
        forwardAmbientFactoryCoordinator,
        forwardAmbientExecutionLedger,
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
        forwardAmbientSteeringIdentity,
        layerSteeringDecisions,
        forwardAmbientFactoryCoordinator,
        forwardAmbientProjectRoles,
        forwardAmbientExecutionLedger,
      ),
    ),
  );
  const layerSnapshotRpc = SnapshotRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerSnapshots,
        forwardAmbientSteeringIdentity,
        forwardAmbientProjectRoles,
        forwardAmbientExecutionLedger,
      ),
    ),
  );
  const layerPluginRpc = PluginRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerPlugins, forwardAmbientSteeringIdentity, forwardAmbientProjectRoles),
    ),
  );
  const layerPreviewRpc = PreviewRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerPreviewPublisher,
        layerArtifacts,
        layerVerdicts,
        forwardAmbientFactoryCoordinator,
        forwardAmbientExecutionLedger,
        forwardAmbientLeases,
        forwardAmbientSteeringIdentity,
        forwardAmbientProjectRoles,
      ),
    ),
  );
  const layerDecisionRpc = DecisionRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FeatureApprovalGateLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerArtifacts,
              layerVerdicts,
              forwardAmbientExecutionLedger,
              forwardAmbientFactoryCoordinator,
            ),
          ),
        ),
        layerDecisionReadPort,
        layerArtifacts,
        layerVerdicts,
        forwardAmbientFactoryCoordinator,
        forwardAmbientSteeringIdentity,
        forwardAmbientProjectRoles,
        forwardAmbientExecutionLedger,
        forwardAmbientApprovalWakeupBridge,
        forwardAmbientDurableApprovalResume,
      ),
    ),
  );

  const layerArtifactHttp = ArtifactHttpHandler.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerArtifacts, forwardAmbientSteeringIdentity, forwardAmbientProjectRoles),
    ),
  );
  const layerSnapshotHttp = SnapshotHttpHandler.layer.pipe(
    Layer.provide(Layer.mergeAll(layerSnapshots, forwardAmbientProjectRoles)),
  );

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
    layerVerificationPipeline,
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

// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 hashing for default frozen criteria text.
import * as NodeCrypto from "node:crypto";

import {
  CriterionId,
  type CriterionPlatform,
  type CriterionSpec,
  type FactoryAttemptId,
  FactoryIntentRevision,
  type FactoryRequestId,
  type FactoryRunId,
  type FactoryStepId,
  type PluginManifest,
  type ProjectId,
  SteeringAuthorId,
  TrimmedNonEmptyString,
  VerifierPresetConfig,
  type VerifierRunInput,
  type VerifierRunOutput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as FactoryCoordinator from "../FactoryCoordinator.ts";
import { ProjectRolePort } from "../c1/ports/ProjectRolePort.ts";
import { CanaryVersionOverridePort } from "../f/ports/CanaryVersionOverridePort.ts";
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
import { ANDROID_VERIFIER_MANIFEST } from "../plugins/verifiers/android/manifest.ts";
import { IOS_VERIFIER_MANIFEST } from "../plugins/verifiers/ios/manifest.ts";
import { WEB_VERIFIER_MANIFEST } from "../plugins/verifiers/web/manifest.ts";
import * as ProjectRoleStore from "../roles/ProjectRoleStore.ts";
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
import { ArtifactStorePort } from "./ports/ArtifactStorePort.ts";
import * as B2Gateways from "./ports/B2Gateways.ts";
import { OutboundSenderRegistryPort } from "./ports/OutboundSenderRegistryPort.ts";
import { PluginHostPort } from "./ports/PluginHostPort.ts";
import { VerdictPort, type EvaluateRunResult } from "./ports/VerdictPort.ts";

export interface RunVerificationForAttemptInput {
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
>()("t3/factory/b2/B2Runtime/FactoryVerificationPipeline") {}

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
const forwardAmbientProjectRoles = Layer.unwrap(
  Effect.serviceOption(ProjectRolePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(ProjectRolePort, opt.value) : Layer.empty,
    ),
  ),
);
const forwardAmbientCanaryOverride = Layer.unwrap(
  Effect.serviceOption(CanaryVersionOverridePort).pipe(
    Effect.map((opt) =>
      Option.isSome(opt) ? Layer.succeed(CanaryVersionOverridePort, opt.value) : Layer.empty,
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
      forwardAmbientCanaryOverride,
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

  // S1-17 / R2-S1-11: Register Web, iOS, and Android built-in verifier manifests idempotently.
  // When `T3CODE_FACTORY` is off, log manifest/table errors instead of crashing host boot.
  const BUILTIN_VERIFIER_MANIFESTS: ReadonlyArray<PluginManifest> = [
    WEB_VERIFIER_MANIFEST,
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

  const makeUnavailableDriverRunner = (
    manifest: PluginManifest,
    platform: CriterionPlatform,
  ): VerifierLauncher.VerifierPluginRunner => ({
    manifest,
    run: (runInput, ctx) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((recordedAtMs): VerifierRunOutput => ({
          pluginName: manifest.name,
          pluginVersion: manifest.version,
          platform,
          headRevision: runInput.headRevision,
          buildId: runInput.buildId,
          templateRef: TrimmedNonEmptyString.make(ctx.templateRef),
          observations: runInput.criteria.map((criterion) => ({
            criterionId: criterion.criterionId,
            expected: criterion.expectationText,
            observed: `Verifier driver for ${manifest.name} is not attached to this runtime.`,
            verdict: "blocked" as const,
            executed: false,
            blockedCause: "driver_unavailable" as const,
            artifactIds: [],
          })),
          recordedAtMs,
        })),
      ),
  });

  const layerVerificationPipeline = Layer.effect(
    FactoryVerificationPipeline,
    Effect.gen(function* () {
      const plugins = yield* PluginHostPort;
      const verdicts = yield* VerdictPort;
      const launcher = yield* VerifierLauncher.VerifierLauncher;
      const coordinatorOpt = yield* Effect.serviceOption(FactoryCoordinator.FactoryCoordinator);
      const projectRolesOpt = yield* Effect.serviceOption(ProjectRolePort);
      const defaultRunners = new Map<string, VerifierLauncher.VerifierPluginRunner>(
        (options.verifierRunners ?? []).map((runner) => [runner.manifest.name, runner]),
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
                Effect.as([] as ReadonlyArray<import("@t3tools/contracts").PluginProjectBinding>),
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

          const existingCriteria = yield* verdicts
            .listCriteria(input.requestId, intentRevision)
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<CriterionSpec>));

          let criteria = existingCriteria;
          if (criteria.length === 0) {
            const nowMs = yield* Clock.currentTimeMillis;
            const platforms = Array.from(
              new Set(
                enabledVerifierBindings.map((binding) =>
                  inferPlatformFromPlugin(binding.pluginName, binding.config),
                ),
              ),
            );
            const defaultCriteria: Array<CriterionSpec> = platforms.map((platform) => {
              const expectationText = TrimmedNonEmptyString.make(
                `Verify ${platform} acceptance criteria for request ${input.requestId} at intent revision ${intentRevision}.`,
              );
              return {
                criterionId: CriterionId.make(
                  `crit:${input.requestId}:rev${intentRevision}:${platform}`,
                ),
                requestId: input.requestId,
                intentRevision,
                platform,
                title: TrimmedNonEmptyString.make(`Default ${platform} verification check`),
                expectationText,
                textSha256: NodeCrypto.createHash("sha256")
                  .update(expectationText, "utf8")
                  .digest("hex"),
                scopeStepIds: [input.stepId] as const,
                createdAtMs: nowMs,
              };
            });
            criteria = yield* verdicts
              .freezeCriteria({
                requestId: input.requestId,
                intentRevision,
                criteria: defaultCriteria,
              })
              .pipe(Effect.orElseSucceed(() => defaultCriteria));
          }

          let viewers = input.viewers;
          if (viewers === undefined && Option.isSome(projectRolesOpt)) {
            const members = yield* projectRolesOpt.value
              .listProjectMembers(input.projectId)
              .pipe(Effect.orElseSucceed(() => []));
            const firstMember = members[0];
            if (firstMember !== undefined) {
              viewers = [firstMember.actorId, ...members.slice(1).map((member) => member.actorId)];
            }
          }
          const resolvedViewers: readonly [SteeringAuthorId, ...Array<SteeringAuthorId>] =
            viewers ?? [SteeringAuthorId.make("system:verifier")];

          const runnerOverrides = new Map<string, VerifierLauncher.VerifierPluginRunner>(
            (input.runners ?? []).map((runner) => [runner.manifest.name, runner]),
          );
          const headRevision = input.headRevision ?? TrimmedNonEmptyString.make("HEAD");
          const buildId = input.buildId ?? TrimmedNonEmptyString.make(`build:${input.attemptId}`);
          const repoPath = TrimmedNonEmptyString.make(
            (input.repoPath ?? process.cwd()).trim() || ".",
          );
          const launchedPlugins: Array<string> = [];

          for (const binding of enabledVerifierBindings) {
            const manifest = manifestByName.get(binding.pluginName);
            if (manifest === undefined) continue;
            const platform = inferPlatformFromPlugin(binding.pluginName, binding.config);
            const platformCriteria = criteria.filter((item) => item.platform === platform);
            if (platformCriteria.length === 0) continue;

            const presetOpt = decodePresetConfig(binding.config);
            const preset: VerifierRunInput["preset"] = Option.isSome(presetOpt)
              ? presetOpt.value
              : platform === "ios"
                ? {
                    schemaVersion: 1,
                    presetId: TrimmedNonEmptyString.make("default-ios"),
                    platform: "ios",
                    buildCommand: TrimmedNonEmptyString.make("true"),
                    bundleId: TrimmedNonEmptyString.make("com.factory.app"),
                    appLinkSchemes: [],
                    accountProvider: { mode: "none" },
                    login: { mode: "none" },
                  }
                : platform === "android"
                  ? {
                      schemaVersion: 1,
                      presetId: TrimmedNonEmptyString.make("default-android"),
                      platform: "android",
                      buildCommand: TrimmedNonEmptyString.make("true"),
                      packageName: TrimmedNonEmptyString.make("com.factory.app"),
                      appLinkSchemes: [],
                      accountProvider: { mode: "none" },
                      login: { mode: "none" },
                    }
                  : {
                      schemaVersion: 1,
                      presetId: TrimmedNonEmptyString.make("default-web"),
                      platform: "web",
                      buildCommand: TrimmedNonEmptyString.make("true"),
                      previewCommand: TrimmedNonEmptyString.make("true"),
                      targetUrl: TrimmedNonEmptyString.make("http://127.0.0.1:3000"),
                      accountProvider: { mode: "none" },
                      login: { mode: "none" },
                    };

            const runner =
              runnerOverrides.get(binding.pluginName) ??
              defaultRunners.get(binding.pluginName) ??
              makeUnavailableDriverRunner(manifest, platform);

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
              viewers: resolvedViewers,
              criteria: [...platformCriteria],
              preset,
            };

            yield* launcher.launch({ runner, runInput }).pipe(
              Effect.tap(() => Effect.sync(() => launchedPlugins.push(binding.pluginName))),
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

          return {
            skipped: false,
            reason: null,
            launchedPlugins,
            evaluation,
          } satisfies RunVerificationForAttemptResult;
        });

      return FactoryVerificationPipeline.of({ runVerificationForAttempt });
    }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerPlugins,
        layerVerdicts,
        layerVerifierLauncher,
        forwardAmbientFactoryCoordinator,
        forwardAmbientProjectRoles,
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
        forwardAmbientSteeringIdentity,
        layerSteeringDecisions,
        forwardAmbientFactoryCoordinator,
        forwardAmbientProjectRoles,
      ),
    ),
  );
  const layerSnapshotRpc = SnapshotRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerSnapshots, forwardAmbientSteeringIdentity, forwardAmbientProjectRoles),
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
        forwardAmbientSteeringIdentity,
        forwardAmbientProjectRoles,
      ),
    ),
  );
  const layerDecisionRpc = DecisionRpc.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDecisionReadPort,
        forwardAmbientSteeringIdentity,
        forwardAmbientProjectRoles,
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

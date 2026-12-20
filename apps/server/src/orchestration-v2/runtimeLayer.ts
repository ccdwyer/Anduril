import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import * as ServerConfig from "../config.ts";
import * as FactoryCoordinator from "../factory/FactoryCoordinator.ts";
import * as FactoryIngestor from "../factory/FactoryIngestor.ts";
import * as TurnRunawayLimit from "../factory/org/budgets/TurnRunawayLimit.ts";
import * as FeatureDriver from "../factory/features/FeatureDriver.ts";
import * as FeatureScheduler from "../factory/features/FeatureScheduler.ts";
import { FeatureChildProofLive } from "../factory/features/FeatureChildProof.ts";
import * as CandidateVerification from "../factory/verification/CandidateVerification.ts";
import * as FactoryMonitor from "../factory/FactoryMonitor.ts";
import * as FactoryAgentSendGate from "../factory/steering/FactoryAgentSendGate.ts";
import * as FactoryDrainControl from "../factory/steering/FactoryDrainControl.ts";
import * as FactoryStockSendGate from "../factory/steering/FactoryStockSendGate.ts";
import * as OutboundDispatcher from "../factory/steering/OutboundDispatcher.ts";
import * as SteeringCoordinatorAdapter from "../factory/steering/SteeringCoordinatorAdapter.ts";
import * as SteeringRuntime from "../factory/steering/SteeringRuntime.ts";
import * as SteeringSignals from "../factory/steering/SteeringSignals.ts";
import * as B2Runtime from "../factory/verification/VerificationRuntime.ts";
import * as ArtifactStore from "../factory/evidence/artifacts/ArtifactStore.ts";
import * as C1Runtime from "../factory/fleet/FleetRuntime.ts";
import * as C2Runtime from "../factory/intake/IntakeRuntime.ts";
import * as ConcurrencyGate from "../factory/concurrency/ConcurrencyGate.ts";
import { makeWorkflowExecutionBridgeLayer } from "../factory/workflows/WorkflowStarterPort.ts";
import * as DRuntime from "../factory/authoring/AuthoringRuntime.ts";
import * as ERuntime from "../factory/ops/OpsRuntime.ts";
import * as ExecutionLedgerStore from "../factory/execution/ExecutionLedgerStore.ts";
import * as ErrorWatchRuntime from "../factory/errorwatch/ErrorWatchRuntime.ts";
import * as ExecutionRuntime from "../factory/execution/ExecutionRuntime.ts";
import * as FactoryTrustedScriptExecutor from "../factory/execution/FactoryTrustedScriptExecutor.ts";
import * as ProviderMeteredDispatcher from "../factory/execution/ProviderMeteredDispatcher.ts";
import * as WorktreeSessionCoordinator from "../factory/execution/WorktreeSessionCoordinator.ts";
import * as FRuntime from "../factory/improvement/ImprovementRuntime.ts";
import * as IdeationRuntime from "../factory/ideation/IdeationRuntime.ts";
import * as IdeationRoundRunner from "../factory/ideation/IdeationRoundRunner.ts";
import * as IdeationScratchWorkspaces from "../factory/ideation/IdeationScratchWorkspaces.ts";
import * as LiveViewingRuntime from "../factory/liveViewing/LiveViewingRuntime.ts";
import * as MobileDeliveryRuntime from "../factory/mobileDelivery/MobileDeliveryRuntime.ts";
import * as TrustedActionRegistry from "../factory/authoring/registry/TrustedActionRegistry.ts";
import * as AuditLogStore from "../factory/ops/audit/AuditLogStore.ts";
import * as OrgRolePolicyEngine from "../factory/org/policies/OrgRolePolicyEngine.ts";
import * as ProjectRoleStore from "../factory/roles/ProjectRoleStore.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CommandPolicy from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSwitchService from "./ProviderSwitchService.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadForkService from "./ThreadForkService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";

export const layerEventInfrastructure = Layer.mergeAll(
  OrchestrationEventStore.layer,
  OrchestrationCommandReceipts.layer,
);

const layerWorkspaceFoldersProvided = WorkspaceFolders.layer.pipe(
  Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
);

const layerRuntimePolicyProvided = RuntimePolicy.layerFromProjectStore.pipe(
  Layer.provide(layerWorkspaceFoldersProvided),
  Layer.provide(AgentSourceControlEnvironment.layer),
  Layer.provide(ProjectStore.layer),
);

const layerEventStoreProvided = EventStore.layerFromOrchestrationEventStore.pipe(
  Layer.provide(layerEventInfrastructure),
);
const layerCommandReceiptStoreProvided = CommandReceiptStore.layerFromApplicationReceipts.pipe(
  Layer.provide(layerEventInfrastructure),
);

const layerStores = Layer.mergeAll(
  layerEventInfrastructure,
  layerEventStoreProvided,
  ProjectStore.layer,
  layerCommandReceiptStoreProvided,
  EffectOutbox.layer,
  TurnItemPositionStore.layer,
);

// The server provides this same layer to thread subscriptions; memoized, they share one registry.
export const layerEventSink = EventSink.layerFromStores.pipe(
  Layer.provide(Layer.mergeAll(layerStores, ProjectionStore.layer, ThreadViewers.layer)),
);
const layerProjectionMaintenanceProvided = ProjectionMaintenance.layer.pipe(
  Layer.provide(layerStores),
);
const layerLegacyV1ThreadImporterProvided = LegacyV1ThreadImporter.layer.pipe(
  Layer.provide(layerEventSink),
);

export const layerProjectService = ProjectService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      ProjectionStore.layer,
      layerEventSink,
      IdAllocator.layer,
      layerLegacyV1ThreadImporterProvided,
    ),
  ),
);

const layerProviderEventIngestorProvided = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
      GitVcsDriver.layer,
    ),
  ),
);

const layerCheckpointServiceProvided = CheckpointService.layer.pipe(
  Layer.provide(Layer.merge(IdAllocator.layer, layerWorkspaceFoldersProvided)),
);
const layerContextHandoffServiceProvided = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
);

const layerProviderSessionManagerProvided = ProviderSessionManager.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      ProviderInstallationGate.layer,
      ThreadCommandExecutor.layer,
      ThreadViewers.layer,
    ),
  ),
);

const layerProviderAuthServiceProvided = ProviderAuthService.layer.pipe(
  Layer.provide(layerProviderSessionManagerProvided),
);

const layerRunExecutionServiceProvided = RunExecutionService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      McpAppModelContext.layer,
      PreviewAgentActivity.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      ThreadViewers.layer,
      IdAllocator.layer,
      layerProviderEventIngestorProvided,
      TurnItemPositionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);

const layerProviderTurnStartServiceProvided = ProviderTurnStartService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      BackgroundCompactionService.layer,
      layerContextHandoffServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ProjectStore.layer,
      layerProviderSessionManagerProvided,
      layerProviderAuthServiceProvided,
      layerRunExecutionServiceProvided,
      TurnItemPositionStore.layer,
    ),
  ),
);

const layerProviderTurnControlServiceProvided = ProviderTurnControlService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerEventSink, McpAppModelContext.layer, layerProviderSessionManagerProvided),
  ),
);
const layerRuntimeRequestServiceProvided = RuntimeRequestService.layer.pipe(
  Layer.provide(layerProviderSessionManagerProvided),
);
const layerCheckpointRollbackServiceProvided = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      layerProviderSessionManagerProvided,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerCheckpointCaptureServiceProvided = CheckpointCaptureService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerCheckpointServiceProvided,
      layerEventSink,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerRunFinalizationServiceProvided = RunFinalizationService.layer.pipe(
  Layer.provide(layerCheckpointCaptureServiceProvided),
);

const layerOrchestratorProvided = Orchestrator.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      BackgroundCompactionService.layer,
      layerCheckpointServiceProvided,
      CommandPolicy.layer,
      layerStores,
      layerEventSink,
      layerCommandReceiptStoreProvided,
      layerContextHandoffServiceProvided,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      layerProviderEventIngestorProvided,
      layerProviderSessionManagerProvided,
      ProviderSwitchService.layer,
      layerRunExecutionServiceProvided,
      ThreadForkService.layer,
    ),
  ),
);

// One scanner serves the wizard's scan and imports, so imports can reuse its candidates.
const layerAgentSessionScannerProvided = AgentSessionScanner.layer.pipe(
  Layer.provide(ProviderSessionRuntime.layer),
);
const layerAgentSessionImporterProvided = AgentSessionImporter.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerAgentSessionScannerProvided,
      layerProjectService,
      layerOrchestratorProvided,
      layerEventSink,
      IdAllocator.layer,
      ProviderSessionRuntime.layer,
      ThreadCommandExecutor.layer,
      layerProjectionMaintenanceProvided,
    ),
  ),
);

const layerThreadManagementProvided = ThreadManagementService.layerWithLegacyImporter.pipe(
  Layer.provide(
    Layer.mergeAll(
      // B1 Steering: refuses agent sends up or across a running factory request (Fable Q10).
      FactoryAgentSendGate.layer,
      layerOrchestratorProvided,
      layerLegacyV1ThreadImporterProvided,
      layerCommandReceiptStoreProvided,
      layerProviderSessionManagerProvided,
    ),
  ),
);
export const layerProjectSetupScriptRunner = ProjectSetupScriptRunner.layer.pipe(
  Layer.provide(layerProjectService),
  // Whether a thread came from a linked environment, which skips setup.
  Layer.provide(ProjectionStore.layer),
);
const layerManagedProjectFoldersProvided = ManagedProjectFolders.layer.pipe(
  Layer.provide(layerProjectService),
);
const layerThreadLaunchProvided = ThreadLaunchService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerProjectSetupScriptRunner,
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerCommandReceiptStoreProvided,
      layerEventSink,
      IdAllocator.layer,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerThreadImportProvided = ThreadImportService.layer.pipe(
  Layer.provide(Layer.merge(layerEventSink, layerThreadManagementProvided)),
);
const layerWorkflowsProvided = WorkflowRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      ThreadIssueService.layer.pipe(Layer.provide(layerOrchestratorProvided)),
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
  // Layers memoize by reference, so these are the links Settings and agents use.
  Layer.provide(PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer))),
);
const layerSecretRequestsProvided = SecretRequests.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
// Cards are shown from /mcp and answered over WebSocket; one instance serializes both.
const layerFeedbackStoreProvided = FeedbackStore.layer.pipe(
  Layer.provide(layerThreadManagementProvided),
);
const layerScheduledTaskProvided = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      layerManagedProjectFoldersProvided,
      layerSecretRequestsProvided,
      ProcessRunner.layer,
    ),
  ),
);
const layerThreadWorkspaceServiceProvided = ThreadWorkspaceService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerManagedProjectFoldersProvided,
      layerThreadManagementProvided,
      layerScheduledTaskProvided,
    ).pipe(Layer.provideMerge(layerProjectService)),
  ),
);
const layerProviderContinuationWorkerProvided = ProviderContinuationService.layer.pipe(
  Layer.provide(Layer.merge(layerThreadManagementProvided, IdAllocator.layer)),
);
const layerThreadTitleRegenerationProvided = ThreadTitleRegenerationService.layer.pipe(
  Layer.provide(Layer.merge(layerThreadManagementProvided, ProjectStore.layer)),
);
const layerEffectExecutorProvided = EffectWorker.layerExecutor.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerRunFinalizationServiceProvided,
      layerCheckpointRollbackServiceProvided,
      layerProviderSessionManagerProvided,
      layerProviderTurnControlServiceProvided,
      layerProviderTurnStartServiceProvided,
      layerRuntimeRequestServiceProvided,
      layerThreadTitleRegenerationProvided,
      layerThreadManagementProvided,
      layerProjectionMaintenanceProvided,
    ),
  ),
);
const layerEffectWorkerProvided = EffectWorker.layer.pipe(
  Layer.provide(Layer.merge(layerStores, layerEffectExecutorProvided)),
);
const layerProviderRuntimeRecoveryProvided = ProviderRuntimeRecoveryService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      layerEffectWorkerProvided,
      layerStores,
      layerEventSink,
      IdAllocator.layer,
    ),
  ),
);

const layerMcpAppRequestsProvided = McpAppRequests.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      McpAppModelContext.layer,
      layerOrchestratorProvided,
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
    ),
  ),
);

const layerMcpSignInProvided = McpSignIn.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
      McpSignInNotices.layer.pipe(Layer.provide(Layer.merge(layerEventSink, IdAllocator.layer))),
    ),
  ),
);

/**
 * The orchestration graph over the services it reads and drives but does not own: provider
 * adapters and their continuation queue, runtime policy, projections, command output, text
 * generation, and worktree restore.
 * Production provides them with `layerLeaves`; tests provide their own, so both run this graph.
 */
export const layerCore = Layer.mergeAll(
  DelegateLaunches.layer,
  BackgroundCompactionService.layer,
  layerOrchestratorProvided,
  layerMcpAppRequestsProvided,
  layerMcpSignInProvided,
  layerThreadManagementProvided,
  layerEffectWorkerProvided,
  layerProviderSessionManagerProvided,
  layerProviderAuthServiceProvided,
  layerProviderRuntimeRecoveryProvided,
  layerProjectionMaintenanceProvided,
  layerLegacyV1ThreadImporterProvided,
  layerProviderContinuationWorkerProvided,
  layerThreadTitleRegenerationProvided,
);

const layerLeaves = Layer.mergeAll(
  ProviderAdapterRegistry.layerFromProviderInstanceRegistry,
  // The adapters' drivers take this same layer, so memoization shares one queue.
  ProviderContinuationRequests.layer,
  layerRuntimePolicyProvided,
  ProjectionStore.layer,
  CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer))),
  TextGeneration.layer.pipe(Layer.provide(ProviderInstallationGate.layer)),
  // Terminal launch restores through it, so turn start still runs setup.
  layerThreadWorktreeRestore,
);

// B1 live progress: the same layer reference as the ingestor and monitor, so one coordinator.
// Kept out of layerCore so test graphs built on it need no factory services.
const layerCoreWithFactoryCoordinator = Layer.mergeAll(layerCore, FactoryCoordinator.layer);

// B1 Steering: native steer receipts, queued for SteeringRuntime's acknowledger. Provided over a
// whole graph, never inside layerCore, so the ingestor every sibling memoizes gets it and test
// graphs built on layerCore can provide their own.
const layerSteeringSignals = SteeringSignals.layer.pipe(
  Layer.provide(SteeringSignals.layerReceipts),
);

export const layer = layerCoreWithFactoryCoordinator.pipe(
  Layer.provideMerge(layerLeaves),
  Layer.provide(layerSteeringSignals),
);

export const layerScheduledTask = layerScheduledTaskProvided.pipe(Layer.provide(layerLeaves));

// S1-03 / R2-S1-01 / R2-S3-03 / R2-S3-09: Build C1 guard ports, ProjectRoleStore-backed
// SteeringIdentity, durable stateDir-backed AuditLogStore, and shared ArtifactStore BEFORE
// ERuntime & FactoryCoordinator so every guard, deleter, and RPC shares one live instance with zero circularity.
const layerFactoryC1Guards = C1Runtime.layerGuardPorts;
const layerFactorySteeringIdentity = ProjectRoleStore.steeringIdentityLayer.pipe(
  Layer.provide(layerFactoryC1Guards),
);
const layerFactoryArtifactStore = ArtifactStore.layerWithRoles.pipe(
  Layer.provide(layerFactoryC1Guards),
);
const layerFactoryAuditLog = Layer.unwrap(
  Effect.gen(function* () {
    const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const envStateDirOpt = yield* Config.option(Config.String("T3_FACTORY_STATE_DIR")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const resolvedStateDir =
      (Option.isSome(serverConfigOpt) ? serverConfigOpt.value.stateDir : undefined) ??
      Option.getOrUndefined(envStateDirOpt);
    return resolvedStateDir !== undefined
      ? AuditLogStore.layerWith({ stateDir: resolvedStateDir })
      : AuditLogStore.layer;
  }),
);
const layerFactoryEFoundation = Layer.mergeAll(
  layerFactoryAuditLog,
  OrgRolePolicyEngine.layer.pipe(
    Layer.provide(Layer.mergeAll(layerFactoryC1Guards, layerFactoryAuditLog)),
  ),
);
const layerFactoryFMemory = FRuntime.layerMemory.pipe(Layer.provide(layerFactoryEFoundation));
const layerFactoryE = ERuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryC1Guards,
      layerFactoryEFoundation,
      layerFactoryFMemory,
      layerFactoryArtifactStore,
    ),
  ),
);
const layerFactoryCoordinatorGuards = Layer.mergeAll(layerFactoryC1Guards, layerFactoryE);
const layerFactoryCoordinator = FactoryCoordinator.layer.pipe(
  Layer.provide(layerFactoryCoordinatorGuards),
);

// Readiness and intake must see the same effective publication, including canaries.
const layerFactoryWorkflowBridge = makeWorkflowExecutionBridgeLayer();
const layerFactoryC1 = C1Runtime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryCoordinator,
      layerFactoryCoordinatorGuards,
      layerFactoryWorkflowBridge,
    ),
  ),
);

// R2-S4-15: Mount Milestone D target stores ahead of FRuntime so CanaryController & ImprovementRpc
// enforce requireTargetStore: true with zero circularity, while FRuntime's CanaryVersionOverridePort
// flows into both B2Runtime (R2-S4-03 auto-rollback) and DRuntime (R2-S4-09 effective version).
const layerFactoryDTargetStores = DRuntime.layerTargetStores;
const layerFactoryF = FRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerFactoryC1, layerFactoryE, layerFactoryFMemory, layerFactoryDTargetStores),
  ),
);

// S1-12: Single shared composite sender registry & OutboundDispatcher instance across B1 + B2 + C2
// so freeze-lift (`FactoryControlLift`) and startup interrupted-ambiguity recovery cover preview
// and workflow effects as well as the B1 publish fixture.
const layerFactorySenderRegistry = OutboundDispatcher.compositeSenderRegistryLayer();
const layerFactorySteeringCoordinator = SteeringCoordinatorAdapter.layer.pipe(
  Layer.provide(Layer.mergeAll(layerFactoryCoordinator, layerFactorySteeringIdentity)),
);
const layerFactoryDrainControl = FactoryDrainControl.layer.pipe(
  Layer.provide(Layer.mergeAll(layerFactorySteeringCoordinator, layerFactoryAuditLog)),
);
const layerFactoryOutboundDispatcher = Layer.effect(
  OutboundDispatcher.OutboundDispatcher,
  Effect.tap(OutboundDispatcher.OutboundDispatcher, (dispatcher) =>
    dispatcher.markInterruptedAmbiguous().pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("factory.outbound.mark-interrupted-ambiguous-failed", { cause }),
      ),
    ),
  ),
).pipe(
  Layer.provide(
    OutboundDispatcher.layerWith({ sendTimeoutMs: OutboundDispatcher.DEFAULT_SEND_TIMEOUT_MS }),
  ),
  Layer.provide(
    OutboundDispatcher.compositeSenderLayer.pipe(Layer.provide(layerFactorySenderRegistry)),
  ),
  Layer.provide(layerFactoryDrainControl),
  Layer.provide(layerFactorySteeringCoordinator),
  Layer.provide(layerFactoryCoordinatorGuards),
);

// S1-01 / S4-06 / R2-S4-03 / Execution Plane: Mount shared ExecutionLedgerStore and
// ApprovalWakeupBridge BEFORE B2Runtime/C2Runtime/DRuntime so verification, C2->D correlation,
// and DecisionRpc approval wakeups share one live instance with zero circularity.
const layerFactoryExecutionLedger = ExecutionLedgerStore.layer;
const layerFactoryApprovalWakeupBridge = ExecutionRuntime.makeApprovalWakeupBridgeLayer();
const layerFactoryTrustedActions = TrustedActionRegistry.layerWith({ workspaceDir: process.cwd() });

// S1-01 / S4-06 / R2-S4-03: Wire B2Runtime (sharing ArtifactStorePort, ProjectRoleStore-backed
// SteeringIdentity, DecisionRetrievalPort, CanaryVersionOverridePort, ExecutionLedgerStore, and
// ApprovalWakeupBridge) and invalidationHookLayer.
const layerFactoryB2 = B2Runtime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryAuditLog,
      layerFactoryC1,
      layerFactoryCoordinator,
      layerFactoryCoordinatorGuards,
      layerFactorySteeringIdentity,
      layerFactoryArtifactStore,
      layerFactoryFMemory,
      layerFactoryF,
      layerFactorySenderRegistry,
      layerFactoryOutboundDispatcher,
      layerFactoryExecutionLedger,
      layerFactoryApprovalWakeupBridge,
    ),
  ),
);
const layerFactoryInvalidationHook = B2Runtime.invalidationHookLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryCoordinator,
      layerFactoryCoordinatorGuards,
      layerFactorySteeringIdentity,
      layerFactoryArtifactStore,
      layerFactoryFMemory,
      layerFactoryF,
    ),
  ),
);

const layerSteeringDependencies = Layer.mergeAll(
  layerFactoryCoordinator,
  layerFactoryCoordinatorGuards,
  layerFactoryFMemory,
  layerFactoryInvalidationHook,
  layerFactorySenderRegistry,
  layerFactoryOutboundDispatcher,
  layerThreadManagementProvided,
  layerFactorySteeringIdentity,
  // B1 Steering: what upstream holds of a continuation, read before it goes on.
  layerCommandReceiptStoreProvided,
);

const layerFactoryC2 = C2Runtime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryCoordinator,
      layerFactoryCoordinatorGuards,
      layerFactoryB2,
      layerFactoryC1,
      layerFactorySenderRegistry,
      layerFactoryOutboundDispatcher,
      layerFactoryWorkflowBridge,
      layerFactoryExecutionLedger,
    ),
  ),
);
const layerFactoryIdeation = IdeationRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryC1,
      layerFactoryExecutionLedger,
      layerFactoryB2,
      layerFactoryCoordinator,
    ),
  ),
);
const layerFactoryWorktreeCoordinator = WorktreeSessionCoordinator.layer.pipe(
  Layer.provide(Layer.mergeAll(layerFactoryExecutionLedger, layerFactoryC1, layerFactoryIdeation)),
);
const layerFactoryExecutionDispatchers = Layer.mergeAll(
  ProviderMeteredDispatcher.layerWithState().pipe(
    Layer.provide(
      Layer.mergeAll(
        layerFactoryExecutionLedger,
        layerFactoryWorktreeCoordinator,
        layerFactoryC1,
        layerFactoryE,
        layerFactoryFMemory,
        ExecutionRuntime.makeLiveAgentTurnTransportLayer().pipe(
          Layer.provide(
            Layer.mergeAll(
              layerThreadLaunchProvided,
              layerThreadManagementProvided,
              layerProviderSessionManagerProvided,
            ),
          ),
        ),
      ),
    ),
  ),
  FactoryTrustedScriptExecutor.layer.pipe(Layer.provide(layerFactoryTrustedActions)),
);
// Composed after the dispatchers: the worktree coordinator they need already depends on ideation.
const layerFactoryIdeationRounds = Layer.mergeAll(
  IdeationRoundRunner.layer,
  IdeationScratchWorkspaces.layerWithSweeps,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryIdeation,
      layerFactoryExecutionDispatchers,
      layerFactoryExecutionLedger,
      layerFactoryC1,
      layerFactoryWorktreeCoordinator,
      layerFactoryB2,
    ),
  ),
);
const layerFactoryD = DRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ConcurrencyGate.layerFromEnv.pipe(Layer.provide(layerFactoryCoordinator)),
      layerFactoryCoordinator,
      layerFactoryCoordinatorGuards,
      layerFactorySteeringIdentity,
      layerFactoryC1,
      layerFactoryC2,
      layerFactoryE,
      layerFactoryF,
      layerFactoryFMemory,
      layerFactoryDTargetStores,
      layerFactoryTrustedActions,
      layerFactoryExecutionLedger,
      layerFactoryWorktreeCoordinator,
      layerFactoryExecutionDispatchers,
      layerFactoryWorkflowBridge,
    ),
  ),
);
const layerFactoryExecution = ExecutionRuntime.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryCoordinator,
      layerFactoryExecutionLedger,
      layerFactoryWorktreeCoordinator,
      layerFactoryApprovalWakeupBridge,
      layerFactoryTrustedActions,
      layerFactoryExecutionDispatchers,
      layerFactoryB2,
      layerFactoryC1,
      layerFactoryD,
      layerFactoryE,
      layerThreadLaunchProvided,
      layerThreadManagementProvided,
      layerProviderSessionManagerProvided,
    ),
  ),
);
const layerFactoryLiveViewing = LiveViewingRuntime.layer.pipe(
  Layer.provide(Layer.mergeAll(layerFactoryC1, layerFactoryEFoundation)),
);
// M7-1 error watch, owner side: it reverts through Delivery's ExecutionRpc, composed after C2.
const layerFactoryErrorWatch = ErrorWatchRuntime.layer.pipe(
  Layer.provide(Layer.mergeAll(layerFactoryC1, layerFactoryExecution, layerFactoryExecutionLedger)),
);

const layerFeatureProof = FeatureChildProofLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerFactoryArtifactStore,
      layerFactoryB2,
      layerFactoryExecutionLedger,
      layerFactoryCoordinator,
    ),
  ),
);
const layerFeatures = FeatureDriver.layer.pipe(
  Layer.provide(FeatureScheduler.approvalGateLayer.pipe(Layer.provide(layerFeatureProof))),
  Layer.provide(
    FeatureScheduler.layer.pipe(
      Layer.provide(Layer.mergeAll(layerFactoryC2, layerFactoryE, layerFeatureProof)),
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      layerFactoryB2,
      layerFactoryExecutionLedger,
      layerFactoryC1,
      layerFeatureProof,
      layerFactoryCoordinator,
    ),
  ),
);
export const layerProduction = Layer.mergeAll(
  layerCommandReceiptStoreProvided,
  layerFeatures,
  CandidateVerification.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerFactoryB2,
        layerFactoryC1,
        layerFactoryExecutionLedger,
        layerFactoryCoordinator,
      ),
    ),
  ),
  // B1 live progress: off unless T3CODE_FACTORY=1. Both share one guarded coordinator (layers
  // memoize by reference), so live delivery sees every append and every guard runs on registerAttempt.
  FactoryIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerFactoryCoordinator,
        layerFactoryCoordinatorGuards,
        layerFactoryB2,
        SteeringRuntime.layerTurnHooks.pipe(Layer.provide(layerSteeringDependencies)),
        SteeringRuntime.layerAdmission.pipe(Layer.provide(layerSteeringDependencies)),
        layerEventSink,
      ),
    ),
  ),
  // Per-turn runaway limit: off unless T3CODE_FACTORY=1; report-only unless set to enforce.
  TurnRunawayLimit.layer.pipe(Layer.provide(layerEventSink)),
  // B1 Steering: routing, acknowledgments and its startup work, on the same guarded coordinator.
  SteeringRuntime.layerWorkers.pipe(Layer.provide(layerSteeringDependencies)),
  SteeringRuntime.layerRpc.pipe(Layer.provide(layerSteeringDependencies)),
  Layer.mergeAll(
    layerFactoryB2,
    layerFactoryC1,
    layerFactoryC2,
    layerFactoryD,
    layerFactoryE,
    layerFactoryF,
    layerFactoryLiveViewing,
    layerFactoryExecution,
    layerFactoryErrorWatch,
    ProjectRoleStore.formerMemberSweepLayer.pipe(
      Layer.provide(Layer.mergeAll(layerFactoryC1Guards, layerFactoryAuditLog)),
    ),
    layerFactoryIdeation,
    layerFactoryIdeationRounds,
    layerFactorySenderRegistry,
    layerFactoryOutboundDispatcher,
    MobileDeliveryRuntime.layer,
  ),
  FactoryStockSendGate.layer.pipe(Layer.provide(layerSteeringDependencies)),
  FactoryMonitor.layer.pipe(
    Layer.provide(Layer.merge(layerFactoryCoordinator, layerProviderSessionManagerProvided)),
  ),
  WorktreeBranchSync.layer.pipe(Layer.provide(layerThreadManagementProvided)),
  layerCoreWithFactoryCoordinator.pipe(Layer.provide(layerFactoryCoordinatorGuards)),
  layerManagedProjectFoldersProvided,
  layerThreadLaunchProvided,
  layerThreadImportProvided,
  layerScheduledTaskProvided,
  layerWorkflowsProvided,
  layerThreadWorkspaceServiceProvided,
  layerSecretRequestsProvided,
  layerFeedbackStoreProvided,
  GuestShareService.layer.pipe(Layer.provide(layerOrchestratorProvided)),
  UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(Layer.merge(layerThreadManagementProvided, layerOrchestratorProvided)),
  ),
  layerAgentSessionScannerProvided,
  layerAgentSessionImporterProvided,
  EffectOutbox.layerPruneWorker.pipe(Layer.provide(EffectOutbox.layer)),
).pipe(
  Layer.provide(ResourceCleanupService.layer.pipe(Layer.provide(layerScheduledTaskProvided))),
  Layer.provideMerge(layerLeaves),
  Layer.provideMerge(layerProjectService),
  Layer.provide(Scheduler.layer),
  Layer.provideMerge(layerEventInfrastructure),
  Layer.provide(layerSteeringSignals),
);

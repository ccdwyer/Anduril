import {
  CLIENT_GUARDED_RPC_SCOPES,
  type DeviceListInput,
  clientRpcRequiredScopes,
  containsSecretReference,
  authScopeRequiredResponse,
  AssetCreateUrlInput,
  AuthAccessReadScope,
  ServerSettingsPatch,
  ProviderInstanceMutation,
  requiredScopesForServerSettingsPatch,
  requiredScopesForProjectMutation,
  ProjectMutation,
  SecretRequestAnswerInput,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthDiagnosticsReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthTerminalOperateScope,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadLaunchInput,
  AuthTerminalReadScope,
  type AuthEnvironmentScope,
  EnvironmentAuthorizationError,
  FACTORY_AUTHORING_WS_METHODS,
  FACTORY_CHECKPOINT_WS_METHODS,
  FACTORY_COMPLIANCE_WS_METHODS,
  FACTORY_DECISION_WS_METHODS,
  FACTORY_EVIDENCE_WS_METHODS,
  FACTORY_EXECUTION_WS_METHODS,
  FACTORY_FLEET_WS_METHODS,
  FACTORY_IDEATION_WS_METHODS,
  FACTORY_IMPROVEMENT_WS_METHODS,
  FACTORY_INTAKE_WS_METHODS,
  FACTORY_LIVE_VIEWING_WS_METHODS,
  FACTORY_MEMORY_WS_METHODS,
  FACTORY_ORG_WS_METHODS,
  FACTORY_PLUGIN_WS_METHODS,
  FACTORY_PREVIEW_WS_METHODS,
  FACTORY_PROVIDERS_WS_METHODS,
  FACTORY_ROLES_WS_METHODS,
  FACTORY_SNAPSHOT_WS_METHODS,
  FACTORY_STEERING_WS_METHODS,
  FACTORY_TEMPLATE_WS_METHODS,
  FACTORY_WORKFLOW_COMP_WS_METHODS,
  FACTORY_WS_METHODS,
  RpcScopeAuthorization,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import { isProviderSignOutPrompt } from "../orchestration-v2/CommandPolicy.ts";

type WsRpcMethod = RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"];

export const RPC_REQUIRED_SCOPES = {
  ...CLIENT_GUARDED_RPC_SCOPES,
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.getTurnDiff]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.searchThreads]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.searchThread]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getThreadTitles]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.launchThread]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: AuthOrchestrationReadScope,
  [ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsMutate]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverProbe]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetConfig]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetNpmRelease]: AuthOrchestrationReadScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.serverUpdateProvider]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthStart]: AuthProvidersManageScope,
  [WS_METHODS.providerConsumeResetCredit]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthComplete]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewayServers]: AuthOrchestrationReadScope,
  [WS_METHODS.mcpServerIcons]: AuthOrchestrationReadScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.chatGptReconnectProfile]: AuthProvidersManageScope,
  [WS_METHODS.chatGptImportProfile]: AuthProvidersManageScope,
  [WS_METHODS.chatGptHandoffSubscribe]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthRespond]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthCancel]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthLogout]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthSubscribe]: AuthProvidersManageScope,
  [WS_METHODS.providerInstallStart]: AuthProvidersManageScope,
  [WS_METHODS.providerInstallCancel]: AuthProvidersManageScope,
  [WS_METHODS.providerInstallSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.providerInstallRemove]: AuthProvidersManageScope,
  [WS_METHODS.serverUpdateServer]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverUpdateServerWithProgress]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCommitDesktopUpdate]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverUpsertKeybinding]: AuthSettingsWriteScope,
  [WS_METHODS.serverRemoveKeybinding]: AuthSettingsWriteScope,
  [WS_METHODS.serverGetStorageCleanupReport]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetDatabaseStorage]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetSettings]: AuthOrchestrationReadScope,
  [WS_METHODS.toolsList]: AuthOrchestrationReadScope,
  // Other agents' configs can name private URLs and commands; only someone who manages agents sees them.
  [WS_METHODS.toolsAgentMcpServers]: AuthProvidersManageScope,
  [WS_METHODS.peerLinksList]: AuthAccessReadScope,
  // Names only, so a client that reads threads can open a linked environment's.
  [WS_METHODS.peerLinksNames]: AuthOrchestrationReadScope,
  // A linked environment's thread is read as this one's own are.
  [WS_METHODS.peerLinksSubscribeThread]: AuthOrchestrationReadScope,
  [WS_METHODS.peerLinksThreadHistoryPage]: AuthOrchestrationReadScope,
  [WS_METHODS.peerLinksThreadItem]: AuthOrchestrationReadScope,
  // Moving a thread drives the linked environment through this one's link.
  [WS_METHODS.threadHandoffOptions]: AuthOrchestrationReadScope,
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverUpdateSettings]: AuthSettingsWriteScope,
  [WS_METHODS.serverSearchAcpRegistry]: AuthOrchestrationReadScope,
  [WS_METHODS.serverPrepareAcpRegistryAgent]: AuthProvidersManageScope,
  [WS_METHODS.serverUninstallAcpRegistryManagedBinary]: AuthProvidersManageScope,
  [WS_METHODS.serverAcceptAcpRegistryUrlAuth]: AuthProvidersManageScope,
  [WS_METHODS.serverListAcpRegistrySessions]: AuthOrchestrationReadScope,
  [WS_METHODS.serverImportAcpRegistrySession]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverDeleteAcpRegistrySession]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverListAcpRegistryProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetProviderRuntimeModeLimits]: AuthOrchestrationReadScope,
  [WS_METHODS.serverSetAcpRegistryProvider]: AuthProvidersManageScope,
  [WS_METHODS.serverDisableAcpRegistryProvider]: AuthProvidersManageScope,
  [WS_METHODS.serverLogoutAcpRegistry]: AuthProvidersManageScope,
  [WS_METHODS.serverDiscoverSourceControl]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetTraceDiagnostics]: AuthDiagnosticsReadScope,
  [WS_METHODS.serverGetProcessDiagnostics]: AuthDiagnosticsReadScope,
  // Thread load balancing reads host load, so it needs thread scope rather than diagnostics scope.
  [WS_METHODS.serverGetHostResources]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetProcessResourceHistory]: AuthDiagnosticsReadScope,
  [WS_METHODS.serverGetResourceTelemetryHistory]: AuthDiagnosticsReadScope,
  [WS_METHODS.serverRetryResourceTelemetry]: AuthDiagnosticsReadScope,
  [WS_METHODS.serverGetUsageSummary]: AuthDiagnosticsReadScope,
  [WS_METHODS.serverRefreshUsageRates]: AuthDiagnosticsReadScope,
  [WS_METHODS.serverSignalProcess]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverReportClientActivity]: AuthOrchestrationReadScope,
  [WS_METHODS.scheduledTasksSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.workflowsSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.workflowsCounts]: AuthOrchestrationReadScope,
  [WS_METHODS.workflowsGet]: AuthOrchestrationReadScope,
  [WS_METHODS.workflowsAbout]: AuthOrchestrationReadScope,
  [WS_METHODS.workflowsGetDefinition]: AuthFilesystemReadScope,
  [WS_METHODS.secretsAnswerRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
  // Delivery logs hold request bodies, so they need the same scope as the URL.
  [WS_METHODS.scheduledTasksListWebhookDeliveries]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksGetWebhookDelivery]: AuthOrchestrationOperateScope,
  [WS_METHODS.cloudGetRelayClientStatus]: AuthRelayReadScope,
  [WS_METHODS.cloudInstallRelayClient]: AuthRelayWriteScope,
  [WS_METHODS.pullRequestsList]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsListStats]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsFilterOptions]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsSummary]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRouting]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRoutingIdentity]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsStack]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsLinkedThreads]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsDetail]: AuthOrchestrationReadScope,
  [WS_METHODS.issuesList]: AuthOrchestrationReadScope,
  [WS_METHODS.issuesDetail]: AuthOrchestrationReadScope,
  [WS_METHODS.issuesComments]: AuthOrchestrationReadScope,
  [WS_METHODS.issuesTemplates]: AuthOrchestrationReadScope,
  [WS_METHODS.issuesCandidates]: AuthOrchestrationReadScope,
  [WS_METHODS.issuesLinkedThreads]: AuthOrchestrationReadScope,
  [WS_METHODS.issueTrackersList]: AuthOrchestrationReadScope,
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  [WS_METHODS.pullRequestsPreview]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsChecks]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsActivity]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsReviewGuide]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsThreadComments]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsDiffFileContents]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsFilesViewed]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsChangeBreakdown]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsInvalidate]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsReportState]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsSubscribeRefreshes]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsReviewerCandidates]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsLabelCandidates]: AuthOrchestrationReadScope,
  [WS_METHODS.sourceControlLookupRepository]: AuthOrchestrationReadScope,
  [WS_METHODS.sourceControlAppAccess]: AuthOrchestrationReadScope,
  [WS_METHODS.sourceControlStarred]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeProjectClones]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsListEntries]: AuthFilesystemReadScope,
  [WS_METHODS.projectsListIgnoredFiles]: AuthFilesystemReadScope,
  [WS_METHODS.projectsReadFile]: AuthFilesystemReadScope,
  [WS_METHODS.projectsSearchContents]: AuthFilesystemReadScope,
  [WS_METHODS.projectsSearchEntries]: AuthFilesystemReadScope,
  [WS_METHODS.projectsWriteFile]: AuthFilesystemWriteScope,
  [WS_METHODS.projectsEnsureScratch]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateNew]: AuthOrchestrationOperateScope,
  [WS_METHODS.shellOpenInEditor]: AuthOrchestrationOperateScope,
  [WS_METHODS.filesystemBrowse]: AuthFilesystemReadScope,
  [WS_METHODS.workspaceListFolders]: AuthFilesystemReadScope,
  // The command text comes out of a file in the project folder.
  [WS_METHODS.workspaceLayoutCommands]: AuthFilesystemReadScope,
  [WS_METHODS.workspaceScanFolders]: AuthFilesystemReadScope,
  [WS_METHODS.workspaceTaskFolder]: AuthFilesystemReadScope,
  [WS_METHODS.filesystemGetMetadata]: AuthFilesystemReadScope,
  [WS_METHODS.agentSessionsScan]: AuthOrchestrationReadScope,
  [WS_METHODS.agentSessionsImport]: AuthOrchestrationOperateScope,
  [WS_METHODS.assetsCreateUrl]: AuthOrchestrationReadScope,
  [WS_METHODS.assetsPersistChatAttachments]: AuthOrchestrationOperateScope,
  [WS_METHODS.attachmentsCreateUploadUrl]: AuthOrchestrationOperateScope,
  [WS_METHODS.attachmentsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.providerUploadFeedback]: AuthOrchestrationOperateScope,
  [WS_METHODS.mcpAppsCallTool]: AuthOrchestrationOperateScope,
  [WS_METHODS.mcpAppsToolInfo]: AuthOrchestrationReadScope,
  [WS_METHODS.mcpAppsReadResource]: AuthOrchestrationReadScope,
  [WS_METHODS.mcpAppsUpdateModelContext]: AuthOrchestrationOperateScope,
  [WS_METHODS.subscribeVcsStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeVcsBranch]: AuthOrchestrationReadScope,
  [WS_METHODS.vcsRefreshBranch]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeWorktreeSetup]: AuthOrchestrationReadScope,
  [WS_METHODS.worktreeSetupCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.subscribeResourceTelemetry]: AuthDiagnosticsReadScope,
  [WS_METHODS.vcsRefreshStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.gitResolvePullRequest]: AuthOrchestrationReadScope,
  [WS_METHODS.vcsListRefs]: AuthOrchestrationReadScope,
  [WS_METHODS.reviewGetBranchCommits]: AuthFilesystemReadScope,
  [WS_METHODS.reviewGetDiffPreview]: AuthFilesystemReadScope,
  [WS_METHODS.reviewGetDiffFileContents]: AuthFilesystemReadScope,
  [WS_METHODS.terminalOpen]: AuthTerminalOperateScope,
  [WS_METHODS.terminalAttach]: AuthTerminalOperateScope,
  [WS_METHODS.terminalObserve]: AuthTerminalReadScope,
  [WS_METHODS.terminalWrite]: AuthTerminalOperateScope,
  [WS_METHODS.terminalResize]: AuthTerminalOperateScope,
  [WS_METHODS.terminalClear]: AuthTerminalOperateScope,
  [WS_METHODS.terminalClose]: AuthTerminalOperateScope,
  [WS_METHODS.subscribeTerminalMetadata]: AuthTerminalReadScope,
  [WS_METHODS.previewOpen]: AuthPreviewOperateScope,
  [WS_METHODS.previewResize]: AuthPreviewOperateScope,
  [WS_METHODS.previewAdjust]: AuthPreviewOperateScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  [WS_METHODS.previewList]: AuthOrchestrationReadScope,
  [WS_METHODS.previewClearProfile]: AuthPreviewOperateScope,
  [WS_METHODS.previewReportProfiles]: AuthPreviewOperateScope,
  [WS_METHODS.previewReportStatus]: AuthPreviewOperateScope,
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.subscribePreviewEvents]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeHtmlPreviewTheme]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeDiscoveredLocalServers]: AuthOrchestrationReadScope,
  [WS_METHODS.deviceConfigure]: AuthSettingsWriteScope,
  [WS_METHODS.deviceTestHost]: AuthSettingsWriteScope,
  [WS_METHODS.deviceEasAccount]: AuthSettingsWriteScope,
  [WS_METHODS.deviceSimlockIdentity]: AuthSettingsWriteScope,
  [WS_METHODS.deviceList]: AuthOrchestrationReadScope,
  [WS_METHODS.deviceOpen]: AuthOrchestrationOperateScope,
  [WS_METHODS.deviceClose]: AuthOrchestrationOperateScope,
  [WS_METHODS.deviceShutdown]: AuthOrchestrationOperateScope,
  [WS_METHODS.deviceDetail]: AuthOrchestrationReadScope,
  [WS_METHODS.deviceAction]: AuthOrchestrationOperateScope,
  [WS_METHODS.subscribeDeviceState]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeServerConfig]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeServerLifecycle]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeAuthAccess]: AuthAccessReadScope,
  // B1 live progress
  [FACTORY_WS_METHODS.subscribeActivity]: AuthOrchestrationReadScope,
  // B1 steering
  [FACTORY_STEERING_WS_METHODS.getComposerState]: AuthOrchestrationReadScope,
  [FACTORY_STEERING_WS_METHODS.send]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.confirm]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.withdraw]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.clarify]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.stop]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.escalate]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.releaseStop]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.setControl]: AuthOrchestrationOperateScope,
  // B2 evidence, snapshots, plugins, preview, and decisions
  [FACTORY_EVIDENCE_WS_METHODS.listArtifacts]: AuthOrchestrationReadScope,
  [FACTORY_EVIDENCE_WS_METHODS.getArtifact]: AuthOrchestrationReadScope,
  [FACTORY_EVIDENCE_WS_METHODS.getRunReport]: AuthOrchestrationReadScope,
  [FACTORY_EVIDENCE_WS_METHODS.openWaiverDecision]: AuthOrchestrationOperateScope,
  [FACTORY_EVIDENCE_WS_METHODS.grantException]: AuthOrchestrationOperateScope,
  [FACTORY_SNAPSHOT_WS_METHODS.listByRun]: AuthOrchestrationReadScope,
  [FACTORY_SNAPSHOT_WS_METHODS.setProjectConfig]: AuthOrchestrationOperateScope,
  [FACTORY_PLUGIN_WS_METHODS.list]: AuthOrchestrationReadScope,
  [FACTORY_PLUGIN_WS_METHODS.bindProject]: AuthOrchestrationOperateScope,
  [FACTORY_PLUGIN_WS_METHODS.setEnabled]: AuthOrchestrationOperateScope,
  [FACTORY_PREVIEW_WS_METHODS.listByRequest]: AuthOrchestrationReadScope,
  [FACTORY_PREVIEW_WS_METHODS.publish]: AuthOrchestrationOperateScope,
  [FACTORY_PREVIEW_WS_METHODS.reconcile]: AuthOrchestrationOperateScope,
  [FACTORY_DECISION_WS_METHODS.listForRequest]: AuthOrchestrationReadScope,
  [FACTORY_DECISION_WS_METHODS.getDecision]: AuthOrchestrationReadScope,
  [FACTORY_DECISION_WS_METHODS.decide]: AuthOrchestrationOperateScope,
  // C1 shared machine fleet, project roles, and checkpoints
  [FACTORY_FLEET_WS_METHODS.listWorkers]: AuthOrchestrationReadScope,
  [FACTORY_FLEET_WS_METHODS.enrollWorker]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.updateLabels]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.drainWorker]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.revokeWorker]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.listLeases]: AuthOrchestrationReadScope,
  [FACTORY_FLEET_WS_METHODS.getSchedulerState]: AuthOrchestrationReadScope,
  [FACTORY_FLEET_WS_METHODS.getRequestPlacement]: AuthOrchestrationReadScope,
  [FACTORY_ROLES_WS_METHODS.whoami]: AuthOrchestrationReadScope,
  [FACTORY_ROLES_WS_METHODS.listProjectMembers]: AuthOrchestrationReadScope,
  [FACTORY_ROLES_WS_METHODS.setProjectRole]: AuthOrchestrationOperateScope,
  [FACTORY_ROLES_WS_METHODS.revokeProjectRole]: AuthOrchestrationOperateScope,
  [FACTORY_CHECKPOINT_WS_METHODS.listForRequest]: AuthOrchestrationReadScope,
  [FACTORY_CHECKPOINT_WS_METHODS.getCheckpoint]: AuthOrchestrationReadScope,
  // C2 intake plugins and reusable workflow composition
  [FACTORY_INTAKE_WS_METHODS.listWorkItems]: AuthOrchestrationReadScope,
  [FACTORY_INTAKE_WS_METHODS.getWorkItem]: AuthOrchestrationReadScope,
  [FACTORY_INTAKE_WS_METHODS.submitManualPush]: AuthOrchestrationOperateScope,
  [FACTORY_INTAKE_WS_METHODS.listCursors]: AuthOrchestrationReadScope,
  [FACTORY_INTAKE_WS_METHODS.triggerPollNow]: AuthOrchestrationOperateScope,
  [FACTORY_WORKFLOW_COMP_WS_METHODS.getCompositionTree]: AuthOrchestrationReadScope,
  [FACTORY_WORKFLOW_COMP_WS_METHODS.cancelNode]: AuthOrchestrationOperateScope,
  [FACTORY_WORKFLOW_COMP_WS_METHODS.listPilotWorkflows]: AuthOrchestrationReadScope,
  // D admin workflow authoring and versioned prompt templates (admin RBAC enforced server-side)
  [FACTORY_AUTHORING_WS_METHODS.listDefinitions]: AuthOrchestrationReadScope,
  [FACTORY_AUTHORING_WS_METHODS.getDefinition]: AuthOrchestrationReadScope,
  [FACTORY_AUTHORING_WS_METHODS.exportDefinition]: AuthOrchestrationReadScope,
  [FACTORY_AUTHORING_WS_METHODS.listDrafts]: AuthOrchestrationReadScope,
  [FACTORY_AUTHORING_WS_METHODS.saveDraft]: AuthOrchestrationOperateScope,
  [FACTORY_AUTHORING_WS_METHODS.validateDefinition]: AuthOrchestrationReadScope,
  [FACTORY_AUTHORING_WS_METHODS.publishDraft]: AuthOrchestrationOperateScope,
  [FACTORY_AUTHORING_WS_METHODS.rollbackVersion]: AuthOrchestrationOperateScope,
  [FACTORY_AUTHORING_WS_METHODS.runDryRun]: AuthOrchestrationOperateScope,
  [FACTORY_AUTHORING_WS_METHODS.listTrustedActions]: AuthOrchestrationReadScope,
  [FACTORY_AUTHORING_WS_METHODS.listEditorRoles]: AuthOrchestrationReadScope,
  [FACTORY_TEMPLATE_WS_METHODS.listTemplates]: AuthOrchestrationReadScope,
  [FACTORY_TEMPLATE_WS_METHODS.getTemplateVersion]: AuthOrchestrationReadScope,
  [FACTORY_TEMPLATE_WS_METHODS.createTemplateVersion]: AuthOrchestrationOperateScope,
  // E org policies, credentials, budgets, provider qualification, and compliance
  [FACTORY_ORG_WS_METHODS.getRolePolicies]: AuthOrchestrationReadScope,
  [FACTORY_ORG_WS_METHODS.setProjectPolicy]: AuthOrchestrationOperateScope,
  [FACTORY_ORG_WS_METHODS.listCredentials]: AuthOrchestrationReadScope,
  [FACTORY_ORG_WS_METHODS.rotateCredential]: AuthOrchestrationOperateScope,
  [FACTORY_ORG_WS_METHODS.revokeCredential]: AuthOrchestrationOperateScope,
  [FACTORY_ORG_WS_METHODS.getBudgetUsage]: AuthOrchestrationReadScope,
  [FACTORY_ORG_WS_METHODS.setBudgetCap]: AuthOrchestrationOperateScope,
  [FACTORY_ORG_WS_METHODS.listAttributableOutcomes]: AuthOrchestrationReadScope,
  [FACTORY_PROVIDERS_WS_METHODS.listCompatibilityMatrix]: AuthOrchestrationReadScope,
  [FACTORY_PROVIDERS_WS_METHODS.getHarnessProfile]: AuthOrchestrationReadScope,
  [FACTORY_PROVIDERS_WS_METHODS.setDeploymentProviderEnabled]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.queryAuditLog]: AuthOrchestrationReadScope,
  [FACTORY_COMPLIANCE_WS_METHODS.exportAuditLog]: AuthOrchestrationReadScope,
  [FACTORY_COMPLIANCE_WS_METHODS.setRetentionPolicy]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.requestArtifactDeletion]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.createLegalHold]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.releaseLegalHold]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.getRecoveryStatus]: AuthOrchestrationReadScope,
  [FACTORY_COMPLIANCE_WS_METHODS.markManualReconciliationComplete]: AuthOrchestrationOperateScope,
  // F long-term scoped decision memory and reviewed improvement
  [FACTORY_MEMORY_WS_METHODS.retrieveDecisions]: AuthOrchestrationReadScope,
  [FACTORY_MEMORY_WS_METHODS.setProjectRetrievalEnabled]: AuthOrchestrationOperateScope,
  [FACTORY_MEMORY_WS_METHODS.deleteDecisionFromMemory]: AuthOrchestrationOperateScope,
  [FACTORY_MEMORY_WS_METHODS.setDecisionProtection]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.listFailureClusters]: AuthOrchestrationReadScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.getClusterRuns]: AuthOrchestrationReadScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.createDataSplit]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.createProposal]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.runOfflineEval]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.recordOwnerDecision]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.startCanary]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.rollbackCanary]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.getOutcomeReport]: AuthOrchestrationReadScope,
  // Optional Release · Live Viewing (LV-1..LV-5, off by default per project)
  [FACTORY_LIVE_VIEWING_WS_METHODS.getProjectSetting]: AuthOrchestrationReadScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.setProjectEnabled]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.grantRunViewer]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.issueViewerGrant]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.revokeViewer]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.startSession]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.authorizeCaptureSource]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.reportStreamEvent]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.getSessionState]: AuthOrchestrationReadScope,
  // Factory Execution Plane
  [FACTORY_EXECUTION_WS_METHODS.getCorrelation]: AuthOrchestrationReadScope,
  [FACTORY_EXECUTION_WS_METHODS.getCandidateManifest]: AuthOrchestrationReadScope,
  [FACTORY_EXECUTION_WS_METHODS.deliverMergedPr]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.revertRun]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.resumeApprovedRuns]: AuthOrchestrationOperateScope,
  // Factory PM Ideation, YOLO/YEET & Screenshot Annotations
  [FACTORY_IDEATION_WS_METHODS.getSession]: AuthOrchestrationReadScope,
  [FACTORY_IDEATION_WS_METHODS.listScreenshotAnnotations]: AuthOrchestrationReadScope,
  [FACTORY_IDEATION_WS_METHODS.startSession]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.submitAnswers]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.overrideAnswer]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.acceptVersion]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.selectShortPath]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.approveDrafts]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.setYolo]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.setYeet]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.submitScreenshotAnnotations]: AuthOrchestrationOperateScope,
} as const satisfies Readonly<Record<WsRpcMethod, AuthEnvironmentScope>>;

export function requiredScopeForRpcMethod(method: string): AuthEnvironmentScope {
  if (!Object.hasOwn(RPC_REQUIRED_SCOPES, method)) {
    throw new Error(`RPC method ${method} has no declared authorization scope.`);
  }
  const requiredScope = RPC_REQUIRED_SCOPES[method as WsRpcMethod];
  if (requiredScope === undefined) {
    throw new Error(`RPC method ${method} has no declared authorization scope.`);
  }
  return requiredScope;
}

export const rpcAuthorizationError = (requiredScope: AuthEnvironmentScope) =>
  new EnvironmentAuthorizationError({
    message: `The authenticated token is missing required scope: ${requiredScope}.`,
    ...authScopeRequiredResponse(requiredScope),
  });

const SettingsUpdate = Schema.Struct({
  patch: ServerSettingsPatch,
  providerInstanceMutation: Schema.optionalKey(ProviderInstanceMutation),
});
// Middleware receives the payload already decoded, so it is checked against the decoded shape.
const decodeSettingsUpdate = Schema.decodeUnknownSync(Schema.toType(SettingsUpdate));

const requiredScopesForSettingsUpdate = (payload: unknown) => {
  const input = decodeSettingsUpdate(payload);
  const scopes = requiredScopesForServerSettingsPatch(input.patch);
  if (input.providerInstanceMutation === undefined) return scopes;
  return Object.values(input.patch).every((value) => value === undefined)
    ? [AuthProvidersManageScope]
    : [...new Set([...scopes, AuthProvidersManageScope])];
};

const decodeProjectMutation = Schema.decodeUnknownSync(ProjectMutation);
const decodeAssetCreateUrlInput = Schema.decodeUnknownSync(AssetCreateUrlInput);
const decodeSecretRequestAnswer = Schema.decodeUnknownSync(SecretRequestAnswerInput);

/**
 * A queued edit that omits `attachments` keeps the queued ones, which a payload cannot show;
 * ThreadMessageIntake.dispatchCommand decides that case.
 */
const sendsProviderSignOutPrompt = (method: string, payload: unknown): boolean => {
  if (method === ORCHESTRATION_V2_WS_METHODS.launchThread) {
    const message = (payload as OrchestrationV2ThreadLaunchInput).initialMessage;
    return message !== undefined && isProviderSignOutPrompt(message);
  }
  if (method !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand) return false;
  const command = payload as OrchestrationV2Command;
  switch (command.type) {
    case "message.dispatch":
      return isProviderSignOutPrompt(command);
    case "queued-run.edit":
      return (
        command.attachments !== undefined &&
        isProviderSignOutPrompt({ text: command.text, attachments: command.attachments })
      );
    case "delegated_task.request":
      return isProviderSignOutPrompt({ text: command.task, attachments: [] });
    default:
      return false;
  }
};

const requiredScopesForRpcCall = (
  method: string,
  payload: unknown,
): ReadonlyArray<AuthEnvironmentScope> => {
  if (method === WS_METHODS.serverRetryResourceTelemetry) {
    return [AuthEnvironmentMaintainScope, AuthDiagnosticsReadScope];
  }
  if (method === WS_METHODS.assetsCreateUrl) {
    const { resource } = decodeAssetCreateUrlInput(payload);
    return [
      resource._tag === "workspace-file" ||
      resource._tag === "media-file" ||
      resource._tag === "draft-workspace-file" ||
      (resource._tag === "native-app-icon" && resource.app._tag === "app-path")
        ? AuthFilesystemReadScope
        : AuthOrchestrationReadScope,
    ];
  }
  if (method === WS_METHODS.serverUpdateSettings) return requiredScopesForSettingsUpdate(payload);
  // These send the credential they are given to a URL the caller names, as a saved setting would.
  if (
    (method === WS_METHODS.deviceSimlockIdentity ||
      method === WS_METHODS.deviceEasAccount ||
      method === WS_METHODS.serverListTextGeneratorModels) &&
    containsSecretReference(payload)
  ) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  // A reference answer has the server read a secret the caller names, as a saved reference does.
  // Typed values can use any field names, so the answer's type decides, not its shape.
  if (
    method === WS_METHODS.secretsAnswerRequest &&
    decodeSecretRequestAnswer(payload).answer.type === "reference"
  ) {
    return [AuthOrchestrationOperateScope, AuthProvidersManageScope];
  }
  if (method === WS_METHODS.projectsMutate) {
    return requiredScopesForProjectMutation(decodeProjectMutation(payload));
  }
  const guarded = clientRpcRequiredScopes(method, payload);
  const scopes = guarded.length > 0 ? guarded : [requiredScopeForRpcMethod(method)];
  return sendsProviderSignOutPrompt(method, payload)
    ? [...scopes, AuthProvidersManageScope]
    : scopes;
};

/**
 * `onAuthorized` runs once after an authorized request succeeds; for a stream
 * RPC, that is when the stream completes. Every RPC passes through here, so it
 * is the one place to observe requests without wrapping each handler.
 */
export const layer = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  onAuthorized?: (method: string, payload: unknown) => Effect.Effect<void>,
) =>
  Layer.succeed(RpcScopeAuthorization)((effect, { rpc, payload }) => {
    const requiredScopes = requiredScopesForRpcCall(rpc._tag, payload);
    const requiredScope = requiredScopes.find((scope) => !scopes.includes(scope));
    if (requiredScope !== undefined) return Effect.fail(rpcAuthorizationError(requiredScope));
    return onAuthorized === undefined
      ? effect
      : Effect.tap(effect, () => onAuthorized(rpc._tag, payload));
  });

/** Retrying can install or restart tools even though ordinary listing is readable. */
export const requiredScopeForDeviceList = (input: DeviceListInput): AuthEnvironmentScope =>
  input.retryHostId || input.updateTool
    ? AuthOrchestrationOperateScope
    : AuthOrchestrationReadScope;

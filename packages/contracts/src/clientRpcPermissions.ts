import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { FACTORY_AUTHORING_WS_METHODS } from "./factoryAuthoring.ts";
import { FACTORY_COMPLIANCE_WS_METHODS } from "./factoryCompliance.ts";
import { FACTORY_DECISION_WS_METHODS } from "./factoryDecisionsRpc.ts";
import { FACTORY_EVIDENCE_WS_METHODS } from "./factoryEvidence.ts";
import { FACTORY_EXECUTION_WS_METHODS } from "./factoryExecution.ts";
import { FACTORY_ERROR_WATCH_WS_METHODS } from "./factoryErrorWatch.ts";
import { FACTORY_FLEET_WS_METHODS } from "./factoryFleet.ts";
import { FACTORY_IDEATION_WS_METHODS } from "./factoryIdeation.ts";
import { FACTORY_MOBILE_DELIVERY_WS_METHODS } from "./factoryMobileDelivery.ts";
import { FACTORY_IMPROVEMENT_WS_METHODS } from "./factoryImprovement.ts";
import { FACTORY_INTAKE_WS_METHODS } from "./factoryIntake.ts";
import { FACTORY_LIVE_VIEWING_WS_METHODS } from "./factoryLiveViewing.ts";
import { FACTORY_MEMORY_WS_METHODS } from "./factoryMemory.ts";
import { FACTORY_ORG_WS_METHODS } from "./factoryOrg.ts";
import { FACTORY_PLUGIN_WS_METHODS } from "./factoryPlugins.ts";
import { FACTORY_PREVIEW_WS_METHODS } from "./factoryPreview.ts";
import { FACTORY_PROVIDERS_WS_METHODS } from "./factoryProviders.ts";
import { FACTORY_ROLES_WS_METHODS } from "./factoryRoles.ts";
import { FACTORY_SNAPSHOT_WS_METHODS } from "./factorySnapshots.ts";
import { FACTORY_STEERING_WS_METHODS } from "./factorySteeringRpc.ts";
import { FACTORY_TEMPLATE_WS_METHODS } from "./factoryPromptTemplates.ts";
import { FACTORY_WORKFLOW_COMP_WS_METHODS } from "./factoryWorkflows.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  // All Factory commands share the server policy. Project and run checks stay in the handlers.
  [FACTORY_STEERING_WS_METHODS.send]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.confirm]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.withdraw]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.clarify]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.stop]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.escalate]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.releaseStop]: AuthOrchestrationOperateScope,
  [FACTORY_STEERING_WS_METHODS.setControl]: AuthOrchestrationOperateScope,
  [FACTORY_EVIDENCE_WS_METHODS.openWaiverDecision]: AuthOrchestrationOperateScope,
  [FACTORY_EVIDENCE_WS_METHODS.grantException]: AuthOrchestrationOperateScope,
  [FACTORY_SNAPSHOT_WS_METHODS.setProjectConfig]: AuthOrchestrationOperateScope,
  [FACTORY_PLUGIN_WS_METHODS.bindProject]: AuthOrchestrationOperateScope,
  [FACTORY_PLUGIN_WS_METHODS.setEnabled]: AuthOrchestrationOperateScope,
  [FACTORY_PLUGIN_WS_METHODS.setModelPrice]: AuthEnvironmentMaintainScope,
  [FACTORY_PLUGIN_WS_METHODS.setBuilds]: AuthOrchestrationOperateScope,
  [FACTORY_PLUGIN_WS_METHODS.firstVersion]: AuthSourceControlWriteScope,
  [FACTORY_PLUGIN_WS_METHODS.saveFirstVersion]: AuthSourceControlWriteScope,
  [FACTORY_PREVIEW_WS_METHODS.openBuild]: AuthOrchestrationOperateScope,
  [FACTORY_PREVIEW_WS_METHODS.publish]: AuthOrchestrationOperateScope,
  [FACTORY_PREVIEW_WS_METHODS.reconcile]: AuthOrchestrationOperateScope,
  [FACTORY_DECISION_WS_METHODS.decide]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.enrollWorker]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.updateLabels]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.drainWorker]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.resumeWorker]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.revokeWorker]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.registerCheck]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.reissueWorkerSetup]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.removeCheck]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.setBuilder]: AuthOrchestrationOperateScope,
  [FACTORY_FLEET_WS_METHODS.setCheckRoute]: AuthOrchestrationOperateScope,
  [FACTORY_ROLES_WS_METHODS.setProjectRole]: AuthOrchestrationOperateScope,
  [FACTORY_ROLES_WS_METHODS.revokeProjectRole]: AuthOrchestrationOperateScope,
  [FACTORY_INTAKE_WS_METHODS.submitManualPush]: AuthOrchestrationOperateScope,
  [FACTORY_INTAKE_WS_METHODS.triggerPollNow]: AuthOrchestrationOperateScope,
  [FACTORY_INTAKE_WS_METHODS.restartWorkItem]: AuthOrchestrationOperateScope,
  [FACTORY_INTAKE_WS_METHODS.setWorkItemKind]: AuthOrchestrationOperateScope,
  [FACTORY_WORKFLOW_COMP_WS_METHODS.cancelNode]: AuthOrchestrationOperateScope,
  [FACTORY_AUTHORING_WS_METHODS.saveDraft]: AuthOrchestrationOperateScope,
  [FACTORY_AUTHORING_WS_METHODS.publishDraft]: AuthOrchestrationOperateScope,
  [FACTORY_AUTHORING_WS_METHODS.rollbackVersion]: AuthOrchestrationOperateScope,
  [FACTORY_AUTHORING_WS_METHODS.runDryRun]: AuthOrchestrationOperateScope,
  [FACTORY_TEMPLATE_WS_METHODS.createTemplateVersion]: AuthOrchestrationOperateScope,
  [FACTORY_ORG_WS_METHODS.setProjectPolicy]: AuthOrchestrationOperateScope,
  [FACTORY_ORG_WS_METHODS.rotateCredential]: AuthOrchestrationOperateScope,
  [FACTORY_ORG_WS_METHODS.revokeCredential]: AuthOrchestrationOperateScope,
  [FACTORY_ORG_WS_METHODS.setBudgetCap]: AuthOrchestrationOperateScope,
  [FACTORY_PROVIDERS_WS_METHODS.setDeploymentProviderEnabled]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.setRetentionPolicy]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.requestArtifactDeletion]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.createLegalHold]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.releaseLegalHold]: AuthOrchestrationOperateScope,
  [FACTORY_COMPLIANCE_WS_METHODS.markManualReconciliationComplete]: AuthOrchestrationOperateScope,
  [FACTORY_MEMORY_WS_METHODS.setProjectRetrievalEnabled]: AuthOrchestrationOperateScope,
  [FACTORY_MEMORY_WS_METHODS.deleteDecisionFromMemory]: AuthOrchestrationOperateScope,
  [FACTORY_MEMORY_WS_METHODS.setDecisionProtection]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.createDataSplit]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.createProposal]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.runOfflineEval]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.recordOwnerDecision]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.startCanary]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.rollbackCanary]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.decideLesson]: AuthOrchestrationOperateScope,
  [FACTORY_IMPROVEMENT_WS_METHODS.withdrawLesson]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.setProjectEnabled]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.grantRunViewer]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.issueViewerGrant]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.revokeViewer]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.startSession]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.authorizeCaptureSource]: AuthOrchestrationOperateScope,
  [FACTORY_LIVE_VIEWING_WS_METHODS.reportStreamEvent]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.addLocal]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.openPr]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.checkPr]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.deliverMergedPr]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.revertRun]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.resumeApprovedRuns]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.settleUnresolvedDispatch]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.retryProjectCheck]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.rerunWorkerCheck]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.rerunCandidateVerification]: AuthOrchestrationOperateScope,
  [FACTORY_EXECUTION_WS_METHODS.verifyHead]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.startSession]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.submitAnswers]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.overrideAnswer]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.acceptVersion]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.selectShortPath]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.approveDrafts]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.setYolo]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.setYeet]: AuthOrchestrationOperateScope,
  [FACTORY_IDEATION_WS_METHODS.submitScreenshotAnnotations]: AuthOrchestrationOperateScope,
  [FACTORY_MOBILE_DELIVERY_WS_METHODS.recordReceipt]: AuthOrchestrationOperateScope,
  // Error watch decisions; the handler also requires a project owner.
  [FACTORY_ERROR_WATCH_WS_METHODS.decide]: AuthOrchestrationOperateScope,
  [FACTORY_ERROR_WATCH_WS_METHODS.approveDraft]: AuthOrchestrationOperateScope,
  [FACTORY_ERROR_WATCH_WS_METHODS.discardDraft]: AuthOrchestrationOperateScope,
  [FACTORY_ERROR_WATCH_WS_METHODS.reopenDraft]: AuthOrchestrationOperateScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverSetTelemetryTier]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsApplyEdits]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  [WS_METHODS.captainsMoveLinkedThread]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}

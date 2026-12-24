import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { FactoryRunId } from "@t3tools/contracts/factory";
import {
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { FailureClusterId, type ProposalId } from "@t3tools/contracts/factoryImprovement";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { canonicalDefinitionSha256 } from "../../authoring/registry/CanonicalSerializer.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { layerWith as draftStoreLayerWith } from "../../authoring/drafts/DraftStore.ts";
import { runAuthoringMigrations } from "../../authoring/registry/AuthoringMigrations.ts";
import {
  PublishController,
  layer as publishControllerLayer,
} from "../../authoring/registry/PublishController.ts";
import { layerWith as trustedActionRegistryLayerWith } from "../../authoring/registry/TrustedActionRegistry.ts";
import { layerWith as definitionStoreLayerWith } from "../../authoring/registry/WorkflowDefinitionStore.ts";
import { layerWith as promptTemplateStoreLayerWith } from "../../authoring/templates/PromptTemplateStore.ts";
import {
  makeFakeAuthoringAcl,
  makeFakeWorkflowValidator,
} from "../../authoring/fakes/FakeAuthoringPorts.ts";
import { PromptTemplateStorePort } from "../../authoring/templates/PromptTemplateStorePort.ts";
import { TrustedActionRegistryPort } from "../../authoring/registry/TrustedActionRegistryPort.ts";
import { makeFakeAuditLogPort, makeFakeOrgRolePolicyPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { AuditLogPort } from "../../ops/audit/AuditLogPort.ts";
import { makeFakeFPorts } from "../fakes/FakeImprovementPorts.ts";
import { CanaryVersionOverridePort } from "./CanaryVersionOverridePort.ts";
import { DataSplitPort } from "../splits/DataSplitPort.ts";
import { OfflineEvalPort } from "../evaluation/OfflineEvalPort.ts";
import { ProposalStorePort } from "../proposals/ProposalStorePort.ts";
import { runEvaluationMigrations } from "../evaluation/EvaluationMigrations.ts";
import {
  type MatchedCaseOutcome,
  makeLayer as makeOfflineEvaluatorLayer,
} from "../evaluation/OfflineEvaluator.ts";
import {
  CanaryControllerService,
  layer as canaryControllerLayer,
  layerWith as canaryControllerLayerWith,
  layerWithController as canaryControllerServiceLayerWith,
} from "./CanaryController.ts";
import { makeFakeDatasetCaseEvaluator } from "../fakes/FakeCaseEvaluators.ts";

const PROJECT_MAIN = ProjectId.make("proj-canary-main");
const PROJECT_CANARY = ProjectId.make("proj-canary-pilot");
const PROJECT_CONTROL = ProjectId.make("proj-canary-control");
const OWNER = SteeringAuthorId.make("owner-1");
const PM = SteeringAuthorId.make("pm-1");
const WF_ID = WorkflowDefId.make("wf-verify");
const ACTION_CHECK = TrustedActionId.make("run-checks");
const SHA_ACTION = "c".repeat(64) as Sha256Hex;
const SHA_V1 = "1".repeat(64) as Sha256Hex;
const SHA_V2 = "2".repeat(64) as Sha256Hex;

const OWNER_SESSION = { subject: "sub-owner-1", scopes: [AuthOrchestrationReadScope] };

const makeWorkflowDef = (
  projectId: ProjectId,
  version: number,
  label: string,
): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version,
  projectId,
  name: label,
  entryNodeId: WorkflowNodeId.make("n-build"),
  pinnedTemplates: { verifier: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-build"),
      kind: "step",
      label,
      templateId: "verifier",
    },
    {
      nodeId: WorkflowNodeId.make("n-check"),
      kind: "trusted_action",
      label: "Run Checks",
      trustedAction: {
        actionId: ACTION_CHECK,
        version: 1,
        contentSha256: SHA_ACTION,
        displayLabel: "Run Checks",
        editable: false,
      },
    },
  ],
  edges: [
    {
      edgeId: "e-1",
      fromNodeId: WorkflowNodeId.make("n-build"),
      toNodeId: WorkflowNodeId.make("n-check"),
    },
  ],
  layout: {
    [WorkflowNodeId.make("n-build")]: { x: 0, y: 0 },
    [WorkflowNodeId.make("n-check")]: { x: 200, y: 0 },
  },
});

const makePassingCases = (): ReadonlyArray<MatchedCaseOutcome> => [
  {
    caseId: "run-eval-1",
    baselinePassed: false,
    candidatePassed: true,
    groundTruthPassed: true,
    baselineCostUsd: 1.0,
    candidateCostUsd: 0.85,
  },
  {
    caseId: "run-eval-2",
    baselinePassed: false,
    candidatePassed: true,
    groundTruthPassed: true,
    baselineCostUsd: 1.1,
    candidateCostUsd: 0.9,
  },
  {
    caseId: "run-eval-3",
    baselinePassed: true,
    candidatePassed: true,
    groundTruthPassed: true,
    baselineCostUsd: 0.9,
    candidateCostUsd: 0.85,
  },
  {
    caseId: "run-eval-4",
    baselinePassed: false,
    candidatePassed: false,
    groundTruthPassed: false,
    baselineCostUsd: 0.7,
    candidateCostUsd: 0.7,
  },
  {
    caseId: "run-eval-5",
    baselinePassed: true,
    candidatePassed: true,
    groundTruthPassed: true,
    baselineCostUsd: 0.8,
    candidateCostUsd: 0.8,
  },
];

/** Turns a report back into one recorded before replay checks; the returned effect restores it. */
const asPreReplayReport = Effect.fn("asPreReplayReport")(function* (
  evalId: string,
  strip: "case_set_hash" | "trials",
) {
  const sql = yield* SqlClient.SqlClient;
  const [run] = yield* sql<{ readonly case_set_sha256: string }>`
    SELECT case_set_sha256 FROM factory_offline_eval_runs WHERE eval_id = ${evalId}
  `;
  const [pair] = yield* sql<{ readonly case_id: string; readonly case_diff_json: string }>`
    SELECT case_id, case_diff_json FROM factory_offline_eval_case_pairs
    WHERE eval_id = ${evalId} ORDER BY case_id LIMIT 1
  `;
  if (strip === "case_set_hash") {
    yield* sql`UPDATE factory_offline_eval_runs SET case_set_sha256 = NULL WHERE eval_id = ${evalId}`;
  } else {
    yield* sql`
      UPDATE factory_offline_eval_case_pairs
      SET case_diff_json = json_remove(case_diff_json, '$.baselineTrial', '$.candidateTrial')
      WHERE eval_id = ${evalId} AND case_id = ${pair!.case_id}
    `;
  }
  return sql`
    UPDATE factory_offline_eval_runs SET case_set_sha256 = ${run!.case_set_sha256} WHERE eval_id = ${evalId}
  `.pipe(
    Effect.andThen(
      sql`
        UPDATE factory_offline_eval_case_pairs SET case_diff_json = ${pair!.case_diff_json}
        WHERE eval_id = ${evalId} AND case_id = ${pair!.case_id}
      `,
    ),
    Effect.asVoid,
  );
});

describe("CanaryController (F-8 / F-9) & D-2/D-9 live integration", () => {
  it.effect(
    "enforces owner approval and canary_project split membership, isolates non-canary projects, and auto-rolls back on 1st false pass with PromptTemplateStore",
    () => {
      let clock = 1_700_000_000_000;
      const now = () => (clock += 1_000);
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_MAIN, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_CANARY, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_CONTROL, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_MAIN, PM, ["pm"]);
      const auditLog = makeFakeAuditLogPort();

      const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const baseLayer = Layer.mergeAll(
        sqlLayer,
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
        orgPolicy.layer,
        auditLog.layer,
      );
      const evalLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );
      const canaryLayer = Layer.provideMerge(canaryControllerLayer, evalLayer);
      const fullLayer = Layer.provideMerge(promptTemplateStoreLayerWith({ now }), canaryLayer);

      return Effect.gen(function* () {
        yield* runAuthoringMigrations();
        yield* runEvaluationMigrations();

        const dataSplit = yield* DataSplitPort;
        const proposalStore = yield* ProposalStorePort;
        const evaluator = yield* OfflineEvalPort;
        const canary = yield* CanaryVersionOverridePort;
        const templateStore = yield* PromptTemplateStorePort;
        const audit = yield* AuditLogPort;

        // Seed immutable v1 and candidate v2 prompt templates on canary project, and v1 on control project.
        const canaryV1 = yield* templateStore.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "verifier",
          body: "Verifier v1 baseline: {{input}}",
          authorId: OWNER,
        });
        const canaryV2 = yield* templateStore.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "verifier",
          body: "Verifier v2 candidate: {{input}}",
          authorId: OWNER,
        });
        const controlV1 = yield* templateStore.createVersion({
          projectId: PROJECT_CONTROL,
          templateId: "verifier",
          body: "Control v1 baseline: {{input}}",
          authorId: OWNER,
        });
        // S3-16: Custom versions of built-in template "verifier" start at v2 (never shadowing built-in @1).
        assert.strictEqual(canaryV1.version, 2);
        assert.strictEqual(canaryV2.version, 3);
        assert.strictEqual(controlV1.version, 2);

        const split = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_MAIN,
          proposalFormationRunIds: [FactoryRunId.make("run-form-1")],
          heldOutEvalRunIds: [
            FactoryRunId.make("run-eval-1"),
            FactoryRunId.make("run-eval-2"),
            FactoryRunId.make("run-eval-3"),
            FactoryRunId.make("run-eval-4"),
            FactoryRunId.make("run-eval-5"),
          ],
          canaryProjectIds: [PROJECT_CANARY],
          nowMs: 1_000,
        });

        const proposal = yield* proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: FailureClusterId.make("cluster:verifier-timeout"),
          splitManifestId: split.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "verifier",
          candidatePatchJson: { templateVersion: canaryV2.version },
          sourceRunIds: [FactoryRunId.make("run-form-1")],
          requestedScope: "cross_project_sanitized",
          createdBy: PM,
          nowMs: 2_000,
        });

        casesByProposal.set(proposal.proposalId, makePassingCases());
        const evalReport = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          nowMs: 3_000,
        });
        assert.strictEqual(evalReport.verdict, "pass");

        // Starting canary BEFORE owner approval MUST fail with owner_decision_required.
        const unapprovedErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("verifier"),
              previousVersion: canaryV1.version,
              previousContentSha256: canaryV1.contentSha256,
            },
            candidateVersion: canaryV2.version,
            candidateContentSha256: canaryV2.contentSha256,
            actorId: OWNER,
            nowMs: 3_500,
          }),
        );
        assert.strictEqual(unapprovedErr.reason, "owner_decision_required");

        // Owner approves cross_project_sanitized scope so pilot canary on PROJECT_CANARY is allowed.
        yield* canary.recordOwnerDecision({
          projectId: PROJECT_MAIN,
          proposalId: proposal.proposalId,
          evalId: evalReport.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "Approved for pilot canary rollout",
          nowMs: 4_000,
        });

        // Targeting a project NOT in canary_project split MUST fail with canary_project_not_in_split.
        const wrongProjectErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            canaryProjectId: PROJECT_CONTROL,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("verifier"),
              previousVersion: canaryV1.version,
              previousContentSha256: canaryV1.contentSha256,
            },
            candidateVersion: canaryV2.version,
            candidateContentSha256: canaryV2.contentSha256,
            actorId: OWNER,
            nowMs: 4_500,
          }),
        );
        assert.strictEqual(wrongProjectErr.reason, "canary_project_not_in_split");

        // Start single-project canary on PROJECT_CANARY.
        const rollout = yield* canary.startCanary({
          projectId: PROJECT_MAIN,
          proposalId: proposal.proposalId,
          canaryProjectId: PROJECT_CANARY,
          rollbackPointer: {
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("verifier"),
            previousVersion: canaryV1.version,
            previousContentSha256: canaryV1.contentSha256,
          },
          candidateVersion: canaryV2.version,
          candidateContentSha256: canaryV2.contentSha256,
          actorId: OWNER,
          nowMs: 5_000,
        });
        assert.strictEqual(rollout.status, "active");

        // Canary project sees active override -> v2; control project sees Option.none() -> stays v1.
        const activeOverride = yield* canary.resolveOverride(
          PROJECT_CANARY,
          "prompt_template",
          "verifier",
        );
        assert.isTrue(Option.isSome(activeOverride));
        assert.strictEqual(Option.getOrThrow(activeOverride).status, "active");
        assert.strictEqual(Option.getOrThrow(activeOverride).version, canaryV2.version);

        const controlOverride = yield* canary.resolveOverride(
          PROJECT_CONTROL,
          "prompt_template",
          "verifier",
        );
        assert.isTrue(Option.isNone(controlOverride));

        // Live D-2 PromptTemplateStore routes canary project to canaryV2, control project to controlV1.
        const activeCanaryTemplate = yield* templateStore.getLatestVersion(
          PROJECT_CANARY,
          "verifier",
        );
        assert.strictEqual(Option.getOrThrow(activeCanaryTemplate).version, canaryV2.version);
        const controlTemplate = yield* templateStore.getLatestVersion(PROJECT_CONTROL, "verifier");
        assert.strictEqual(Option.getOrThrow(controlTemplate).version, controlV1.version);

        // Clean run keeps canary active.
        const afterCleanRun = yield* canary.recordCanaryVerdict({
          rolloutId: rollout.rolloutId,
          runId: FactoryRunId.make("run-canary-1"),
          isFalsePass: false,
          isFalseFailure: false,
          costUsd: 0.75,
          failureSignatureRecurred: false,
          nowMs: 6_000,
        });
        assert.strictEqual(afterCleanRun.status, "active");
        assert.strictEqual(afterCleanRun.runCount, 1);
        assert.strictEqual(afterCleanRun.falsePassCount, 0);

        // VERY FIRST FALSE PASS immediately triggers automatic rollback!
        const afterFalsePass = yield* canary.recordCanaryVerdict({
          rolloutId: rollout.rolloutId,
          runId: FactoryRunId.make("run-canary-2"),
          isFalsePass: true,
          isFalseFailure: false,
          costUsd: 0.8,
          failureSignatureRecurred: true,
          nowMs: 7_000,
        });
        assert.strictEqual(afterFalsePass.status, "auto_rolled_back");
        assert.strictEqual(afterFalsePass.runCount, 2);
        assert.strictEqual(afterFalsePass.falsePassCount, 1);
        assert.strictEqual(afterFalsePass.endedAtMs, 7_000);

        // resolveOverride now returns status: "rolled_back" pointing straight back to v1!
        const rolledBackOverride = yield* canary.resolveOverride(
          PROJECT_CANARY,
          "prompt_template",
          "verifier",
        );
        assert.isTrue(Option.isSome(rolledBackOverride));
        assert.strictEqual(Option.getOrThrow(rolledBackOverride).status, "rolled_back");
        assert.strictEqual(Option.getOrThrow(rolledBackOverride).version, canaryV1.version);
        assert.strictEqual(
          Option.getOrThrow(rolledBackOverride).contentSha256,
          canaryV1.contentSha256,
        );

        // Live D-2 PromptTemplateStore instantaneously routes PROJECT_CANARY back to canaryV1 even though canaryV2 row remains immutable!
        const revertedCanaryTemplate = yield* templateStore.getLatestVersion(
          PROJECT_CANARY,
          "verifier",
        );
        assert.strictEqual(Option.getOrThrow(revertedCanaryTemplate).version, canaryV1.version);
        assert.strictEqual(
          Option.getOrThrow(revertedCanaryTemplate).contentSha256,
          canaryV1.contentSha256,
        );

        // Further verdicts on closed rollout are rejected with canary_already_closed.
        const closedErr = yield* Effect.flip(
          canary.recordCanaryVerdict({
            rolloutId: rollout.rolloutId,
            runId: FactoryRunId.make("run-canary-3"),
            isFalsePass: false,
            nowMs: 8_000,
          }),
        );
        assert.strictEqual(closedErr.reason, "canary_already_closed");

        // Audit log recorded the automatic rollback event.
        const rollbackAudit = yield* audit.query({
          projectId: PROJECT_CANARY,
          entityId: rollout.rolloutId,
        });
        assert.isTrue(
          rollbackAudit.some((event) => event.summary.includes("Automatic canary rollback")),
        );
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "supports manual owner rollback and integrates live with D-9 PublishController.resolveEffectiveVersion",
    () => {
      let clock = 1_700_000_000_000;
      const now = () => (clock += 1_000);
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_MAIN, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_CANARY, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_MAIN, PM, ["pm"]);
      const auditLog = makeFakeAuditLogPort();

      const acl = makeFakeAuthoringAcl();
      acl.registerActor({
        subject: OWNER_SESSION.subject,
        actorId: OWNER,
        rolesByProject: {
          [PROJECT_CANARY]: ["owner"],
          [PROJECT_CONTROL]: ["owner"],
        },
      });
      const validator = makeFakeWorkflowValidator();

      const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const baseLayer = Layer.mergeAll(
        sqlLayer,
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
        orgPolicy.layer,
        auditLog.layer,
        acl.layer,
        validator.layer,
      );
      const evalLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );
      const canaryLayer = Layer.provideMerge(canaryControllerLayer, evalLayer);
      const draftsLayer = Layer.provideMerge(draftStoreLayerWith({ now }), canaryLayer);
      const defsLayer = Layer.provideMerge(definitionStoreLayerWith({ now }), draftsLayer);
      const actionsLayer = Layer.provideMerge(trustedActionRegistryLayerWith({ now }), defsLayer);
      const fullLayer = Layer.provideMerge(publishControllerLayer, actionsLayer);

      return Effect.gen(function* () {
        yield* runAuthoringMigrations();
        yield* runEvaluationMigrations();

        const dataSplit = yield* DataSplitPort;
        const proposalStore = yield* ProposalStorePort;
        const evaluator = yield* OfflineEvalPort;
        const canary = yield* CanaryVersionOverridePort;
        const actions = yield* TrustedActionRegistryPort;
        const publish = yield* PublishController;

        // Register trusted action and publish v1 & v2 workflow on PROJECT_CANARY, and v1 on PROJECT_CONTROL.
        yield* actions.register({
          actionId: ACTION_CHECK,
          version: 1,
          scriptRelPath: "scripts/trusted/runChecks.ts",
          contentSha256: SHA_ACTION,
          displayLabel: "Run Checks",
        });

        const draftCanaryV1 = yield* publish.saveDraft(
          {
            projectId: PROJECT_CANARY,
            expectedBaseVersion: 0,
            definition: makeWorkflowDef(PROJECT_CANARY, 1, "Baseline Workflow v1"),
          },
          OWNER_SESSION,
        );
        const publishedCanaryV1 = yield* publish.publishDraft(
          {
            projectId: PROJECT_CANARY,
            draftId: draftCanaryV1.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(draftCanaryV1.definition),
            expectedBaseVersion: 0,
          },
          OWNER_SESSION,
        );

        const draftCanaryV2 = yield* publish.saveDraft(
          {
            projectId: PROJECT_CANARY,
            expectedBaseVersion: 1,
            definition: makeWorkflowDef(PROJECT_CANARY, 2, "Candidate Workflow v2"),
          },
          OWNER_SESSION,
        );
        const publishedCanaryV2 = yield* publish.publishDraft(
          {
            projectId: PROJECT_CANARY,
            draftId: draftCanaryV2.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(draftCanaryV2.definition),
            expectedBaseVersion: 1,
          },
          OWNER_SESSION,
        );

        const draftControlV1 = yield* publish.saveDraft(
          {
            projectId: PROJECT_CONTROL,
            expectedBaseVersion: 0,
            definition: makeWorkflowDef(PROJECT_CONTROL, 1, "Control Workflow v1"),
          },
          OWNER_SESSION,
        );
        yield* publish.publishDraft(
          {
            projectId: PROJECT_CONTROL,
            draftId: draftControlV1.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(draftControlV1.definition),
            expectedBaseVersion: 0,
          },
          OWNER_SESSION,
        );

        const split = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_MAIN,
          proposalFormationRunIds: [FactoryRunId.make("run-form-wf-1")],
          heldOutEvalRunIds: [
            FactoryRunId.make("run-eval-1"),
            FactoryRunId.make("run-eval-2"),
            FactoryRunId.make("run-eval-3"),
            FactoryRunId.make("run-eval-4"),
            FactoryRunId.make("run-eval-5"),
          ],
          canaryProjectIds: [PROJECT_CANARY],
          nowMs: 1_000,
        });

        const proposal = yield* proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: FailureClusterId.make("cluster:workflow-default"),
          splitManifestId: split.splitManifestId,
          targetKind: "workflow_default",
          targetRef: WF_ID,
          candidatePatchJson: { workflowVersion: 2 },
          sourceRunIds: [FactoryRunId.make("run-form-wf-1")],
          requestedScope: "cross_project_sanitized",
          createdBy: PM,
          nowMs: 2_000,
        });

        casesByProposal.set(proposal.proposalId, makePassingCases());
        const evalReport = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          nowMs: 3_000,
        });
        yield* canary.recordOwnerDecision({
          projectId: PROJECT_MAIN,
          proposalId: proposal.proposalId,
          evalId: evalReport.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "Approve workflow canary",
          nowMs: 4_000,
        });

        const rollout = yield* canary.startCanary({
          projectId: PROJECT_MAIN,
          proposalId: proposal.proposalId,
          canaryProjectId: PROJECT_CANARY,
          rollbackPointer: {
            targetKind: "workflow_default",
            targetRef: TrimmedNonEmptyString.make(WF_ID),
            previousVersion: publishedCanaryV1.definition.version,
            previousContentSha256: publishedCanaryV1.canonicalSha256,
          },
          candidateVersion: publishedCanaryV2.definition.version,
          candidateContentSha256: publishedCanaryV2.canonicalSha256,
          actorId: OWNER,
          nowMs: 5_000,
        });

        // While active, PublishController resolves v2 for PROJECT_CANARY and v1 for PROJECT_CONTROL.
        const activeCanaryWf = yield* publish.resolveEffectiveVersion(PROJECT_CANARY, WF_ID);
        assert.strictEqual(Option.getOrThrow(activeCanaryWf).definition.version, 2);
        const controlWf = yield* publish.resolveEffectiveVersion(PROJECT_CONTROL, WF_ID);
        assert.strictEqual(Option.getOrThrow(controlWf).definition.version, 1);

        // PM cannot manually roll back canary.
        const pmRollbackErr = yield* Effect.flip(
          canary.rollback(rollout.rolloutId, "PM attempt", PM, 5_500),
        );
        assert.strictEqual(pmRollbackErr.reason, "not_permitted");

        // Owner triggers manual rollback -> status becomes manual_rolled_back and PublishController instantly reverts to v1!
        const rolledBack = yield* canary.rollback(
          rollout.rolloutId,
          "Owner observed latency drift",
          OWNER,
          6_000,
        );
        assert.strictEqual(rolledBack.status, "manual_rolled_back");
        assert.strictEqual(rolledBack.rollbackReason, "Owner observed latency drift");
        assert.strictEqual(rolledBack.endedAtMs, 6_000);

        const revertedCanaryWf = yield* publish.resolveEffectiveVersion(PROJECT_CANARY, WF_ID);
        assert.strictEqual(Option.getOrThrow(revertedCanaryWf).definition.version, 1);
        assert.isDefined(canaryControllerLayerWith);
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "S4-05, S4-17 & S4-23: binds rollbackPointer to proposal, enforces allowedScope, blocks stale evals and concurrent active canaries, mandates actorId on rollback, and fails closed without OrgRolePolicyPort",
    () => {
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_MAIN, OWNER, ["owner"]);

      const baseLayer = Layer.mergeAll(
        NodeSqliteClient.layer({ filename: ":memory:" }),
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
        orgPolicy.layer,
      );
      const evalLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );
      const fullLayer = Layer.provideMerge(canaryControllerLayer, evalLayer);

      return Effect.gen(function* () {
        yield* runEvaluationMigrations();
        const dataSplit = yield* DataSplitPort;
        const proposalStore = yield* ProposalStorePort;
        const evaluator = yield* OfflineEvalPort;
        const canary = yield* CanaryVersionOverridePort;

        const split = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_MAIN,
          proposalFormationRunIds: [FactoryRunId.make("run-f1")],
          heldOutEvalRunIds: [
            FactoryRunId.make("run-eval-1"),
            FactoryRunId.make("run-eval-2"),
            FactoryRunId.make("run-eval-3"),
            FactoryRunId.make("run-eval-4"),
            FactoryRunId.make("run-eval-5"),
          ],
          canaryProjectIds: [PROJECT_MAIN, PROJECT_CANARY, PROJECT_CONTROL],
          nowMs: 1_000,
        });

        const proposal = yield* proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: FailureClusterId.make("cluster:s4-05"),
          splitManifestId: split.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "builder",
          candidatePatchJson: { check: true },
          sourceRunIds: [FactoryRunId.make("run-f1")],
          requestedScope: "single_project",
          createdBy: PM,
          nowMs: 2_000,
        });

        casesByProposal.set(proposal.proposalId, makePassingCases());
        const passEval = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          nowMs: 3_000,
        });
        yield* canary.recordOwnerDecision({
          projectId: PROJECT_MAIN,
          proposalId: proposal.proposalId,
          evalId: passEval.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "single_project",
          rationale: "Single-project approval",
          nowMs: 4_000,
        });

        // S4-05: rollbackPointer.targetRef mismatch returns invalid_input.
        const mismatchErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            canaryProjectId: PROJECT_MAIN,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("different-template"),
              previousVersion: 1,
              previousContentSha256: SHA_V1,
            },
            candidateVersion: 2,
            candidateContentSha256: SHA_V2,
            actorId: OWNER,
            nowMs: 4_100,
          }),
        );
        assert.strictEqual(mismatchErr.reason, "invalid_input");

        // S4-05: single_project allowedScope rejects different canaryProjectId.
        const scopeErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("builder"),
              previousVersion: 1,
              previousContentSha256: SHA_V1,
            },
            candidateVersion: 2,
            candidateContentSha256: SHA_V2,
            actorId: OWNER,
            nowMs: 4_200,
          }),
        );
        assert.strictEqual(scopeErr.reason, "not_permitted");

        // The approved pass came from before replay checks: no canary.
        for (const strip of ["case_set_hash", "trials"] as const) {
          const restore = yield* asPreReplayReport(passEval.evalId, strip);
          const preReplayErr = yield* Effect.flip(
            canary.startCanary({
              projectId: PROJECT_MAIN,
              proposalId: proposal.proposalId,
              canaryProjectId: PROJECT_MAIN,
              rollbackPointer: {
                targetKind: "prompt_template",
                targetRef: TrimmedNonEmptyString.make("builder"),
                previousVersion: 1,
                previousContentSha256: SHA_V1,
              },
              candidateVersion: 2,
              candidateContentSha256: SHA_V2,
              actorId: OWNER,
              nowMs: 4_250,
            }),
          );
          assert.strictEqual(preReplayErr.reason, "eval_not_passed");
          yield* restore;
        }

        // Start valid single-project canary on PROJECT_MAIN.
        const activeRollout = yield* canary.startCanary({
          projectId: PROJECT_MAIN,
          proposalId: proposal.proposalId,
          canaryProjectId: PROJECT_MAIN,
          rollbackPointer: {
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("builder"),
            previousVersion: 1,
            previousContentSha256: SHA_V1,
          },
          candidateVersion: 2,
          candidateContentSha256: SHA_V2,
          actorId: OWNER,
          nowMs: 4_300,
        });
        assert.strictEqual(activeRollout.status, "active");

        // S4-17: Concurrent active canary on same target rejected by partial unique index!
        const dupActiveErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            canaryProjectId: PROJECT_MAIN,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("builder"),
              previousVersion: 1,
              previousContentSha256: SHA_V1,
            },
            candidateVersion: 3,
            candidateContentSha256: SHA_V2,
            actorId: OWNER,
            nowMs: 4_400,
          }),
        );
        assert.strictEqual(dupActiveErr.reason, "invalid_input");

        // S4-17: Missing actorId on rollback is refused (never skips assertCanManualRollback).
        const missingActorErr = yield* Effect.flip(
          canary.rollback(activeRollout.rolloutId, "no actor", undefined, 4_500),
        );
        assert.strictEqual(missingActorErr.reason, "not_permitted");

        // Clean rollback with OWNER succeeds.
        yield* canary.rollback(activeRollout.rolloutId, "done", OWNER, 4_600);

        // S4-17: Newer failing eval supersedes earlier approved eval and blocks startCanary!
        casesByProposal.set(proposal.proposalId, [
          {
            caseId: "run-eval-1",
            baselinePassed: false,
            candidatePassed: true,
            groundTruthPassed: false,
            baselineCostUsd: 1.0,
            candidateCostUsd: 0.9,
          },
          ...makePassingCases().slice(1),
        ]);
        const newerFailEval = yield* evaluator.evaluateProposal({
          proposalId: proposal.proposalId,
          nowMs: 5_000,
        });
        assert.strictEqual(newerFailEval.verdict, "fail_false_pass_increase");

        const staleEvalErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: proposal.proposalId,
            canaryProjectId: PROJECT_MAIN,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("builder"),
              previousVersion: 1,
              previousContentSha256: SHA_V1,
            },
            candidateVersion: 3,
            candidateContentSha256: SHA_V2,
            actorId: OWNER,
            nowMs: 5_100,
          }),
        );
        assert.strictEqual(staleEvalErr.reason, "eval_not_passed");
      }).pipe(
        Effect.provide(fullLayer),
        Effect.andThen(
          Effect.gen(function* () {
            yield* runEvaluationMigrations();
            const canary = yield* CanaryVersionOverridePort;
            const err = yield* Effect.flip(
              canary.recordOwnerDecision({
                projectId: PROJECT_MAIN,
                proposalId: "prop:missing-policy" as ProposalId,
                evalId: "eval:1" as never,
                ownerId: OWNER,
                decision: "approve",
                allowedScope: "single_project",
                rationale: "Should fail closed",
                nowMs: 1_000,
              }),
            );
            assert.strictEqual(err.reason, "not_permitted");
          }).pipe(
            Effect.provide(
              (() => {
                const noPolicyFakes = makeFakeFPorts();
                const noPolicyBase = Layer.mergeAll(
                  NodeSqliteClient.layer({ filename: ":memory:" }),
                  Layer.succeed(DataSplitPort, noPolicyFakes.dataSplit),
                  Layer.succeed(ProposalStorePort, noPolicyFakes.proposalStore),
                );
                const noPolicyEval = Layer.provideMerge(
                  makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(new Map())),
                  noPolicyBase,
                );
                return Layer.provideMerge(canaryControllerLayer, noPolicyEval);
              })(),
            ),
          ),
        ),
      );
    },
  );

  it.effect(
    "R6 (S4-05 residual): validates rollbackPointer previousVersion/SHA-256 and candidateVersion/SHA-256 server-side against PromptTemplateStorePort & WorkflowDefinitionStorePort",
    () => {
      let clock = 1_700_000_000_000;
      const now = () => (clock += 1_000);
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_MAIN, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_CANARY, OWNER, ["owner"]);
      const auditLog = makeFakeAuditLogPort();
      const acl = makeFakeAuthoringAcl();
      acl.registerActor({
        subject: OWNER_SESSION.subject,
        actorId: OWNER,
        rolesByProject: { [PROJECT_CANARY]: ["owner"] },
      });
      const validator = makeFakeWorkflowValidator();

      const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const baseLayer = Layer.mergeAll(
        sqlLayer,
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
        orgPolicy.layer,
        auditLog.layer,
        acl.layer,
        validator.layer,
      );
      const evalLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );
      const canaryLayer = Layer.provideMerge(canaryControllerLayer, evalLayer);
      const templateLayer = Layer.provideMerge(promptTemplateStoreLayerWith({ now }), canaryLayer);
      const draftsLayer = Layer.provideMerge(draftStoreLayerWith({ now }), templateLayer);
      const defsLayer = Layer.provideMerge(definitionStoreLayerWith({ now }), draftsLayer);
      const actionsLayer = Layer.provideMerge(trustedActionRegistryLayerWith({ now }), defsLayer);
      const fullLayer = Layer.provideMerge(publishControllerLayer, actionsLayer);

      return Effect.gen(function* () {
        yield* runAuthoringMigrations();
        yield* runEvaluationMigrations();

        const dataSplit = yield* DataSplitPort;
        const proposalStore = yield* ProposalStorePort;
        const evaluator = yield* OfflineEvalPort;
        const canary = yield* CanaryVersionOverridePort;
        const templateStore = yield* PromptTemplateStorePort;
        const actions = yield* TrustedActionRegistryPort;
        const publish = yield* PublishController;

        const tplPrev = yield* templateStore.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "verifier",
          body: "Baseline verifier v2: {{input}}",
          authorId: OWNER,
        });
        const tplCand = yield* templateStore.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "verifier",
          body: "Candidate verifier v3: {{input}}",
          authorId: OWNER,
        });

        const split = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_MAIN,
          proposalFormationRunIds: [FactoryRunId.make("run-r6-f1")],
          heldOutEvalRunIds: [
            FactoryRunId.make("run-eval-1"),
            FactoryRunId.make("run-eval-2"),
            FactoryRunId.make("run-eval-3"),
            FactoryRunId.make("run-eval-4"),
            FactoryRunId.make("run-eval-5"),
          ],
          canaryProjectIds: [PROJECT_CANARY],
          nowMs: 1_000,
        });

        const tplProposal = yield* proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: FailureClusterId.make("cluster:r6-tpl"),
          splitManifestId: split.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "verifier",
          candidatePatchJson: { templateVersion: tplCand.version },
          sourceRunIds: [FactoryRunId.make("run-r6-f1")],
          requestedScope: "cross_project_sanitized",
          createdBy: PM,
          nowMs: 2_000,
        });
        casesByProposal.set(tplProposal.proposalId, makePassingCases());
        const tplEval = yield* evaluator.evaluateProposal({
          proposalId: tplProposal.proposalId,
          nowMs: 3_000,
        });
        yield* canary.recordOwnerDecision({
          projectId: PROJECT_MAIN,
          proposalId: tplProposal.proposalId,
          evalId: tplEval.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "R6 approval",
          nowMs: 4_000,
        });

        // 1. Candidate version <= previousVersion is rejected.
        const nonAdvancingErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: tplProposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("verifier"),
              previousVersion: tplPrev.version,
              previousContentSha256: tplPrev.contentSha256,
            },
            candidateVersion: tplPrev.version,
            candidateContentSha256: tplPrev.contentSha256,
            actorId: OWNER,
          }),
        );
        assert.strictEqual(nonAdvancingErr.reason, "invalid_input");

        // 2. Forged previousContentSha256 is rejected.
        const forgedPrevShaErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: tplProposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("verifier"),
              previousVersion: tplPrev.version,
              previousContentSha256: SHA_V1,
            },
            candidateVersion: tplCand.version,
            candidateContentSha256: tplCand.contentSha256,
            actorId: OWNER,
          }),
        );
        assert.strictEqual(forgedPrevShaErr.reason, "invalid_input");

        // 3. Forged candidateContentSha256 is rejected.
        const forgedCandShaErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: tplProposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("verifier"),
              previousVersion: tplPrev.version,
              previousContentSha256: tplPrev.contentSha256,
            },
            candidateVersion: tplCand.version,
            candidateContentSha256: SHA_V2,
            actorId: OWNER,
          }),
        );
        assert.strictEqual(forgedCandShaErr.reason, "invalid_input");

        // 3b. Unstored candidate at latest + 1 with arbitrary client hash is rejected.
        const forgedUnstoredCandShaErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: tplProposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("verifier"),
              previousVersion: tplCand.version,
              previousContentSha256: tplCand.contentSha256,
            },
            candidateVersion: tplCand.version + 1,
            candidateContentSha256: SHA_V2,
            actorId: OWNER,
          }),
        );
        assert.strictEqual(forgedUnstoredCandShaErr.reason, "invalid_input");

        // 3c. Built-in v1 rollback with forged previousContentSha256 is rejected.
        const forgedBuiltInV1Err = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: tplProposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "prompt_template",
              targetRef: TrimmedNonEmptyString.make("verifier"),
              previousVersion: 1,
              previousContentSha256: SHA_V1,
            },
            candidateVersion: tplPrev.version,
            candidateContentSha256: tplPrev.contentSha256,
            actorId: OWNER,
          }),
        );
        assert.strictEqual(forgedBuiltInV1Err.reason, "invalid_input");

        // 4. Workflow target with forged previousContentSha256 is also rejected.
        yield* actions.register({
          actionId: ACTION_CHECK,
          version: 1,
          scriptRelPath: "scripts/trusted/runChecks.ts",
          contentSha256: SHA_ACTION,
          displayLabel: "Run Checks",
        });
        const d1 = yield* publish.saveDraft(
          {
            projectId: PROJECT_CANARY,
            expectedBaseVersion: 0,
            definition: makeWorkflowDef(PROJECT_CANARY, 1, "R6 WF v1"),
          },
          OWNER_SESSION,
        );
        const wfV1 = yield* publish.publishDraft(
          {
            projectId: PROJECT_CANARY,
            draftId: d1.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(d1.definition),
            expectedBaseVersion: 0,
          },
          OWNER_SESSION,
        );
        const wfProposal = yield* proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: FailureClusterId.make("cluster:r6-wf"),
          splitManifestId: split.splitManifestId,
          targetKind: "workflow_default",
          targetRef: WF_ID,
          candidatePatchJson: { workflowVersion: 2 },
          sourceRunIds: [FactoryRunId.make("run-r6-f1")],
          requestedScope: "cross_project_sanitized",
          createdBy: PM,
          nowMs: 2_500,
        });
        casesByProposal.set(wfProposal.proposalId, makePassingCases());
        const wfEval = yield* evaluator.evaluateProposal({
          proposalId: wfProposal.proposalId,
          nowMs: 3_500,
        });
        yield* canary.recordOwnerDecision({
          projectId: PROJECT_MAIN,
          proposalId: wfProposal.proposalId,
          evalId: wfEval.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "R6 WF approval",
          nowMs: 4_500,
        });

        const forgedWfErr = yield* Effect.flip(
          canary.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: wfProposal.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "workflow_default",
              targetRef: TrimmedNonEmptyString.make(WF_ID),
              previousVersion: wfV1.definition.version,
              previousContentSha256: SHA_V1,
            },
            candidateVersion: 2,
            candidateContentSha256: SHA_V2,
            actorId: OWNER,
          }),
        );
        assert.strictEqual(forgedWfErr.reason, "invalid_input");

        // Matching real published workflow SHA-256 and server-derived proposal digest succeeds!
        assert.isDefined(wfProposal.sanitizationDigestSha256);
        const okWf = yield* canary.startCanary({
          projectId: PROJECT_MAIN,
          proposalId: wfProposal.proposalId,
          canaryProjectId: PROJECT_CANARY,
          rollbackPointer: {
            targetKind: "workflow_default",
            targetRef: TrimmedNonEmptyString.make(WF_ID),
            previousVersion: wfV1.definition.version,
            previousContentSha256: wfV1.canonicalSha256,
          },
          candidateVersion: 2,
          candidateContentSha256: wfProposal.sanitizationDigestSha256,
          actorId: OWNER,
        });
        assert.strictEqual(okWf.status, "active");
      }).pipe(Effect.provide(fullLayer));
    },
  );

  it.effect(
    "R2-S4-08, R2-S4-15 & R2-S4-23: supports promoteCanary, supersedes rolled-back overrides when a newer version is published, authorizes canary-project owner rollback, and fails closed when requireTargetStore is enabled",
    () => {
      let clock = 1_710_000_000_000;
      const now = () => (clock += 1_000);
      const casesByProposal = new Map<ProposalId, ReadonlyArray<MatchedCaseOutcome>>();
      const fakes = makeFakeFPorts();
      const canaryOnlyOwner = SteeringAuthorId.make("owner-canary-only");
      const orgPolicy = makeFakeOrgRolePolicyPort();
      orgPolicy.setActorRoles(PROJECT_MAIN, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_CANARY, OWNER, ["owner"]);
      orgPolicy.setActorRoles(PROJECT_CANARY, canaryOnlyOwner, ["owner"]);

      const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      const baseLayer = Layer.mergeAll(
        sqlLayer,
        Layer.succeed(DataSplitPort, fakes.dataSplit),
        Layer.succeed(ProposalStorePort, fakes.proposalStore),
        orgPolicy.layer,
      );
      const evalLayer = Layer.provideMerge(
        makeOfflineEvaluatorLayer(makeFakeDatasetCaseEvaluator(casesByProposal)),
        baseLayer,
      );
      const canaryLayer = Layer.provideMerge(
        canaryControllerServiceLayerWith({ now, requireTargetStore: true }),
        evalLayer,
      );
      const fullLayer = Layer.provideMerge(promptTemplateStoreLayerWith({ now }), canaryLayer);

      return Effect.gen(function* () {
        yield* runAuthoringMigrations();
        yield* runEvaluationMigrations();

        const dataSplit = yield* DataSplitPort;
        const proposalStore = yield* ProposalStorePort;
        const evaluator = yield* OfflineEvalPort;
        const controller = yield* CanaryControllerService;
        const templateStore = yield* PromptTemplateStorePort;

        const v1 = yield* templateStore.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "verifier",
          body: "v1 {{input}}",
          authorId: OWNER,
        });
        const v2 = yield* templateStore.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "verifier",
          body: "v2 {{input}}",
          authorId: OWNER,
        });

        const split = yield* dataSplit.createDisjointSplit({
          projectId: PROJECT_MAIN,
          proposalFormationRunIds: [FactoryRunId.make("run-r2-f1")],
          heldOutEvalRunIds: [
            FactoryRunId.make("run-eval-1"),
            FactoryRunId.make("run-eval-2"),
            FactoryRunId.make("run-eval-3"),
            FactoryRunId.make("run-eval-4"),
            FactoryRunId.make("run-eval-5"),
          ],
          canaryProjectIds: [PROJECT_CANARY],
          nowMs: 1_000,
        });

        const prop1 = yield* proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: FailureClusterId.make("cluster:r2-1"),
          splitManifestId: split.splitManifestId,
          targetKind: "prompt_template",
          targetRef: "verifier",
          candidatePatchJson: { step: 2 },
          sourceRunIds: [FactoryRunId.make("run-r2-f1")],
          requestedScope: "cross_project_sanitized",
          createdBy: PM,
          nowMs: 2_000,
        });
        casesByProposal.set(prop1.proposalId, makePassingCases());
        const eval1 = yield* evaluator.evaluateProposal({
          proposalId: prop1.proposalId,
          nowMs: 3_000,
        });
        yield* controller.recordOwnerDecision({
          projectId: PROJECT_MAIN,
          proposalId: prop1.proposalId,
          evalId: eval1.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "Approve prop1",
          nowMs: 4_000,
        });

        const rollout1 = yield* controller.startCanary({
          projectId: PROJECT_MAIN,
          proposalId: prop1.proposalId,
          canaryProjectId: PROJECT_CANARY,
          rollbackPointer: {
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("verifier"),
            previousVersion: v1.version,
            previousContentSha256: v1.contentSha256,
          },
          candidateVersion: v2.version,
          candidateContentSha256: v2.contentSha256,
          actorId: OWNER,
          nowMs: 5_000,
        });

        // R2-S4-23: Canary-project-only owner can roll back rollout1 even with no role on PROJECT_MAIN!
        const rolledBack = yield* controller.rollback(
          rollout1.rolloutId,
          "Canary owner stops rollout",
          canaryOnlyOwner,
          6_000,
        );
        assert.strictEqual(rolledBack.status, "manual_rolled_back");

        // While v2 is still latest, resolveOverride pins back to v1.
        const pinned = yield* controller.resolveOverride(
          PROJECT_CANARY,
          "prompt_template",
          "verifier",
        );
        assert.isTrue(Option.isSome(pinned));
        assert.strictEqual(Option.getOrThrow(pinned).version, v1.version);

        // R2-S4-08: Publishing v3 supersedes the rolled-back override -> Option.none() and latest returns v3!
        const v3 = yield* templateStore.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "verifier",
          body: "v3 {{input}}",
          authorId: OWNER,
        });
        const superseded = yield* controller.resolveOverride(
          PROJECT_CANARY,
          "prompt_template",
          "verifier",
        );
        assert.isTrue(Option.isNone(superseded));
        const latestAfterV3 = yield* templateStore.getLatestVersion(PROJECT_CANARY, "verifier");
        assert.strictEqual(Option.getOrThrow(latestAfterV3).version, v3.version);

        // R2-S4-08: Start a new canary for v4 and promoteCanary -> status='promoted', override cleared.
        const v4 = yield* templateStore.createVersion({
          projectId: PROJECT_CANARY,
          templateId: "verifier",
          body: "v4 {{input}}",
          authorId: OWNER,
        });
        const rollout2 = yield* controller.startCanary({
          projectId: PROJECT_MAIN,
          proposalId: prop1.proposalId,
          canaryProjectId: PROJECT_CANARY,
          rollbackPointer: {
            targetKind: "prompt_template",
            targetRef: TrimmedNonEmptyString.make("verifier"),
            previousVersion: v3.version,
            previousContentSha256: v3.contentSha256,
          },
          candidateVersion: v4.version,
          candidateContentSha256: v4.contentSha256,
          actorId: OWNER,
          nowMs: 7_000,
        });
        const promote = controller.promoteCanary({
          rolloutId: rollout2.rolloutId,
          actorId: OWNER,
          nowMs: 7500,
        });
        assert.strictEqual((yield* Effect.flip(promote)).reason, "eval_not_passed");
        yield* controller.recordCanaryVerdict({
          rolloutId: rollout2.rolloutId,
          runId: FactoryRunId.make("canary-run"),
          isFalsePass: false,
          nowMs: 7600,
        });
        const review = {
          projectId: PROJECT_MAIN,
          proposalId: prop1.proposalId,
          evalId: eval1.evalId,
          ownerId: OWNER,
          allowedScope: "cross_project_sanitized",
          rationale: "Reconsider rollout",
        } as const;
        yield* controller.recordOwnerDecision({ ...review, decision: "reject", nowMs: 7700 });
        assert.strictEqual((yield* Effect.flip(promote)).reason, "owner_decision_required");
        yield* controller.recordOwnerDecision({ ...review, decision: "approve", nowMs: 7800 });
        orgPolicy.setActorRoles(PROJECT_MAIN, OWNER, ["operator"]);
        assert.strictEqual((yield* Effect.flip(promote)).reason, "not_permitted");
        orgPolicy.setActorRoles(PROJECT_MAIN, canaryOnlyOwner, ["owner"]);
        const revoked = yield* Effect.flip(
          controller.promoteCanary({
            rolloutId: rollout2.rolloutId,
            actorId: canaryOnlyOwner,
            nowMs: 7850,
          }),
        );
        assert.strictEqual(revoked.reason, "not_permitted");
        orgPolicy.setActorRoles(PROJECT_MAIN, OWNER, ["owner"]);
        const replacementEval = yield* evaluator.evaluateProposal({
          proposalId: prop1.proposalId,
          nowMs: 7900,
        });
        assert.strictEqual((yield* Effect.flip(promote)).reason, "eval_not_passed");
        yield* controller.recordOwnerDecision({
          ...review,
          evalId: replacementEval.evalId,
          decision: "approve",
          nowMs: 7950,
        });
        for (const versions of [[v4], [{ ...v3, contentSha256: v2.contentSha256 }, v4]]) {
          const error = yield* promote.pipe(
            Effect.provideService(PromptTemplateStorePort, {
              ...templateStore,
              listVersions: () => Effect.succeed(versions),
            }),
            Effect.flip,
          );
          assert.strictEqual(error.reason, "invalid_input");
          assert.match(error.message, /rollbackPointer/);
        }
        const promoted = yield* controller.promoteCanary({
          rolloutId: rollout2.rolloutId,
          actorId: OWNER,
          nowMs: 8_000,
        });
        assert.strictEqual(promoted.status, "promoted");
        assert.isTrue(
          Option.isNone(
            yield* controller.resolveOverride(PROJECT_CANARY, "prompt_template", "verifier"),
          ),
        );

        // R2-S4-15: Missing WorkflowDefinitionStorePort fails closed with "unimplemented" when requireTargetStore=true.
        const wfProp = yield* proposalStore.createProposal({
          projectId: PROJECT_MAIN,
          clusterId: FailureClusterId.make("cluster:r2-wf"),
          splitManifestId: split.splitManifestId,
          targetKind: "workflow_default",
          targetRef: WF_ID,
          candidatePatchJson: { retry: 2 },
          sourceRunIds: [FactoryRunId.make("run-r2-f1")],
          requestedScope: "cross_project_sanitized",
          createdBy: PM,
          nowMs: 8_100,
        });
        casesByProposal.set(wfProp.proposalId, makePassingCases());
        const wfEval = yield* evaluator.evaluateProposal({
          proposalId: wfProp.proposalId,
          nowMs: 8_200,
        });
        yield* controller.recordOwnerDecision({
          projectId: PROJECT_MAIN,
          proposalId: wfProp.proposalId,
          evalId: wfEval.evalId,
          ownerId: OWNER,
          decision: "approve",
          allowedScope: "cross_project_sanitized",
          rationale: "Approve wfProp",
          nowMs: 8_300,
        });
        const missingStoreErr = yield* Effect.flip(
          controller.startCanary({
            projectId: PROJECT_MAIN,
            proposalId: wfProp.proposalId,
            canaryProjectId: PROJECT_CANARY,
            rollbackPointer: {
              targetKind: "workflow_default",
              targetRef: TrimmedNonEmptyString.make(WF_ID),
              previousVersion: 1,
              previousContentSha256: SHA_V1,
            },
            candidateVersion: 2,
            candidateContentSha256: wfProp.sanitizationDigestSha256!,
            actorId: OWNER,
            nowMs: 8_400,
          }),
        );
        assert.strictEqual(missingStoreErr.reason, "unimplemented");
      }).pipe(Effect.provide(fullLayer));
    },
  );
});

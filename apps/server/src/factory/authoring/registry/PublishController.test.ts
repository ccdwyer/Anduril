import * as SqlClient from "effect/sql/SqlClient";
import { reviewStarter } from "@t3tools/shared/factoryWorkflowProposals";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { canonicalDefinitionSha256 } from "./CanonicalSerializer.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeFakeAuditLogPort } from "../../ops/fakes/FakeOpsPorts.ts";
import { AuditLogPort, AuditLogPortError } from "../../ops/audit/AuditLogPort.ts";
import { makeFakeAuthoringAcl, makeFakeWorkflowValidator } from "../fakes/FakeAuthoringPorts.ts";
import { TrustedActionRegistryPort } from "./TrustedActionRegistryPort.ts";
import { WorkflowDefinitionStorePort } from "./WorkflowDefinitionStorePort.ts";
import { layerWith as draftStoreLayerWith } from "../drafts/DraftStore.ts";
import { runAuthoringMigrations } from "./AuthoringMigrations.ts";
import {
  PublishController,
  actorPermissionsFromAccess,
  layer as publishControllerLayer,
} from "./PublishController.ts";
import { layerWith as trustedActionRegistryLayerWith } from "./TrustedActionRegistry.ts";
import { layerWith as definitionStoreLayerWith } from "./WorkflowDefinitionStore.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const WF_ID = WorkflowDefId.make("wf-deploy");
const ACTION_SIGN = TrustedActionId.make("sign-release");
const VALID_SHA = "a".repeat(64) as Sha256Hex;
const WRONG_SHA = "b".repeat(64) as Sha256Hex;

const PM_SESSION = { subject: "sub-pm", scopes: [AuthOrchestrationReadScope] };
const ADMIN_SESSION = { subject: "sub-admin", scopes: [AuthOrchestrationReadScope] };
const OWNER_SESSION = { subject: "sub-owner", scopes: [AuthOrchestrationReadScope] };

const makeBaseDef = (overrides?: Partial<WorkflowDefinitionV1>): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "Deploy Pipeline",
  entryNodeId: WorkflowNodeId.make("n-step"),
  pinnedTemplates: { builder: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-step"),
      kind: "step",
      label: "Build",
      templateId: "builder",
    },
    {
      nodeId: WorkflowNodeId.make("n-gate"),
      kind: "approval_gate",
      label: "Prod Gate",
      approvalGate: {
        gateId: "gate-prod",
        requiredRole: "owner",
        promptTitle: "Approve prod deploy",
        removableOnlyWithPermission: "remove_approval_gate",
      },
    },
    {
      nodeId: WorkflowNodeId.make("n-trusted"),
      kind: "trusted_action",
      label: "Sign Release",
      trustedAction: {
        actionId: ACTION_SIGN,
        version: 1,
        contentSha256: VALID_SHA,
        displayLabel: "Sign Release",
        editable: false,
      },
    },
  ],
  edges: [
    {
      edgeId: "e-1",
      fromNodeId: WorkflowNodeId.make("n-step"),
      toNodeId: WorkflowNodeId.make("n-gate"),
    },
    {
      edgeId: "e-2",
      fromNodeId: WorkflowNodeId.make("n-gate"),
      toNodeId: WorkflowNodeId.make("n-trusted"),
    },
  ],
  layout: {
    [WorkflowNodeId.make("n-step")]: { x: 0, y: 0 },
    [WorkflowNodeId.make("n-gate")]: { x: 200, y: 0 },
    [WorkflowNodeId.make("n-trusted")]: { x: 400, y: 0 },
  },
  ...overrides,
});

const makeTestLayer = () => {
  let clock = 1_700_000_000_000;
  const now = () => (clock += 1_000);
  const acl = makeFakeAuthoringAcl();
  acl.registerActor({
    subject: PM_SESSION.subject,
    actorId: SteeringAuthorId.make("pm-1"),
    rolesByProject: { [PROJECT_A]: ["pm"] },
  });
  acl.registerActor({
    subject: ADMIN_SESSION.subject,
    actorId: SteeringAuthorId.make("admin-1"),
    rolesByProject: { [PROJECT_A]: ["workflow_admin"] },
  });
  acl.registerActor({
    subject: OWNER_SESSION.subject,
    actorId: SteeringAuthorId.make("owner-1"),
    rolesByProject: { [PROJECT_A]: ["owner"] },
  });

  const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const drafts = Layer.provideMerge(draftStoreLayerWith({ now }), sqlLayer);
  const defs = Layer.provideMerge(definitionStoreLayerWith({ now }), drafts);
  const trusted = Layer.provideMerge(trustedActionRegistryLayerWith({ now }), defs);
  const baseDeps = Layer.mergeAll(trusted, acl.layer, makeFakeWorkflowValidator().layer);
  return Layer.provideMerge(publishControllerLayer, baseDeps);
};

describe("PublishController", () => {
  it.effect("allows only an owner to change the current unmodified starter review", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const controller = yield* PublishController;
      const publish = Effect.fn("test.publish")(function* (
        base: number,
        pin: { model: string; effort: string } | null,
        version?: number,
        session = OWNER_SESSION,
        custom = false,
      ) {
        const definition = reviewStarter(PROJECT_A, base + 1, pin);
        const draft = yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make(
              "revision-" + base + "-" + session.subject + "-" + version,
            ),
            definition: custom ? { ...definition, name: "Custom" } : definition,
            expectedBaseVersion: base,
          },
          session,
        );
        return yield* controller.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: draft.draftId,
            expectedBaseVersion: base,
            expectedCanonicalSha256: canonicalDefinitionSha256(draft.definition),
            ...(version ? { reviewStarterVersion: version } : {}),
          },
          session,
        );
      });
      const pin = { model: "claude-sonnet-4-6", effort: "high" };
      yield* publish(0, null);
      assert.strictEqual(
        (yield* Effect.flip(publish(1, pin, 1, ADMIN_SESSION))).reason,
        "authoring_forbidden",
      );
      const oldPin = { ...pin, legacy: true as const };
      yield* publish(1, oldPin, 1);
      assert.strictEqual(
        (yield* Effect.flip(publish(2, pin, 2, ADMIN_SESSION))).reason,
        "authoring_forbidden",
      );
      assert.strictEqual((yield* Effect.flip(publish(2, null, 1))).reason, "draft_conflict");
      yield* publish(2, null, 2);
      const rollback = yield* Effect.flip(
        controller.rollbackVersion(
          {
            projectId: PROJECT_A,
            workflowId: reviewStarter(PROJECT_A, 2, pin).workflowId,
            expectedActiveVersion: 3,
            targetVersion: 2,
            reason: "Resume reviews",
          },
          ADMIN_SESSION,
        ),
      );
      assert.strictEqual(rollback.reason, "authoring_forbidden");
      yield* publish(3, null, undefined, OWNER_SESSION, true);
      assert.strictEqual((yield* Effect.flip(publish(4, pin, 4))).reason, "draft_conflict");
    }).pipe(
      Effect.provide(makeTestLayer()),
      Effect.provideService(AuditLogPort, makeFakeAuditLogPort().service),
    ),
  );
  it.effect("returns a lost draft receipt only for the same author, revision and graph", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      const controller = yield* PublishController;
      const audit = makeFakeAuditLogPort().service;
      const create = {
        projectId: PROJECT_A,
        draftId: WorkflowDraftId.make("canvas-retry"),
        expectedBaseVersion: 0,
        expectedDraftRevision: 0,
        definition: makeBaseDef(),
      };
      const save = (input: typeof create, session = ADMIN_SESSION) =>
        controller.saveDraft(input, session).pipe(Effect.provideService(AuditLogPort, audit));
      const initial = yield* save(create);
      assert.deepStrictEqual(yield* save(create), initial);
      assert.strictEqual(
        (yield* Effect.flip(save(create, OWNER_SESSION))).reason,
        "draft_conflict",
      );
      const edited = { ...create, definition: makeBaseDef({ layout: {} }) };
      assert.strictEqual((yield* Effect.flip(save(edited))).reason, "draft_conflict");
      const update = { ...edited, expectedDraftRevision: initial.draftRevision };
      const revised = yield* save(update);
      assert.strictEqual(revised.draftRevision, 2);
      assert.deepStrictEqual(yield* save(update), revised);
      assert.strictEqual((yield* Effect.flip(save(edited))).reason, "draft_conflict");
      assert.lengthOf(yield* audit.query({ entityId: create.draftId }), 2);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "coordinates ACL, trusted-action verification, validator checks, approval-gate removal guard, publish, and rollback",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const registry = yield* TrustedActionRegistryPort;
        const controller = yield* PublishController;

        yield* registry.register({
          actionId: ACTION_SIGN,
          version: 1,
          scriptRelPath: "scripts/trusted/signRelease.ts",
          contentSha256: VALID_SHA,
          displayLabel: "Sign Release",
        });

        // PM is refused on saveDraft
        const pmErr = yield* Effect.flip(
          controller.saveDraft(
            {
              projectId: PROJECT_A,
              draftId: WorkflowDraftId.make("draft-pm"),
              expectedBaseVersion: 0,
              definition: makeBaseDef(),
            },
            PM_SESSION,
          ),
        );
        assert.strictEqual(pmErr.reason, "authoring_forbidden");

        // Admin saves and publishes v1 cleanly
        const d1 = yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-1"),
            expectedBaseVersion: 0,
            definition: makeBaseDef(),
          },
          ADMIN_SESSION,
        );
        const failedAudit = {
          ...makeFakeAuditLogPort().service,
          append: () =>
            Effect.fail(new AuditLogPortError({ reason: "store", message: "Audit unavailable" })),
        };
        const failedPublish = yield* Effect.flip(
          controller
            .publishDraft(
              {
                projectId: PROJECT_A,
                draftId: d1.draftId,
                expectedCanonicalSha256: canonicalDefinitionSha256(d1.definition),
                expectedBaseVersion: 0,
              },
              ADMIN_SESSION,
            )
            .pipe(Effect.provideService(AuditLogPort, failedAudit)),
        );
        assert.strictEqual(failedPublish.reason, "store");
        const store = yield* WorkflowDefinitionStorePort;
        assert.lengthOf(yield* store.listVersions(PROJECT_A, WF_ID), 0);
        const v1 = yield* controller.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: d1.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(d1.definition),
            expectedBaseVersion: 0,
          },
          ADMIN_SESSION,
        );
        assert.strictEqual(v1.definition.version, 1);

        // Workflow admin CANNOT save or publish a draft that removes or weakens an approval_gate
        const withoutGate = makeBaseDef({
          nodes: makeBaseDef().nodes.filter((n) => n.nodeId !== WorkflowNodeId.make("n-gate")),
          edges: [
            {
              edgeId: "e-bypass",
              fromNodeId: WorkflowNodeId.make("n-step"),
              toNodeId: WorkflowNodeId.make("n-trusted"),
            },
          ],
        });
        const adminGateErr = yield* Effect.flip(
          controller.saveDraft(
            {
              projectId: PROJECT_A,
              draftId: WorkflowDraftId.make("draft-nogate"),
              expectedBaseVersion: 1,
              definition: withoutGate,
            },
            ADMIN_SESSION,
          ),
        );
        assert.strictEqual(adminGateErr.reason, "approval_gate_removal_forbidden");

        // Trusted action hash mismatch is refused at publish time
        const badHashDef = makeBaseDef({
          nodes: makeBaseDef().nodes.map((n) =>
            n.kind === "trusted_action"
              ? { ...n, trustedAction: { ...n.trustedAction, contentSha256: WRONG_SHA } }
              : n,
          ),
        });
        const dBadHash = yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-bad-hash"),
            expectedBaseVersion: 1,
            definition: badHashDef,
          },
          ADMIN_SESSION,
        );
        const hashErr = yield* Effect.flip(
          controller.publishDraft(
            {
              projectId: PROJECT_A,
              draftId: dBadHash.draftId,
              expectedCanonicalSha256: canonicalDefinitionSha256(dBadHash.definition),
              expectedBaseVersion: 1,
            },
            ADMIN_SESSION,
          ),
        );
        assert.strictEqual(hashErr.reason, "trusted_action_mismatch");

        // Static validation errors (unreachable node) are refused at publish time
        const unreachableDef = makeBaseDef({
          nodes: [
            ...makeBaseDef().nodes,
            {
              nodeId: WorkflowNodeId.make("n-orphan"),
              kind: "step",
              label: "Orphan",
            },
          ],
        });
        const dOrphan = yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-orphan"),
            expectedBaseVersion: 1,
            definition: unreachableDef,
          },
          ADMIN_SESSION,
        );
        const valErr = yield* Effect.flip(
          controller.publishDraft(
            {
              projectId: PROJECT_A,
              draftId: dOrphan.draftId,
              expectedCanonicalSha256: canonicalDefinitionSha256(dOrphan.definition),
              expectedBaseVersion: 1,
            },
            ADMIN_SESSION,
          ),
        );
        assert.strictEqual(valErr.reason, "validation_failed");
        assert.isTrue(
          valErr.validation?.issues.some((i) => i.code === "unreachable_node") ?? false,
        );

        // Owner CAN remove the approval gate and publish v2, then rollback to v1
        const dOwner = yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-owner-v2"),
            expectedBaseVersion: 1,
            definition: withoutGate,
          },
          OWNER_SESSION,
        );
        const v2 = yield* controller.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: dOwner.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(dOwner.definition),
            expectedBaseVersion: 1,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(v2.definition.version, 2);

        const staleRollback = yield* Effect.flip(
          controller.rollbackVersion(
            {
              projectId: PROJECT_A,
              workflowId: WF_ID,
              expectedActiveVersion: 3,
              targetVersion: 1,
              reason: "Wrong active version",
            },
            OWNER_SESSION,
          ),
        );
        assert.strictEqual(staleRollback.reason, "active_version_conflict");

        const failedRollback = yield* Effect.flip(
          controller
            .rollbackVersion(
              {
                projectId: PROJECT_A,
                workflowId: WF_ID,
                expectedActiveVersion: 2,
                targetVersion: 1,
                reason: "Restore gate",
              },
              ADMIN_SESSION,
            )
            .pipe(Effect.provideService(AuditLogPort, failedAudit)),
        );
        assert.strictEqual(failedRollback.reason, "store");
        const rb = yield* controller.rollbackVersion(
          {
            projectId: PROJECT_A,
            workflowId: WF_ID,
            expectedActiveVersion: 2,
            targetVersion: 1,
            reason: "Restore gate v1",
          },
          ADMIN_SESSION,
        );
        assert.strictEqual(rb.previousVersion, 2);
        assert.strictEqual(rb.active.definition.version, 1);

        // S3-09: Now active=v1 (WITH gate), target=v2 (WITHOUT gate) -> workflow_admin rollback MUST be refused, owner succeeds!
        const adminRollbackGateErr = yield* Effect.flip(
          controller.rollbackVersion(
            {
              projectId: PROJECT_A,
              workflowId: WF_ID,
              expectedActiveVersion: 1,
              targetVersion: 2,
              reason: "Attempt to bypass gate via rollback",
            },
            ADMIN_SESSION,
          ),
        );
        assert.strictEqual(adminRollbackGateErr.reason, "approval_gate_removal_forbidden");

        const ownerRollbackGateOk = yield* controller.rollbackVersion(
          {
            projectId: PROJECT_A,
            workflowId: WF_ID,
            expectedActiveVersion: 1,
            targetVersion: 2,
            reason: "Owner approved rollback to ungated v2",
          },
          OWNER_SESSION,
        );
        assert.strictEqual(ownerRollbackGateOk.active.definition.version, 2);

        // S3-08: TOCTOU guard — mutating draft revision/content between validation and store publishDraft rejects with draft_conflict!
        const dToctou = yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-toctou"),
            expectedBaseVersion: 2,
            definition: makeBaseDef({ version: 2 }),
          },
          OWNER_SESSION,
        );
        const defStore = yield* WorkflowDefinitionStorePort;
        // Simulate concurrent saveDraft bumping revision before publishDraft commits with stale expectedDraftRevision
        yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: dToctou.draftId,
            expectedBaseVersion: 2,
            expectedDraftRevision: dToctou.draftRevision,
            definition: unreachableDef,
          },
          OWNER_SESSION,
        );
        const blindPublish = yield* Effect.flip(
          controller.publishDraft(
            {
              projectId: PROJECT_A,
              draftId: dToctou.draftId,
              expectedCanonicalSha256: canonicalDefinitionSha256(dToctou.definition),
              expectedBaseVersion: 2,
            },
            OWNER_SESSION,
          ),
        );
        assert.strictEqual(blindPublish.reason, "draft_conflict");
        assert.strictEqual(blindPublish.conflict?.currentDraftRevision, 2);
        const toctouErr = yield* Effect.flip(
          defStore.publishDraft({
            projectId: PROJECT_A,
            draftId: dToctou.draftId,
            expectedBaseVersion: 2,
            expectedDraftRevision: dToctou.draftRevision,
            authorId: SteeringAuthorId.make("owner-1"),
          }),
        );
        assert.strictEqual(toctouErr.reason, "draft_conflict");

        assert.deepStrictEqual(
          actorPermissionsFromAccess({
            actorId: SteeringAuthorId.make("owner-1"),
            roles: ["owner"],
            canViewEditor: true,
            canAuthorWorkflow: true,
            canPublishWorkflow: true,
            canRemoveApprovalGate: true,
            canEditPromptTemplates: true,
          }),
          ["author_workflow", "publish_workflow", "remove_approval_gate", "edit_prompt_templates"],
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "R2-S3-06 & R2-S3-23: blocks workflow_admin from publishing a gate-less v3 based on gate-less v2 when active pointer was rolled back to gated v1",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const registry = yield* TrustedActionRegistryPort;
        const controller = yield* PublishController;
        const defStore = yield* WorkflowDefinitionStorePort;

        yield* registry.register({
          actionId: ACTION_SIGN,
          version: 1,
          scriptRelPath: "scripts/trusted/signRelease.ts",
          contentSha256: VALID_SHA,
          displayLabel: "Sign Release",
        });

        // 1. Publish gated v1
        const d1 = yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-r2s306-v1"),
            expectedBaseVersion: 0,
            definition: makeBaseDef(),
          },
          OWNER_SESSION,
        );
        yield* controller.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: d1.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(d1.definition),
            expectedBaseVersion: 0,
          },
          OWNER_SESSION,
        );

        // 2. Owner publishes gate-less v2
        const withoutGate = makeBaseDef({
          nodes: makeBaseDef().nodes.filter((n) => n.nodeId !== WorkflowNodeId.make("n-gate")),
          edges: [
            {
              edgeId: "e-bypass",
              fromNodeId: WorkflowNodeId.make("n-step"),
              toNodeId: WorkflowNodeId.make("n-trusted"),
            },
          ],
        });
        const d2 = yield* controller.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-r2s306-v2"),
            expectedBaseVersion: 1,
            definition: withoutGate,
          },
          OWNER_SESSION,
        );
        yield* controller.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: d2.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(d2.definition),
            expectedBaseVersion: 1,
          },
          OWNER_SESSION,
        );

        // 3. Roll back active pointer to gated v1 (now active = v1 WITH gate, latest = v2 WITHOUT gate)
        const db = yield* SqlClient.SqlClient;
        yield* db`CREATE TABLE factory_feature_runs(active_run_id,project_id,request_id,generation,retired,ready_head)`;
        yield* db`INSERT INTO factory_feature_runs VALUES ('A',${PROJECT_A},'A',0,0,NULL),('B',${PROJECT_A},'B',0,0,NULL)`;
        yield* db`CREATE TABLE factory_execution_correlations(outer_run_id,project_id,request_id,workflow_id,workflow_digest,status)`;
        yield* db`INSERT INTO factory_execution_correlations VALUES ('A',${PROJECT_A},'A',${WF_ID},${canonicalDefinitionSha256(d1.definition)},'running'),('B',${PROJECT_A},'B',${WF_ID},${canonicalDefinitionSha256(d2.definition)},'running')`;
        yield* db`CREATE VIEW factory_workflow_starter_runs AS SELECT active_run_id AS run_id, request_id AS idempotency_key,'pending' AS status FROM factory_feature_runs`;
        yield* db`CREATE VIEW factory_work_items AS SELECT project_id,request_id,request_id AS idempotency_key,'Feature '||request_id AS redacted_summary FROM factory_feature_runs`;
        const input = {
          projectId: PROJECT_A,
          workflowId: WF_ID,
          expectedActiveVersion: 2,
          targetVersion: 1,
          reason: "Re-enable prod approval gate",
        };
        const warning = yield* Effect.flip(controller.rollbackVersion(input, OWNER_SESSION));
        assert.strictEqual(warning.reason, "running_features");
        assert.deepStrictEqual(
          warning.runningFeatures?.map((f) => f.title),
          ["Feature B"],
        );
        const confirmed = {
          ...input,
          confirmedFeatures: warning.runningFeatures!.map((f) => f.key),
        };
        assert.strictEqual(
          (yield* Effect.flip(controller.rollbackVersion(confirmed, ADMIN_SESSION))).reason,
          "authoring_forbidden",
        );
        yield* controller.rollbackVersion(confirmed, OWNER_SESSION);
        yield* db`DELETE FROM factory_feature_runs`;

        // 4. workflow_admin CANNOT saveDraft or publishDraft a gate-less draft based on v2!
        const saveErr = yield* Effect.flip(
          controller.saveDraft(
            {
              projectId: PROJECT_A,
              draftId: WorkflowDraftId.make("draft-r2s306-admin-bypass"),
              expectedBaseVersion: 2,
              definition: withoutGate,
            },
            ADMIN_SESSION,
          ),
        );
        assert.strictEqual(saveErr.reason, "approval_gate_removal_forbidden");

        // Even if a gate-less draft based on v2 already existed in the store, workflow_admin CANNOT publish it!
        const preExistingDraft = yield* defStore.saveDraftCas({
          projectId: PROJECT_A,
          draftId: WorkflowDraftId.make("draft-r2s306-preexisting"),
          expectedBaseVersion: 2,
          definition: { ...withoutGate, version: 3 },
          authorId: SteeringAuthorId.make("owner-1"),
        });
        const publishErr = yield* Effect.flip(
          controller.publishDraft(
            {
              projectId: PROJECT_A,
              draftId: preExistingDraft.draftId,
              expectedCanonicalSha256: canonicalDefinitionSha256(preExistingDraft.definition),
              expectedBaseVersion: 2,
            },
            ADMIN_SESSION,
          ),
        );
        assert.strictEqual(publishErr.reason, "approval_gate_removal_forbidden");

        // 5. Owner CAN still publish gate-less v3
        const v3 = yield* controller.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: preExistingDraft.draftId,
            expectedCanonicalSha256: canonicalDefinitionSha256(preExistingDraft.definition),
            expectedBaseVersion: 2,
          },
          OWNER_SESSION,
        );
        assert.strictEqual(v3.definition.version, 3);
        assert.strictEqual(
          v3.canonicalSha256,
          canonicalDefinitionSha256(preExistingDraft.definition),
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );
});

import {
  AuthOrchestrationReadScope,
  ProjectId,
  type Sha256Hex,
  SteeringAuthorId,
  TrustedActionId,
  WorkflowDefId,
  type WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeFakeAuthoringAcl,
  makeFakeDryRunSandbox,
  makeFakeWorkflowValidator,
} from "../../d/fakes/FakeDPorts.ts";
import { DRpcGateway } from "../../d/ports/DGateways.ts";
import { TrustedActionRegistryPort } from "../../d/ports/TrustedActionRegistryPort.ts";
import { layerWith as draftStoreLayerWith } from "../drafts/DraftStore.ts";
import { runAuthoringMigrations } from "../registry/AuthoringMigrations.ts";
import { layer as publishControllerLayer } from "../registry/PublishController.ts";
import { layerWith as trustedActionRegistryLayerWith } from "../registry/TrustedActionRegistry.ts";
import { layerWith as definitionStoreLayerWith } from "../registry/WorkflowDefinitionStore.ts";
import { layerWith as promptTemplateStoreLayerWith } from "../templates/PromptTemplateStore.ts";
import { layer as authoringRpcLayer } from "./AuthoringRpc.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const WF_ID = WorkflowDefId.make("wf-rpc");
const ACTION_SIGN = TrustedActionId.make("sign-rpc");
const VALID_SHA = "c".repeat(64) as Sha256Hex;

const PM_SESSION = { subject: "sub-pm", scopes: [AuthOrchestrationReadScope] };
const ADMIN_SESSION = { subject: "sub-admin", scopes: [AuthOrchestrationReadScope] };
const OWNER_SESSION = { subject: "sub-owner", scopes: [AuthOrchestrationReadScope] };

const makeSampleWorkflow = (): WorkflowDefinitionV1 => ({
  schemaVersion: 1,
  workflowId: WF_ID,
  version: 1,
  projectId: PROJECT_A,
  name: "RPC Pipeline",
  entryNodeId: WorkflowNodeId.make("n-step"),
  pinnedTemplates: { refiner: 1 },
  nodes: [
    {
      nodeId: WorkflowNodeId.make("n-step"),
      kind: "step",
      label: "Refine",
      templateId: "refiner",
    },
    {
      nodeId: WorkflowNodeId.make("n-trusted"),
      kind: "trusted_action",
      label: "Sign",
      trustedAction: {
        actionId: ACTION_SIGN,
        version: 1,
        contentSha256: VALID_SHA,
        displayLabel: "Sign Artifact",
        editable: false,
      },
    },
  ],
  edges: [
    {
      edgeId: "e-1",
      fromNodeId: WorkflowNodeId.make("n-step"),
      toNodeId: WorkflowNodeId.make("n-trusted"),
    },
  ],
  layout: {
    [WorkflowNodeId.make("n-step")]: { x: 0, y: 0 },
    [WorkflowNodeId.make("n-trusted")]: { x: 200, y: 0 },
  },
});

const makeRpcTestLayer = () => {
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
  const templates = Layer.provideMerge(promptTemplateStoreLayerWith({ now }), trusted);
  const validator = makeFakeWorkflowValidator();
  const sandbox = makeFakeDryRunSandbox({ now });

  const coreDeps = Layer.mergeAll(templates, acl.layer, validator.layer, sandbox.layer);
  const withPublish = Layer.provideMerge(publishControllerLayer, coreDeps);
  return Layer.provideMerge(authoringRpcLayer, withPublish);
};

describe("AuthoringRpc (DRpcGateway — all 14 Milestone D methods)", () => {
  it.effect(
    "serves all 14 authoring & template RPCs, delegates validateDefinition & runDryRun, and refuses PM on every authoring/template endpoint",
    () =>
      Effect.gen(function* () {
        yield* runAuthoringMigrations();
        const trustedRegistry = yield* TrustedActionRegistryPort;
        const rpc = yield* DRpcGateway;

        yield* trustedRegistry.register({
          actionId: ACTION_SIGN,
          version: 1,
          scriptRelPath: "scripts/trusted/signRpc.ts",
          contentSha256: VALID_SHA,
          displayLabel: "Sign Artifact",
        });

        // 1. listEditorRoles reports callerCanViewEditor=false for PM and true for admin
        const pmRoles = yield* rpc.listEditorRoles({ projectId: PROJECT_A }, PM_SESSION);
        assert.isFalse(pmRoles.callerCanViewEditor);
        assert.deepStrictEqual(pmRoles.callerRoles, ["pm"]);

        const adminRoles = yield* rpc.listEditorRoles({ projectId: PROJECT_A }, ADMIN_SESSION);
        assert.isTrue(adminRoles.callerCanViewEditor);
        assert.strictEqual(adminRoles.roles.length, 6);

        // 2. PM is refused on every authoring & template endpoint
        assert.strictEqual(
          (yield* Effect.flip(rpc.listDefinitions({ projectId: PROJECT_A }, PM_SESSION))).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.getDefinition({ projectId: PROJECT_A, workflowId: WF_ID }, PM_SESSION),
          )).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.exportDefinition(
              { projectId: PROJECT_A, workflowId: WF_ID, version: 1, format: "json" },
              PM_SESSION,
            ),
          )).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(rpc.listDrafts({ projectId: PROJECT_A }, PM_SESSION))).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.saveDraft(
              {
                projectId: PROJECT_A,
                expectedBaseVersion: 0,
                definition: makeSampleWorkflow(),
              },
              PM_SESSION,
            ),
          )).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.validateDefinition(
              { projectId: PROJECT_A, definition: makeSampleWorkflow() },
              PM_SESSION,
            ),
          )).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.publishDraft(
              {
                projectId: PROJECT_A,
                draftId: WorkflowDraftId.make("d-1"),
                expectedBaseVersion: 0,
              },
              PM_SESSION,
            ),
          )).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.rollbackVersion(
              {
                projectId: PROJECT_A,
                workflowId: WF_ID,
                targetVersion: 1,
                reason: "test",
              },
              PM_SESSION,
            ),
          )).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.runDryRun({ projectId: PROJECT_A, workflowId: WF_ID }, PM_SESSION),
          )).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(rpc.listTrustedActions({}, PM_SESSION))).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(rpc.listTemplates({ projectId: PROJECT_A }, PM_SESSION))).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.getTemplateVersion(
              { projectId: PROJECT_A, templateId: "refiner", version: 1 },
              PM_SESSION,
            ),
          )).reason,
          "authoring_forbidden",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.createTemplateVersion(
              { projectId: PROJECT_A, templateId: "refiner", body: "PM attempt" },
              PM_SESSION,
            ),
          )).reason,
          "authoring_forbidden",
        );

        // 3. Admin executes full workflow authoring + validation + dry-run + publish + export + rollback + templates
        const actionsRes = yield* rpc.listTrustedActions({ projectId: PROJECT_A }, ADMIN_SESSION);
        assert.strictEqual(actionsRes.actions.length, 1);

        const validated = yield* rpc.validateDefinition(
          { projectId: PROJECT_A, definition: makeSampleWorkflow() },
          ADMIN_SESSION,
        );
        assert.isTrue(validated.result.valid);

        const saved = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-rpc-1"),
            expectedBaseVersion: 0,
            definition: makeSampleWorkflow(),
          },
          ADMIN_SESSION,
        );
        const draftsList = yield* rpc.listDrafts({ projectId: PROJECT_A }, ADMIN_SESSION);
        assert.strictEqual(draftsList.drafts.length, 1);

        const dryRunDraft = yield* rpc.runDryRun(
          {
            projectId: PROJECT_A,
            workflowId: WF_ID,
            draftId: saved.draft.draftId,
            sampleInput: { pr: 42 },
          },
          ADMIN_SESSION,
        );
        assert.strictEqual(dryRunDraft.report.status, "passed");
        assert.isTrue(dryRunDraft.report.sandboxIsolationVerified);

        const pubV1 = yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: saved.draft.draftId,
            expectedBaseVersion: 0,
          },
          ADMIN_SESSION,
        );
        assert.strictEqual(pubV1.published.definition.version, 1);

        const defsList = yield* rpc.listDefinitions({ projectId: PROJECT_A }, ADMIN_SESSION);
        assert.strictEqual(defsList.definitions.length, 1);

        const gotDef = yield* rpc.getDefinition(
          { projectId: PROJECT_A, workflowId: WF_ID },
          ADMIN_SESSION,
        );
        assert.strictEqual(gotDef.record.canonicalSha256, pubV1.published.canonicalSha256);

        const exported = yield* rpc.exportDefinition(
          { projectId: PROJECT_A, workflowId: WF_ID, version: 1, format: "yaml" },
          ADMIN_SESSION,
        );
        assert.strictEqual(exported.format, "yaml");
        assert.strictEqual(exported.canonicalSha256, pubV1.published.canonicalSha256);

        const dryRunPublished = yield* rpc.runDryRun(
          { projectId: PROJECT_A, workflowId: WF_ID, version: 1 },
          ADMIN_SESSION,
        );
        assert.strictEqual(dryRunPublished.report.status, "passed");

        // Publish v2 then rollback to v1
        const savedV2 = yield* rpc.saveDraft(
          {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make("draft-rpc-2"),
            expectedBaseVersion: 1,
            definition: { ...makeSampleWorkflow(), name: "RPC Pipeline v2" },
          },
          ADMIN_SESSION,
        );
        yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: savedV2.draft.draftId,
            expectedBaseVersion: 1,
          },
          ADMIN_SESSION,
        );
        const rolledBack = yield* rpc.rollbackVersion(
          {
            projectId: PROJECT_A,
            workflowId: WF_ID,
            targetVersion: 1,
            reason: "Rollback to v1",
          },
          OWNER_SESSION,
        );
        assert.strictEqual(rolledBack.previousVersion, 2);
        assert.strictEqual(rolledBack.active.definition.version, 1);

        // Prompt templates RPCs (S3-16: first custom version starts at max(builtInVersion) + 1 = 2, never shadowing built-in @1)
        const createdTpl = yield* rpc.createTemplateVersion(
          {
            projectId: PROJECT_A,
            templateId: "refiner",
            body: "Refiner prompt v2",
            note: "from rpc",
          },
          ADMIN_SESSION,
        );
        assert.strictEqual(createdTpl.template.version, 2);

        const fetchedTpl = yield* rpc.getTemplateVersion(
          { projectId: PROJECT_A, templateId: "refiner", version: 2 },
          ADMIN_SESSION,
        );
        assert.strictEqual(fetchedTpl.template.contentSha256, createdTpl.template.contentSha256);

        const allTpls = yield* rpc.listTemplates(
          { projectId: PROJECT_A, templateId: "refiner" },
          ADMIN_SESSION,
        );
        assert.strictEqual(allTpls.templates.length, 1);
      }).pipe(Effect.provide(makeRpcTestLayer())),
  );
});

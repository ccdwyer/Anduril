import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  createIntakeWorkflow,
  DryRunId,
  type FactoryAuthoringPublishDraftInput,
  FactoryAuthoringSaveDraftInput,
  TrustedActionId,
  WorkflowDefId,
  WorkflowDefinitionV1,
  WorkflowDraftId,
  WorkflowNodeId,
} from "@t3tools/contracts/factoryAuthoring";
import type { Sha256Hex } from "@t3tools/contracts/factoryEvidence";
import { SteeringAuthorId } from "@t3tools/contracts/factorySteering";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import {
  makeFakeAuthoringAcl,
  makeFakeDryRunSandbox,
  makeFakeWorkflowValidator,
} from "../fakes/FakeAuthoringPorts.ts";
import { DRpcGateway } from "../AuthoringGateways.ts";
import { TrustedActionRegistryPort } from "../registry/TrustedActionRegistryPort.ts";
import { WorkflowValidatorPort } from "../validator/WorkflowValidatorPort.ts";
import { layerWith as draftStoreLayerWith } from "../drafts/DraftStore.ts";
import { runAuthoringMigrations } from "../registry/AuthoringMigrations.ts";
import { canonicalDefinitionSha256 } from "../registry/CanonicalSerializer.ts";
import { layer as publishControllerLayer } from "../registry/PublishController.ts";
import { layerWith as trustedActionRegistryLayerWith } from "../registry/TrustedActionRegistry.ts";
import { layerWith as definitionStoreLayerWith } from "../registry/WorkflowDefinitionStore.ts";
import { layerWith as promptTemplateStoreLayerWith } from "../templates/PromptTemplateStore.ts";
import { layer as authoringRpcLayer } from "./AuthoringRpc.ts";

const PROJECT_A = ProjectId.make("proj-alpha");
const WF_ID = WorkflowDefId.make("wf-rpc");
const ACTION_SIGN = TrustedActionId.make("sign-rpc");
const VALID_SHA = "c".repeat(64) as Sha256Hex;
// The RPC transport encodes inputs in the client and decodes them in the server.
const encodeSaveInput = Schema.encodeSync(FactoryAuthoringSaveDraftInput);
const decodeSaveInput = Schema.decodeUnknownSync(FactoryAuthoringSaveDraftInput);
const encodeDefinition = Schema.encodeSync(WorkflowDefinitionV1);
const decodeDefinition = Schema.decodeUnknownSync(WorkflowDefinitionV1);
const overTheWire = <A>(encode: (value: A) => unknown, value: A) =>
  JSON.parse(JSON.stringify(encode(value))) as unknown;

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
                reviewedDryRunId: DryRunId.make("missing"),
                expectedCanonicalSha256: VALID_SHA,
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
                expectedActiveVersion: 2,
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

        const blindSave = yield* Effect.flip(
          rpc.saveDraft(
            {
              projectId: PROJECT_A,
              draftId: saved.draft.draftId,
              expectedBaseVersion: 0,
              definition: { ...makeSampleWorkflow(), name: "Blind overwrite" },
            },
            ADMIN_SESSION,
          ),
        );
        assert.strictEqual(blindSave.reason, "draft_conflict");
        assert.strictEqual(blindSave.conflict?.currentDraftRevision, 1);
        const foreign = {
          projectId: PROJECT_A,
          definition: { ...makeSampleWorkflow(), projectId: ProjectId.make("foreign") },
        };
        assert.strictEqual(
          (yield* Effect.flip(rpc.validateDefinition(foreign, ADMIN_SESSION))).reason,
          "invalid_input",
        );
        assert.strictEqual(
          (yield* Effect.flip(rpc.saveDraft({ ...foreign, expectedBaseVersion: 0 }, ADMIN_SESSION)))
            .reason,
          "invalid_input",
        );
        const stale = {
          projectId: PROJECT_A,
          workflowId: WF_ID,
          draftId: saved.draft.draftId,
          expectedDraftRevision: saved.draft.draftRevision + 1,
        };
        assert.strictEqual(
          (yield* Effect.flip(rpc.runDryRun(stale, ADMIN_SESSION))).reason,
          "draft_conflict",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            rpc.publishDraft(
              {
                ...stale,
                reviewedDryRunId: DryRunId.make("missing"),
                expectedCanonicalSha256: VALID_SHA,
                expectedBaseVersion: 0,
              },
              ADMIN_SESSION,
            ),
          )).reason,
          "draft_conflict",
        );

        const dryRunDraft = yield* rpc.runDryRun(
          {
            projectId: PROJECT_A,
            workflowId: WF_ID,
            draftId: saved.draft.draftId,
            expectedDraftRevision: saved.draft.draftRevision,
            sampleInput: { pr: 42 },
          },
          ADMIN_SESSION,
        );
        assert.strictEqual(dryRunDraft.report.status, "passed");
        assert.isTrue(dryRunDraft.report.sandboxIsolationVerified);
        assert.isDefined(dryRunDraft.report.canonicalSha256);

        const pubV1 = yield* rpc.publishDraft(
          {
            projectId: PROJECT_A,
            draftId: saved.draft.draftId,
            expectedDraftRevision: saved.draft.draftRevision,
            reviewedDryRunId: dryRunDraft.report.dryRunId,
            expectedCanonicalSha256: dryRunDraft.report.canonicalSha256,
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
        const v2Target = {
          projectId: PROJECT_A,
          workflowId: WF_ID,
          draftId: savedV2.draft.draftId,
          expectedDraftRevision: savedV2.draft.draftRevision,
        };
        const v2Review = yield* rpc.runDryRun(v2Target, ADMIN_SESSION);
        const anotherReview = yield* rpc.runDryRun(v2Target, ADMIN_SESSION);
        assert.isDefined(v2Review.report.canonicalSha256);
        const publishV2 = {
          projectId: PROJECT_A,
          draftId: savedV2.draft.draftId,
          reviewedDryRunId: v2Review.report.dryRunId,
          expectedCanonicalSha256: v2Review.report.canonicalSha256,
          expectedBaseVersion: 1,
        };
        // The first response may be lost while a retry is already validating the same draft.
        const validator = yield* WorkflowValidatorPort;
        const validate = validator.validate;
        const overlap = vi.spyOn(validator, "validate").mockImplementationOnce((input) =>
          Effect.gen(function* () {
            yield* rpc.publishDraft(publishV2, ADMIN_SESSION);
            return yield* validate(input);
          }),
        );
        const pubV2 = yield* rpc.publishDraft(publishV2, ADMIN_SESSION);
        overlap.mockRestore();
        assert.strictEqual(pubV2.published.reviewedDryRunId, v2Review.report.dryRunId);
        assert.deepStrictEqual(yield* rpc.publishDraft(publishV2, ADMIN_SESSION), pubV2);
        for (const conflict of [
          rpc.publishDraft(publishV2, OWNER_SESSION),
          rpc.publishDraft(
            { ...publishV2, reviewedDryRunId: anotherReview.report.dryRunId },
            ADMIN_SESSION,
          ),
        ])
          assert.strictEqual((yield* Effect.flip(conflict)).reason, "draft_conflict");
        assert.strictEqual(
          pubV2.published.canonicalSha256,
          v2Review.report.canonicalSha256,
          "v2 must publish the reviewed digest",
        );
        const rolledBack = yield* rpc.rollbackVersion(
          {
            projectId: PROJECT_A,
            workflowId: WF_ID,
            expectedActiveVersion: 2,
            targetVersion: 1,
            reason: "Rollback to v1",
          },
          OWNER_SESSION,
        );
        assert.strictEqual(rolledBack.previousVersion, 2);
        assert.strictEqual(rolledBack.active.definition.version, 1);
        assert.strictEqual(
          (yield* Effect.flip(rpc.publishDraft(publishV2, ADMIN_SESSION))).reason,
          "draft_conflict",
        );

        // Prompt templates RPCs (S3-16: first custom version starts at max(builtInVersion) + 1 = 2, never shadowing built-in @1)
        const templateInput = {
          projectId: PROJECT_A,
          templateId: "refiner",
          expectedBaseVersion: 1,
          body: "Refiner prompt v2",
          note: "from rpc",
        } as const;
        const createdTpl = yield* rpc.createTemplateVersion(templateInput, ADMIN_SESSION);
        assert.strictEqual(createdTpl.template.version, 2);
        assert.deepStrictEqual(
          yield* rpc.createTemplateVersion(templateInput, ADMIN_SESSION),
          createdTpl,
        );
        for (const conflict of [
          rpc.createTemplateVersion({ ...templateInput, body: "Stale edit" }, ADMIN_SESSION),
          rpc.createTemplateVersion({ ...templateInput, note: "Different" }, ADMIN_SESSION),
          rpc.createTemplateVersion(templateInput, OWNER_SESSION),
        ]) {
          assert.strictEqual((yield* Effect.flip(conflict)).reason, "version_conflict");
        }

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

  it.effect("publishes only the exact graph and revision a passing dry run reviewed", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      yield* (yield* TrustedActionRegistryPort).register({
        actionId: ACTION_SIGN,
        version: 1,
        scriptRelPath: "scripts/trusted/signRpc.ts",
        contentSha256: VALID_SHA,
        displayLabel: "Sign Artifact",
      });
      const rpc = yield* DRpcGateway;
      const draftId = WorkflowDraftId.make("draft-reviewed");
      const first = yield* rpc.saveDraft(
        { projectId: PROJECT_A, draftId, expectedBaseVersion: 0, definition: makeSampleWorkflow() },
        ADMIN_SESSION,
      );
      const target = { projectId: PROJECT_A, workflowId: WF_ID, draftId };
      const reviewed = yield* rpc.runDryRun(
        { ...target, expectedDraftRevision: first.draft.draftRevision },
        ADMIN_SESSION,
      );
      assert.strictEqual(reviewed.report.status, "passed");
      assert.strictEqual(
        reviewed.report.canonicalSha256,
        canonicalDefinitionSha256(first.draft.definition),
      );
      const publish = {
        projectId: PROJECT_A,
        draftId,
        expectedDraftRevision: first.draft.draftRevision,
        reviewedDryRunId: reviewed.report.dryRunId,
        expectedCanonicalSha256: canonicalDefinitionSha256(first.draft.definition),
        expectedBaseVersion: 0,
      };
      const { expectedDraftRevision: _reviewedRevision, ...withoutRevision } = publish;
      const refused = (input: FactoryAuthoringPublishDraftInput) =>
        Effect.flip(rpc.publishDraft(input, ADMIN_SESSION)).pipe(Effect.map((e) => e.reason));

      assert.strictEqual(
        yield* refused({ ...publish, expectedCanonicalSha256: VALID_SHA }),
        "draft_conflict",
      );

      const second = yield* rpc.saveDraft(
        {
          projectId: PROJECT_A,
          draftId,
          expectedBaseVersion: 0,
          expectedDraftRevision: first.draft.draftRevision,
          definition: { ...makeSampleWorkflow(), name: "RPC Pipeline edited" },
        },
        ADMIN_SESSION,
      );
      assert.strictEqual(second.draft.draftRevision, first.draft.draftRevision + 1);
      const edited = canonicalDefinitionSha256(second.draft.definition);
      for (const stale of [
        { ...publish, expectedDraftRevision: second.draft.draftRevision },
        {
          ...publish,
          expectedDraftRevision: second.draft.draftRevision,
          expectedCanonicalSha256: edited,
        },
        withoutRevision,
        publish,
      ])
        assert.strictEqual(yield* refused(stale), "draft_conflict", JSON.stringify(stale));
      // Reverting the edit restores the reviewed graph, but not the reviewed revision.
      const reverted = yield* rpc.saveDraft(
        {
          projectId: PROJECT_A,
          draftId,
          expectedBaseVersion: 0,
          expectedDraftRevision: second.draft.draftRevision,
          definition: makeSampleWorkflow(),
        },
        ADMIN_SESSION,
      );
      assert.strictEqual(
        canonicalDefinitionSha256(reverted.draft.definition),
        publish.expectedCanonicalSha256,
      );
      assert.strictEqual(
        yield* refused({ ...publish, expectedDraftRevision: reverted.draft.draftRevision }),
        "draft_conflict",
      );
      assert.lengthOf(
        (yield* rpc.listDefinitions({ projectId: PROJECT_A }, ADMIN_SESSION)).definitions,
        0,
      );

      const current = yield* rpc.runDryRun(
        { ...target, expectedDraftRevision: reverted.draft.draftRevision },
        ADMIN_SESSION,
      );
      const { published } = yield* rpc.publishDraft(
        {
          ...publish,
          expectedDraftRevision: reverted.draft.draftRevision,
          reviewedDryRunId: current.report.dryRunId,
          expectedCanonicalSha256: publish.expectedCanonicalSha256,
        },
        ADMIN_SESSION,
      );
      assert.strictEqual(published.definition.version, 1);
      assert.strictEqual(published.canonicalSha256, publish.expectedCanonicalSha256);
      assert.strictEqual(published.reviewedDryRunId, current.report.dryRunId);
    }).pipe(Effect.provide(makeRpcTestLayer())),
  );

  it.effect("dry-runs exactly the graph the client sent, for every graph shape", () =>
    Effect.gen(function* () {
      yield* runAuthoringMigrations();
      yield* (yield* TrustedActionRegistryPort).register({
        actionId: ACTION_SIGN,
        version: 1,
        scriptRelPath: "scripts/trusted/signRpc.ts",
        contentSha256: VALID_SHA,
        displayLabel: "Sign Artifact",
      });
      const rpc = yield* DRpcGateway;
      const reverseKeys = (value: unknown): unknown =>
        Array.isArray(value)
          ? value.map(reverseKeys)
          : value !== null && typeof value === "object"
            ? Object.fromEntries(
                Object.entries(value)
                  .toReversed()
                  .map(([key, entry]) => [key, reverseKeys(entry)]),
              )
            : value;
      const starter = createIntakeWorkflow(PROJECT_A);
      const sample = makeSampleWorkflow();
      const unicode: WorkflowDefinitionV1 = {
        ...sample,
        name: 'Prüfen ✓ 検証 "quoted"\n',
        description: undefined,
        nodes: sample.nodes.map((node) =>
          node.kind === "step"
            ? { ...node, label: "Ünïcode 🚀", extensions: { "x-ü": { b: 1, a: [2, 1.5, null] } } }
            : node,
        ),
        extensions: { "x-zoom": 1.25, "x-meta": { z: -0, a: 1e21 } },
      };
      const shapes = {
        starter,
        reordered: {
          ...starter,
          nodes: starter.nodes.toReversed(),
          edges: starter.edges.toReversed(),
        },
        sample,
        keyOrder: reverseKeys(sample) as WorkflowDefinitionV1,
        unicode,
      };
      const digests: Record<string, string> = {};
      for (const [name, definition] of Object.entries(shapes)) {
        const sent = decodeSaveInput(
          overTheWire(encodeSaveInput, {
            projectId: PROJECT_A,
            draftId: WorkflowDraftId.make(`draft-digest-${name}`),
            expectedBaseVersion: 0,
            definition,
          }),
        );
        const { draft } = yield* rpc.saveDraft(sent, ADMIN_SESSION);
        const { report } = yield* rpc.runDryRun(
          {
            projectId: PROJECT_A,
            workflowId: definition.workflowId,
            draftId: draft.draftId,
            expectedDraftRevision: draft.draftRevision,
          },
          ADMIN_SESSION,
        );
        const stored = (yield* rpc.listDrafts({ projectId: PROJECT_A }, ADMIN_SESSION)).drafts.find(
          (entry) => entry.draftId === draft.draftId,
        );
        assert.isDefined(stored);
        // The client reads back the graph it sent, and the dry run hashes exactly that graph.
        const received = decodeDefinition(overTheWire(encodeDefinition, stored.definition));
        assert.deepStrictEqual(received, sent.definition, name);
        const digest = canonicalDefinitionSha256(sent.definition);
        assert.strictEqual(report.canonicalSha256, digest, name);
        assert.strictEqual(canonicalDefinitionSha256(received), digest, name);
        digests[name] = digest;
      }
      assert.notStrictEqual(
        digests.reordered,
        digests.starter,
        "Node and edge order is part of the graph",
      );
      assert.strictEqual(digests.keyOrder, digests.sample, "Key order is not part of the graph");
    }).pipe(Effect.provide(makeRpcTestLayer())),
  );
});
